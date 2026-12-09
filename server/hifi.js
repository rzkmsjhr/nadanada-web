import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { CHROME_130_UA, decodeHtmlEntities, fetchWithTimeout } from './http.js';
import { detachString } from './runtimeLimits.js';
import {
  isR2Enabled,
  isR2OverflowOnly,
  hasKnownR2Track,
  checkR2ObjectExists,
  buildSignedR2GetRequest,
  markR2TrackMissing,
  pruneR2BucketIfNeeded,
  uploadFileToR2,
  enqueueR2Upload,
  isFileProtectedByR2,
  setR2BackgroundDeferCheck,
  getR2StorageStatus,
} from './r2Cache.js';
import { stripLatinDiacritics, parseMultilingualMetadata } from './scriptUtils.js';
import {
  KNOWN_UPSTREAM_MISMATCHES,
  applyDuplicateTitleTrackPenalty,
  buildExcludedEditionDurationMap,
  computeAlbumTitleMinIds,
  detectEditions,
  isExcludedDurationByCrossProviderOracle,
  parseNumericTrackId,
  resolveEffectiveCandidateTitle,
  scoreTrackCandidate,
} from './hifiMatcher.js';

export { KNOWN_UPSTREAM_MISMATCHES };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TRACKS_BASE_URL = 'https://tracks.monochrome.st';
const KUWO_SEARCH_URL = 'https://flac.music.hi.cn/ajax.php?act=search';
const KUWO_GET_URL = 'https://flac.music.hi.cn/ajax.php?act=getUrl';
const VKEYS_NETEASE_SEARCH_URL = 'https://api.vkeys.cn/v2/music/netease';
const NETEASE_SONG_DETAIL_URL = 'https://music.163.com/api/song/detail/';
const NETEASE_CLOUDSEARCH_URL = 'https://music.163.com/api/cloudsearch/pc';
const GDSTUDIO_API_URL = 'https://music-api.gdstudio.xyz/api.php';
const QIJIEYA_METING_API_URL = 'https://api.qijieya.cn/meting/';
const MIN_VALID_FLAC_BYTES = 250_000;

const HIFI_CACHE_DIR = process.env.HIFI_CACHE_DIR
  ? path.resolve(process.env.HIFI_CACHE_DIR)
  : path.resolve(__dirname, '..', '.hifi_cache');
const DEFAULT_MAX_HIFI_CACHE_MB = 22528;
const MIN_FREE_DISK_BYTES = 512 * 1024 * 1024;
const TOUCH_MTIME_INTERVAL_MS = 5 * 60 * 1000;
const RESOLVED_TRACKS_FILE = path.join(HIFI_CACHE_DIR, 'resolved-tracks.json');
const DIRECT_URL_FILE = path.join(HIFI_CACHE_DIR, 'direct-urls.json');
const DIRECT_URL_TTL_MS = 15 * 60 * 1000;
const DIRECT_URL_CACHE_MAX = 2000;
const COOLDOWN_MAP_MAX = 2000;
const RATE_LIMIT_MAP_MAX = 2000;
const RESOLVED_CACHE_MAX = 5000;
const UNMATCHED_CACHE_MAX = 5000;
const UNMATCHED_TTL_MS = 30 * 60 * 1000;
const UNMATCHED_DEGRADED_TTL_MS = 3 * 60 * 1000;
const KUWO_ALBUM_CACHE_MAX = 500;
const KUWO_ALBUM_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CHUNK_IDLE_TIMEOUT_MS = Math.max(200, parseInt(process.env.HIFI_CHUNK_IDLE_TIMEOUT_MS || '12000', 10) || 12000);
const COORDINATOR_STALL_EVICT_MS = Math.max(500, parseInt(process.env.HIFI_COORDINATOR_STALL_MS || '25000', 10) || 25000);
const MAX_UPSTREAM_RANGE_RESUMES = 3;

function pruneStalePartFiles() {
  try {
    const cutoff = Date.now() - 60_000;
    for (const name of fs.readdirSync(HIFI_CACHE_DIR)) {
      if (!name.endsWith('.part')) continue;
      const fullPath = path.join(HIFI_CACHE_DIR, name);
      try {
        const st = fs.statSync(fullPath);
        if (st.mtimeMs < cutoff) fs.unlinkSync(fullPath);
      } catch {}
    }
  } catch {}
}

try {
  fs.mkdirSync(HIFI_CACHE_DIR, { recursive: true });
  pruneStalePartFiles();
} catch {}

function computeMaxHifiCacheBytes(cacheDir) {
  const explicitMb = process.env.MAX_HIFI_CACHE_MB;
  if (explicitMb !== undefined && String(explicitMb).trim() !== '') {
    return Math.max(50, parseInt(explicitMb, 10) || DEFAULT_MAX_HIFI_CACHE_MB) * 1024 * 1024;
  }
  const desiredBytes = DEFAULT_MAX_HIFI_CACHE_MB * 1024 * 1024;
  try {
    if (typeof fs.statfsSync === 'function') {
      const stats = fs.statfsSync(cacheDir);
      const blockSize = Number(stats.frsize || stats.bsize || 0);
      const totalBlocks = Number(stats.blocks || 0);
      const availBlocks = Number(stats.bavail ?? stats.bfree ?? 0);
      if (blockSize > 0 && totalBlocks > 0) {
        const totalBytes = totalBlocks * blockSize;
        const availBytes = availBlocks * blockSize;
        let existingCacheBytes = 0;
        try {
          for (const name of fs.readdirSync(cacheDir)) {
            if (!name.endsWith('.flac') && !name.endsWith('.part')) continue;
            try {
              existingCacheBytes += fs.statSync(path.join(cacheDir, name)).size;
            } catch {}
          }
        } catch {}
        const maxByRatio = Math.floor(totalBytes * 0.95);
        const maxWithHeadroom = Math.max(200 * 1024 * 1024, availBytes + existingCacheBytes - MIN_FREE_DISK_BYTES);
        const capped = Math.min(desiredBytes, maxByRatio, maxWithHeadroom);
        return Math.max(200 * 1024 * 1024, capped);
      }
    }
  } catch {}
  return desiredBytes;
}

const MAX_HIFI_CACHE_BYTES = computeMaxHifiCacheBytes(HIFI_CACHE_DIR);

function touchCachedFileMtime(filePath) {
  if (!filePath) return;
  fs.promises
    .stat(filePath)
    .then((st) => {
      if (Date.now() - st.mtimeMs < TOUCH_MTIME_INTERVAL_MS) return;
      const now = new Date();
      return fs.promises.utimes(filePath, now, now);
    })
    .catch(() => {});
}

const directUrlCache = new Map();
const failureCooldownMap = new Map();
const rateLimitMap = new Map();
const activeCoordinators = new Map();
const resolvedTrackCache = new Map();
const unmatchedTrackCache = new Map();
const inFlightServerResolves = new Map();
const kuwoAlbumCache = new Map();
const kuwoAlbumInFlight = new Map();
const monochromeReleaseCache = new Map();
const monochromeReleaseInFlight = new Map();
const MONOCHROME_RELEASE_CACHE_MAX = 500;
const MONOCHROME_RELEASE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const activeFileReaders = new Map();
let lastStreamStartAt = 0;
let pruneInFlight = null;

setR2BackgroundDeferCheck(
  () => activeCoordinators.size > 0 || Date.now() - lastStreamStartAt < 3500
);

// Monochrome, Hi.cn, Vkeys, NetEase CloudSearch, GDStudio & Qijieya pacing and circuit breakers
const MONOCHROME_COOLDOWN_MS = [15_000, 60_000, 120_000];
const HICN_PLATFORM_COOLDOWN_MS = [60_000, 120_000];
const GDSTUDIO_COOLDOWN_MS = [15_000, 60_000, 120_000];
const QIJIEYA_COOLDOWN_MS = [15_000, 60_000, 120_000];
const VKEYS_COOLDOWN_MS = [30_000, 120_000];
const NETEASE_CLOUDSEARCH_COOLDOWN_MS = [30_000, 120_000];

const gdstudioPoolState = {
  failCount: 0,
  cooldownUntil: 0,
  nextRequestSlot: 0,
};

const qijieyaPoolState = {
  failCount: 0,
  cooldownUntil: 0,
  nextRequestSlot: 0,
};

const vkeysPoolState = {
  failCount: 0,
  cooldownUntil: 0,
};

const neteaseCloudSearchPoolState = {
  failCount: 0,
  cooldownUntil: 0,
};

const monochromePoolState = {
  failCount: 0,
  cooldownUntil: 0,
  nextRequestSlot: 0,
};

const hiCnPlatformState = {
  kuwo: { failCount: 0, cooldownUntil: 0, getUrlFailCount: 0, getUrlCooldownUntil: 0 },
  wyy: { failCount: 0, cooldownUntil: 0, getUrlFailCount: 0, getUrlCooldownUntil: 0 },
};

function getHiCnPlatformState(platform) {
  const key = String(platform || '').toLowerCase();
  if (!hiCnPlatformState[key]) {
    hiCnPlatformState[key] = { failCount: 0, cooldownUntil: 0, getUrlFailCount: 0, getUrlCooldownUntil: 0 };
  }
  return hiCnPlatformState[key];
}

function isHiCnInCooldown(platform) {
  return Date.now() < getHiCnPlatformState(platform).cooldownUntil;
}

function isHiCnGetUrlInCooldown(platform) {
  return Date.now() < getHiCnPlatformState(platform).getUrlCooldownUntil;
}

function isHiCnUsable(platform) {
  return !isHiCnInCooldown(platform) && !isHiCnGetUrlInCooldown(platform);
}

function recordHiCnSuccess(platform) {
  const st = getHiCnPlatformState(platform);
  st.failCount = 0;
  st.cooldownUntil = 0;
}

function recordHiCnFailure(platform) {
  const st = getHiCnPlatformState(platform);
  st.failCount += 1;
  if (st.failCount >= 2) {
    const idx = Math.min(st.failCount - 2, HICN_PLATFORM_COOLDOWN_MS.length - 1);
    st.cooldownUntil = Date.now() + HICN_PLATFORM_COOLDOWN_MS[idx];
  }
}

function recordHiCnGetUrlSuccess(platform) {
  const st = getHiCnPlatformState(platform);
  st.getUrlFailCount = 0;
  st.getUrlCooldownUntil = 0;
}

function recordHiCnGetUrlFailure(platform) {
  const st = getHiCnPlatformState(platform);
  st.getUrlFailCount += 1;
  if (st.getUrlFailCount >= 2) {
    const idx = Math.min(st.getUrlFailCount - 2, HICN_PLATFORM_COOLDOWN_MS.length - 1);
    st.getUrlCooldownUntil = Date.now() + HICN_PLATFORM_COOLDOWN_MS[idx];
  }
}

