import crypto from 'node:crypto';
import fs from 'node:fs';
import { Readable } from 'node:stream';

const R2_KNOWN_HIT_TTL_MS = 30 * 60 * 1000;
const R2_KNOWN_MISS_TTL_MS = 10 * 60 * 1000;
const R2_KNOWN_MAX = 5000;
const R2_PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const USAGE_CACHE_TTL_MS = 2 * 60 * 1000;

const r2KnownCache = new Map();
const r2InFlightChecks = new Map();
const r2InFlightUploads = new Map();
const r2UploadQueue = [];
const r2UploadQueuedIds = new Set();
const r2ProtectedFilePaths = new Set();
let r2UploadDrainRunning = false;
let r2DeferCheck = null;

const lastPruneAtByBackend = { s3: 0, r2: 0 };
const inFlightPruneByBackend = { s3: null, r2: null };
const uploadedBytesSincePruneByBackend = { s3: 0, r2: 0 };
const backendUsageCache = {
  s3: { totalBytes: null, ts: 0 },
  r2: { totalBytes: null, ts: 0 },
};

export function setR2BackgroundDeferCheck(fn) {
  r2DeferCheck = typeof fn === 'function' ? fn : null;
}

export function isFileProtectedByR2(filePath) {
  return Boolean(filePath && r2ProtectedFilePaths.has(filePath));
}

function unrefDelay(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

async function waitWhileR2Deferred(maxWaitMs = 15000, stepMs = 1000) {
  if (typeof r2DeferCheck !== 'function') return;
  const start = Date.now();
  while (r2DeferCheck() && Date.now() - start < maxWaitMs) {
    await unrefDelay(stepMs);
  }
}

function parseOverflowSetting(rawVal, defaultVal) {
  if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') {
    return defaultVal;
  }
  const s = String(rawVal).trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'overflow') return true;
  if (s === '0' || s === 'false' || s === 'mirror') return false;
  return defaultVal;
}

export function getStorageBackendsConfig() {
  const s3Endpoint = String(process.env.S3_ENDPOINT || '').replace(/\/+$/, '');
  const s3Bucket = String(process.env.S3_BUCKET || '').trim();
  const s3Region =
    String(process.env.S3_REGION || process.env.AWS_REGION || 'auto').trim() || 'auto';
  const s3AccessKeyId = String(
    process.env.S3_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID || ''
  ).trim();
  const s3SecretAccessKey = String(
    process.env.S3_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || ''
  ).trim();
  const s3PublicUrl = String(process.env.S3_PUBLIC_URL || '').replace(/\/+$/, '');
  const s3MaxBytes =
    Math.max(50, parseInt(process.env.S3_MAX_CACHE_MB || '9500', 10) || 9500) * 1024 * 1024;
  const s3Enabled = Boolean(s3Endpoint && s3Bucket && s3AccessKeyId && s3SecretAccessKey);
  const s3OverflowOnly = parseOverflowSetting(
    process.env.S3_OVERFLOW_ONLY ?? process.env.S3_CACHE_MODE,
    true
  );

  const r2EndpointRaw =
    process.env.R2_ENDPOINT ||
    (process.env.R2_ACCOUNT_ID
      ? `https://${process.env.R2_ACCOUNT_ID.trim()}.r2.cloudflarestorage.com`
      : '');
  const r2Endpoint = String(r2EndpointRaw || '').replace(/\/+$/, '');
  const r2Bucket = String(process.env.R2_BUCKET || '').trim();
  const r2Region = String(process.env.R2_REGION || 'auto').trim() || 'auto';
  const r2AccessKeyId = String(process.env.R2_ACCESS_KEY_ID || '').trim();
  const r2SecretAccessKey = String(process.env.R2_SECRET_ACCESS_KEY || '').trim();
  const r2PublicUrl = String(process.env.R2_PUBLIC_URL || '').replace(/\/+$/, '');
  const r2MaxBytes =
    Math.max(50, parseInt(process.env.R2_MAX_CACHE_MB || '4000', 10) || 4000) * 1024 * 1024;
  const r2Enabled = Boolean(r2Endpoint && r2Bucket && r2AccessKeyId && r2SecretAccessKey);
  const r2OverflowOnly = s3Enabled
    ? true
    : parseOverflowSetting(process.env.R2_OVERFLOW_ONLY ?? process.env.R2_CACHE_MODE, !r2PublicUrl);

  return {
    s3: {
      id: 's3',
      enabled: s3Enabled,
      endpoint: s3Endpoint,
      bucket: s3Bucket,
      region: s3Region,
      accessKeyId: s3AccessKeyId,
      secretAccessKey: s3SecretAccessKey,
      publicUrl: s3PublicUrl,
      maxBytes: s3MaxBytes,
      overflowOnly: s3OverflowOnly,
    },
    r2: {
      id: 'r2',
      enabled: r2Enabled,
      endpoint: r2Endpoint,
      bucket: r2Bucket,
      region: r2Region,
      accessKeyId: r2AccessKeyId,
      secretAccessKey: r2SecretAccessKey,
      publicUrl: r2PublicUrl,
      maxBytes: r2MaxBytes,
      overflowOnly: r2OverflowOnly,
      manualDeleteOnly: s3Enabled,
    },
  };
}

function getEnabledBackendsInReadOrder() {
  const { s3, r2 } = getStorageBackendsConfig();
  const list = [];
  if (s3.enabled) list.push(s3);
  if (r2.enabled) list.push(r2);
  return list;
}

function getBackendById(backendId = null) {
  const { s3, r2 } = getStorageBackendsConfig();
  if (backendId === 's3') return s3;
  if (backendId === 'r2') return r2;
  return s3.enabled ? s3 : r2;
}

export function getR2Config() {
  const primary = getBackendById(null);
  return {
    endpoint: primary.endpoint,
    bucket: primary.bucket,
    region: primary.region,
    accessKeyId: primary.accessKeyId,
    secretAccessKey: primary.secretAccessKey,
    publicUrl: primary.publicUrl,
    maxBytes: primary.maxBytes,
    overflowOnly: primary.overflowOnly,
  };
}

export function isR2Enabled() {
  const { s3, r2 } = getStorageBackendsConfig();
  return s3.enabled || r2.enabled;
}

export function isR2OverflowOnly() {
  const { s3, r2 } = getStorageBackendsConfig();
  if (s3.enabled) return s3.overflowOnly;
  return r2.enabled && r2.overflowOnly;
}

export function getR2StorageStatus() {
  const primary = getBackendById(null);
  return {
    enabled: primary.enabled,
    mode: !primary.enabled ? 'disabled' : primary.overflowOnly ? 'overflow' : 'mirror',
    bucket: primary.bucket || null,
    maxCacheMb: Math.round(primary.maxBytes / (1024 * 1024)),
  };
}

export function getTieredStorageStatus(diskMaxCacheMb = 0) {
  const { s3, r2 } = getStorageBackendsConfig();
  const writePriority = ['disk'];
  if (s3.enabled) writePriority.push('s3');
  if (r2.enabled) writePriority.push('r2');

  let r2Mode = 'disabled';
  if (r2.enabled) {
    if (s3.enabled) r2Mode = 'overflow_if_room';
    else r2Mode = r2.overflowOnly ? 'overflow' : 'mirror';
  }

  return {
    diskMaxCacheMb,
    writePriority,
    s3: {
      enabled: s3.enabled,
      mode: !s3.enabled ? 'disabled' : s3.overflowOnly ? 'overflow' : 'mirror',
      bucket: s3.bucket || null,
      maxCacheMb: Math.round(s3.maxBytes / (1024 * 1024)),
    },
    r2: {
      enabled: r2.enabled,
      mode: r2Mode,
      bucket: r2.bucket || null,
      maxCacheMb: Math.round(r2.maxBytes / (1024 * 1024)),
    },
  };
}