async function paceMonochromeRequest() {
  const minSpacingMs = 350;
  const now = Date.now();
  const slot = Math.max(now, monochromePoolState.nextRequestSlot);
  monochromePoolState.nextRequestSlot = slot + minSpacingMs;
  const waitMs = slot - now;
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

export function isMonochromeEnabled() {
  const raw = String(process.env.ENABLE_MONOCHROME || '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

function isMonochromeInCooldown() {
  return Date.now() < monochromePoolState.cooldownUntil;
}

function recordMonochromeSuccess() {
  monochromePoolState.failCount = 0;
  monochromePoolState.cooldownUntil = 0;
}

function recordMonochromeFailure(_isRateLimit = false) {
  monochromePoolState.failCount += 1;
  const idx = Math.min(monochromePoolState.failCount - 1, MONOCHROME_COOLDOWN_MS.length - 1);
  monochromePoolState.cooldownUntil = Date.now() + MONOCHROME_COOLDOWN_MS[idx];
}

async function waitForMonochromeAvailability() {
  return !isMonochromeInCooldown();
}

async function paceGdStudioRequest() {
  const minSpacingMs = 1100;
  const now = Date.now();
  const slot = Math.max(now, gdstudioPoolState.nextRequestSlot);
  gdstudioPoolState.nextRequestSlot = slot + minSpacingMs;
  const waitMs = slot - now;
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

function isGdStudioInCooldown() {
  return Date.now() < gdstudioPoolState.cooldownUntil;
}

function recordGdStudioSuccess() {
  gdstudioPoolState.failCount = 0;
  gdstudioPoolState.cooldownUntil = 0;
}

function recordGdStudioFailure() {
  gdstudioPoolState.failCount += 1;
  const idx = Math.min(gdstudioPoolState.failCount - 1, GDSTUDIO_COOLDOWN_MS.length - 1);
  gdstudioPoolState.cooldownUntil = Date.now() + GDSTUDIO_COOLDOWN_MS[idx];
}

function isVkeysInCooldown() {
  return Date.now() < vkeysPoolState.cooldownUntil;
}

function recordVkeysSuccess() {
  vkeysPoolState.failCount = 0;
  vkeysPoolState.cooldownUntil = 0;
}

function recordVkeysFailure() {
  vkeysPoolState.failCount += 1;
  if (vkeysPoolState.failCount >= 2) {
    const idx = Math.min(vkeysPoolState.failCount - 2, VKEYS_COOLDOWN_MS.length - 1);
    vkeysPoolState.cooldownUntil = Date.now() + VKEYS_COOLDOWN_MS[idx];
  }
}

async function paceQijieyaRequest() {
  const minSpacingMs = 350;
  const now = Date.now();
  const slot = Math.max(now, qijieyaPoolState.nextRequestSlot);
  qijieyaPoolState.nextRequestSlot = slot + minSpacingMs;
  const waitMs = slot - now;
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

function isQijieyaInCooldown() {
  return Date.now() < qijieyaPoolState.cooldownUntil;
}

function recordQijieyaSuccess() {
  qijieyaPoolState.failCount = 0;
  qijieyaPoolState.cooldownUntil = 0;
}

function recordQijieyaFailure() {
  qijieyaPoolState.failCount += 1;
  const idx = Math.min(qijieyaPoolState.failCount - 1, QIJIEYA_COOLDOWN_MS.length - 1);
  qijieyaPoolState.cooldownUntil = Date.now() + QIJIEYA_COOLDOWN_MS[idx];
}

function isNeteaseCloudSearchInCooldown() {
  return Date.now() < neteaseCloudSearchPoolState.cooldownUntil;
}

function recordNeteaseCloudSearchSuccess() {
  neteaseCloudSearchPoolState.failCount = 0;
  neteaseCloudSearchPoolState.cooldownUntil = 0;
}

function recordNeteaseCloudSearchFailure() {
  neteaseCloudSearchPoolState.failCount += 1;
  if (neteaseCloudSearchPoolState.failCount >= 2) {
    const idx = Math.min(
      neteaseCloudSearchPoolState.failCount - 2,
      NETEASE_CLOUDSEARCH_COOLDOWN_MS.length - 1
    );
    neteaseCloudSearchPoolState.cooldownUntil = Date.now() + NETEASE_CLOUDSEARCH_COOLDOWN_MS[idx];
  }
}

function hasHealthyNeteaseDirectUrlProvider() {
  return !isQijieyaInCooldown() || !isGdStudioInCooldown();
}

const PROVIDER_HEALTH_MIN_INTERVAL_MS = 30_000;
const HEALTH_CHECK_CANARY_QUERY = 'Coldplay Yellow';
const HEALTH_CHECK_CANARY_NETEASE_ID = '17177324';
const HEALTH_CHECK_CANARY_DUR_SECS = 267;
const HEALTH_PROVIDER_TIE_ORDER = ['kuwo', 'netease_direct', 'wyy', 'monochrome'];

const providerHealthState = {
  primaryProvider: null,
  preferredNeteaseUrlProvider: 'qijieya',
  checkedAt: 0,
  providers: {},
};
let providerHealthInFlight = null;

function setHiCnCooldown(platform, type = 'search') {
  const st = getHiCnPlatformState(platform);
  const until = Date.now() + HICN_PLATFORM_COOLDOWN_MS[0];
  if (type === 'getUrl') {
    st.getUrlFailCount = Math.max(st.getUrlFailCount, 2);
    if (st.getUrlCooldownUntil < until) st.getUrlCooldownUntil = until;
  } else {
    st.failCount = Math.max(st.failCount, 2);
    if (st.cooldownUntil < until) st.cooldownUntil = until;
  }
}

function isHealthProviderIdUsable(id) {
  if (id === 'kuwo') return isHiCnUsable('kuwo');
  if (id === 'wyy') return isHiCnUsable('wyy');
  if (id === 'netease_direct') return hasHealthyNeteaseDirectUrlProvider();
  if (id === 'monochrome') return isMonochromeEnabled() && !isMonochromeInCooldown();
  return false;
}

function getActivePrimaryProvider() {
  const configured = providerHealthState.primaryProvider;
  if (configured && isHealthProviderIdUsable(configured)) {
    return configured;
  }
  if (!providerHealthState.checkedAt) return null;
  const candidates = HEALTH_PROVIDER_TIE_ORDER.filter(
    (id) => providerHealthState.providers?.[id]?.healthy && isHealthProviderIdUsable(id)
  );
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const msA = Number(providerHealthState.providers?.[a]?.ms);
    const msB = Number(providerHealthState.providers?.[b]?.ms);
    const diff = (Number.isFinite(msA) ? msA : Infinity) - (Number.isFinite(msB) ? msB : Infinity);
    if (diff !== 0) return diff;
    return HEALTH_PROVIDER_TIE_ORDER.indexOf(a) - HEALTH_PROVIDER_TIE_ORDER.indexOf(b);
  });
  return candidates[0];
}

export function getFlacProviderHealthSnapshot() {
  return {
    primaryProvider: getActivePrimaryProvider(),
    configuredPrimary: providerHealthState.primaryProvider,
    preferredNeteaseUrlProvider: providerHealthState.preferredNeteaseUrlProvider,
    checkedAt: providerHealthState.checkedAt,
    providers: { ...providerHealthState.providers },
  };
}

export function getProviderCircuitState() {
  return {
    monochrome: { ...monochromePoolState },
    kuwo: { ...getHiCnPlatformState('kuwo') },
    wyy: { ...getHiCnPlatformState('wyy') },
    gdstudio: { ...gdstudioPoolState },
    qijieya: { ...qijieyaPoolState },
    vkeys: { ...vkeysPoolState },
    neteaseSearch: { ...neteaseCloudSearchPoolState },
  };
}

export function resetProviderCircuitStateForTest() {
  monochromePoolState.failCount = 0;
  monochromePoolState.cooldownUntil = 0;
  monochromePoolState.nextRequestSlot = 0;
  gdstudioPoolState.failCount = 0;
  gdstudioPoolState.cooldownUntil = 0;
  gdstudioPoolState.nextRequestSlot = 0;
  qijieyaPoolState.failCount = 0;
  qijieyaPoolState.cooldownUntil = 0;
  qijieyaPoolState.nextRequestSlot = 0;
  vkeysPoolState.failCount = 0;
  vkeysPoolState.cooldownUntil = 0;
  neteaseCloudSearchPoolState.failCount = 0;
  neteaseCloudSearchPoolState.cooldownUntil = 0;
  for (const st of Object.values(hiCnPlatformState)) {
    st.failCount = 0;
    st.cooldownUntil = 0;
    st.getUrlFailCount = 0;
    st.getUrlCooldownUntil = 0;
  }
  unmatchedTrackCache.clear();
  resolvedTrackCache.clear();
  inFlightServerResolves.clear();
  monochromeReleaseCache.clear();
  monochromeReleaseInFlight.clear();
  providerHealthState.primaryProvider = null;
  providerHealthState.preferredNeteaseUrlProvider = 'qijieya';
  providerHealthState.checkedAt = 0;
  providerHealthState.providers = {};
  providerHealthInFlight = null;
}

function setBoundedMapEntry(map, key, val, maxEntries) {
  if (!key) return;
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  if (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function getUnmatchedCache(key) {
  if (!key) return null;
  const entry = unmatchedTrackCache.get(key);
  if (!entry) return null;
  const expiresAt = typeof entry === 'number' ? entry + UNMATCHED_TTL_MS : Number(entry.expiresAt) || 0;
  if (Date.now() > expiresAt) {
    unmatchedTrackCache.delete(key);
    return null;
  }
  return { degraded: typeof entry === 'object' ? Boolean(entry.degraded) : false };
}

function markUnmatchedCache(key, ttlMs = UNMATCHED_TTL_MS, degraded = false) {
  const cleanTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : UNMATCHED_TTL_MS;
  setBoundedMapEntry(
    unmatchedTrackCache,
    key,
    { expiresAt: Date.now() + cleanTtl, degraded: Boolean(degraded) },
    UNMATCHED_CACHE_MAX
  );
}

function getResolvedCache(key) {
  if (!key) return null;
  return resolvedTrackCache.get(key) || null;
}

let persistResolvedTimer = null;
function schedulePersistResolvedTracks() {
  if (persistResolvedTimer) return;
  persistResolvedTimer = setTimeout(() => {
    persistResolvedTimer = null;
    const obj = {};
    for (const [k, info] of resolvedTrackCache.entries()) {
      if (info?.hifi_id) obj[k] = info;
    }
    const tmp = `${RESOLVED_TRACKS_FILE}.${process.pid}.tmp`;
    fs.promises
      .writeFile(tmp, JSON.stringify(obj))
      .then(() => fs.promises.rename(tmp, RESOLVED_TRACKS_FILE))
      .catch(() => {});
  }, 500);
  persistResolvedTimer.unref?.();
}

function loadResolvedTracksFromDisk() {
  try {
    if (!fs.existsSync(RESOLVED_TRACKS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(RESOLVED_TRACKS_FILE, 'utf8'));
    for (const [k, info] of Object.entries(raw || {})) {
      if (info?.hifi_id && !resolvedTrackCache.has(k)) {
        setBoundedMapEntry(resolvedTrackCache, k, info, RESOLVED_CACHE_MAX);
      }
    }
  } catch {}
}

function setResolvedCache(key, info) {
  if (!key) return;
  unmatchedTrackCache.delete(key);
  setBoundedMapEntry(resolvedTrackCache, key, info, RESOLVED_CACHE_MAX);
  schedulePersistResolvedTracks();
}

function loadDirectUrlsFromDisk() {
  try {
    if (!fs.existsSync(DIRECT_URL_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(DIRECT_URL_FILE, 'utf8'));
    const now = Date.now();
    for (const [k, entry] of Object.entries(raw || {})) {
      if (entry?.url && entry?.ts && now - entry.ts < DIRECT_URL_TTL_MS && !directUrlCache.has(k)) {
        setBoundedMapEntry(directUrlCache, k, entry, DIRECT_URL_CACHE_MAX);
      }
    }
  } catch {}
}

let persistDirectTimer = null;
function schedulePersistDirectUrls() {
  if (persistDirectTimer) return;
  persistDirectTimer = setTimeout(() => {
    persistDirectTimer = null;
    const now = Date.now();
    const obj = {};
    for (const [k, entry] of directUrlCache.entries()) {
      if (entry?.url && now - entry.ts < DIRECT_URL_TTL_MS) obj[k] = entry;
    }
    const tmp = `${DIRECT_URL_FILE}.${process.pid}.tmp`;
    fs.promises
      .writeFile(tmp, JSON.stringify(obj))
      .then(() => fs.promises.rename(tmp, DIRECT_URL_FILE))
      .catch(() => {});
  }, 400);
  persistDirectTimer.unref?.();
}

function setDirectUrl(trackId, url) {
  setBoundedMapEntry(directUrlCache, trackId, { url, ts: Date.now() }, DIRECT_URL_CACHE_MAX);
  schedulePersistDirectUrls();
}

async function pruneHifiCache(protectedFilePath) {
  if (pruneInFlight) {
    try {
      await pruneInFlight;
    } catch {}
  }

  const job = (async () => {
    try {
      const entries = await fs.promises.readdir(HIFI_CACHE_DIR);
      const activePartPaths = new Set();
      for (const c of activeCoordinators.values()) {
        if (c?.partPath) activePartPaths.add(c.partPath);
      }
      const orphanCutoff = Date.now() - 10 * 60 * 1000;
      let totalBytes = 0;
      const files = [];
      for (const name of entries) {
        const fullPath = path.join(HIFI_CACHE_DIR, name);
        if (name.endsWith('.part')) {
          if (!activePartPaths.has(fullPath)) {
            try {
              const st = await fs.promises.stat(fullPath);
              if (st.mtimeMs < orphanCutoff) await fs.promises.unlink(fullPath);
            } catch {}
          }
          continue;
        }
        if (!name.endsWith('.flac')) continue;
        try {
          const st = await fs.promises.stat(fullPath);
          totalBytes += st.size;
          files.push({ fullPath, size: st.size, mtimeMs: st.mtimeMs });
        } catch {}
      }
      let effectiveMaxBytes = MAX_HIFI_CACHE_BYTES;
      if (typeof fs.promises.statfs === 'function') {
        try {
          const stats = await fs.promises.statfs(HIFI_CACHE_DIR);
          const blockSize = Number(stats.frsize || stats.bsize || 0);
          const availBlocks = Number(stats.bavail ?? stats.bfree ?? 0);
          if (blockSize > 0 && availBlocks >= 0) {
            const availBytes = availBlocks * blockSize;
            if (availBytes < MIN_FREE_DISK_BYTES) {
              const deficit = MIN_FREE_DISK_BYTES - availBytes;
              effectiveMaxBytes = Math.min(
                effectiveMaxBytes,
                Math.max(50 * 1024 * 1024, totalBytes - deficit)
              );
            }
          }
        } catch {}
      }
      if (totalBytes <= effectiveMaxBytes) return;
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const overflowOnly = isR2OverflowOnly();
      for (const f of files) {
        if (totalBytes <= effectiveMaxBytes) break;
        if (
          f.fullPath === protectedFilePath ||
          (activeFileReaders.get(f.fullPath) || 0) > 0 ||
          isFileProtectedByR2(f.fullPath)
        ) {
          continue;
        }
        if (overflowOnly) {
          const evictedTrackId = path.basename(f.fullPath, '.flac');
          if (evictedTrackId && !hasKnownR2Track(evictedTrackId)) {
            const alreadyInS3 = await checkR2ObjectExists(evictedTrackId).catch(() => false);
            if (!alreadyInS3) {
              await uploadFileToR2(evictedTrackId, f.fullPath, { forcePrune: false }).catch(() => false);
            }
          }
        }
        try {
          await fs.promises.unlink(f.fullPath);
          totalBytes -= f.size;
        } catch {}
      }
    } catch {}
  })();

  pruneInFlight = job;
  try {
    await job;
  } finally {
    if (pruneInFlight === job) {
      pruneInFlight = null;
    }
  }
}

loadDirectUrlsFromDisk();
loadResolvedTracksFromDisk();

export function getStorageCacheSummary() {
  return {
    diskMaxCacheMb: Math.round(MAX_HIFI_CACHE_BYTES / (1024 * 1024)),
    s3: getR2StorageStatus(),
  };
}

export function scheduleStartupCacheMaintenance() {
  const timer = setTimeout(() => {
    pruneHifiCache(null).catch(() => {});
    if (isR2Enabled()) {
      pruneR2BucketIfNeeded({ force: false }).catch(() => {});
    }
  }, 15_000);
  timer.unref?.();
  return timer;
}

const PUBLIC_OCTETS = [
  1, 8, 12, 14, 15, 23, 24, 27, 31, 36, 37, 39, 41, 42, 43, 45, 46, 47, 49, 50,
  52, 54, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 71, 72, 73, 74, 75, 76,
  80, 81, 82, 83, 84, 85, 86, 87, 88, 91, 93, 94, 95,
];

const EPHEMERAL_UAS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Edg/130.0.0.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7_1) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
];

let ephemeralCounter = 0;

function makeEphemeralHeaders() {
  ephemeralCounter++;
  const seed = (Date.now() * 2654435761 + ephemeralCounter * 12345) >>> 0;
  const a = PUBLIC_OCTETS[seed % PUBLIC_OCTETS.length];
  const b = (seed >>> 8) & 0xff;
  const c = (seed >>> 16) & 0xff;
  const d = ((seed >>> 24) % 253) + 1;
  const ip = `${a}.${b}.${c}.${d}`;
  return {
    'User-Agent': EPHEMERAL_UAS[ephemeralCounter % EPHEMERAL_UAS.length],
    'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
    Referer: 'https://flac.music.hi.cn/',
    Origin: 'https://flac.music.hi.cn',
    'X-Forwarded-For': ip,
    'X-Real-IP': ip,
    'Client-IP': ip,
    'True-Client-IP': ip,
  };
}

const VIDEO_KEYWORDS = [
  'official music video', 'official video', 'music video', 'official audio video',
  'lyric video', 'lyrics video', 'visualizer', 'official visualizer',
  'performance video', 'live performance', 'dance practice', 'full concert',
  '[mv]', '(mv)', '[m/v]', '(m/v)',
];

function formatDurationMs(ms = 0) {
  const total = Math.floor(ms / 1000);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function parseDurationToSecs(dur) {
  if (!dur) return 0;
  if (typeof dur === 'number') return dur > 1000 ? Math.round(dur / 1000) : Math.round(dur);
  const parts = String(dur).split(':').map((n) => parseInt(n, 10) || 0);
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return Number(dur) || 0;
}

export function isEligibleTrack(title = '', channel = '', itemType = '') {
  const lt = String(title).toLowerCase();
  const lc = String(channel || '').toLowerCase();
  const li = String(itemType || '').toLowerCase();
  if (li === 'video') return false;
  if (lc.includes('vevo')) return false;
  if (VIDEO_KEYWORDS.some((k) => lt.includes(k))) return false;
  if (/\b(mv|m\/v)\b/i.test(lt)) return false;
  return true;
}

export function isValidKuwoFlacUrl(rawUrl = '') {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const lower = rawUrl.toLowerCase();
  if (lower.includes('/lx/resource/') || lower.includes('2044590383')) return false;
  const pathPart = lower.split('?')[0];
  if (/\.(mp3|aac|m4a|ogg)$/.test(pathPart)) return false;
  return true;
}

export function hasFlacMagicPrefix(buf) {
  if (!buf || buf.length < 4) return false;
  if (buf[0] === 0x66 && buf[1] === 0x4c && buf[2] === 0x61 && buf[3] === 0x43) return true; // fLaC
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33 && buf.length >= 10) {
    // ID3 tag header: compute syncsafe length
    const tagSize =
      ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
    if (buf.length >= 14 + tagSize) {
      const p = 10 + tagSize;
      return buf[p] === 0x66 && buf[p + 1] === 0x4c && buf[p + 2] === 0x61 && buf[p + 3] === 0x43;
    }
    return true; // streamed prefix starts with ID3
  }
  return false;
}

function getCacheFilePath(trackId) {
  const safeId = String(trackId).replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(HIFI_CACHE_DIR, `${safeId}.flac`);
}

function isValidCachedFlacFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size < MIN_VALID_FLAC_BYTES) return false;
    const fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    fs.closeSync(fd);
    return hasFlacMagicPrefix(head);
  } catch {
    return false;
  }
}

export async function searchMonochrome(query, searchType = 'song') {
  const clean = (query || '').trim();
  if (!clean) return [];
  if (!isMonochromeEnabled() || isMonochromeInCooldown()) return [];
  const headers = { 'User-Agent': CHROME_130_UA, Accept: 'application/json' };

  try {
    if (searchType === 'album') {
      const res = await fetchWithTimeout(
        `${TRACKS_BASE_URL}/search/releases?q=${encodeURIComponent(clean)}&limit=25`,
        { headers },
        4500
      );
      if (!res.ok) {
        recordMonochromeFailure(res.status === 429);
        throw new Error(`Monochrome releases HTTP ${res.status}`);
      }
      const data = await res.json();
      recordMonochromeSuccess();
      return (data.releases || [])
        .map((r) => {
          const id = r.releaseId || r.id;
          if (!id) return null;
          const ch =
            r.artistNames?.filter(Boolean).join(', ') ||
            r.artists?.map((a) => a.name || a.displayName).filter(Boolean).join(', ') ||
            'Unknown Artist';
          return {
            id,
            title: r.title || 'Unknown Album',
            thumbnail: r.artwork || '',
            duration: '',
            channel: ch,
            is_playlist: true,
            track_count: r.trackCount ? String(r.trackCount) : null,
            first_video_id: null,
            item_type: 'album',
            stream_url: null,
            source: 'monochrome',
            album: null,
          };
        })
        .filter(Boolean);
    }

    const res = await fetchWithTimeout(
      `${TRACKS_BASE_URL}/search/tracks?q=${encodeURIComponent(clean)}&limit=25`,
      { headers },
      4500
    );
    if (!res.ok) {
      recordMonochromeFailure(res.status === 429);
      throw new Error(`Monochrome tracks HTTP ${res.status}`);
    }
    const data = await res.json();
    recordMonochromeSuccess();
    return (data.tracks || [])
      .map((t) => {
        const id = t.trackId || t.id;
        if (!id) return null;
        const ch =
          t.artistNames?.filter(Boolean).join(', ') ||
          t.artists?.map((a) => a.name || a.displayName).filter(Boolean).join(', ') ||
          'Unknown Artist';
        const streamTarget = id;
        return {
          id,
          title: t.title || 'Unknown Title',
          thumbnail: t.artwork || t.cover || '',
          duration: t.duration ? formatDurationMs(t.duration) : '',
          channel: ch,
          is_playlist: false,
          track_count: null,
          first_video_id: null,
          item_type: 'song',
          stream_url: `/hifi/stream?id=${encodeURIComponent(streamTarget)}`,
          hifi_id: streamTarget,
          source: 'monochrome',
          album: null,
        };
      })
      .filter(Boolean);
  } catch (err) {
    if (!String(err?.message || '').startsWith('Monochrome ')) {
      recordMonochromeFailure(false);
    }
    throw err;
  }
}

export async function getMonochromeAlbum(releaseId) {
  const clean = (releaseId || '').trim();
  if (!clean) throw new Error('Invalid release ID');
  const res = await fetchWithTimeout(
    `${TRACKS_BASE_URL}/releases/${encodeURIComponent(clean)}`,
    { headers: { 'User-Agent': CHROME_130_UA, Accept: 'application/json' } },
    12000
  );
  if (!res.ok) throw new Error(`Monochrome release HTTP ${res.status}`);
  const r = await res.json();
  const albumCh =
    r.artistNames?.filter(Boolean).join(', ') ||
    r.artists?.map((a) => a.name || a.displayName).filter(Boolean).join(', ') ||
    'Unknown Artist';

  return (r.tracks || [])
    .map((t) => {
      const id = t.trackId || t.id;
      if (!id) return null;
      const ch =
        t.artistNames?.filter(Boolean).join(', ') ||
        t.artists?.map((a) => a.name || a.displayName).filter(Boolean).join(', ') ||
        albumCh;
      const streamTarget = id;
      return {
        id,
        title: t.title || 'Unknown Title',
        thumbnail: t.artwork || t.cover || r.artwork || '',
        duration: t.duration ? formatDurationMs(t.duration) : '',
        channel: ch,
        is_playlist: false,
        item_type: 'song',
        stream_url: `/hifi/stream?id=${encodeURIComponent(streamTarget)}`,
        hifi_id: streamTarget,
        source: 'monochrome',
        album: r.title || null,
      };
    })
    .filter(Boolean);
}

async function fetchMonochromeReleaseTitle(releaseId) {
  const id = String(releaseId || '').trim();
  if (!id) return '';

  const cached = monochromeReleaseCache.get(id);
  if (cached && Date.now() - cached.ts < MONOCHROME_RELEASE_CACHE_TTL_MS) {
    return cached.title || '';
  }
  if (monochromeReleaseInFlight.has(id)) {
    return monochromeReleaseInFlight.get(id);
  }
  if (!isMonochromeEnabled() || isMonochromeInCooldown()) return '';

  const job = (async () => {
    try {
      await paceMonochromeRequest();
      const res = await fetchWithTimeout(
        `${TRACKS_BASE_URL}/releases/${encodeURIComponent(id)}`,
        { headers: { 'User-Agent': CHROME_130_UA, Accept: 'application/json' } },
        3500
      );
      if (!res.ok) {
        if (res.status === 429 || res.status >= 500) {
          recordMonochromeFailure(res.status === 429);
        }
        try { await res.body?.cancel?.(); } catch {}
        return '';
      }
      const r = await res.json();
      recordMonochromeSuccess();
      const title = String(r?.title || '').trim();
      setBoundedMapEntry(
        monochromeReleaseCache,
        id,
        { ts: Date.now(), title: title ? detachString(title) : '' },
        MONOCHROME_RELEASE_CACHE_MAX
      );
      return title;
    } catch {
      recordMonochromeFailure(false);
      return '';
    }
  })();

  monochromeReleaseInFlight.set(id, job);
  try {
    return await job;
  } finally {
    if (monochromeReleaseInFlight.get(id) === job) {
      monochromeReleaseInFlight.delete(id);
    }
  }
}

function hasPlayableBacking(trackId) {
  if (!trackId) return false;
  if (isR2Enabled() && hasKnownR2Track(trackId)) return true;
  const cachedPath = getCacheFilePath(trackId);
  if (fs.existsSync(cachedPath) && isValidCachedFlacFile(cachedPath)) return true;
  if (activeCoordinators.has(trackId)) return true;
  if (!trackId.startsWith('kuwo_') && !trackId.startsWith('wyy_')) return isMonochromeEnabled();
  let entry = directUrlCache.get(trackId);
  if (!entry || Date.now() - entry.ts >= DIRECT_URL_TTL_MS) {
    loadDirectUrlsFromDisk();
    entry = directUrlCache.get(trackId);
  }
  return Boolean(entry && Date.now() - entry.ts < DIRECT_URL_TTL_MS && isValidKuwoFlacUrl(entry.url));
}

async function searchHiCnPlatform(platform, query, size = 12, { bypassCooldown = false } = {}) {
  if (!bypassCooldown && isHiCnInCooldown(platform)) {
    return {
      ok: false,
      list: [],
      error: `${platform} search in cooldown`,
      skippedByBreaker: true,
    };
  }

  let lastErr = '';
  let deterministicCodeFail = false;
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (attempt > 1) {
      await new Promise((r) => setTimeout(r, 250));
    }
    try {
      const body = new URLSearchParams({
        platform,
        keyword: query,
        page: '1',
        size: String(size),
      });
      const res = await fetchWithTimeout(
        KUWO_SEARCH_URL,
        { method: 'POST', headers: makeEphemeralHeaders(), body },
        3500
      );
      if (!res.ok) {
        lastErr = `HTTP ${res.status} from ${platform} search`;
        if (res.status === 429 || res.status >= 500) continue;
        recordHiCnFailure(platform);
        return { ok: false, list: [], error: lastErr, skippedByBreaker: false };
      }
      const data = await res.json();
      if (data?.code !== 0) {
        lastErr = `${platform} search error code ${data?.code}: ${data?.msg || ''}`;
        if (data?.code === -1) {
          deterministicCodeFail = true;
          break;
        }
        continue;
      }
      recordHiCnSuccess(platform);
      return { ok: true, list: data?.data?.list || [], error: null, skippedByBreaker: false };
    } catch (err) {
      lastErr = err?.message || `Network error querying ${platform} search`;
    }
  }
  recordHiCnFailure(platform);
  if (deterministicCodeFail) {
    // Immediate 1-shot code=-1 already tripped or counted toward circuit breaker without 1.5s retry sleep
    return {
      ok: false,
      list: [],
      error: lastErr || `${platform} search failed`,
      skippedByBreaker: isHiCnInCooldown(platform),
    };
  }
  return {
    ok: false,
    list: [],
    error: lastErr || `${platform} search failed`,
    skippedByBreaker: false,
  };
}

/**
 * Hydrate unstripped track titles and official album track numbers from Kuwo's album catalog
 * because flac.music.hi.cn strips edition tags such as "(Instrumental)" or "(sped up)".
 */
async function fetchKuwoAlbumTrackMap(albumId) {
  const id = String(albumId || '').trim();
  if (!id || id === '0') return null;

  const cached = kuwoAlbumCache.get(id);
  if (cached && Date.now() - cached.ts < KUWO_ALBUM_CACHE_TTL_MS) {
    return cached.tracks;
  }
  if (kuwoAlbumInFlight.has(id)) {
    return kuwoAlbumInFlight.get(id);
  }

  const job = (async () => {
    const query = `stype=albuminfo&albumid=${encodeURIComponent(id)}&show_copyright_off=1&vipver=MUSIC_8.0.3.0_BCS75&mobi=1&ft=music&rformat=json`;
    const headers = { 'User-Agent': CHROME_130_UA, Accept: 'application/json, text/plain, */*' };
    const attempts = [
      { url: `https://search.kuwo.cn/r.s?${query}`, timeoutMs: 2000 },
      { url: `http://search.kuwo.cn/r.s?${query}`, timeoutMs: 1500 },
    ];

    for (const { url, timeoutMs } of attempts) {
      try {
        const res = await fetchWithTimeout(url, { headers }, timeoutMs);
        if (!res.ok) {
          try { await res.body?.cancel?.(); } catch {}
          continue;
        }
        const rawText = await res.text();
        if (!rawText) continue;
        const data = JSON.parse(rawText);
        const list = Array.isArray(data?.musiclist) ? data.musiclist : null;
        if (!list) return null;

        const trackMap = new Map();
        for (const m of list) {
          const mid = String(m?.id ?? '').trim();
          if (!mid) continue;
          const rawName = String(m?.name || m?.songname || '').trim();
          trackMap.set(detachString(mid), {
            name: detachString(decodeHtmlEntities(rawName)),
            track: parseInt(String(m?.track || '0'), 10) || 0,
            duration: Number(m?.duration) || 0,
          });
        }

        setBoundedMapEntry(kuwoAlbumCache, id, { ts: Date.now(), tracks: trackMap }, KUWO_ALBUM_CACHE_MAX);
        return trackMap;
      } catch {}
    }
    return null;
  })();

  kuwoAlbumInFlight.set(id, job);
  try {
    return await job;
  } finally {
    if (kuwoAlbumInFlight.get(id) === job) {
      kuwoAlbumInFlight.delete(id);
    }
  }
}

async function hydrateKuwoRawCandidates(rawList, qualified) {
  if (!Array.isArray(qualified) || qualified.length === 0) return false;

  const topSorted = [...qualified].sort((a, b) => b.score - a.score);
  const albumIds = [];
  for (const { cand } of topSorted) {
    const albId = String(cand.raw?.album_id || '').trim();
    if (!albId || albId === '0' || cand.raw?._kuwoAlbumHydrated) continue;
    if (!albumIds.includes(albId)) {
      albumIds.push(albId);
      if (albumIds.length >= 2) break;
    }
  }
  if (albumIds.length === 0) return false;

  const fetched = await Promise.all(albumIds.map((albId) => fetchKuwoAlbumTrackMap(albId)));
  const albumTrackMaps = new Map();
  for (let i = 0; i < albumIds.length; i++) {
    if (fetched[i]) albumTrackMaps.set(albumIds[i], fetched[i]);
  }

  let changed = false;
  for (const raw of rawList) {
    const albId = String(raw?.album_id || '').trim();
    if (!albId || !albumIds.includes(albId)) continue;
    raw._kuwoAlbumHydrated = true;
    const trackMap = albumTrackMaps.get(albId);
    if (!trackMap) continue;
    const info = trackMap.get(String(raw.id ?? '').trim());
    if (!info) continue;

    const nextEffective = resolveEffectiveCandidateTitle(raw.name || '', info.name, raw.album_name || '');
    if (info.track > 0 && raw._kuwoTrackNum !== info.track) {
      raw._kuwoTrackNum = info.track;
      changed = true;
    }
    if (info.name) {
      raw._kuwoOfficialName = info.name;
    }
    if (nextEffective && nextEffective !== (raw.effective_name || raw.name || '')) {
      raw.effective_name = nextEffective;
      changed = true;
    }
  }
  return changed;
}

async function getHiCnFlacUrl(platform, candidate, expectedDurSecs = 0, { bypassCooldown = false } = {}) {
  if (!bypassCooldown && isHiCnGetUrlInCooldown(platform)) {
    return {
      ok: false,
      url: null,
      transient: true,
      reason: `${platform} getUrl in cooldown`,
      skippedByBreaker: true,
    };
  }

  const flacInfo = (candidate.minfo || [])
    .filter((m) => String(m.format || '').toLowerCase() === 'flac')
    .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0))[0];
  if (!flacInfo) return { ok: false, url: null, transient: false, reason: 'No FLAC format in catalog' };

  let lastErr = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (attempt > 1) {
      await new Promise((r) => setTimeout(r, 350 + ((attempt * 47) % 120)));
    }
    try {
      const body = new URLSearchParams({
        platform,
        songid: String(candidate.id),
        format: String(flacInfo.format || 'flac').trim() || 'flac',
        bitrate: String(flacInfo.bitrate || 2000),
        time: String(candidate.time ?? ''),
        sign: String(candidate.sign || ''),
      });
      const res = await fetchWithTimeout(
        KUWO_GET_URL,
        { method: 'POST', headers: makeEphemeralHeaders(), body },
        4500
      );
      if (!res.ok) {
        lastErr = `HTTP ${res.status} from ${platform} getUrl`;
        if (res.status === 429 || res.status >= 500) continue;
        recordHiCnGetUrlFailure(platform);
        return { ok: false, url: null, transient: true, reason: lastErr };
      }

      const data = await res.json();
      if (data?.code === -3) {
        return { ok: false, url: null, transient: false, reason: `${platform} getUrl error -3` };
      }
      if (data?.code === -1) {
        lastErr = `${platform} getUrl code -1: ${data?.msg || ''}`;
        recordHiCnGetUrlFailure(platform);
        return {
          ok: false,
          url: null,
          transient: true,
          reason: lastErr,
          skippedByBreaker: isHiCnGetUrlInCooldown(platform),
        };
      }
      if (data?.code !== 0) {
        lastErr = `${platform} getUrl code ${data?.code}: ${data?.msg || ''}`;
        continue;
      }

      const d = data?.data;
      const url = String(d?.url || '').trim();
      if (!url) {
        lastErr = `Empty stream URL in ${platform} getUrl response`;
        continue;
      }

      const retFmt = String(d?.format || '').trim().toLowerCase();
      const retBr = Number(d?.bitrate) || 0;
      const retDur = Number(d?.duration) || 0;

      // Throttled/substituted clip check -> retry with fresh ephemeral identity
      const durMismatch =
        expectedDurSecs > 30 &&
        retDur > 0 &&
        (retDur < expectedDurSecs / 2 || Math.abs(expectedDurSecs - retDur) > 20);
      const isThrottled = durMismatch || (d?.bitrate !== undefined && retBr <= 1) || url.toLowerCase().includes('/lx/resource/');
      if (isThrottled) {
        lastErr = `${platform} returned throttled/substituted clip (fmt=${retFmt}, br=${retBr}, dur=${retDur}s)`;
        continue;
      }

      // Deterministic lossy downgrade check (do NOT treat as transient error)
      if ((retFmt && retFmt !== 'flac') || (retBr > 0 && retBr < 500) || !isValidKuwoFlacUrl(url)) {
        return {
          ok: false,
          url: null,
          transient: false,
          reason: `${platform} downgraded track to lossy/invalid audio (fmt=${retFmt}, br=${retBr})`,
        };
      }

      recordHiCnGetUrlSuccess(platform);
      return { ok: true, url, transient: false, reason: null };
    } catch (err) {
      lastErr = err?.message || `Network error querying ${platform} getUrl`;
    }
  }
  recordHiCnGetUrlFailure(platform);
  return { ok: false, url: null, transient: true, reason: lastErr || `${platform} getUrl failed` };
}

/**
 * Validate a GDStudio `types=url` response for lossless FLAC quality and reject VIP 30s previews.
 */
export function validateGdStudioFlacResponse(data, expectedDurSecs = 0) {
  const url = String(data?.url || '').trim();
  const br = Number(data?.br) || 0;
  const size = Number(data?.size) || 0;

  if (!url) {
    return { ok: false, url: null, br, size, reason: 'Empty stream URL in GDStudio response' };
  }
  if (!isValidKuwoFlacUrl(url)) {
    return { ok: false, url: null, br, size, reason: 'Invalid or lossy stream URL from GDStudio' };
  }
  if (br > 0 && br < 500) {
    return { ok: false, url: null, br, size, reason: `GDStudio returned lossy bitrate (${br} kbps)` };
  }
  if (size > 0 && size < MIN_VALID_FLAC_BYTES) {
    return { ok: false, url: null, br, size, reason: `GDStudio returned tiny file (${size} bytes)` };
  }
  if (expectedDurSecs > 45 && br > 0 && size > 0) {
    const estSecs = (size * 8) / (br * 1000);
    if (estSecs < expectedDurSecs * 0.65) {
      return {
        ok: false,
        url: null,
        br,
        size,
        reason: `GDStudio returned short preview clip (${Math.round(estSecs)}s vs ${expectedDurSecs}s)`,
      };
    }
  }
  return { ok: true, url, br, size, reason: null };
}

/**
 * Validate a Qijieya Meting redirect target URL for lossless FLAC playback.
 */
export function validateQijieyaFlacRedirect(locationUrl = '') {
  const url = String(locationUrl || '').trim();
  if (!url) {
    return { ok: false, url: null, reason: 'Empty redirect Location from Qijieya' };
  }
  if (!/^https?:\/\//i.test(url)) {
    return { ok: false, url: null, reason: 'Non-HTTP redirect Location from Qijieya' };
  }
  let hostname = '';
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return { ok: false, url: null, reason: 'Malformed redirect URL from Qijieya' };
  }
  if (hostname.includes('qijieya.cn')) {
    return { ok: false, url: null, reason: 'Self-redirect loop to qijieya.cn' };
  }
  if (!isValidKuwoFlacUrl(url)) {
    return { ok: false, url: null, reason: 'Lossy or blocked URL from Qijieya' };
  }
  const pathPart = url.toLowerCase().split('?')[0];
  if (!pathPart.endsWith('.flac')) {
    return { ok: false, url: null, reason: 'Qijieya returned non-FLAC file extension' };
  }
  return { ok: true, url, reason: null };
}

async function getQijieyaFlacUrl(songId, { bypassCooldown = false } = {}) {
  if (!bypassCooldown && isQijieyaInCooldown()) {
    return { ok: false, url: null, transient: true, reason: 'Qijieya in cooldown', skippedByBreaker: true };
  }
  try {
    await paceQijieyaRequest();
    const res = await fetchWithTimeout(
      `${QIJIEYA_METING_API_URL}?server=netease&type=url&id=${encodeURIComponent(songId)}&br=2000`,
      { headers: { 'User-Agent': CHROME_130_UA }, redirect: 'manual' },
      5500
    );
    const loc = String(res.headers.get('location') || '').trim();
    try { await res.body?.cancel?.(); } catch {}

    if (res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308) {
      recordQijieyaSuccess();
      const validated = validateQijieyaFlacRedirect(loc);
      if (!validated.ok) {
        return { ok: false, url: null, transient: false, reason: validated.reason, skippedByBreaker: false };
      }
      return { ok: true, url: validated.url, transient: false, reason: null, skippedByBreaker: false };
    }
    if (res.status === 200) {
      recordQijieyaSuccess();
      return {
        ok: false,
        url: null,
        transient: false,
        reason: 'Qijieya returned no redirect URL',
        skippedByBreaker: false,
      };
    }
    recordQijieyaFailure();
    return {
      ok: false,
      url: null,
      transient: true,
      reason: `Qijieya HTTP ${res.status}`,
      skippedByBreaker: isQijieyaInCooldown(),
    };
  } catch (err) {
    recordQijieyaFailure();
    return {
      ok: false,
      url: null,
      transient: true,
      reason: err?.message || 'Qijieya network error',
      skippedByBreaker: isQijieyaInCooldown(),
    };
  }
}

async function searchVkeysNetease(query, limit = 10, { bypassCooldown = false } = {}) {
  if (!bypassCooldown && isVkeysInCooldown()) {
    return { ok: false, list: [], skippedByBreaker: true };
  }
  try {
    const res = await fetchWithTimeout(
      `${VKEYS_NETEASE_SEARCH_URL}?word=${encodeURIComponent(query)}&num=${limit}`,
      { headers: { 'User-Agent': CHROME_130_UA, Accept: 'application/json' } },
      4000
    );
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch {}
      recordVkeysFailure();
      return { ok: false, list: [], skippedByBreaker: false };
    }
    const rawText = await res.text();
    let data = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      recordVkeysFailure();
      return { ok: false, list: [], skippedByBreaker: false };
    }
    if (data?.code === 200 && Array.isArray(data.data)) {
      recordVkeysSuccess();
      const list = data.data
        .map((item) => ({
          id: String(item?.id ?? '').trim(),
          name: String(item?.song || '').trim(),
          artist: String(item?.singer || '').trim(),
          album_name: String(item?.album || '').trim(),
        }))
        .filter((x) => x.id && x.name);
      return { ok: true, list, skippedByBreaker: false };
    }
    recordVkeysFailure();
    return { ok: false, list: [], skippedByBreaker: false };
  } catch {
    recordVkeysFailure();
    return { ok: false, list: [], skippedByBreaker: false };
  }
}