export function getR2ObjectKey(trackId) {
  const safeId = String(trackId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return `hifi/${safeId}.flac`;
}

export function getR2PublicUrl(trackId) {
  const { publicUrl } = getR2Config();
  return `${publicUrl}/${getR2ObjectKey(trackId)}`;
}

export function buildSignedR2GetRequest(trackId, { range = null, backendId = null } = {}) {
  const known = trackId ? r2KnownCache.get(String(trackId)) : null;
  const resolvedBackendId = backendId || (known?.exists && known.backend ? known.backend : null);
  const backend = getBackendById(resolvedBackendId);
  const objectKey = getR2ObjectKey(trackId);
  const url = `${backend.endpoint}/${backend.bucket}/${objectKey}`;
  const extraHeaders = {};
  if (range) extraHeaders.Range = range;
  const headers = signR2Request({
    method: 'GET',
    url,
    headers: extraHeaders,
    accessKeyId: backend.accessKeyId,
    secretAccessKey: backend.secretAccessKey,
    region: backend.region,
  });
  return { url, headers, objectKey, backendId: backend.id };
}

export function markR2TrackMissing(trackId) {
  if (!trackId) return;
  setKnownCache(trackId, false, null);
}

function setKnownCache(trackId, exists, backendId = null) {
  if (!trackId) return;
  const key = String(trackId);
  if (r2KnownCache.has(key)) r2KnownCache.delete(key);
  r2KnownCache.set(key, {
    exists: Boolean(exists),
    backend: exists ? backendId || getBackendById(null).id : null,
    ts: Date.now(),
  });
  while (r2KnownCache.size > R2_KNOWN_MAX) {
    const oldest = r2KnownCache.keys().next().value;
    if (oldest === undefined) break;
    r2KnownCache.delete(oldest);
  }
}

export function hasKnownR2Track(trackId) {
  if (!trackId) return false;
  const entry = r2KnownCache.get(String(trackId));
  if (!entry) return false;
  const ttl = entry.exists ? R2_KNOWN_HIT_TTL_MS : R2_KNOWN_MISS_TTL_MS;
  if (Date.now() - entry.ts >= ttl) {
    r2KnownCache.delete(String(trackId));
    return false;
  }
  return entry.exists;
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Pure AWS4-HMAC-SHA256 signer for S3-compatible / Cloudflare R2 / Altare U3 APIs (zero SDK dependency).
 */
export function signR2Request({
  method = 'GET',
  url,
  headers = {},
  payloadHash = 'UNSIGNED-PAYLOAD',
  accessKeyId,
  secretAccessKey,
  region = 'auto',
  service = 's3',
  now = new Date(),
}) {
  const parsed = new URL(url);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const upperMethod = String(method || 'GET').toUpperCase();

  const headerMap = new Map();
  headerMap.set('host', parsed.host);
  headerMap.set('x-amz-date', amzDate);
  headerMap.set('x-amz-content-sha256', payloadHash);
  for (const [k, v] of Object.entries(headers || {})) {
    if (v === undefined || v === null) continue;
    headerMap.set(k.toLowerCase(), String(v).trim().replace(/\s+/g, ' '));
  }

  const canonicalUri = parsed.pathname
    .split('/')
    .map((seg) => encodeRfc3986(decodeURIComponent(seg)))
    .join('/');

  const queryPairs = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    queryPairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
  }
  queryPairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join('&');

  const sortedHeaderKeys = [...headerMap.keys()].sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${headerMap.get(k)}\n`).join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const canonicalRequest = [
    upperMethod,
    canonicalUri || '/',
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const outHeaders = { ...headers };
  outHeaders.Host = parsed.host;
  outHeaders['x-amz-date'] = amzDate;
  outHeaders['x-amz-content-sha256'] = payloadHash;
  outHeaders.Authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return outHeaders;
}

async function r2FetchForBackend(
  backend,
  method,
  targetUrl,
  { headers = {}, body = undefined, timeoutMs = 15000, duplex = undefined } = {}
) {
  const signedHeaders = signR2Request({
    method,
    url: targetUrl,
    headers,
    accessKeyId: backend.accessKeyId,
    secretAccessKey: backend.secretAccessKey,
    region: backend.region,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const fetchOpts = { method, headers: signedHeaders, body, signal: controller.signal };
    if (duplex) fetchOpts.duplex = duplex;
    return await fetch(targetUrl, fetchOpts);
  } finally {
    clearTimeout(timer);
  }
}

export async function checkR2ObjectExists(trackId, { timeoutMs = 1500 } = {}) {
  const backends = getEnabledBackendsInReadOrder();
  if (backends.length === 0 || !trackId) return false;
  const keyStr = String(trackId);
  const cached = r2KnownCache.get(keyStr);
  if (cached) {
    const ttl = cached.exists ? R2_KNOWN_HIT_TTL_MS : R2_KNOWN_MISS_TTL_MS;
    if (Date.now() - cached.ts < ttl) return cached.exists;
  }

  if (r2InFlightChecks.has(keyStr)) {
    return r2InFlightChecks.get(keyStr);
  }

  const job = (async () => {
    const objectKey = getR2ObjectKey(keyStr);
    let sawTransientFailure = false;
    try {
      for (const backend of backends) {
        const objectUrl = `${backend.endpoint}/${backend.bucket}/${objectKey}`;
        try {
          const res = await r2FetchForBackend(backend, 'HEAD', objectUrl, { timeoutMs });
          await res.body?.cancel?.();
          if (res.status === 200) {
            setKnownCache(keyStr, true, backend.id);
            return true;
          }
          if (res.status !== 404) {
            sawTransientFailure = true;
          }
        } catch {
          sawTransientFailure = true;
        }
      }
      if (!sawTransientFailure) {
        setKnownCache(keyStr, false, null);
      }
      return false;
    } finally {
      if (r2InFlightChecks.get(keyStr) === job) {
        r2InFlightChecks.delete(keyStr);
      }
    }
  })();

  r2InFlightChecks.set(keyStr, job);
  return job;
}

function decodeXmlEntities(str = '') {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function parseListObjectsXml(xmlText = '') {
  const objects = [];
  for (const match of xmlText.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const block = match[1];
    const keyMatch = /<Key>([\s\S]*?)<\/Key>/.exec(block);
    const modMatch = /<LastModified>([\s\S]*?)<\/LastModified>/.exec(block);
    const sizeMatch = /<Size>(\d+)<\/Size>/.exec(block);
    if (!keyMatch || !sizeMatch) continue;
    objects.push({
      key: decodeXmlEntities(keyMatch[1].trim()),
      lastModifiedMs: modMatch ? Date.parse(modMatch[1].trim()) || 0 : 0,
      size: Number(sizeMatch[1]) || 0,
    });
  }
  const isTruncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xmlText);
  const tokenMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xmlText);
  const nextToken = tokenMatch ? decodeXmlEntities(tokenMatch[1].trim()) : null;
  return { objects, isTruncated, nextToken };
}

async function listBackendObjects(backend) {
  const allObjects = [];
  let continuationToken = null;
  for (let page = 0; page < 20; page++) {
    const params = new URLSearchParams({ 'list-type': '2', prefix: 'hifi/' });
    if (continuationToken) params.set('continuation-token', continuationToken);
    const listUrl = `${backend.endpoint}/${backend.bucket}?${params.toString()}`;
    const res = await r2FetchForBackend(backend, 'GET', listUrl, { timeoutMs: 10000 });
    if (!res.ok) {
      await res.body?.cancel?.();
      throw new Error(`${backend.id.toUpperCase()} list failed (${res.status})`);
    }
    const xml = await res.text();
    const parsed = parseListObjectsXml(xml);
    allObjects.push(...parsed.objects);
    if (!parsed.isTruncated || !parsed.nextToken) break;
    continuationToken = parsed.nextToken;
  }
  const totalBytes = allObjects.reduce((sum, item) => sum + item.size, 0);
  backendUsageCache[backend.id] = { totalBytes, ts: Date.now() };
  return { objects: allObjects, totalBytes };
}

async function getBackendUsageBytes(backend, { force = false } = {}) {
  if (!backend?.enabled) return { ok: false, totalBytes: 0 };
  const cached = backendUsageCache[backend.id];
  if (!force && cached && cached.totalBytes !== null && Date.now() - cached.ts < USAGE_CACHE_TTL_MS) {
    return { ok: true, totalBytes: cached.totalBytes };
  }
  try {
    const { totalBytes } = await listBackendObjects(backend);
    return { ok: true, totalBytes };
  } catch {
    if (cached && cached.totalBytes !== null) {
      return { ok: true, totalBytes: cached.totalBytes };
    }
    return { ok: false, totalBytes: 0 };
  }
}

export async function pruneR2BucketIfNeeded({
  force = false,
  protectedKey = null,
  backendId = null,
  reserveBytes = 0,
} = {}) {
  const backend = getBackendById(backendId);
  if (!backend?.enabled) return { pruned: 0, totalBytes: 0 };
  // Never auto-delete from Tier-3 Cloudflare R2 when Altare S3 is configured unless explicitly requested
  if (backend.id === 'r2' && getStorageBackendsConfig().s3.enabled && !(backendId === 'r2' && force)) {
    return { pruned: 0, skipped: true };
  }

  if (inFlightPruneByBackend[backend.id]) return inFlightPruneByBackend[backend.id];
  const now = Date.now();
  if (!force && now - lastPruneAtByBackend[backend.id] < R2_PRUNE_INTERVAL_MS) {
    return { pruned: 0, skipped: true };
  }
  lastPruneAtByBackend[backend.id] = now;

  const job = (async () => {
    if (!force) {
      await waitWhileR2Deferred(15000, 1000);
    }

    const { objects: allObjects, totalBytes: listedBytes } = await listBackendObjects(backend);
    let totalBytes = listedBytes;
    const effectiveMaxBytes = Math.max(0, backend.maxBytes - Math.max(0, reserveBytes));
    if (totalBytes <= effectiveMaxBytes) {
      uploadedBytesSincePruneByBackend[backend.id] = 0;
      backendUsageCache[backend.id] = { totalBytes, ts: Date.now() };
      return { pruned: 0, totalBytes };
    }

    allObjects.sort((a, b) => a.lastModifiedMs - b.lastModifiedMs);
    let pruned = 0;

    for (const obj of allObjects) {
      if (totalBytes <= effectiveMaxBytes) break;
      if (protectedKey && obj.key === protectedKey) continue;
      if (!force) {
        if (r2DeferCheck?.()) {
          await waitWhileR2Deferred(3000, 600);
        } else {
          await unrefDelay(150);
        }
      }
      const delUrl = `${backend.endpoint}/${backend.bucket}/${obj.key}`;
      try {
        const delRes = await r2FetchForBackend(backend, 'DELETE', delUrl, { timeoutMs: 8000 });
        await delRes.body?.cancel?.();
        if (delRes.ok || delRes.status === 204 || delRes.status === 404) {
          totalBytes = Math.max(0, totalBytes - obj.size);
          pruned += 1;
          const trackId = obj.key.replace(/^hifi\//, '').replace(/\.flac$/i, '');
          r2KnownCache.delete(trackId);
        }
      } catch {}
    }

    uploadedBytesSincePruneByBackend[backend.id] = 0;
    backendUsageCache[backend.id] = { totalBytes, ts: Date.now() };
    return { pruned, totalBytes };
  })();

  inFlightPruneByBackend[backend.id] = job;
  try {
    return await job;
  } finally {
    if (inFlightPruneByBackend[backend.id] === job) {
      inFlightPruneByBackend[backend.id] = null;
    }
  }
}

export async function uploadFileToR2(
  trackId,
  filePath,
  { forcePrune = false, forceUpload = false, backendId = null, skipAutoPrune = false } = {}
) {
  const backend = getBackendById(backendId);
  if (!backend?.enabled || !trackId || !filePath) return false;
  const keyStr = String(trackId);
  if (!forceUpload && hasKnownR2Track(keyStr)) return true;
  if (r2InFlightUploads.has(keyStr)) {
    return r2InFlightUploads.get(keyStr);
  }

  r2ProtectedFilePaths.add(filePath);

  const job = (async () => {
    let fileStream = null;
    try {
      const stat = await fs.promises.stat(filePath);
      if (!stat.isFile() || stat.size <= 0) return false;

      const objectKey = getR2ObjectKey(keyStr);
      const objectUrl = `${backend.endpoint}/${backend.bucket}/${objectKey}`;
      fileStream = fs.createReadStream(filePath);
      const bodyStream = Readable.toWeb(fileStream);

      const res = await r2FetchForBackend(backend, 'PUT', objectUrl, {
        headers: {
          'Content-Length': String(stat.size),
          'Content-Type': 'audio/flac',
          'Cache-Control': 'public, max-age=31536000, immutable',
        },
        body: bodyStream,
        duplex: 'half',
        timeoutMs: 60000,
      });
      await res.body?.cancel?.();
      if (!res.ok) return false;

      setKnownCache(keyStr, true, backend.id);
      if (backendUsageCache[backend.id]?.totalBytes !== null) {
        backendUsageCache[backend.id].totalBytes += stat.size;
      }
      if (!skipAutoPrune) {
        uploadedBytesSincePruneByBackend[backend.id] += stat.size;
        pruneR2BucketIfNeeded({
          force: forcePrune || uploadedBytesSincePruneByBackend[backend.id] >= 100 * 1024 * 1024,
          protectedKey: objectKey,
          backendId: backend.id,
        }).catch(() => {});
      }
      return true;
    } catch {
      return false;
    } finally {
      if (fileStream && !fileStream.destroyed) {
        fileStream.destroy();
      }
      if (!r2UploadQueue.some((item) => item.filePath === filePath)) {
        r2ProtectedFilePaths.delete(filePath);
      }
      if (r2InFlightUploads.get(keyStr) === job) {
        r2InFlightUploads.delete(keyStr);
      }
    }
  })();

  r2InFlightUploads.set(keyStr, job);
  return job;
}

/**
 * Spill an evicted local disk track to remote storage following tier priority:
 * 1. Server Disk (caller evicts once full) -> 2. Altare U3 S3 -> 3. Cloudflare R2 (only if under quota; never auto-pruned).
 */
export async function spillFileToRemoteStorage(trackId, filePath) {
  if (!isR2Enabled() || !trackId || !filePath) return false;
  if (hasKnownR2Track(trackId) || (await checkR2ObjectExists(trackId).catch(() => false))) {
    return true;
  }

  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    return false;
  }
  if (!stat?.isFile() || stat.size <= 0) return false;

  const { s3, r2 } = getStorageBackendsConfig();
  if (s3.enabled) {
    const s3Usage = await getBackendUsageBytes(s3);
    if (!s3Usage.ok || s3Usage.totalBytes + stat.size <= s3.maxBytes) {
      return uploadFileToR2(trackId, filePath, { backendId: 's3', forcePrune: false });
    }
    if (r2.enabled) {
      const r2Usage = await getBackendUsageBytes(r2);
      if (r2Usage.ok && r2Usage.totalBytes + stat.size <= r2.maxBytes) {
        return uploadFileToR2(trackId, filePath, { backendId: 'r2', skipAutoPrune: true });
      }
    }
    await pruneR2BucketIfNeeded({
      backendId: 's3',
      force: true,
      reserveBytes: stat.size,
    }).catch(() => {});
    return uploadFileToR2(trackId, filePath, { backendId: 's3', forcePrune: false });
  }

  if (r2.enabled) {
    return uploadFileToR2(trackId, filePath, { backendId: 'r2', forcePrune: false });
  }
  return false;
}

async function drainR2UploadQueue() {
  if (r2UploadDrainRunning) return;
  r2UploadDrainRunning = true;
  try {
    while (r2UploadQueue.length > 0) {
      const item = r2UploadQueue[0];
      let result = false;
      try {
        await waitWhileR2Deferred(15000, 1000);
        if (isR2Enabled()) {
          result = await uploadFileToR2(item.trackId, item.filePath, { forcePrune: false });
        }
      } catch {
        result = false;
      } finally {
        r2UploadQueue.shift();
        r2UploadQueuedIds.delete(item.trackId);
        if (!r2UploadQueue.some((entry) => entry.filePath === item.filePath)) {
          r2ProtectedFilePaths.delete(item.filePath);
        }
        item.resolve?.(result);
      }
    }
  } finally {
    r2UploadDrainRunning = false;
  }
}

export function enqueueR2Upload(trackId, filePath) {
  if (!isR2Enabled() || !trackId || !filePath) return Promise.resolve(false);
  const keyStr = String(trackId);
  if (hasKnownR2Track(keyStr)) return Promise.resolve(true);
  if (r2InFlightUploads.has(keyStr)) return r2InFlightUploads.get(keyStr);
  const existingQueued = r2UploadQueue.find((item) => item.trackId === keyStr);
  if (existingQueued) return existingQueued.promise;

  let resolveFn;
  const promise = new Promise((resolve) => {
    resolveFn = resolve;
  });

  r2UploadQueuedIds.add(keyStr);
  r2ProtectedFilePaths.add(filePath);
  r2UploadQueue.push({ trackId: keyStr, filePath, resolve: resolveFn, promise });
  drainR2UploadQueue();
  return promise;
}

export function resetR2CacheStateForTest() {
  r2KnownCache.clear();
  r2InFlightChecks.clear();
  r2InFlightUploads.clear();
  while (r2UploadQueue.length > 0) {
    const item = r2UploadQueue.shift();
    item?.resolve?.(false);
  }
  r2UploadQueuedIds.clear();
  r2ProtectedFilePaths.clear();
  r2UploadDrainRunning = false;
  r2DeferCheck = null;
  lastPruneAtByBackend.s3 = 0;
  lastPruneAtByBackend.r2 = 0;
  inFlightPruneByBackend.s3 = null;
  inFlightPruneByBackend.r2 = null;
  uploadedBytesSincePruneByBackend.s3 = 0;
  uploadedBytesSincePruneByBackend.r2 = 0;
  backendUsageCache.s3 = { totalBytes: null, ts: 0 };
  backendUsageCache.r2 = { totalBytes: null, ts: 0 };
}