async function searchNeteaseCloudSearch(query, limit = 10, { bypassCooldown = false } = {}) {
  if (!bypassCooldown && isNeteaseCloudSearchInCooldown()) {
    return { ok: false, list: [], skippedByBreaker: true };
  }
  try {
    const res = await fetchWithTimeout(
      `${NETEASE_CLOUDSEARCH_URL}?s=${encodeURIComponent(query)}&type=1&limit=${limit}&offset=0`,
      {
        headers: {
          'User-Agent': CHROME_130_UA,
          Accept: 'application/json',
          Referer: 'https://music.163.com/',
        },
      },
      4000
    );
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch {}
      recordNeteaseCloudSearchFailure();
      return { ok: false, list: [], skippedByBreaker: false };
    }
    const rawText = await res.text();
    let data = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      recordNeteaseCloudSearchFailure();
      return { ok: false, list: [], skippedByBreaker: false };
    }
    if (!data?.result || (data.code !== undefined && data.code !== 200)) {
      recordNeteaseCloudSearchFailure();
      return { ok: false, list: [], skippedByBreaker: false };
    }
    recordNeteaseCloudSearchSuccess();
    const list = (Array.isArray(data.result.songs) ? data.result.songs : [])
      .map((s) => ({
        id: String(s?.id ?? '').trim(),
        name: String(s?.name || '').trim(),
        artist: (s?.ar || []).map((a) => String(a?.name || '').trim()).filter(Boolean).join(', '),
        album_name: String(s?.al?.name || '').trim(),
        duration: s?.dt ? Math.round(Number(s.dt) / 1000) : 0,
      }))
      .filter((x) => x.id && x.name);
    return { ok: true, list, skippedByBreaker: false };
  } catch {
    recordNeteaseCloudSearchFailure();
    return { ok: false, list: [], skippedByBreaker: false };
  }
}

async function searchGdStudioNetease(query, count = 10) {
  if (isGdStudioInCooldown()) {
    return { ok: false, list: [], skippedByBreaker: true };
  }
  try {
    await paceGdStudioRequest();
    const res = await fetchWithTimeout(
      `${GDSTUDIO_API_URL}?types=search&source=netease&name=${encodeURIComponent(query)}&count=${count}&pages=1`,
      { headers: { 'User-Agent': CHROME_130_UA, Accept: 'application/json' } },
      5000
    );
    if (res.status === 429 || res.status >= 500 || !res.ok) {
      try { await res.body?.cancel?.(); } catch {}
      recordGdStudioFailure();
      return { ok: false, list: [], skippedByBreaker: false };
    }
    const rawText = await res.text();
    let data = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      recordGdStudioFailure();
      return { ok: false, list: [], skippedByBreaker: false };
    }
    if (!Array.isArray(data)) {
      recordGdStudioFailure();
      return { ok: false, list: [], skippedByBreaker: false };
    }
    recordGdStudioSuccess();
    const list = data
      .map((x) => ({
        id: String(x?.url_id || x?.id || '').trim(),
        name: String(x?.name || '').trim(),
        artist: Array.isArray(x?.artist) ? x.artist.filter(Boolean).join(', ') : String(x?.artist || '').trim(),
        album_name: String(x?.album || '').trim(),
      }))
      .filter((x) => x.id && x.name);
    return { ok: true, list, skippedByBreaker: false };
  } catch {
    recordGdStudioFailure();
    return { ok: false, list: [], skippedByBreaker: false };
  }
}

async function fetchNeteaseSongDetails(ids = []) {
  const cleanIds = [];
  for (const id of ids) {
    const clean = String(id || '').trim();
    if (/^\d+$/.test(clean) && !cleanIds.includes(clean)) {
      cleanIds.push(clean);
      if (cleanIds.length >= 10) break;
    }
  }
  const detailMap = new Map();
  if (cleanIds.length === 0) return detailMap;

  try {
    const res = await fetchWithTimeout(
      `${NETEASE_SONG_DETAIL_URL}?ids=[${cleanIds.join(',')}]`,
      {
        headers: {
          'User-Agent': CHROME_130_UA,
          Accept: 'application/json',
          Referer: 'https://music.163.com/',
        },
      },
      3500
    );
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch {}
      return detailMap;
    }
    const data = await res.json();
    for (const s of data?.songs || []) {
      const sid = String(s?.id ?? '').trim();
      if (!sid) continue;
      detailMap.set(sid, {
        duration: s?.duration ? Math.round(Number(s.duration) / 1000) : 0,
        name: String(s?.name || '').trim(),
        artist: (s?.artists || []).map((a) => String(a?.name || '').trim()).filter(Boolean).join(', '),
        album: String(s?.album?.name || '').trim(),
      });
    }
  } catch {}
  return detailMap;
}

async function getGdStudioFlacUrl(songId, expectedDurSecs = 0, { bypassCooldown = false } = {}) {
  if (!bypassCooldown && isGdStudioInCooldown()) {
    return { ok: false, url: null, transient: true, reason: 'GDStudio in cooldown', skippedByBreaker: true };
  }
  try {
    await paceGdStudioRequest();
    const res = await fetchWithTimeout(
      `${GDSTUDIO_API_URL}?types=url&source=netease&id=${encodeURIComponent(songId)}&br=999`,
      { headers: { 'User-Agent': CHROME_130_UA, Accept: 'application/json' } },
      6000
    );
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch {}
      recordGdStudioFailure();
      return {
        ok: false,
        url: null,
        transient: true,
        reason: `GDStudio HTTP ${res.status}`,
        skippedByBreaker: isGdStudioInCooldown(),
      };
    }
    const rawText = await res.text();
    let data = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      recordGdStudioFailure();
      return {
        ok: false,
        url: null,
        transient: true,
        reason: 'GDStudio non-JSON response',
        skippedByBreaker: isGdStudioInCooldown(),
      };
    }
    recordGdStudioSuccess();
    const validated = validateGdStudioFlacResponse(data, expectedDurSecs);
    if (!validated.ok) {
      return { ok: false, url: null, transient: false, reason: validated.reason, skippedByBreaker: false };
    }
    return { ok: true, url: validated.url, transient: false, reason: null, skippedByBreaker: false };
  } catch (err) {
    recordGdStudioFailure();
    return {
      ok: false,
      url: null,
      transient: true,
      reason: err?.message || 'GDStudio network error',
      skippedByBreaker: isGdStudioInCooldown(),
    };
  }
}

/**
 * Lightweight Range byte-header probe for background queue resolution (mode: 'probe').
 * Verifies real fLaC magic bytes, non-MP3 content-type, and >= 250KB file size
 * WITHOUT downloading the full 30-50 MB FLAC file into Altare RAM/disk.
 */
async function probeUpstreamFlacStream(trackId, directUrl = null, { bypassCooldown = false } = {}) {
  const cachedPath = getCacheFilePath(trackId);
  if (fs.existsSync(cachedPath) && isValidCachedFlacFile(cachedPath)) {
    return { ok: true, isCached: true, transient: false };
  }
  if (activeCoordinators.has(trackId)) {
    return { ok: true, isCached: false, transient: false };
  }

  const isMonochrome = !directUrl && !trackId.startsWith('kuwo_') && !trackId.startsWith('wyy_');
  const url = directUrl || `${TRACKS_BASE_URL}/track/${encodeURIComponent(trackId)}`;
  if (directUrl && !isValidKuwoFlacUrl(directUrl)) {
    return { ok: false, isCached: false, transient: false };
  }

  if (isMonochrome) {
    if (!isMonochromeEnabled()) return { ok: false, isCached: false, transient: false };
    if (!bypassCooldown) {
      const avail = await waitForMonochromeAvailability();
      if (!avail) return { ok: false, isCached: false, transient: true };
    }
    await paceMonochromeRequest();
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7500);

  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': CHROME_130_UA,
        Accept: '*/*',
        Range: 'bytes=0-127',
      },
      signal: controller.signal,
    });

    if (res.status === 404 || res.status === 410) {
      try { await res.body?.cancel(); } catch {}
      return { ok: false, isCached: false, transient: false };
    }
    if (res.status === 429 || res.status >= 500 || (isMonochrome && (res.status === 401 || res.status === 403))) {
      try { await res.body?.cancel(); } catch {}
      if (isMonochrome) recordMonochromeFailure(res.status === 429);
      return { ok: false, isCached: false, transient: true };
    }
    if (res.status !== 200 && res.status !== 206) {
      try { await res.body?.cancel(); } catch {}
      return { ok: false, isCached: false, transient: true };
    }

    // Reject HTML/JSON error pages early; do NOT reject audio/mpeg header because NetEase/WYY CDNs
    // (music.126.net) serve real 48 MB fLaC files with Content-Type: audio/mpeg. Byte magic check verifies real FLAC.
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html') || ct.includes('application/json')) {
      try { await res.body?.cancel(); } catch {}
      return { ok: false, isCached: false, transient: false };
    }

    const contentRange = String(res.headers.get('content-range') || '');
    const rangeTotalMatch = /\/(\d+)$/.exec(contentRange);
    const totalBytes = rangeTotalMatch
      ? parseInt(rangeTotalMatch[1], 10)
      : res.status === 200
      ? parseInt(res.headers.get('content-length') || '0', 10)
      : 0;
    if (Number.isFinite(totalBytes) && totalBytes > 0 && totalBytes < MIN_VALID_FLAC_BYTES) {
      try { await res.body?.cancel(); } catch {}
      return { ok: false, isCached: false, transient: false };
    }

    if (!res.body) {
      return { ok: false, isCached: false, transient: true };
    }

    const reader = res.body.getReader();
    const chunks = [];
    let collected = 0;
    try {
      while (collected < 16) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        chunks.push(buf);
        collected += buf.length;
      }
    } finally {
      try { await reader.cancel(); } catch {}
      controller.abort();
    }

    if (collected < 4) {
      return { ok: false, isCached: false, transient: true };
    }
    const head = Buffer.concat(chunks, Math.min(collected, 64));
    if (!hasFlacMagicPrefix(head)) {
      return { ok: false, isCached: false, transient: false };
    }

    if (directUrl) setDirectUrl(trackId, directUrl);
    if (isMonochrome) recordMonochromeSuccess();
    return { ok: true, isCached: false, transient: false };
  } catch {
    if (isMonochrome) recordMonochromeFailure(false);
    return { ok: false, isCached: false, transient: true };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchMonochromeRaw(query, { bypassCooldown = false } = {}) {
  if (!isMonochromeEnabled()) {
    return { ok: false, data: null, error: 'Monochrome disabled', skippedByBreaker: true };
  }
  if (!bypassCooldown) {
    const avail = await waitForMonochromeAvailability();
    if (!avail) return { ok: false, data: null, error: 'Monochrome in cooldown', skippedByBreaker: true };
  }
  await paceMonochromeRequest();
  try {
    const res = await fetchWithTimeout(
      `${TRACKS_BASE_URL}/search?q=${encodeURIComponent(query)}&limit=12`,
      { headers: { 'User-Agent': CHROME_130_UA, Accept: 'application/json' } },
      4500
    );
    if (res.status === 429) {
      recordMonochromeFailure(true);
      return { ok: false, data: null, error: 'Monochrome HTTP 429', skippedByBreaker: false };
    }
    if (!res.ok) {
      recordMonochromeFailure(false);
      return { ok: false, data: null, error: `Monochrome HTTP ${res.status}`, skippedByBreaker: false };
    }
    const data = await res.json();
    recordMonochromeSuccess();
    return { ok: true, data, error: null, skippedByBreaker: false };
  } catch (err) {
    recordMonochromeFailure(false);
    return {
      ok: false,
      data: null,
      error: err?.message || 'Monochrome search error',
      skippedByBreaker: false,
    };
  }
}

async function probeHiCnHealth(platform) {
  const t0 = Date.now();
  const searchRes = await searchHiCnPlatform(platform, HEALTH_CHECK_CANARY_QUERY, 5, {
    bypassCooldown: true,
  });
  if (!searchRes.ok) {
    setHiCnCooldown(platform, 'search');
    return {
      healthy: false,
      ms: Date.now() - t0,
      reason: searchRes.error || `${platform} search failed`,
    };
  }
  const flacCand = (searchRes.list || []).find((item) =>
    (item?.minfo || []).some((m) => String(m?.format || '').toLowerCase() === 'flac')
  );
  if (!flacCand) {
    return {
      healthy: false,
      ms: Date.now() - t0,
      reason: `No FLAC candidate returned by ${platform}`,
    };
  }
  const urlRes = await getHiCnFlacUrl(platform, flacCand, HEALTH_CHECK_CANARY_DUR_SECS, {
    bypassCooldown: true,
  });
  if (!urlRes.ok) {
    setHiCnCooldown(platform, 'getUrl');
    return {
      healthy: false,
      ms: Date.now() - t0,
      reason: urlRes.reason || `${platform} getUrl failed`,
    };
  }
  recordHiCnSuccess(platform);
  recordHiCnGetUrlSuccess(platform);
  return { healthy: true, ms: Date.now() - t0, reason: null };
}

async function probeNeteaseDirectHealth() {
  const t0 = Date.now();
  const runSearchProbe = async () => {
    const s0 = Date.now();
    let res = await searchVkeysNetease(HEALTH_CHECK_CANARY_QUERY, 3, { bypassCooldown: true });
    if (!res.ok || res.list.length === 0) {
      const cs = await searchNeteaseCloudSearch(HEALTH_CHECK_CANARY_QUERY, 3, { bypassCooldown: true });
      if (cs.ok && cs.list.length > 0) res = cs;
      else if (!res.ok && cs.ok) res = cs;
    }
    return { ok: Boolean(res.ok && res.list.length > 0), ms: Date.now() - s0 };
  };
  const runQijieyaProbe = async () => {
    const p0 = Date.now();
    const res = await getQijieyaFlacUrl(HEALTH_CHECK_CANARY_NETEASE_ID, { bypassCooldown: true });
    return { res, ms: Date.now() - p0 };
  };
  const runGdStudioProbe = async () => {
    const p0 = Date.now();
    const res = await getGdStudioFlacUrl(
      HEALTH_CHECK_CANARY_NETEASE_ID,
      HEALTH_CHECK_CANARY_DUR_SECS,
      { bypassCooldown: true }
    );
    return { res, ms: Date.now() - p0 };
  };

  const [searchProbe, qjProbe, gdProbe] = await Promise.all([
    runSearchProbe(),
    runQijieyaProbe(),
    runGdStudioProbe(),
  ]);

  const qijieyaHealthy = Boolean(qjProbe.res?.ok);
  const gdstudioHealthy = Boolean(gdProbe.res?.ok);
  let urlProvider = null;
  if (qijieyaHealthy && gdstudioHealthy) {
    urlProvider = gdProbe.ms < qjProbe.ms ? 'gdstudio' : 'qijieya';
  } else if (qijieyaHealthy) {
    urlProvider = 'qijieya';
  } else if (gdstudioHealthy) {
    urlProvider = 'gdstudio';
  }

  const healthy = Boolean(searchProbe.ok && urlProvider);
  const effectiveMs = healthy
    ? searchProbe.ms + (urlProvider === 'gdstudio' ? gdProbe.ms : qjProbe.ms)
    : Date.now() - t0;

  return {
    healthy,
    ms: effectiveMs,
    urlProvider,
    searchOk: searchProbe.ok,
    qijieya: {
      healthy: qijieyaHealthy,
      ms: qjProbe.ms,
      reason: qjProbe.res?.reason || null,
    },
    gdstudio: {
      healthy: gdstudioHealthy,
      ms: gdProbe.ms,
      reason: gdProbe.res?.reason || null,
    },
    reason: healthy
      ? null
      : !searchProbe.ok
      ? 'NetEase search failed'
      : 'Qijieya and GDStudio URL probes failed',
  };
}

async function probeMonochromeHealth() {
  if (!isMonochromeEnabled()) {
    return { healthy: false, enabled: false, ms: 0, reason: 'Disabled' };
  }
  const t0 = Date.now();
  const searchRes = await fetchMonochromeRaw(HEALTH_CHECK_CANARY_QUERY, { bypassCooldown: true });
  const firstTrack = (searchRes.data?.tracks || [])[0];
  const trackId = String(firstTrack?.trackId || firstTrack?.id || '').trim();
  if (!searchRes.ok || !trackId) {
    return {
      healthy: false,
      enabled: true,
      ms: Date.now() - t0,
      reason: searchRes.error || 'Monochrome search returned no tracks',
    };
  }
  const probed = await probeUpstreamFlacStream(trackId, null, { bypassCooldown: true });
  return {
    healthy: Boolean(probed.ok),
    enabled: true,
    ms: Date.now() - t0,
    reason: probed.ok ? null : 'Monochrome stream probe failed',
  };
}

/**
 * Probe all FLAC providers in parallel, update cooldowns, and promote the fastest healthy provider to primary.
 */
export async function checkFlacProvidersHealth({ force = false } = {}) {
  if (providerHealthInFlight) {
    return providerHealthInFlight;
  }
  if (
    !force &&
    providerHealthState.checkedAt > 0 &&
    Date.now() - providerHealthState.checkedAt < PROVIDER_HEALTH_MIN_INTERVAL_MS
  ) {
    return {
      ok: true,
      cached: true,
      ...getFlacProviderHealthSnapshot(),
    };
  }

  const job = (async () => {
    const [kuwo, wyy, neDirect, monochrome] = await Promise.all([
      probeHiCnHealth('kuwo'),
      probeHiCnHealth('wyy'),
      probeNeteaseDirectHealth(),
      probeMonochromeHealth(),
    ]);

    const resultsById = {
      kuwo,
      wyy,
      netease_direct: neDirect,
      monochrome,
    };

    const healthyIds = HEALTH_PROVIDER_TIE_ORDER.filter((id) => resultsById[id]?.healthy);
    healthyIds.sort((a, b) => {
      const diff = (resultsById[a].ms ?? Infinity) - (resultsById[b].ms ?? Infinity);
      if (diff !== 0) return diff;
      return HEALTH_PROVIDER_TIE_ORDER.indexOf(a) - HEALTH_PROVIDER_TIE_ORDER.indexOf(b);
    });

    providerHealthState.primaryProvider = healthyIds[0] || null;
    providerHealthState.preferredNeteaseUrlProvider = neDirect.urlProvider || 'qijieya';
    providerHealthState.checkedAt = Date.now();
    providerHealthState.providers = resultsById;

    return {
      ok: true,
      cached: false,
      ...getFlacProviderHealthSnapshot(),
    };
  })();

  providerHealthInFlight = job;
  try {
    return await job;
  } finally {
    if (providerHealthInFlight === job) {
      providerHealthInFlight = null;
    }
  }
}

export function buildSearchQueries(cleanTitle, channelStr, targetAlbum, meta) {
  const queries = [];
  const pushUnique = (q) => {
    const trimmed = String(q || '').replace(/\s+/g, ' ').trim();
    if (trimmed && !queries.includes(trimmed)) queries.push(trimmed);
  };

  // 1. Prioritize album query first when album is known (finds official album master immediately)
  if (targetAlbum) {
    const albClean = String(targetAlbum).trim();
    if (albClean) {
      if (detectEditions(cleanTitle, null).size === 0) {
        const baseTitle = String(meta?.extractedTitle || meta?.cleanTitle || '')
          .replace(/\b(feat|featuring|ft)\.?\s+.*$/i, '')
          .replace(/\s+/g, ' ')
          .trim();
        if (baseTitle && baseTitle.toLowerCase() !== cleanTitle.toLowerCase()) {
          pushUnique(`${channelStr} ${baseTitle} ${albClean}`);
          const deCh = stripLatinDiacritics(channelStr);
          const deBase = stripLatinDiacritics(baseTitle);
          const deAl = stripLatinDiacritics(albClean);
          if (deCh !== channelStr || deBase !== baseTitle || deAl !== albClean) {
            pushUnique(`${deCh} ${deBase} ${deAl}`);
          }
        }
      }
      pushUnique(`${channelStr} ${cleanTitle} ${albClean}`);
      const deCh = stripLatinDiacritics(channelStr);
      const deTi = stripLatinDiacritics(cleanTitle);
      const deAl = stripLatinDiacritics(albClean);
      if (deCh !== channelStr || deTi !== cleanTitle || deAl !== albClean) {
        pushUnique(`${deCh} ${deTi} ${deAl}`);
      }
    }
  }

  // 2. Base artist + title (+ de-accented variant)
  const baseQuery = `${channelStr} ${cleanTitle}`.replace(/\s+/g, ' ').trim();
  const deBase = `${stripLatinDiacritics(channelStr)} ${stripLatinDiacritics(cleanTitle)}`
    .replace(/\s+/g, ' ')
    .trim();
  if (deBase && deBase !== baseQuery) pushUnique(deBase);
  pushUnique(baseQuery);

  // 3. Multilingual / script / alias / Romaji queries
  for (const q of meta.searchQueries || []) {
    pushUnique(q);
  }
  return queries;
}

export async function resolveHifiTrack({
  songId = null,
  title = '',
  channel = null,
  duration = null,
  itemType = null,
  isrc = null,
  album = null,
  mode = 'play',
  forceRefresh = false,
}) {
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) {
    return { matched: false, transient: false, reason: 'Empty title' };
  }

  const channelStr = String(channel || '').trim();
  const targetAlbum = album && String(album).trim() ? String(album).trim() : null;
  const resolveMode = mode === 'probe' ? 'probe' : 'play';

  if (!isEligibleTrack(cleanTitle, channelStr, itemType)) {
    return { matched: false, transient: false, reason: 'Track ineligible for Hi-Fi audio' };
  }
  if (songId && KNOWN_UPSTREAM_MISMATCHES.has(String(songId))) {
    return { matched: false, transient: false, reason: 'Known mismatch override' };
  }

  const idKey = songId ? String(songId).trim() : '';
  const textKey = `${channelStr.toLowerCase()}:::${cleanTitle.toLowerCase()}`;
  const dedupeKey = `${idKey || textKey}|${(targetAlbum || '').toLowerCase()}|${resolveMode}|${forceRefresh ? '1' : '0'}`;

  if (inFlightServerResolves.has(dedupeKey)) {
    return inFlightServerResolves.get(dedupeKey);
  }

  const job = (async () => {
    const targetDur = parseDurationToSecs(duration);
    const meta = parseMultilingualMetadata(cleanTitle, channelStr);
    const channelClean = channelStr.replace(/\s*-\s*Topic$/i, '').replace(/\bTopic\b/gi, '').trim();
    const targetArtist = channelClean || meta.extractedArtist || '';

    // 1. Check server-side positive & negative resolution caches
    let fallbackCached = null;
    if (!forceRefresh) {
      for (const cacheKey of [idKey, textKey].filter(Boolean)) {
        const unmatchedEntry = getUnmatchedCache(cacheKey);
        if (unmatchedEntry) {
          return {
            matched: false,
            transient: false,
            degraded: Boolean(unmatchedEntry.degraded),
            reason: 'Cached unmatched track',
          };
        }
        const cached = getResolvedCache(cacheKey);
        if (cached) {
          if (cached.title && cached.artist) {
            const cachedScore = scoreTrackCandidate({
              targetTitle: cleanTitle,
              targetArtist,
              targetDurSecs: targetDur,
              targetIsrc: isrc,
              targetAlbum,
              candId: cached.hifi_id,
              candTitle: cached.title,
              candArtist: cached.artist,
              candDurSecs: cached.duration || 0,
              candAlbum: cached.candAlbum || cached.album || null,
              parsedMeta: meta,
            });
            if (cachedScore < 140) {
              resolvedTrackCache.delete(cacheKey);
              schedulePersistResolvedTracks();
              continue;
            }
          }
          const isCachedOnDisk = isValidCachedFlacFile(getCacheFilePath(cached.hifi_id));
          const r2Ready =
            !isCachedOnDisk &&
            isR2Enabled() &&
            (hasKnownR2Track(cached.hifi_id) || (await checkR2ObjectExists(cached.hifi_id)));
          if (isCachedOnDisk || r2Ready || hasPlayableBacking(cached.hifi_id)) {
            const needsAlbumUpgrade = !cached.resolvedWithAlbum && Boolean(targetAlbum);
            if (!needsAlbumUpgrade) {
              if (resolveMode === 'play' && !isCachedOnDisk && !activeCoordinators.has(cached.hifi_id)) {
                if (r2Ready) {
                  startProgressiveDownload(cached.hifi_id, { fromR2: true });
                } else {
                  startProgressiveDownload(cached.hifi_id);
                }
              }
              return {
                matched: true,
                transient: false,
                hifi_id: cached.hifi_id,
                stream_url: `/hifi/stream?id=${encodeURIComponent(cached.hifi_id)}`,
                title: cached.title,
                artist: cached.artist,
                album: targetAlbum || null,
                duration: cached.duration,
                source: cached.source,
                match_score: cached.matchScore,
                is_cached: Boolean(isCachedOnDisk || r2Ready),
                resolved_with_album: cached.resolvedWithAlbum,
              };
            }
            if (!fallbackCached) fallbackCached = cached;
          }
        }
      }
    }

    const queries = buildSearchQueries(cleanTitle, channelClean, targetAlbum, meta);

    if (providerHealthInFlight) {
      await Promise.race([
        providerHealthInFlight.catch(() => null),
        new Promise((resolve) => setTimeout(resolve, 1200)),
      ]);
    }

    let anyProviderSucceeded = false;
    let hadTransientError = false;

    const tryVerifyCandidate = async (cand, directUrl, source, score) => {
      const isCachedOnDisk = isValidCachedFlacFile(getCacheFilePath(cand.id));
      if (isCachedOnDisk) {
        return {
          matched: true,
          transient: false,
          hifi_id: cand.id,
          stream_url: `/hifi/stream?id=${encodeURIComponent(cand.id)}`,
          title: cand.title,
          artist: cand.artist,
          album: targetAlbum || null,
          cand_album: cand.album || null,
          duration: cand.duration || targetDur,
          source,
          match_score: score,
          is_cached: true,
          resolved_with_album: Boolean(targetAlbum),
        };
      }

      if (isR2Enabled()) {
        const inR2 = hasKnownR2Track(cand.id) || (await checkR2ObjectExists(cand.id));
        if (inR2) {
          if (resolveMode === 'play' && !activeCoordinators.has(cand.id)) {
            startProgressiveDownload(cand.id, { fromR2: true });
          }
          return {
            matched: true,
            transient: false,
            hifi_id: cand.id,
            stream_url: `/hifi/stream?id=${encodeURIComponent(cand.id)}`,
            title: cand.title,
            artist: cand.artist,
            album: targetAlbum || null,
            cand_album: cand.album || null,
            duration: cand.duration || targetDur,
            source,
            match_score: score,
            is_cached: true,
            resolved_with_album: Boolean(targetAlbum),
          };
        }
      }

      if (resolveMode === 'probe') {
        const probed = await probeUpstreamFlacStream(cand.id, directUrl);
        if (!probed.ok) {
          if (probed.transient) hadTransientError = true;
          return null;
        }
        return {
          matched: true,
          transient: false,
          hifi_id: cand.id,
          stream_url: `/hifi/stream?id=${encodeURIComponent(cand.id)}`,
          title: cand.title,
          artist: cand.artist,
          album: targetAlbum || null,
          cand_album: cand.album || null,
          duration: cand.duration || targetDur,
          source,
          match_score: score,
          is_cached: probed.isCached,
          resolved_with_album: Boolean(targetAlbum),
        };
      }

      // mode === 'play': warm progressive download coordinator and verify real fLaC bytes
      if (source === 'monochrome' && isMonochromeInCooldown()) {
        hadTransientError = true;
        return null;
      }
      if (forceRefresh) {
        failureCooldownMap.delete(cand.id);
        rateLimitMap.delete(cand.id);
      }
      if (directUrl) setDirectUrl(cand.id, directUrl);
      const coord = startProgressiveDownload(cand.id);
      if (!coord && !isValidCachedFlacFile(getCacheFilePath(cand.id))) {
        hadTransientError = true;
        return null;
      }
      if (coord) {
        try {
          await waitForCoordinatorBytes(coord, 16, 6500);
        } catch (waitErr) {
          if (coord.activeReaders === 0 && coord.downloadedBytes === 0) {
            try { coord.abort?.(); } catch {}
            if (activeCoordinators.get(cand.id) === coord) {
              activeCoordinators.delete(cand.id);
            }
          }
          if (source === 'monochrome' && waitErr?.statusCode === 504) {
            recordMonochromeFailure(false);
          }
          hadTransientError = true;
          return null;
        }
      }
      return {
        matched: true,
        transient: false,
        hifi_id: cand.id,
        stream_url: `/hifi/stream?id=${encodeURIComponent(cand.id)}`,
        title: cand.title,
        artist: cand.artist,
        album: targetAlbum || null,
        cand_album: cand.album || null,
        duration: cand.duration || targetDur,
        source,
        match_score: score,
        is_cached: isCachedOnDisk,
        resolved_with_album: Boolean(targetAlbum),
      };
    };

    const cacheMatchResult = (result) => {
      const entry = {
        hifi_id: result.hifi_id,
        title: result.title,
        artist: result.artist,
        album: result.album,
        candAlbum: result.cand_album || null,
        duration: result.duration,
        source: result.source,
        matchScore: result.match_score,
        resolvedWithAlbum: Boolean(result.resolved_with_album),
        ts: Date.now(),
      };
      if (idKey) setResolvedCache(idKey, entry);
      setResolvedCache(textKey, entry);
      return result;
    };

    const collectHiCnRawBatch = (list, rawList, seenIds) => {
      for (const raw of list) {
        const hasFlac = (raw.minfo || []).some((m) => String(m.format || '').toLowerCase() === 'flac');
        if (!hasFlac) continue;
        const rawId = String(raw.id ?? '').trim();
        if (!rawId || seenIds.has(rawId)) continue;
        seenIds.add(rawId);
        if (raw._searchIndex === undefined) raw._searchIndex = rawList.length;
        rawList.push(raw);
      }
    };

    const targetEditions = detectEditions(cleanTitle, targetAlbum);

    const evaluateHiCnCandidates = (platform, rawList, referenceList) => {
      const albumTitleGroups = computeAlbumTitleMinIds(rawList, targetEditions, targetArtist, cleanTitle);
      const excludedOracle = buildExcludedEditionDurationMap(
        referenceList,
        cleanTitle,
        targetArtist,
        targetAlbum
      );
      const qualified = [];
      let bestScore = 0;

      for (const raw of rawList) {
        const rawId = String(raw.id ?? '').trim();
        const cand = {
          id: `${platform}_${rawId}`,
          rawId,
          raw,
          title: raw.effective_name || raw.name || '',
          artist: raw.artist || '',
          album: raw.album_name || '',
          albumId: String(raw.album_id || '').trim(),
          trackNum: Number(raw._kuwoTrackNum) || 0,
          searchIndex: Number.isInteger(raw._searchIndex) ? raw._searchIndex : Number.MAX_SAFE_INTEGER,
          duration: Number(raw.duration) || 0,
        };

        if (isExcludedDurationByCrossProviderOracle(cand.title, cand.album, cand.duration, excludedOracle)) {
          continue;
        }

        let sc = scoreTrackCandidate({
          targetTitle: cleanTitle,
          targetArtist,
          targetDurSecs: targetDur,
          targetIsrc: isrc,
          targetAlbum,
          candId: cand.id,
          candTitle: cand.title,
          candArtist: cand.artist,
          candDurSecs: cand.duration,
          candIsrc: null,
          candAlbum: cand.album || null,
          parsedMeta: meta,
        });
        if (sc === 0) continue;

        // Track-2 Minus-One / ambiguous multi-cut deluxe penalty
        sc = applyDuplicateTitleTrackPenalty(
          sc,
          cand.title,
          cand.album,
          rawId,
          albumTitleGroups,
          cand.duration,
          cand.trackNum,
          cand.searchIndex
        );
        if (sc >= 140) {
          if (sc > bestScore) bestScore = sc;
          qualified.push({ cand, score: sc });
        }
      }
      return { qualified, bestScore };
    };

    const durDistanceFromTarget = (cand) => {
      if (targetDur <= 0) return 0;
      return cand.duration > 0 ? Math.abs(cand.duration - targetDur) : Number.MAX_SAFE_INTEGER;
    };

    const compareSameAlbumTrackOrder = (a, b) => {
      if (a.albumId && a.albumId === b.albumId && a.trackNum > 0 && b.trackNum > 0) {
        return a.trackNum - b.trackNum;
      }
      return 0;
    };

    const sortQualified = (list) =>
      list.sort(
        (a, b) =>
          b.score - a.score ||
          durDistanceFromTarget(a.cand) - durDistanceFromTarget(b.cand) ||
          compareSameAlbumTrackOrder(a.cand, b.cand) ||
          a.cand.searchIndex - b.cand.searchIndex ||
          parseNumericTrackId(a.cand.rawId) - parseNumericTrackId(b.cand.rawId)
      );

    const prefetchedKuwoUrls = new Map();

    const tryQualifiedHiCnPlatform = async (platform, qualified) => {
      if (qualified.length === 0 || !isHiCnUsable(platform)) return null;
      sortQualified(qualified);

      for (const { cand, score } of qualified.slice(0, 4)) {
        if (isHiCnGetUrlInCooldown(platform)) break;
        let urlRes = platform === 'kuwo' ? prefetchedKuwoUrls.get(cand.rawId) : null;
        if (!urlRes) {
          urlRes = await getHiCnFlacUrl(platform, cand.raw, cand.duration || targetDur);
        }
        if (!urlRes.ok) {
          if (urlRes.transient) hadTransientError = true;
          if (isHiCnGetUrlInCooldown(platform)) break;
          continue;
        }
        const verified = await tryVerifyCandidate(cand, urlRes.url, platform, score);
        if (verified) return cacheMatchResult(verified);
      }
      return null;
    };

    const earlyExitThreshold = targetAlbum ? 200 : 170;
    const passQueries = queries.slice(0, 3);
    let kuwoDegraded = !isHiCnUsable('kuwo');
    let wyyDegraded = !isHiCnUsable('wyy');
    let qijieyaDegraded = isQijieyaInCooldown();
    let gdstudioDegraded = isGdStudioInCooldown();
    let monoDegraded = false;

    const runHiCnSection = async (preferredPlatform = 'kuwo') => {
      if (passQueries.length === 0) return null;
      const kuwoSeen = new Set();
      const wyySeen = new Set();
      const kuwoRawList = [];
      const wyyRawList = [];

      const evaluateKuwoWithHydration = async ({ prefetchTopUrl = false } = {}) => {
        let evalRes = evaluateHiCnCandidates('kuwo', kuwoRawList, wyyRawList);
        if (evalRes.qualified.length > 0) {
          const sortedBefore = sortQualified([...evalRes.qualified]);
          const topCand = sortedBefore[0]?.cand;
          let urlPrefetchPromise = null;
          if (
            prefetchTopUrl &&
            resolveMode === 'play' &&
            topCand &&
            !prefetchedKuwoUrls.has(topCand.rawId) &&
            isHiCnUsable('kuwo') &&
            String(topCand.raw?.album_id || '').trim() &&
            String(topCand.raw?.album_id || '').trim() !== '0' &&
            !topCand.raw?._kuwoAlbumHydrated
          ) {
            urlPrefetchPromise = getHiCnFlacUrl('kuwo', topCand.raw, topCand.duration || targetDur)
              .then((res) => {
                prefetchedKuwoUrls.set(topCand.rawId, res);
                return res;
              })
              .catch(() => null);
          }
          const [hydratedChanged] = await Promise.all([
            hydrateKuwoRawCandidates(kuwoRawList, evalRes.qualified),
            urlPrefetchPromise || Promise.resolve(null),
          ]);
          if (hydratedChanged) {
            evalRes = evaluateHiCnCandidates('kuwo', kuwoRawList, wyyRawList);
          }
        }
        return evalRes;
      };

      const kuwoPass1Promise = isHiCnUsable('kuwo')
        ? searchHiCnPlatform('kuwo', passQueries[0], 12)
        : Promise.resolve({ ok: false, list: [], skippedByBreaker: true });
      const wyyPass1Promise = isHiCnUsable('wyy')
        ? searchHiCnPlatform('wyy', passQueries[0], 12)
        : Promise.resolve({ ok: false, list: [], skippedByBreaker: true });

      const firstPlatform = preferredPlatform === 'wyy' ? 'wyy' : 'kuwo';
      const secondPlatform = firstPlatform === 'wyy' ? 'kuwo' : 'wyy';
      const rawMap = { kuwo: kuwoRawList, wyy: wyyRawList };
      const seenMap = { kuwo: kuwoSeen, wyy: wyySeen };
      const pass1PromiseMap = { kuwo: kuwoPass1Promise, wyy: wyyPass1Promise };

      const firstPass1 = await pass1PromiseMap[firstPlatform];
      if (firstPass1.ok) {
        anyProviderSucceeded = true;
        collectHiCnRawBatch(firstPass1.list, rawMap[firstPlatform], seenMap[firstPlatform]);
      } else if (!isHiCnUsable(firstPlatform)) {
        if (firstPlatform === 'kuwo') kuwoDegraded = true;
        else wyyDegraded = true;
      }

      const secondPass1Early = firstPass1.ok
        ? await Promise.race([
            pass1PromiseMap[secondPlatform],
            new Promise((resolve) => setTimeout(() => resolve(null), 600)),
          ])
        : await pass1PromiseMap[secondPlatform];

      if (secondPass1Early) {
        if (secondPass1Early.ok) {
          anyProviderSucceeded = true;
          collectHiCnRawBatch(secondPass1Early.list, rawMap[secondPlatform], seenMap[secondPlatform]);
        } else if (secondPlatform === 'kuwo') {
          if (!isHiCnUsable('kuwo')) kuwoDegraded = true;
        } else {
          wyyDegraded = true;
        }
      }

      const tryPlatformPass = async (platform, pass1Ok) => {
        if (!isHiCnUsable(platform)) return null;
        const evaluatePlatform = async (prefetchTopUrl) =>
          platform === 'kuwo'
            ? evaluateKuwoWithHydration({ prefetchTopUrl })
            : evaluateHiCnCandidates('wyy', wyyRawList, kuwoRawList);

        let evalRes = await evaluatePlatform(true);
        const allowExtra = platform === 'kuwo' || pass1Ok;
        if (
          allowExtra &&
          evalRes.bestScore < earlyExitThreshold &&
          passQueries.length > 1 &&
          isHiCnUsable(platform)
        ) {
          const extraResults = await Promise.all(
            passQueries.slice(1).map((q) => searchHiCnPlatform(platform, q, 12))
          );
          let added = false;
          for (const res of extraResults) {
            if (res.ok) {
              anyProviderSucceeded = true;
              collectHiCnRawBatch(res.list, rawMap[platform], seenMap[platform]);
              added = true;
            } else if (!isHiCnUsable(platform)) {
              if (platform === 'kuwo') kuwoDegraded = true;
              else wyyDegraded = true;
            }
          }
          if (added) {
            evalRes = await evaluatePlatform(true);
          }
        }

        const winner = await tryQualifiedHiCnPlatform(platform, evalRes.qualified);
        if (winner) return winner;
        if (!isHiCnUsable(platform)) {
          if (platform === 'kuwo') kuwoDegraded = true;
          else wyyDegraded = true;
        }
        return null;
      };

      const firstWinner = await tryPlatformPass(firstPlatform, firstPass1.ok);
      if (firstWinner) return firstWinner;

      const secondPass1 = secondPass1Early || (await pass1PromiseMap[secondPlatform]);
      if (!secondPass1Early) {
        if (secondPass1.ok) {
          anyProviderSucceeded = true;
          collectHiCnRawBatch(secondPass1.list, rawMap[secondPlatform], seenMap[secondPlatform]);
        } else if (secondPlatform === 'kuwo') {
          if (!isHiCnUsable('kuwo')) kuwoDegraded = true;
        } else {
          wyyDegraded = true;
        }
      }

      return tryPlatformPass(secondPlatform, secondPass1.ok);
    };

    const runNeteaseDirectSection = async () => {
      if (!hasHealthyNeteaseDirectUrlProvider()) return null;
      const neQueries = [];
      const pushNe = (q) => {
        const trimmed = String(q || '').replace(/\s+/g, ' ').trim();
        if (trimmed && !neQueries.includes(trimmed)) neQueries.push(trimmed);
      };
      pushNe(`${channelClean} ${cleanTitle}`);
      pushNe(`${stripLatinDiacritics(channelClean)} ${stripLatinDiacritics(cleanTitle)}`);
      if (queries.length > 0) pushNe(queries[0]);

      const neSeen = new Set();
      const neRawList = [];
      const neDetailCache = new Map();

      const evaluateNeteaseDirect = async () => {
        const missingDetailIds = [];
        for (const item of neRawList) {
          if (!(item.duration > 0) && !neDetailCache.has(item.id) && !item._neDetailFetched) {
            missingDetailIds.push(item.id);
          }
        }
        if (missingDetailIds.length > 0) {
          const details = await fetchNeteaseSongDetails(missingDetailIds);
          for (const item of neRawList) {
            if (missingDetailIds.includes(item.id)) item._neDetailFetched = true;
            const det = details.get(item.id);
            if (det) neDetailCache.set(item.id, det);
          }
        }

        const hydratedList = neRawList.map((item) => {
          const det = neDetailCache.get(item.id);
          const name = det?.name || item.name || '';
          const artist = det?.artist || item.artist || '';
          const album_name = det?.album || item.album_name || '';
          const duration = det?.duration || item.duration || 0;
          return {
            id: item.id,
            name,
            effective_name: name,
            artist,
            album_name,
            duration,
            _searchIndex: item._searchIndex,
          };
        });

        const neAlbumGroups = computeAlbumTitleMinIds(hydratedList, targetEditions, targetArtist, cleanTitle);
        const qualified = [];
        let bestScore = 0;

        for (const h of hydratedList) {
          const cand = {
            id: `wyy_${h.id}`,
            rawId: h.id,
            raw: h,
            title: h.name,
            artist: h.artist,
            album: h.album_name,
            albumId: '',
            trackNum: 0,
            searchIndex: h._searchIndex,
            duration: h.duration,
          };

          let sc = scoreTrackCandidate({
            targetTitle: cleanTitle,
            targetArtist,
            targetDurSecs: targetDur,
            targetIsrc: isrc,
            targetAlbum,
            candId: cand.id,
            candTitle: cand.title,
            candArtist: cand.artist,
            candDurSecs: cand.duration,
            candIsrc: null,
            candAlbum: cand.album || null,
            parsedMeta: meta,
          });
          if (sc === 0) continue;

          sc = applyDuplicateTitleTrackPenalty(
            sc,
            cand.title,
            cand.album,
            h.id,
            neAlbumGroups,
            cand.duration,
            0,
            cand.searchIndex
          );
          if (sc >= 140) {
            if (sc > bestScore) bestScore = sc;
            qualified.push({ cand, score: sc });
          }
        }
        return { qualified, bestScore };
      };

      const runNeteaseSearchQuery = async (q) => {
        let searchRes = await searchVkeysNetease(q, 10);
        if (!searchRes.ok || searchRes.list.length === 0) {
          const csRes = await searchNeteaseCloudSearch(q, 10);
          if (csRes.ok && csRes.list.length > 0) {
            searchRes = csRes;
          } else if (!searchRes.ok && csRes.ok) {
            searchRes = csRes;
          }
        }
        if (!searchRes.ok || searchRes.list.length === 0) {
          const gdSearchRes = await searchGdStudioNetease(q, 10);
          if (gdSearchRes.ok && gdSearchRes.list.length > 0) {
            searchRes = gdSearchRes;
          } else if (!searchRes.ok && gdSearchRes.ok) {
            searchRes = gdSearchRes;
          } else if (isGdStudioInCooldown()) {
            gdstudioDegraded = true;
          }
        }
        if (searchRes.ok) {
          anyProviderSucceeded = true;
          let added = false;
          for (const raw of searchRes.list) {
            if (!raw.id || neSeen.has(raw.id)) continue;
            neSeen.add(raw.id);
            neRawList.push({ ...raw, _searchIndex: neRawList.length });
            added = true;
          }
          return added;
        }
        return false;
      };

      let neEval = { qualified: [], bestScore: 0 };
      if (neQueries.length > 0) {
        if (await runNeteaseSearchQuery(neQueries[0])) {
          neEval = await evaluateNeteaseDirect();
        }
        if (neEval.bestScore < earlyExitThreshold && neQueries.length > 1 && hasHealthyNeteaseDirectUrlProvider()) {
          if (await runNeteaseSearchQuery(neQueries[1])) {
            neEval = await evaluateNeteaseDirect();
          }
        }
      }

      if (neEval.qualified.length > 0) {
        neEval.qualified.sort(
          (a, b) =>
            b.score - a.score ||
            durDistanceFromTarget(a.cand) - durDistanceFromTarget(b.cand) ||
            a.cand.searchIndex - b.cand.searchIndex ||
            parseNumericTrackId(a.cand.rawId) - parseNumericTrackId(b.cand.rawId)
        );
        for (const { cand, score } of neEval.qualified.slice(0, 2)) {
          const cachedOnDisk = isValidCachedFlacFile(getCacheFilePath(cand.id));
          const inR2 =
            !cachedOnDisk &&
            isR2Enabled() &&
            (hasKnownR2Track(cand.id) || (await checkR2ObjectExists(cand.id)));
          if (cachedOnDisk || inR2) {
            const verified = await tryVerifyCandidate(cand, null, 'wyy', score);
            if (verified) return cacheMatchResult(verified);
            continue;
          }
          if (!hasHealthyNeteaseDirectUrlProvider()) {
            qijieyaDegraded = isQijieyaInCooldown();
            gdstudioDegraded = isGdStudioInCooldown();
            break;
          }
          const tryQijieya = async () => {
            if (isQijieyaInCooldown()) return null;
            const qjRes = await getQijieyaFlacUrl(cand.rawId);
            if (qjRes.ok) {
              const verified = await tryVerifyCandidate(cand, qjRes.url, 'wyy', score);
              if (verified) return verified;
            } else if (qjRes.transient) {
              hadTransientError = true;
              if (isQijieyaInCooldown()) qijieyaDegraded = true;
            }
            return null;
          };
          const tryGdStudio = async () => {
            if (isGdStudioInCooldown()) return null;
            const gdRes = await getGdStudioFlacUrl(cand.rawId, cand.duration || targetDur);
            if (gdRes.ok) {
              const verified = await tryVerifyCandidate(cand, gdRes.url, 'wyy', score);
              if (verified) return verified;
            } else if (gdRes.transient) {
              hadTransientError = true;
              if (isGdStudioInCooldown()) gdstudioDegraded = true;
            }
            return null;
          };
          const preferGdStudio =
            providerHealthState.preferredNeteaseUrlProvider === 'gdstudio' && !isGdStudioInCooldown();
          const urlResolvers = preferGdStudio ? [tryGdStudio, tryQijieya] : [tryQijieya, tryGdStudio];
          for (const tryResolver of urlResolvers) {
            const verified = await tryResolver();
            if (verified) return cacheMatchResult(verified);
          }
          if (!hasHealthyNeteaseDirectUrlProvider()) {
            break;
          }
        }
      }
      return null;
    };

    const runMonochromeSection = async () => {
      if (!isMonochromeEnabled()) return null;
      const monoQueries = [];
      const pushMono = (q) => {
        const trimmed = String(q || '').replace(/\s+/g, ' ').trim();
        if (trimmed && !monoQueries.includes(trimmed)) monoQueries.push(trimmed);
      };
      pushMono(`${channelClean} ${cleanTitle}`);
      pushMono(`${stripLatinDiacritics(channelClean)} ${stripLatinDiacritics(cleanTitle)}`);
      for (const q of queries) pushMono(q);

      const monoSeen = new Set();
      const monoQualified = [];
      let monoBestScore = 0;

      for (const mq of monoQueries.slice(0, 3)) {
        const monoRes = await fetchMonochromeRaw(mq);
        if (!monoRes.ok || !monoRes.data) {
          monoDegraded = true;
          break;
        }
        anyProviderSucceeded = true;

        const tracks = monoRes.data.tracks || [];
        const releaseMap = new Map((monoRes.data.releases || []).map((r) => [r.releaseId || r.id, r.title]));
        for (const t of tracks) {
          // Match Tauri instances.rs: tracks.monochrome.st/track/:id expects trackId (not recordingId)
          const trackId = String(t.trackId || t.id || '').trim();
          const streamTarget = trackId;
          if (!streamTarget || monoSeen.has(streamTarget)) continue;

          const artistStr =
            t.artistNames?.filter(Boolean).join(', ') ||
            t.artists?.map((a) => a.name || a.displayName).filter(Boolean).join(', ') ||
            '';
          const cand = {
            id: streamTarget,
            rawId: trackId || streamTarget,
            title: t.title || '',
            artist: artistStr,
            album: t.album_title || releaseMap.get(t.releaseId) || '',
            releaseId: String(t.releaseId || '').trim(),
            duration: t.duration ? parseDurationToSecs(t.duration) : 0,
            isrc: t.isrc || null,
          };

          const sc = scoreTrackCandidate({
            targetTitle: cleanTitle,
            targetArtist,
            targetDurSecs: targetDur,
            targetIsrc: isrc,
            targetAlbum,
            candId: cand.rawId,
            candTitle: cand.title,
            candArtist: cand.artist,
            candDurSecs: cand.duration,
            candIsrc: cand.isrc,
            candAlbum: cand.album || null,
            parsedMeta: meta,
          });

          if (sc >= 140) {
            monoSeen.add(streamTarget);
            if (sc > monoBestScore) monoBestScore = sc;
            monoQualified.push({ cand, score: sc });
          }
        }
        if (monoBestScore >= 170) break;
      }

      if (monoQualified.length > 0) {
        monoQualified.sort(
          (a, b) =>
            b.score - a.score ||
            durDistanceFromTarget(a.cand) - durDistanceFromTarget(b.cand) ||
            parseNumericTrackId(a.cand.rawId) - parseNumericTrackId(b.cand.rawId)
        );
        let streamAttempts = 0;
        for (const entry of monoQualified.slice(0, 4)) {
          if (isMonochromeInCooldown() || streamAttempts >= 2) {
            if (isMonochromeInCooldown()) monoDegraded = true;
            break;
          }
          const { cand } = entry;
          let { score } = entry;
          if (!cand.album && cand.releaseId) {
            const hydratedAlbum = await fetchMonochromeReleaseTitle(cand.releaseId);
            if (hydratedAlbum) {
              cand.album = hydratedAlbum;
              score = scoreTrackCandidate({
                targetTitle: cleanTitle,
                targetArtist,
                targetDurSecs: targetDur,
                targetIsrc: isrc,
                targetAlbum,
                candId: cand.rawId,
                candTitle: cand.title,
                candArtist: cand.artist,
                candDurSecs: cand.duration,
                candIsrc: cand.isrc,
                candAlbum: hydratedAlbum,
                parsedMeta: meta,
              });
              if (score < 140) continue;
            }
          }
          if (isMonochromeInCooldown()) {
            monoDegraded = true;
            break;
          }
          streamAttempts += 1;
          const verified = await tryVerifyCandidate(cand, null, 'monochrome', score);
          if (verified) return cacheMatchResult(verified);
        }
      }
      return null;
    };

    const activePrimary = getActivePrimaryProvider();
    const providerRunners =
      activePrimary === 'netease_direct'
        ? [() => runNeteaseDirectSection(), () => runHiCnSection('kuwo'), () => runMonochromeSection()]
        : activePrimary === 'monochrome'
        ? [() => runMonochromeSection(), () => runHiCnSection('kuwo'), () => runNeteaseDirectSection()]
        : activePrimary === 'wyy'
        ? [() => runHiCnSection('wyy'), () => runNeteaseDirectSection(), () => runMonochromeSection()]
        : [() => runHiCnSection('kuwo'), () => runNeteaseDirectSection(), () => runMonochromeSection()];

    for (const runProvider of providerRunners) {
      const winner = await runProvider();
      if (winner) return winner;
    }

    // 4. Preserve prior valid cached match if an album-upgrade re-query found no better candidate
    if (fallbackCached && hasPlayableBacking(fallbackCached.hifi_id)) {
      const isCachedOnDisk = isValidCachedFlacFile(getCacheFilePath(fallbackCached.hifi_id));
      return {
        matched: true,
        transient: false,
        hifi_id: fallbackCached.hifi_id,
        stream_url: `/hifi/stream?id=${encodeURIComponent(fallbackCached.hifi_id)}`,
        title: fallbackCached.title,
        artist: fallbackCached.artist,
        album: targetAlbum || null,
        duration: fallbackCached.duration,
        source: fallbackCached.source,
        match_score: fallbackCached.matchScore,
        is_cached: isCachedOnDisk,
        resolved_with_album: true,
      };
    }

    // 5. Only cache deterministic no-match when at least one search succeeded and no transient errors happened
    if (anyProviderSucceeded && !hadTransientError) {
      const isDegraded = Boolean(
        kuwoDegraded ||
          wyyDegraded ||
          qijieyaDegraded ||
          gdstudioDegraded ||
          !isHiCnUsable('kuwo') ||
          !isHiCnUsable('wyy') ||
          isQijieyaInCooldown() ||
          isGdStudioInCooldown() ||
          (isMonochromeEnabled() && (monoDegraded || isMonochromeInCooldown()))
      );
      const missTtlMs = isDegraded ? UNMATCHED_DEGRADED_TTL_MS : UNMATCHED_TTL_MS;
      if (idKey) markUnmatchedCache(idKey, missTtlMs, isDegraded);
      markUnmatchedCache(textKey, missTtlMs, isDegraded);
      return {
        matched: false,
        transient: false,
        degraded: isDegraded,
        reason: isDegraded
          ? 'No Hi-Fi match on healthy providers (fallback providers degraded)'
          : 'No matching Hi-Fi FLAC track found',
      };
    }

    return {
      matched: false,
      transient: true,
      reason: `Transient Hi-Fi lookup failure (upstream_ok=${anyProviderSucceeded}, transient_error=${hadTransientError})`,
    };
  })();

  inFlightServerResolves.set(dedupeKey, job);
  try {
    return await job;
  } finally {
    inFlightServerResolves.delete(dedupeKey);
  }
}

function getUpstreamUrl(trackId) {
  let entry = directUrlCache.get(trackId);
  if (!entry || Date.now() - entry.ts >= DIRECT_URL_TTL_MS) {
    loadDirectUrlsFromDisk();
    entry = directUrlCache.get(trackId);
  }
  let upstreamUrl = entry && Date.now() - entry.ts < DIRECT_URL_TTL_MS ? entry.url : null;
  if (!upstreamUrl) {
    if (trackId.startsWith('kuwo_') || trackId.startsWith('wyy_')) {
      throw Object.assign(new Error('Expired CDN link for cached track; re-resolve required'), {
        statusCode: 503,
      });
    }
    upstreamUrl = `${TRACKS_BASE_URL}/track/${encodeURIComponent(trackId)}`;
  } else if (!isValidKuwoFlacUrl(upstreamUrl)) {
    directUrlCache.delete(trackId);
    throw Object.assign(new Error('Invalid non-FLAC upstream URL rejected'), { statusCode: 503 });
  }
  return upstreamUrl;
}

async function writeBufferAtOffset(handle, buf, position) {
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await handle.write(buf, offset, buf.length - offset, position + offset);
    if (!bytesWritten) break;
    offset += bytesWritten;
  }
}

async function readChunkWithTimeout(reader, timeoutMs) {
  let timer = null;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error('Upstream FLAC stream stalled'), { code: 'CHUNK_TIMEOUT', statusCode: 504 }));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function finalizePartFile(coord) {
  if (coord.filePath === coord.finalFilePath) return coord.finalFilePath;
  const finishReady = () => {
    coord.filePath = coord.finalFilePath;
    coord.pendingRename = false;
    if (activeCoordinators.get(coord.trackId) === coord) {
      activeCoordinators.delete(coord.trackId);
    }
    coord.isDone = true;
    coord.emitter.emit('update');
  };

  try {
    await fs.promises.rename(coord.partPath, coord.finalFilePath);
    finishReady();
    await pruneHifiCache(coord.finalFilePath);
    if (!coord.fromR2 && isR2Enabled() && !isR2OverflowOnly() && !hasKnownR2Track(coord.trackId)) {
      enqueueR2Upload(coord.trackId, coord.finalFilePath).catch(() => {});
    }
    return coord.finalFilePath;
  } catch (err) {
    if (err?.code === 'ENOENT' && fs.existsSync(coord.finalFilePath)) {
      finishReady();
      await pruneHifiCache(coord.finalFilePath);
      if (!coord.fromR2 && isR2Enabled() && !isR2OverflowOnly() && !hasKnownR2Track(coord.trackId)) {
        enqueueR2Upload(coord.trackId, coord.finalFilePath).catch(() => {});
      }
      return coord.finalFilePath;
    }
    if (err?.code === 'EPERM' || err?.code === 'EBUSY') {
      coord.pendingRename = true;
      coord.filePath = coord.partPath;
      return coord.partPath;
    }
    throw err;
  }
}

function startProgressiveDownload(trackId, { fromR2 = false } = {}) {
  const cachedPath = getCacheFilePath(trackId);
  if (fs.existsSync(cachedPath) && isValidCachedFlacFile(cachedPath)) {
    return null;
  }
  if (activeCoordinators.has(trackId)) {
    return activeCoordinators.get(trackId);
  }

  const isMonochrome = !fromR2 && !trackId.startsWith('kuwo_') && !trackId.startsWith('wyy_');
  if (isMonochrome && (!isMonochromeEnabled() || isMonochromeInCooldown())) {
    return null;
  }

  let upstreamUrl = null;
  if (fromR2) {
    if (!isR2Enabled()) return null;
  } else {
    try {
      upstreamUrl = getUpstreamUrl(trackId);
    } catch (err) {
      return null;
    }
  }

  const emitter = new EventEmitter();
  emitter.setMaxListeners(200);

  const partPath = `${cachedPath}.${process.pid}.${Date.now()}.part`;
  const coord = {
    trackId,
    fromR2: Boolean(fromR2),
    partPath,
    finalFilePath: cachedPath,
    downloadedBytes: 0,
    totalLen: 0,
    isDone: false,
    isFailed: false,
    statusCode: 503,
    errorMsg: null,
    filePath: null,
    activeReaders: 0,
    pendingRename: false,
    unlinkOnDetach: false,
    lastDataAt: Date.now(),
    abort: null,
    emitter,
    promise: null,
  };

  activeCoordinators.set(trackId, coord);

  coord.promise = (async () => {
    const controller = new AbortController();
    coord.abort = () => controller.abort();
    const overallTimer = setTimeout(() => controller.abort(), 120_000);
    let connectTimer = null;
    let writeHandle = null;

    try {
      const headBuf = Buffer.alloc(64);
      let headLen = 0;
      let magicChecked = false;
      let completedCleanly = false;

      for (let resumeAttempt = 0; resumeAttempt <= MAX_UPSTREAM_RANGE_RESUMES; resumeAttempt++) {
        if (controller.signal.aborted) {
          throw Object.assign(new Error('Upstream FLAC download timed out'), { statusCode: 504 });
        }
        if (resumeAttempt > 0) {
          coord.lastDataAt = Date.now();
          coord.emitter.emit('resume');
          await new Promise((r) => setTimeout(r, 300 * resumeAttempt));
        }

        const isRangeResume = coord.downloadedBytes > 0 && magicChecked;
        let res = null;
        let lastErr = null;
        const maxConnectAttempts = isRangeResume || isMonochrome ? 1 : 2;
        const connectTimeoutMs = isMonochrome && !isRangeResume ? 10_000 : 15_000;

        for (let attempt = 1; attempt <= maxConnectAttempts; attempt++) {
          connectTimer = setTimeout(() => controller.abort(), connectTimeoutMs);
          try {
            let fetchUrl = upstreamUrl;
            let reqHeaders = { 'User-Agent': CHROME_130_UA, Accept: '*/*' };
            if (coord.fromR2) {
              const signed = buildSignedR2GetRequest(trackId, {
                range: isRangeResume ? `bytes=${coord.downloadedBytes}-` : null,
              });
              fetchUrl = signed.url;
              reqHeaders = signed.headers;
            } else if (isRangeResume) {
              reqHeaders.Range = `bytes=${coord.downloadedBytes}-`;
            }
            res = await fetch(fetchUrl, {
              headers: reqHeaders,
              signal: controller.signal,
            });
            clearTimeout(connectTimer);
            connectTimer = null;
            if (res.ok) break;
            if (coord.fromR2 && !isRangeResume && res.status === 404) {
              break;
            }
            if ((res.status === 429 || res.status >= 500) && attempt < maxConnectAttempts) {
              try { await res.body?.cancel?.(); } catch {}
              await new Promise((r) => setTimeout(r, 450));
              continue;
            }
            break;
          } catch (err) {
            lastErr = err;
            clearTimeout(connectTimer);
            connectTimer = null;
            if (attempt < maxConnectAttempts && !controller.signal.aborted) {
              await new Promise((r) => setTimeout(r, 350));
              continue;
            }
          }
        }

        if (!res) {
          if (isRangeResume && resumeAttempt < MAX_UPSTREAM_RANGE_RESUMES && !controller.signal.aborted) {
            continue;
          }
          if (isMonochrome && !magicChecked) {
            recordMonochromeFailure(false);
          }
          if (!coord.fromR2) {
            setBoundedMapEntry(failureCooldownMap, trackId, Date.now() + 5_000, COOLDOWN_MAP_MAX);
          }
          throw Object.assign(lastErr || new Error('Upstream connection failed'), { statusCode: 503 });
        }

        if (!res.ok) {
          try { await res.body?.cancel?.(); } catch {}
          if (coord.fromR2 && !isRangeResume && res.status === 404) {
            markR2TrackMissing(trackId);
            throw Object.assign(new Error('Object not found in R2'), { statusCode: 404, r2Missing: true });
          }
          if (isRangeResume && res.status === 416 && coord.totalLen > 0 && coord.downloadedBytes >= coord.totalLen) {
            completedCleanly = true;
            break;
          }
          if (isRangeResume && (res.status === 429 || res.status >= 500) && resumeAttempt < MAX_UPSTREAM_RANGE_RESUMES) {
            continue;
          }
          if (isMonochrome && (res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500) && !magicChecked) {
            recordMonochromeFailure(res.status === 429);
          }
          const msg = `HTTP ${res.status}`;
          if (!coord.fromR2) {
            setBoundedMapEntry(
              failureCooldownMap,
              trackId,
              Date.now() + (res.status === 429 ? 120_000 : 5_000),
              COOLDOWN_MAP_MAX
            );
            if (res.status === 403 || res.status === 410) directUrlCache.delete(trackId);
          }
          throw Object.assign(new Error(msg), { statusCode: 503 });
        }

        // Reject HTML/JSON error pages early; do NOT reject audio/mpeg header because NetEase/WYY CDNs
        // serve real fLaC files with Content-Type: audio/mpeg. Byte magic check below verifies real fLaC bytes.
        const ct = String(res.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('text/html') || ct.includes('application/json')) {
          try { await res.body?.cancel?.(); } catch {}
          if (isMonochrome && !magicChecked) {
            recordMonochromeFailure(false);
          }
          directUrlCache.delete(trackId);
          throw Object.assign(new Error(`Invalid upstream content-type: ${ct}`), { statusCode: 503 });
        }

        if (isRangeResume) {
          const cr = String(res.headers.get('content-range') || '');
          const crm = /^bytes\s+(\d+)-(\d*)\/(\d+|\*)/i.exec(cr);
          if (res.status !== 206 || !crm || parseInt(crm[1], 10) !== coord.downloadedBytes) {
            try { await res.body?.cancel?.(); } catch {}
            throw Object.assign(
              new Error(`Incomplete FLAC download (${coord.downloadedBytes}/${coord.totalLen || '?'} bytes)`),
              { statusCode: 503 }
            );
          }
          if (crm[3] && crm[3] !== '*') {
            const totalFromCr = parseInt(crm[3], 10);
            if (Number.isFinite(totalFromCr) && totalFromCr > 0) {
              coord.totalLen = totalFromCr;
            }
          }
        } else {
          const contentLen = parseInt(res.headers.get('content-length') || '0', 10);
          if (Number.isFinite(contentLen) && contentLen > 0) {
            coord.totalLen = contentLen;
          }
        }

        if (!res.body) {
          const arrBuf = await res.arrayBuffer();
          const buf = Buffer.from(arrBuf);
          if (!isRangeResume) {
            if (buf.length < MIN_VALID_FLAC_BYTES || !hasFlacMagicPrefix(buf)) {
              directUrlCache.delete(trackId);
              setBoundedMapEntry(failureCooldownMap, trackId, Date.now() + 5_000, COOLDOWN_MAP_MAX);
              throw Object.assign(new Error(`Invalid FLAC payload (${buf.length} bytes)`), { statusCode: 503 });
            }
            buf.copy(headBuf, 0, 0, Math.min(64, buf.length));
            headLen = Math.min(64, buf.length);
            magicChecked = true;
            writeHandle = await fs.promises.open(partPath, 'w+');
            await writeBufferAtOffset(writeHandle, buf, 0);
            await writeHandle.close();
            writeHandle = null;
            coord.downloadedBytes = buf.length;
            if (!coord.totalLen) coord.totalLen = buf.length;
            coord.lastDataAt = Date.now();
            coord.emitter.emit('update');
          } else {
            if (writeHandle === null) writeHandle = await fs.promises.open(partPath, 'r+');
            if (buf.length > 0) {
              await writeBufferAtOffset(writeHandle, buf, coord.downloadedBytes);
              coord.downloadedBytes += buf.length;
              coord.lastDataAt = Date.now();
              coord.emitter.emit('update');
            }
            await writeHandle.close();
            writeHandle = null;
          }
        } else {
          const reader = res.body.getReader();
          let streamErr = null;
          try {
            if (isRangeResume && writeHandle === null) {
              writeHandle = await fs.promises.open(partPath, 'r+');
            }
            while (true) {
              const { done, value } = await readChunkWithTimeout(reader, CHUNK_IDLE_TIMEOUT_MS);
              if (done) break;
              if (!value || value.byteLength === 0) continue;
              const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);

              if (!magicChecked) {
                const take = Math.min(buf.length, headBuf.length - headLen);
                if (take > 0) {
                  buf.copy(headBuf, headLen, 0, take);
                  headLen += take;
                }
                if (headLen >= 16) {
                  magicChecked = true;
                  if (!hasFlacMagicPrefix(headBuf.subarray(0, headLen))) {
                    try { await reader.cancel(); } catch {}
                    if (isMonochrome) recordMonochromeFailure(false);
                    directUrlCache.delete(trackId);
                    setBoundedMapEntry(failureCooldownMap, trackId, Date.now() + 5_000, COOLDOWN_MAP_MAX);
                    throw Object.assign(new Error('Upstream returned invalid non-FLAC payload'), { statusCode: 503 });
                  }
                  if (isMonochrome) recordMonochromeSuccess();
                  writeHandle = await fs.promises.open(partPath, 'w+');
                  const remainder = buf.subarray(take);
                  if (headLen > 0) await writeBufferAtOffset(writeHandle, headBuf.subarray(0, headLen), 0);
                  if (remainder.length > 0) await writeBufferAtOffset(writeHandle, remainder, headLen);
                  coord.downloadedBytes = headLen + remainder.length;
                  coord.lastDataAt = Date.now();
                  coord.emitter.emit('update');
                }
                continue;
              }

              await writeBufferAtOffset(writeHandle, buf, coord.downloadedBytes);
              coord.downloadedBytes += buf.length;
              coord.lastDataAt = Date.now();
              coord.emitter.emit('update');
            }
          } catch (err) {
            streamErr = err;
            try { await reader.cancel(); } catch {}
          } finally {
            if (writeHandle !== null) {
              try { await writeHandle.close(); } catch {}
              writeHandle = null;
            }
          }

          if (streamErr) {
            if (magicChecked && coord.downloadedBytes > 0 && resumeAttempt < MAX_UPSTREAM_RANGE_RESUMES && !controller.signal.aborted) {
              continue;
            }
            if (isMonochrome && !magicChecked) {
              recordMonochromeFailure(false);
            }
            throw streamErr;
          }
        }

        if (!coord.totalLen || coord.downloadedBytes >= coord.totalLen) {
          completedCleanly = true;
          break;
        }
        if (!(magicChecked && coord.downloadedBytes > 0 && resumeAttempt < MAX_UPSTREAM_RANGE_RESUMES && !controller.signal.aborted)) {
          throw Object.assign(
            new Error(`Incomplete FLAC download (${coord.downloadedBytes}/${coord.totalLen} bytes)`),
            { statusCode: 503 }
          );
        }
      }

      if (writeHandle !== null) {
        await writeHandle.close();
        writeHandle = null;
      }

      if (
        !completedCleanly ||
        !magicChecked ||
        coord.downloadedBytes < MIN_VALID_FLAC_BYTES ||
        !hasFlacMagicPrefix(headBuf.subarray(0, headLen)) ||
        (coord.totalLen > 0 && coord.downloadedBytes < coord.totalLen)
      ) {
        if (coord.totalLen > 0 && coord.downloadedBytes < coord.totalLen) {
          throw Object.assign(
            new Error(`Incomplete FLAC download (${coord.downloadedBytes}/${coord.totalLen} bytes)`),
            { statusCode: 503 }
          );
        }
        directUrlCache.delete(trackId);
        setBoundedMapEntry(failureCooldownMap, trackId, Date.now() + 5_000, COOLDOWN_MAP_MAX);
        throw Object.assign(new Error(`Invalid FLAC payload (${coord.downloadedBytes} bytes)`), {
          statusCode: 503,
        });
      }

      const readyPath = await finalizePartFile(coord);
      if (!coord.isDone) {
        coord.isDone = true;
        coord.emitter.emit('update');
      }
      return readyPath;
    } catch (err) {
      if (writeHandle !== null) {
        try { await writeHandle.close(); } catch {}
        writeHandle = null;
      }
      if (coord.activeReaders === 0) {
        try { if (fs.existsSync(partPath)) await fs.promises.unlink(partPath); } catch {}
      } else {
        coord.unlinkOnDetach = true;
      }
      coord.isFailed = true;
      coord.statusCode = err.statusCode || 503;
      coord.errorMsg = err.message || 'Hi-Fi stream download failed';
      coord.r2Missing = Boolean(err.r2Missing);
      coord.emitter.emit('update');
      if (activeCoordinators.get(trackId) === coord) {
        activeCoordinators.delete(trackId);
      }
      throw err;
    } finally {
      clearTimeout(overallTimer);
      if (connectTimer) clearTimeout(connectTimer);
      if (writeHandle !== null) {
        try { await writeHandle.close(); } catch {}
        writeHandle = null;
      }
    }
  })();

  coord.promise.catch(() => {});
  return coord;
}

function waitForCoordinatorBytes(coord, minBytes, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    if (coord.isFailed) {
      reject(
        Object.assign(new Error(coord.errorMsg || 'Upstream failed'), {
          statusCode: coord.statusCode || 503,
          r2Missing: Boolean(coord.r2Missing),
        })
      );
      return;
    }
    if (coord.downloadedBytes >= minBytes || coord.isDone) {
      resolve();
      return;
    }

    let idleTimer = null;
    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        cleanup();
        reject(Object.assign(new Error('Timed out waiting for FLAC header bytes'), { statusCode: 504 }));
      }, timeoutMs);
    };

    const onUpdate = () => {
      if (coord.isFailed) {
        cleanup();
        reject(
          Object.assign(new Error(coord.errorMsg || 'Upstream failed'), {
            statusCode: coord.statusCode || 503,
            r2Missing: Boolean(coord.r2Missing),
          })
        );
      } else if (coord.downloadedBytes >= minBytes || coord.isDone) {
        cleanup();
        resolve();
      } else {
        resetIdle();
      }
    };

    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer);
      coord.emitter.off('update', onUpdate);
    };

    resetIdle();
    coord.emitter.on('update', onUpdate);
  });
}

async function openCoordReadHandle(coord) {
  const candidates = [];
  if (coord.filePath) candidates.push(coord.filePath);
  if (coord.partPath && coord.partPath !== coord.filePath) candidates.push(coord.partPath);
  if (coord.finalFilePath && !candidates.includes(coord.finalFilePath)) candidates.push(coord.finalFilePath);
  let lastErr;
  for (const p of candidates) {
    try {
      return await fs.promises.open(p, 'r');
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Missing cached FLAC descriptor');
}

function streamCoordinatorToResponse(req, res, coord) {
  const total = coord.totalLen;
  const rangeHeader = req.headers.range;
  let start = 0;
  let end = total > 0 ? total - 1 : Number.MAX_SAFE_INTEGER;
  let isPartial = false;

  if (rangeHeader && total > 0) {
    const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
    if (match) {
      start = parseInt(match[1], 10);
      end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
      if (start >= total || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      isPartial = true;
    }
  }

  res.setHeader('Content-Type', 'audio/flac');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (total > 0) {
    res.setHeader('Accept-Ranges', 'bytes');
  } else {
    res.setHeader('Accept-Ranges', 'none');
  }

  if (isPartial && total > 0) {
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    res.setHeader('Content-Length', end - start + 1);
  } else {
    res.status(200);
    if (total > 0) res.setHeader('Content-Length', total);
  }

  let cursor = start;
  let closed = false;
  let waitingListener = null;
  let resumeListener = null;
  let waitTimer = null;
  let readHandle = null;
  let readerCounted = false;
  let pumping = false;
  let repump = false;
  let openInFlight = false;
  let readInFlight = false;
  let closeInFlight = false;

  const clearWaitState = () => {
    if (waitTimer) {
      clearTimeout(waitTimer);
      waitTimer = null;
    }
    if (waitingListener) {
      coord.emitter.off('update', waitingListener);
      waitingListener = null;
    }
    if (resumeListener) {
      coord.emitter.off('resume', resumeListener);
      resumeListener = null;
    }
  };

  const scheduleWaitForUpdate = () => {
    if (closed || waitingListener) return;
    const armTimer = () => {
      if (waitTimer) clearTimeout(waitTimer);
      waitTimer = setTimeout(() => {
        clearWaitState();
        detach();
        if (!stream.destroyed) stream.destroy(Object.assign(new Error('Upstream FLAC coordinator stalled'), { statusCode: 504 }));
        if (!res.destroyed) res.destroy();
      }, COORDINATOR_STALL_EVICT_MS);
    };
    waitingListener = () => {
      clearWaitState();
      pump();
    };
    resumeListener = () => {
      if (!closed) armTimer();
    };
    coord.emitter.once('update', waitingListener);
    coord.emitter.on('resume', resumeListener);
    armTimer();
  };

  const finalizeReader = () => {
    if (readerCounted) {
      readerCounted = false;
      coord.activeReaders = Math.max(0, coord.activeReaders - 1);
      if (coord.activeReaders === 0) {
        if (coord.pendingRename && coord.isDone) {
          finalizePartFile(coord).catch(() => {});
        } else if (coord.unlinkOnDetach && coord.partPath) {
          fs.promises.unlink(coord.partPath).catch(() => {});
        }
      }
    }
  };

  const closeReadHandleIfIdle = () => {
    if (!closed || openInFlight || readInFlight || closeInFlight) return;
    const handleToClose = readHandle;
    readHandle = null;
    if (handleToClose) {
      closeInFlight = true;
      handleToClose
        .close()
        .catch(() => {})
        .finally(() => {
          closeInFlight = false;
          finalizeReader();
        });
    } else {
      finalizeReader();
    }
  };

  const detach = () => {
    if (closed) {
      closeReadHandleIfIdle();
      return;
    }
    closed = true;
    clearWaitState();
    closeReadHandleIfIdle();
  };

  const stream = new Readable({
    read() {
      pump();
    },
    destroy(err, cb) {
      detach();
      cb(err);
    },
  });

  stream.on('error', () => {
    detach();
    if (!res.destroyed) res.destroy();
  });

  res.on('error', () => {
    detach();
    if (!stream.destroyed) stream.destroy();
  });

  const pump = async () => {
    if (closed) return;
    if (pumping) {
      repump = true;
      return;
    }
    pumping = true;
    try {
      do {
        repump = false;
        if (closed) return;
        if (coord.isFailed) {
          detach();
          if (!stream.destroyed) stream.destroy();
          if (!res.destroyed) res.destroy();
          return;
        }
        if (cursor > end) {
          detach();
          stream.push(null);
          return;
        }
        if (coord.downloadedBytes > cursor) {
          const len = Math.min(65536, coord.downloadedBytes - cursor, end - cursor + 1);
          if (len <= 0) {
            detach();
            stream.push(null);
            return;
          }
          try {
            if (readHandle === null) {
              openInFlight = true;
              let opened;
              try {
                opened = await openCoordReadHandle(coord);
              } finally {
                openInFlight = false;
              }
              if (closed) {
                await opened.close().catch(() => {});
                closeReadHandleIfIdle();
                return;
              }
              readHandle = opened;
              if (!readerCounted) {
                readerCounted = true;
                coord.activeReaders += 1;
              }
            }
            const buf = Buffer.allocUnsafe(len);
            readInFlight = true;
            let bytesRead = 0;
            try {
              const readRes = await readHandle.read(buf, 0, len, cursor);
              bytesRead = readRes.bytesRead;
            } finally {
              readInFlight = false;
              if (closed) {
                closeReadHandleIfIdle();
              }
            }
            if (closed) return;
            if (bytesRead > 0) {
              cursor += bytesRead;
              const slice = bytesRead === len ? buf : buf.subarray(0, bytesRead);
              const canPushMore = stream.push(slice);
              if (cursor > end) {
                detach();
                stream.push(null);
                return;
              }
              if (canPushMore && coord.downloadedBytes > cursor) {
                repump = true;
                continue;
              }
              if (coord.isDone && cursor >= coord.downloadedBytes) {
                detach();
                stream.push(null);
                return;
              }
              if (canPushMore && !coord.isDone && !waitingListener) {
                scheduleWaitForUpdate();
              }
              return;
            }
          } catch {
            detach();
            if (!stream.destroyed) stream.destroy();
            if (!res.destroyed) res.destroy();
            return;
          }
        }
        if (coord.isDone) {
          detach();
          stream.push(null);
          return;
        }
        if (!waitingListener) {
          scheduleWaitForUpdate();
        }
      } while (repump && !closed);
    } finally {
      pumping = false;
    }
  };

  res.on('close', () => {
    detach();
    if (!res.writableFinished && !stream.destroyed) {
      stream.destroy();
    }
  });

  stream.pipe(res);
}

function pipeRangeStream(filePath, streamOpts, res) {
  activeFileReaders.set(filePath, (activeFileReaders.get(filePath) || 0) + 1);
  let released = false;
  const releaseReader = () => {
    if (released) return;
    released = true;
    const prev = activeFileReaders.get(filePath) || 0;
    if (prev <= 1) activeFileReaders.delete(filePath);
    else activeFileReaders.set(filePath, prev - 1);
  };

  const rs = streamOpts ? fs.createReadStream(filePath, streamOpts) : fs.createReadStream(filePath);
  let cleaned = false;
  const cleanup = () => {
    releaseReader();
    if (cleaned) return;
    cleaned = true;
    if (!rs.destroyed) rs.destroy();
    res.off?.('close', cleanup);
    res.off?.('error', cleanup);
  };
  res.on('close', cleanup);
  res.on('error', cleanup);
  rs.on('end', () => {
    releaseReader();
    res.off?.('close', cleanup);
    res.off?.('error', cleanup);
  });
  rs.on('close', releaseReader);
  rs.on('error', () => {
    cleanup();
    if (!res.headersSent) {
      try {
        res.status(500).json({ error: 'File stream error' });
      } catch {}
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
  rs.pipe(res);
}

export function serveFileWithRange(req, res, filePath, contentType = 'audio/flac', extraHeaders = {}) {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const rangeHeader = req.headers.range;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', contentType);
  if (contentType === 'audio/flac') {
    res.setHeader('Cache-Control', 'no-store');
  }
  res.setHeader('Access-Control-Allow-Origin', '*');
  for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);

  if (rangeHeader) {
    const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
    if (match) {
      const start = parseInt(match[1], 10);
      const end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
      if (start >= total || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', end - start + 1);
      pipeRangeStream(filePath, { start, end }, res);
      return;
    }
  }

  res.status(200);
  res.setHeader('Content-Length', total);
  pipeRangeStream(filePath, null, res);
}

export async function ensureCachedFlac(trackId, skipCooldown = false) {
  if (!trackId || KNOWN_UPSTREAM_MISMATCHES.has(String(trackId))) {
    throw Object.assign(new Error('Blacklisted track mismatch'), { statusCode: 404 });
  }

  const keyStr = String(trackId);
  const filePath = getCacheFilePath(keyStr);
  if (fs.existsSync(filePath)) {
    if (isValidCachedFlacFile(filePath)) {
      touchCachedFileMtime(filePath);
      return filePath;
    }
    try { fs.unlinkSync(filePath); } catch {}
  }

  if (isR2Enabled()) {
    const existsInR2 = hasKnownR2Track(keyStr) || (await checkR2ObjectExists(keyStr));
    if (existsInR2) {
      const r2Coord = startProgressiveDownload(keyStr, { fromR2: true });
      if (r2Coord) {
        try {
          return await r2Coord.promise;
        } catch (err) {
          if (!err?.r2Missing) throw err;
        }
      } else if (fs.existsSync(filePath) && isValidCachedFlacFile(filePath)) {
        touchCachedFileMtime(filePath);
        return filePath;
      }
    }
  }

  if (!skipCooldown) {
    const until = failureCooldownMap.get(keyStr) || 0;
    if (Date.now() < until) {
      throw Object.assign(new Error('Upstream track in cooldown'), { statusCode: 503 });
    }
    const lastReq = rateLimitMap.get(keyStr) || 0;
    if (Date.now() - lastReq < 2500 && !activeCoordinators.has(keyStr)) {
      throw Object.assign(new Error('Track rate-limited'), { statusCode: 429 });
    }
    setBoundedMapEntry(rateLimitMap, keyStr, Date.now(), RATE_LIMIT_MAP_MAX);
  }

  const coord = startProgressiveDownload(keyStr);
  if (!coord) {
    if (fs.existsSync(filePath) && isValidCachedFlacFile(filePath)) {
      touchCachedFileMtime(filePath);
      return filePath;
    }
    throw Object.assign(new Error('Expired CDN link for cached track; re-resolve required'), {
      statusCode: 503,
    });
  }
  return coord.promise;
}

export async function handleHifiStream(req, res) {
  const trackId = String(req.query.id || req.params.trackId || '').replace(/\.flac$/i, '').trim();
  if (!trackId) return res.status(400).json({ error: 'Missing track id' });

  if (KNOWN_UPSTREAM_MISMATCHES.has(trackId)) {
    return res.status(404).json({ error: 'Blacklisted track mismatch' });
  }

  lastStreamStartAt = Date.now();

  try {
    const filePath = getCacheFilePath(trackId);
    if (fs.existsSync(filePath)) {
      if (isValidCachedFlacFile(filePath)) {
        touchCachedFileMtime(filePath);
        if (isR2Enabled() && !isR2OverflowOnly() && !hasKnownR2Track(trackId)) {
          checkR2ObjectExists(trackId)
            .then((exists) => {
              if (!exists) return enqueueR2Upload(trackId, filePath);
            })
            .catch(() => {});
        }
        serveFileWithRange(req, res, filePath, 'audio/flac');
        return;
      }
      try { await fs.promises.unlink(filePath); } catch {}
    }

    let coord = activeCoordinators.get(trackId);
    if (coord && (coord.isFailed || (!coord.isDone && Date.now() - (coord.lastDataAt || 0) > COORDINATOR_STALL_EVICT_MS))) {
      try { coord.abort?.(); } catch {}
      if (activeCoordinators.get(trackId) === coord) {
        activeCoordinators.delete(trackId);
      }
      coord = null;
    }

    if (!coord && isR2Enabled()) {
      const existsInR2 = hasKnownR2Track(trackId) || (await checkR2ObjectExists(trackId));
      if (fs.existsSync(filePath) && isValidCachedFlacFile(filePath)) {
        touchCachedFileMtime(filePath);
        serveFileWithRange(req, res, filePath, 'audio/flac');
        return;
      }
      coord = activeCoordinators.get(trackId) || null;
      if (!coord && existsInR2) {
        coord = startProgressiveDownload(trackId, { fromR2: true });
      }
    }

    if (coord) {
      try {
        await waitForCoordinatorBytes(coord, 4096, 15_000);
      } catch (waitErr) {
        if (!waitErr?.r2Missing) throw waitErr;
        coord = null;
      }
    }

    if (!coord) {
      if (fs.existsSync(filePath) && isValidCachedFlacFile(filePath)) {
        touchCachedFileMtime(filePath);
        serveFileWithRange(req, res, filePath, 'audio/flac');
        return;
      }
      coord = activeCoordinators.get(trackId) || null;
    }

    if (!coord) {
      const skipCooldown = Boolean(req.query.retry);
      if (!skipCooldown) {
        const until = failureCooldownMap.get(trackId) || 0;
        if (Date.now() < until) {
          return res.status(503).json({ error: 'Upstream track in cooldown' });
        }
        const lastReq = rateLimitMap.get(trackId) || 0;
        if (Date.now() - lastReq < 800) {
          return res.status(429).json({ error: 'Track rate-limited' });
        }
        setBoundedMapEntry(rateLimitMap, trackId, Date.now(), RATE_LIMIT_MAP_MAX);
      }
      getUpstreamUrl(trackId);
      coord = startProgressiveDownload(trackId);
      if (!coord) {
        if (fs.existsSync(filePath) && isValidCachedFlacFile(filePath)) {
          touchCachedFileMtime(filePath);
          serveFileWithRange(req, res, filePath, 'audio/flac');
          return;
        }
        return res.status(503).json({ error: 'Upstream provider temporarily unavailable' });
      }
      await waitForCoordinatorBytes(coord, 4096, 15_000);
    }

    // Wait only for the 16KB FLAC header before opening the audio stream
    if (coord.filePath && fs.existsSync(coord.filePath)) {
      serveFileWithRange(req, res, coord.filePath, 'audio/flac');
      return;
    }

    const rangeMatch = /bytes=(\d+)-/.exec(req.headers.range || '');
    const requestedStart = rangeMatch ? parseInt(rangeMatch[1], 10) : 0;
    if (coord.totalLen === 0 && requestedStart > 0 && !coord.isDone) {
      const donePath = await coord.promise;
      serveFileWithRange(req, res, donePath, 'audio/flac');
      return;
    }

    streamCoordinatorToResponse(req, res, coord);
  } catch (err) {
    if (!res.headersSent) {
      res.status(err.statusCode || 503).json({ error: err.message || 'Hi-Fi stream unavailable' });
    }
  }
}
