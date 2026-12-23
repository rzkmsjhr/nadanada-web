import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { YTM_UA, YT_HTML_UA, CHROME_130_UA, YTM_CONTEXT, getRelayUrls, fetchWithTimeout, decodeHtmlEntities } from './http.js';
import { detachString, createConcurrencyLimiter } from './runtimeLimits.js';

const htmlScrapeLimiter = createConcurrencyLimiter(
  Math.max(2, parseInt(process.env.MAX_CONCURRENT_HTML_SCRAPES || '6', 10) || 6)
);

const execFileAsync = promisify(execFile);

const VIDEO_MARKERS = [
  'official music video',
  'official video',
  'music video',
  'lyric video',
  'visualizer',
  '[mv]',
  '(mv)',
];

const BAD_KARAOKE_PHRASES = [
  'karaoke',
  'off vocal',
  'backing track',
  'no vocal',
  'vocal removed',
  'instrumental',
  'synthesia',
  'piano cover',
  'guitar cover',
  'drum cover',
  'violin cover',
  'sax cover',
  'ukulele cover',
  'slowed',
  'reverb',
  'sped up',
  'nightcore',
  '8d audio',
  'koplo',
  'remix',
  'bootleg',
  'mashup',
  'lyric video',
  'lyrics video',
  '歌ってみた',
  'カラオケ',
];

const STOPWORDS = new Set([
  'no', 'oh', 'to', 'in', 'on', 'at', 'of', 'me', 'my', 'is',
  'it', 'de', 'na', 'ga', 'ni', 'wa', 'ha', 'a', 'an', 'the',
]);

const SEARCH_PARAMS = {
  album: 'EgWKAQIYAWoOEAQQAxAFEAkQEBAKEBU%3D',
  video: 'EgWKAQIQAWoOEAQQAxAFEAkQEBAKEBU%3D',
  song: 'EgWKAQIIAWoOEAQQAxAFEAkQEBAKEBU%3D',
};

const YTM_SESSION_TTL_MS = 30 * 60 * 1000;
const YTM_SESSION_RETRY_MS = 60 * 1000;
const YTM_WEB_SEARCH_BLOCK_MS = 5 * 60 * 1000;

const ANDROID_MUSIC_CLIENT = {
  clientName: 'ANDROID_MUSIC',
  clientVersion: '7.29.52',
  hl: 'en',
  gl: 'US',
  androidSdkVersion: 34,
  osName: 'Android',
  osVersion: '14',
};

const ANDROID_MUSIC_HEADERS = {
  'User-Agent': 'com.google.android.apps.youtube.music/7.29.52 (Linux; U; Android 14) gzip',
  'Content-Type': 'application/json',
  'Accept-Language': 'en-US,en;q=0.9',
  'X-YouTube-Client-Name': '21',
  'X-YouTube-Client-Version': '7.29.52',
};

const YTM_HEADERS = {
  'User-Agent': YTM_UA,
  Referer: 'https://music.youtube.com/',
  Origin: 'https://music.youtube.com',
  'X-Origin': 'https://music.youtube.com',
  'Content-Type': 'application/json',
  'Accept-Language': 'en-US,en;q=0.9',
};

const YT_HTML_HEADERS = {
  'User-Agent': YT_HTML_UA,
  'Accept-Language': 'en-US,en;q=0.9',
  Cookie: 'CONSENT=YES+cb.20210328-17-p0.en+FX+478',
};

let ytmSessionCache = null;
let ytmSessionInFlight = null;
let ytmWebSearchBlockedUntil = 0;

export function resetYtmSearchClientState() {
  ytmSessionCache = null;
  ytmSessionInFlight = null;
  ytmWebSearchBlockedUntil = 0;
}

async function getYtmWebSession() {
  const now = Date.now();
  if (ytmSessionCache) {
    const ttl = ytmSessionCache.ok ? YTM_SESSION_TTL_MS : YTM_SESSION_RETRY_MS;
    if (now - ytmSessionCache.fetchedAt < ttl) {
      return {
        clientVersion: ytmSessionCache.clientVersion,
        visitorData: ytmSessionCache.visitorData,
      };
    }
  }
  if (ytmSessionInFlight) return ytmSessionInFlight;

  const job = (async () => {
    try {
      const res = await fetchWithTimeout(
        'https://music.youtube.com/',
        {
          headers: {
            'User-Agent': YTM_UA,
            'Accept-Language': 'en-US,en;q=0.9',
            Cookie: 'CONSENT=YES+cb.20210328-17-p0.en+FX+478',
          },
          retryRelayOn403: true,
        },
        6000
      );
      if (!res.ok) {
        try { await res.body?.cancel?.(); } catch {}
        throw new Error(`YTM bootstrap HTTP ${res.status}`);
      }
      const html = await res.text();
      const verMatch = html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/);
      const visMatch = html.match(/"VISITOR_DATA":"([^"]+)"/);
      const clientVersion = verMatch?.[1]
        ? detachString(verMatch[1])
        : YTM_CONTEXT.client.clientVersion;
      const visitorData = visMatch?.[1] ? detachString(visMatch[1]) : null;
      ytmSessionCache = {
        clientVersion,
        visitorData,
        fetchedAt: Date.now(),
        ok: true,
      };
      return { clientVersion, visitorData };
    } catch {
      const fallback = {
        clientVersion: YTM_CONTEXT.client.clientVersion,
        visitorData: null,
      };
      ytmSessionCache = {
        ...fallback,
        fetchedAt: Date.now(),
        ok: false,
      };
      return fallback;
    } finally {
      ytmSessionInFlight = null;
    }
  })();

  ytmSessionInFlight = job;
  return job;
}

async function ytmPost(endpoint, payload, timeoutMs = 15000) {
  const { clientVersion, visitorData } = await getYtmWebSession();
  const headers = {
    ...YTM_HEADERS,
    'X-YouTube-Client-Name': '67',
    'X-YouTube-Client-Version': clientVersion,
    ...(visitorData ? { 'X-Goog-Visitor-Id': visitorData } : {}),
  };
  const context = {
    client: {
      ...YTM_CONTEXT.client,
      clientVersion,
      ...(visitorData ? { visitorData } : {}),
    },
  };
  const res = await fetchWithTimeout(
    `https://music.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ context, ...payload }),
      retryRelayOn403: true,
    },
    timeoutMs
  );
  if (!res.ok) {
    try { await res.body?.cancel?.(); } catch {}
    const err = new Error(`YTM ${endpoint} HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function ytmAndroidMusicPost(endpoint, payload, timeoutMs = 9000) {
  const body = JSON.stringify({
    context: { client: ANDROID_MUSIC_CLIENT },
    ...payload,
  });
  const attempts = [
    {
      url: `https://youtubei.googleapis.com/youtubei/v1/${endpoint}?prettyPrint=false`,
      opts: { bypassRelay: true },
    },
    {
      url: `https://music.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false`,
      opts: { retryRelayOn403: true },
    },
  ];
  let lastErr = null;
  for (const attempt of attempts) {
    try {
      const res = await fetchWithTimeout(
        attempt.url,
        {
          method: 'POST',
          headers: ANDROID_MUSIC_HEADERS,
          body,
          ...attempt.opts,
        },
        timeoutMs
      );
      if (!res.ok) {
        try { await res.body?.cancel?.(); } catch {}
        const err = new Error(`YTM ANDROID_MUSIC ${endpoint} HTTP ${res.status}`);
        err.status = res.status;
        lastErr = err;
        continue;
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`YTM ANDROID_MUSIC ${endpoint} failed`);
}

async function ytmSearchPost(payload, timeoutMs = 9000) {
  if (Date.now() >= ytmWebSearchBlockedUntil) {
    try {
      return await ytmPost('search', payload, Math.min(timeoutMs, 7500));
    } catch (err) {
      if (err?.status === 403 || err?.status === 429) {
        ytmWebSearchBlockedUntil = Date.now() + YTM_WEB_SEARCH_BLOCK_MS;
      }
    }
  }
  return ytmAndroidMusicPost('search', payload, timeoutMs);
}

function extractBalancedJsonWithEnd(html, startIdx) {
  if (startIdx < 0 || startIdx >= html.length) return null;
  let depth = 0;
  let inString = false;
  let escapeNext = false;
  for (let i = startIdx; i < html.length; i++) {
    const ch = html[i];
    if (escapeNext) {
      escapeNext = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escapeNext = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try {
            return { value: JSON.parse(html.slice(startIdx, i + 1)), endIdx: i };
          } catch {
            return null;
          }
        }
      }
    }
  }
  return null;
}

function extractBalancedJson(html, markerRegex) {
  const match = markerRegex.exec(html);
  if (!match) return null;
  const startIdx = html.indexOf('{', match.index);
  if (startIdx === -1) return null;
  const parsed = extractBalancedJsonWithEnd(html, startIdx);
  return parsed ? parsed.value : null;
}

function extractAllBalancedJson(html, markerRegex, maxMatches = 8) {
  const results = [];
  if (!html || !markerRegex) return results;
  const flags = markerRegex.flags.includes('g') ? markerRegex.flags : `${markerRegex.flags}g`;
  const re = new RegExp(markerRegex.source, flags);
  let match;
  while (results.length < maxMatches && (match = re.exec(html)) !== null) {
    const startIdx = html.indexOf('{', match.index);
    if (startIdx === -1) break;
    const parsed = extractBalancedJsonWithEnd(html, startIdx);
    if (parsed) {
      results.push(parsed.value);
      re.lastIndex = Math.max(match.index + 1, parsed.endIdx + 1);
    } else {
      re.lastIndex = Math.max(match.index + 1, startIdx + 1);
    }
  }
  return results;
}

function inferVideoOrSongType(title = '', channel = '', fallback = 'song') {
  const lt = title.toLowerCase();
  const lc = channel.toLowerCase();
  if (lc.includes('vevo') || VIDEO_MARKERS.some((m) => lt.includes(m))) return 'video';
  if (lc.endsWith('- topic')) return 'song';
  return fallback;
}

export function parseDurationSecs(dur = '') {
  if (!dur) return 0;
  const raw = String(dur).trim();
  if (/^\d+$/.test(raw)) return parseInt(raw, 10) || 0;
  const parts = raw.split(':').map((n) => parseInt(n, 10) || 0);
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

function cleanTitleForMatching(title = '') {
  return title
    .replace(/[\(\[\（\【].*?[\)\]\）\】]/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanSpotifyTitle(title = '') {
  return cleanTitleForMatching(title)
    .replace(/\s*[-–—]\s*(?:\d{4}\s+)?(?:remaster(?:ed)?|mix|edit|version|mono|stereo|anniversary|live).*$/i, '')
    .trim();
}

/**
 * Extract album title and MPREb_ browseId from YTM flex/byline runs.
 */
export function extractAlbumFromRuns(runs = []) {
  if (!Array.isArray(runs) || runs.length === 0) {
    return { album: null, albumBrowseId: null };
  }
  for (const run of runs) {
    const browse = run?.navigationEndpoint?.browseEndpoint;
    const browseId = browse?.browseId ? String(browse.browseId).trim() : '';
    const pageType =
      browse?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType || '';
    if (pageType === 'MUSIC_PAGE_TYPE_ALBUM' || browseId.startsWith('MPREb_')) {
      const album = String(run?.text || '').trim() || null;
      return {
        album,
        albumBrowseId: browseId.startsWith('MPREb_') ? browseId : null,
      };
    }
  }
  return { album: null, albumBrowseId: null };
}

/**
 * Extract the audio OLAK5uy_ playlistId embedded inside a YTM album browse (MPREb_) payload.
 */
export function extractAudioPlaylistIdFromAlbumBrowse(data) {
  if (!data || typeof data !== 'object') return null;

  const shelves = [
    ...(data?.contents?.twoColumnBrowseResultsRenderer?.secondaryContents?.sectionListRenderer?.contents || []),
    ...(data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer
      ?.contents || []),
  ];

  for (const section of shelves) {
    const shelfItems =
      section?.musicShelfRenderer?.contents || section?.musicPlaylistShelfRenderer?.contents || [];
    for (const item of shelfItems) {
      const r = item?.musicResponsiveListItemRenderer;
      if (!r) continue;
      const playWatchPid =
        r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
          ?.playNavigationEndpoint?.watchEndpoint?.playlistId;
      if (typeof playWatchPid === 'string' && playWatchPid.startsWith('OLAK5uy_')) {
        return playWatchPid;
      }
      const titleWatchPid =
        r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]
          ?.navigationEndpoint?.watchEndpoint?.playlistId;
      if (typeof titleWatchPid === 'string' && titleWatchPid.startsWith('OLAK5uy_')) {
        return titleWatchPid;
      }
    }
  }

  const hdr =
    data?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
      ?.sectionListRenderer?.contents?.[0]?.musicResponsiveHeaderRenderer ||
    data?.header?.musicDetailHeaderRenderer ||
    null;
  const headerButtons = [
    ...(hdr?.buttons || []),
    ...(hdr?.actions || []),
  ];
  for (const btn of headerButtons) {
    const ep =
      btn?.musicPlayButtonRenderer?.playNavigationEndpoint ||
      btn?.buttonRenderer?.navigationEndpoint ||
      null;
    const pid = ep?.watchPlaylistEndpoint?.playlistId || ep?.watchEndpoint?.playlistId || '';
    if (typeof pid === 'string' && pid.startsWith('OLAK5uy_')) {
      return pid;
    }
  }

  return null;
}

/**
 * Pick the most relevant MUSIC_PAGE_TYPE_ARTIST browseId from YTM flex/byline runs.
 */
export function extractArtistBrowseIdFromRuns(runs = [], preferredArtistName = '') {
  if (!Array.isArray(runs) || runs.length === 0) return null;
  const candidates = [];
  for (const run of runs) {
    const browse = run?.navigationEndpoint?.browseEndpoint;
    const browseId = browse?.browseId;
    if (!browseId) continue;
    const pageType =
      browse?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType || '';
    if (
      pageType &&
      pageType !== 'MUSIC_PAGE_TYPE_ARTIST' &&
      pageType !== 'MUSIC_PAGE_TYPE_USER_CHANNEL'
    ) {
      continue;
    }
    if (!pageType && !browseId.startsWith('UC')) continue;
    candidates.push({
      text: String(run.text || '').trim(),
      browseId,
      isArtistPage: pageType === 'MUSIC_PAGE_TYPE_ARTIST',
    });
  }
  if (candidates.length === 0) return null;

  const target = String(preferredArtistName || '').trim().toLowerCase();
  if (target) {
    const primaryTarget = target.split(/\s*(?:,|&|feat\.?|ft\.?|x)\s*/i)[0]?.trim() || target;
    const exact = candidates.find((c) => c.text.toLowerCase() === target);
    if (exact) return exact.browseId;
    const primaryMatch = candidates.find((c) => c.text.toLowerCase() === primaryTarget);
    if (primaryMatch) return primaryMatch.browseId;
  }

  const artistPage = candidates.find((c) => c.isArtistPage);
  return artistPage ? artistPage.browseId : candidates[0].browseId;
}

/**
 * Build a context-scoped cache key so homonym artists (e.g. Ali vs ALI) never collide.
 */
export function buildArtistCacheKey({
  name = '',
  browseId = null,
  videoId = null,
  trackTitle = null,
  album = null,
} = {}) {
  const cleanId = String(browseId || '').trim();
  if (cleanId) return `id:${cleanId}`;
  const cleanName = String(name || '').trim().toLowerCase();
  const cleanVid = String(videoId || '').trim();
  const cleanTitle = String(trackTitle || '').trim().toLowerCase();
  const cleanAlbum = String(album || '').trim().toLowerCase();
  if (/^[A-Za-z0-9_-]{11}$/.test(cleanVid)) return `vid:${cleanVid}|name:${cleanName}`;
  if (cleanTitle) return `ctx:${cleanName}|${cleanTitle}|${cleanAlbum}`;
  return `name:${cleanName}`;
}

function parseYtmItemWithType(r, defaultType = 'song') {
  if (!r) return null;
  const playEndpoint =
    r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint;
  const col0 = r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer;
  const col0Runs = col0?.text?.runs || col0?.title?.runs || [];
  const id =
    r.playlistItemData?.videoId ||
    playEndpoint?.watchEndpoint?.videoId ||
    col0Runs[0]?.navigationEndpoint?.watchEndpoint?.videoId ||
    null;
  if (!id) return null;

  const title = col0Runs[0]?.text || 'Unknown';
  const fixedDur =
    r.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text?.runs?.[0]?.text || '';
  const col1 = r.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer;
  const col1Runs = col1?.text?.runs || col1?.title?.runs || [];

  const { album: runAlbum, albumBrowseId } = extractAlbumFromRuns(col1Runs);
  let album = runAlbum;

  const joinedMeta = col1Runs.map((x) => x.text || '').join('');
  const parts = joinedMeta.split(' • ').map((p) => p.trim()).filter(Boolean);
  const channel = parts[0] || col1Runs[0]?.text || '';
  const artistBrowseId = extractArtistBrowseIdFromRuns(col1Runs, channel);
  let duration = fixedDur;
  if (!duration && parts.length > 0 && parts[parts.length - 1].includes(':')) {
    duration = parts[parts.length - 1];
  }
  if (!album && parts.length >= 3) {
    const cand = parts[1];
    if (cand && !cand.includes(':') && !/views|plays|subscribers/i.test(cand)) {
      album = cand;
    }
  }

  const thumbs = r.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
  const thumbnail = (thumbs[thumbs.length - 1] || thumbs[0])?.url || '';
  const mvType =
    playEndpoint?.watchEndpoint?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig
      ?.musicVideoType ||
    col0Runs[0]?.navigationEndpoint?.watchEndpoint?.watchEndpointMusicSupportedConfigs
      ?.watchEndpointMusicConfig?.musicVideoType ||
    '';
  const normalizedMvType = mvType ? mvType.replace(/^MUSIC_VIDEO_TYPE_/, '') : null;

  let itemType;
  if (mvType === 'MUSIC_VIDEO_TYPE_ATV') {
    itemType = 'song';
  } else if (mvType === 'MUSIC_VIDEO_TYPE_OMV' || mvType === 'MUSIC_VIDEO_TYPE_UGC') {
    itemType = 'video';
  } else {
    itemType =
      defaultType === 'song' || defaultType === 'video' || defaultType === 'album'
        ? defaultType
        : inferVideoOrSongType(title, channel, 'song');
  }

  return {
    id,
    title,
    thumbnail,
    duration,
    channel,
    artist_browse_id: artistBrowseId,
    is_playlist: false,
    track_count: null,
    first_video_id: null,
    item_type: itemType,
    music_video_type: normalizedMvType,
    stream_url: null,
    source: null,
    album,
    album_browse_id: albumBrowseId || null,
  };
}

function parseYtmAlbumItem(r) {
  if (!r) return null;
  const col0 = r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer;
  const col0Runs = col0?.text?.runs || col0?.title?.runs || [];
  const title = col0Runs[0]?.text || 'Unknown Album';
  const playEndpoint =
    r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint;
  const playlistId =
    playEndpoint?.watchPlaylistEndpoint?.playlistId ||
    r.navigationEndpoint?.browseEndpoint?.browseId ||
    col0Runs[0]?.navigationEndpoint?.browseEndpoint?.browseId ||
    playEndpoint?.watchEndpoint?.playlistId;
  if (!playlistId) return null;

  const firstVideoId =
    playEndpoint?.watchEndpoint?.videoId || playEndpoint?.watchPlaylistEndpoint?.videoId || null;
  const col1 = r.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer;
  const col1Runs = col1?.text?.runs || col1?.title?.runs || [];
  const channel = col1Runs.map((x) => x.text || '').join('').trim();
  const artistBrowseId = extractArtistBrowseIdFromRuns(col1Runs, channel);
  const thumbs = r.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
  const thumbnail = (thumbs[thumbs.length - 1] || thumbs[0])?.url || '';

  return {
    id: playlistId,
    title,
    thumbnail,
    duration: '',
    channel,
    artist_browse_id: artistBrowseId,
    is_playlist: true,
    track_count: null,
    first_video_id: firstVideoId,
    item_type: 'album',
    stream_url: null,
    source: null,
    album: null,
  };
}

const DURATION_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
const MEDIA_TYPE_LABEL_RE = /^(?:song|video|episode)$/i;
const ALBUM_TYPE_LABEL_RE = /^(?:album|ep|single)$/i;
const PLAYS_OR_VIEWS_RE = /\b(?:plays?|views?|likes?|subscribers?|monthly\s+audience)\b/i;
const LYRICS_TITLE_RE = /\b(?:lyrics?|lirik|color\s*coded|terjemahan)\b/i;
const LONG_FORM_QUERY_RE = /\b(?:live|concert|mix|full\s*album|setlist|session)\b/i;

function extractBrowseIdsFromMenu(menuItems = []) {
  let artistBrowseId = null;
  let albumBrowseId = null;
  for (const item of menuItems) {
    const nav = item?.menuNavigationItemRenderer?.navigationEndpoint;
    const browse = nav?.browseEndpoint;
    const browseId = browse?.browseId ? String(browse.browseId).trim() : '';
    if (!browseId) continue;
    const pageType =
      browse?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType || '';
    if (!artistBrowseId && (pageType === 'MUSIC_PAGE_TYPE_ARTIST' || (!pageType && browseId.startsWith('UC')))) {
      artistBrowseId = browseId;
    }
    if (!albumBrowseId && (pageType === 'MUSIC_PAGE_TYPE_ALBUM' || browseId.startsWith('MPREb_'))) {
      albumBrowseId = browseId;
    }
  }
  return { artistBrowseId, albumBrowseId };
}

export function parseYtmTwoColumnSongItem(r, defaultType = 'song') {
  if (!r) return null;
  const watchEndpoint = r?.navigationEndpoint?.watchEndpoint;
  const id = watchEndpoint?.videoId || null;
  if (!id) return null;

  const title = (r.title?.runs || []).map((x) => x.text || '').join('').trim() || 'Unknown';
  const subtitleRuns = r.subtitle?.runs || [];
  const rawParts = subtitleRuns
    .map((x) => x.text || '')
    .join('')
    .split(/\s*[•·]\s*/)
    .map((p) => p.trim())
    .filter(Boolean);

  const parts = rawParts.length > 0 && MEDIA_TYPE_LABEL_RE.test(rawParts[0])
    ? rawParts.slice(1)
    : rawParts;

  let duration = '';
  const metaParts = [];
  for (const part of parts) {
    if (!duration && DURATION_RE.test(part)) {
      duration = part;
      continue;
    }
    if (PLAYS_OR_VIEWS_RE.test(part)) continue;
    metaParts.push(part);
  }

  const channel = metaParts[0] || '';
  const album = metaParts.length >= 2 ? metaParts[1] : null;
  const { artistBrowseId, albumBrowseId } = extractBrowseIdsFromMenu(r.menu?.menuRenderer?.items || []);

  const thumbs = r.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
  const thumbnail = (thumbs[thumbs.length - 1] || thumbs[0])?.url || '';
  const mvType =
    watchEndpoint?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType || '';
  const normalizedMvType = mvType ? mvType.replace(/^MUSIC_VIDEO_TYPE_/, '') : null;

  let itemType;
  if (mvType === 'MUSIC_VIDEO_TYPE_ATV') {
    itemType = 'song';
  } else if (mvType === 'MUSIC_VIDEO_TYPE_OMV' || mvType === 'MUSIC_VIDEO_TYPE_UGC') {
    itemType = 'video';
  } else {
    itemType =
      defaultType === 'song' || defaultType === 'video' || defaultType === 'album'
        ? defaultType
        : inferVideoOrSongType(title, channel, 'song');
  }

  return {
    id,
    title,
    thumbnail,
    duration,
    channel,
    artist_browse_id: artistBrowseId,
    is_playlist: false,
    track_count: null,
    first_video_id: null,
    item_type: itemType,
    music_video_type: normalizedMvType,
    stream_url: null,
    source: null,
    album,
    album_browse_id: albumBrowseId || null,
  };
}

export function parseYtmTwoColumnAlbumItem(r) {
  if (!r) return null;
  const playlistId =
    r?.navigationEndpoint?.browseEndpoint?.browseId ||
    r?.navigationEndpoint?.watchPlaylistEndpoint?.playlistId ||
    null;
  if (!playlistId) return null;

  const title = (r.title?.runs || []).map((x) => x.text || '').join('').trim() || 'Unknown Album';
  const rawParts = (r.subtitle?.runs || [])
    .map((x) => x.text || '')
    .join('')
    .split(/\s*[•·]\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  const parts = rawParts.length > 0 && ALBUM_TYPE_LABEL_RE.test(rawParts[0])
    ? rawParts.slice(1)
    : rawParts;
  const channel = parts.find((p) => !/^\d{4}$/.test(p)) || parts[0] || '';
  const { artistBrowseId } = extractBrowseIdsFromMenu(r.menu?.menuRenderer?.items || []);
  const thumbs = r.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
  const thumbnail = (thumbs[thumbs.length - 1] || thumbs[0])?.url || '';

  return {
    id: playlistId,
    title,
    thumbnail,
    duration: '',
    channel,
    artist_browse_id: artistBrowseId,
    is_playlist: true,
    track_count: null,
    first_video_id: r?.navigationEndpoint?.watchPlaylistEndpoint?.videoId || null,
    item_type: 'album',
    stream_url: null,
    source: null,
    album: null,
  };
}

export function parseYtmSearchResponse(data, searchType = 'song') {
  const sections =
    data?.contents?.tabbedSearchResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer
      ?.contents || [];

  const results = [];
  for (const s of sections) {
    const items = s?.musicShelfRenderer?.contents || [];
    for (const item of items) {
      if (results.length >= 20) break;
      let parsed = null;
      if (item?.musicResponsiveListItemRenderer) {
        parsed =
          searchType === 'album'
            ? parseYtmAlbumItem(item.musicResponsiveListItemRenderer)
            : parseYtmItemWithType(item.musicResponsiveListItemRenderer, searchType || 'song');
      } else if (item?.musicTwoColumnItemRenderer) {
        parsed =
          searchType === 'album'
            ? parseYtmTwoColumnAlbumItem(item.musicTwoColumnItemRenderer)
            : parseYtmTwoColumnSongItem(item.musicTwoColumnItemRenderer, searchType || 'song');
      }
      if (parsed) results.push(parsed);
    }
    if (results.length >= 20) break;
  }
  return results;
}

export async function searchYouTubeMusic(query, searchType = 'song') {
  const params = SEARCH_PARAMS[searchType] || SEARCH_PARAMS.song;
  const data = await ytmSearchPost({ query, params });
  return parseYtmSearchResponse(data, searchType);
}

async function scrapeRegularYouTubeSearch(query, searchType = 'song') {
  let url;
  if (searchType === 'album') {
    url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAw%3D%3D`;
  } else if (searchType === 'video') {
    url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAQ%3D%3D`;
  } else {
    url = `https://www.youtube.com/results?search_query=${encodeURIComponent(`${query} topic`)}`;
  }

  const data = await htmlScrapeLimiter.run(async () => {
    const res = await fetchWithTimeout(url, { headers: YT_HTML_HEADERS }, 15000);
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch {}
      throw new Error(`YouTube search HTTP ${res.status}`);
    }
    const html = await res.text();
    return extractBalancedJson(html, /var ytInitialData\s*=/);
  });
  if (!data) return [];

  const sections =
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
  const results = [];
  const secondarySongResults = [];
  const seen = new Set();
  const wantsLongForm = LONG_FORM_QUERY_RE.test(query);
  const wantsLyrics = /\b(?:lyrics?|lirik)\b/i.test(query);

  for (const sec of sections) {
    const items = sec?.itemSectionRenderer?.contents || [];
    for (const item of items) {
      if (results.length + secondarySongResults.length >= 25) break;

      if (item.videoRenderer && searchType !== 'album') {
        const v = item.videoRenderer;
        const id = v.videoId;
        if (!id || seen.has(id)) continue;
        const title = v.title?.runs?.[0]?.text || 'Unknown';
        const channel = v.ownerText?.runs?.[0]?.text || '';
        const duration = v.lengthText?.simpleText || '';
        const snippetText = (v.detailedMetadataSnippets?.[0]?.snippetText?.runs || [])
          .map((x) => x.text || '')
          .join('');
        const isAutoTopicAudio =
          /-\s*topic$/i.test(channel.trim()) ||
          /^(?:Provided to YouTube|Auto-generated by YouTube)\b/i.test(snippetText.trim());
        if (searchType === 'video' && isAutoTopicAudio) continue;
        if (searchType === 'song' && inferVideoOrSongType(title, channel, 'song') !== 'song') continue;

        seen.add(id);
        const thumbs = v.thumbnail?.thumbnails || [];
        const entry = {
          id,
          title,
          thumbnail: thumbs[0]?.url || '',
          duration,
          channel,
          is_playlist: false,
          track_count: null,
          first_video_id: null,
          item_type: searchType === 'song' ? 'song' : 'video',
          stream_url: null,
          source: null,
          album: null,
          ...(searchType === 'song' && isAutoTopicAudio ? { _is_topic: true } : {}),
        };
        if (searchType === 'song') {
          const isLong = !wantsLongForm && parseDurationSecs(duration) > 600;
          const isDerivative = isKaraokeOrDerivative(title, channel, query);
          const isLyrics = !wantsLyrics && LYRICS_TITLE_RE.test(title);
          if (isLong || isDerivative || isLyrics) {
            secondarySongResults.push(entry);
            continue;
          }
        }
        results.push(entry);
      } else if (item.playlistRenderer && searchType === 'album') {
        const p = item.playlistRenderer;
        const id = p.playlistId;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        results.push({
          id,
          title: p.title?.simpleText || 'Unknown Album',
          thumbnail: p.thumbnails?.[0]?.thumbnails?.[0]?.url || '',
          duration: '',
          channel: p.shortBylineText?.runs?.[0]?.text || '',
          is_playlist: true,
          track_count: p.videoCount || null,
          first_video_id: p.navigationEndpoint?.watchEndpoint?.videoId || null,
          item_type: 'album',
          stream_url: null,
          source: null,
          album: null,
        });
      } else if (item.lockupViewModel && searchType === 'album') {
        const vm = item.lockupViewModel;
        const meta = vm.metadata?.lockupMetadataViewModel;
        const runs = meta?.metadata?.runs || [];
        const ep = runs[0]?.navigationEndpoint?.watchEndpoint;
        const id = ep?.playlistId || vm.contentId || null;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const countRun = runs[0]?.text || '';
        const countMatch = countRun.match(/(\d+)\s+videos?/i);
        results.push({
          id,
          title: meta?.title?.content || 'Unknown Album',
          thumbnail:
            vm.contentImage?.collectionThumbnailViewModel?.primaryThumbnail?.thumbnailViewModel?.image
              ?.sources?.[0]?.url || '',
          duration: '',
          channel: runs[0]?.text?.split('•')?.[0]?.trim() || '',
          is_playlist: true,
          track_count: countMatch ? countMatch[1] : null,
          first_video_id: ep?.videoId || null,
          item_type: 'album',
          stream_url: null,
          source: null,
          album: null,
        });
      }
    }
  }
  if (searchType === 'song') {
    const pool = results.length > 0 ? results : secondarySongResults;
    return rankFallbackSongCandidates(pool, query);
  }
  return results;
}

function isKaraokeOrDerivative(title = '', channel = '', rawQuery = '') {
  const lt = title.toLowerCase();
  const lc = channel.toLowerCase();
  const lq = rawQuery.toLowerCase();
  if (lq.includes('karaoke') || lq.includes('カラオケ') || lq.includes('instrumental')) return false;
  if (/歌っちゃ王|karafun|sing king|生音風カラオケ|カラオケ/.test(lc)) return true;
  for (const phrase of BAD_KARAOKE_PHRASES) {
    if (lt.includes(phrase) && !lq.includes(phrase)) return true;
  }
  if (/[+-]\s*\d{1,2}\s*(key|キー)/i.test(lt)) return true;
  return false;
}

export function scoreSearchCandidate(v, queryWords, rawQuery) {
  const cleanTitle = cleanTitleForMatching(v.title);
  const lowerRaw = (v.title || '').toLowerCase();
  const chLower = (v.channel || '').toLowerCase().replace(/- topic|vevo|official|channel/g, '').trim();
  const chWords = chLower.split(/\s+/).filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  const compactQuery = cleanTitleForMatching(rawQuery).replace(/\s+/g, '');
  const queryCompactWords = queryWords
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean);

  const artistSegments = chLower
    .split(/\s*(?:,|&|\bfeat\.?|\bft\.?)\s*/i)
    .map((s) => s.trim())
    .filter(Boolean);
  const compactSegments = artistSegments
    .map((s) => s.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean);
  const compactChannel = chLower.replace(/[^\p{L}\p{N}]/gu, '');
  if (compactChannel && !compactSegments.includes(compactChannel)) {
    compactSegments.push(compactChannel);
  }

  let matchedTitleWords = 0;
  let matchedChannelWords = 0;

  for (const w of queryWords) {
    if (cleanTitle.includes(w) || lowerRaw.includes(w)) matchedTitleWords++;
    if (w.length >= 3 && !STOPWORDS.has(w) && chWords.some((cw) => cw === w || cw.includes(w) || w.includes(cw))) {
      matchedChannelWords++;
    }
  }

  const exactArtistMatch = compactSegments.some(
    (seg) =>
      (seg.length >= 2 && queryCompactWords.includes(seg)) ||
      (seg.length >= 3 && !STOPWORDS.has(seg) && compactQuery.includes(seg))
  );

  const lq = (rawQuery || '').toLowerCase();
  const isTopic = Boolean(v._is_topic) || /-\s*topic$/i.test((v.channel || '').trim());
  const titleMatched = matchedTitleWords > 0;
  const artistMatched =
    exactArtistMatch || matchedChannelWords > 0 || (chLower.length >= 2 && cleanTitle.includes(chLower));
  const effectiveChannelMatches = exactArtistMatch
    ? Math.max(1, matchedChannelWords)
    : matchedChannelWords;
  let score = Math.max(0, queryWords.length - (matchedTitleWords + effectiveChannelMatches)) * 40;
  if (!titleMatched) score += artistMatched ? 50 : 500;
  if (!artistMatched) score += 500;
  if (exactArtistMatch) score -= 100;
  if (isTopic && (titleMatched || artistMatched)) score -= 120;
  if (parseDurationSecs(v.duration) > 600 && !LONG_FORM_QUERY_RE.test(lq)) score += 1500;
  if (isKaraokeOrDerivative(v.title, v.channel, rawQuery)) score += 1000;
  if (!/\b(?:lyrics?|lirik)\b/i.test(lq) && LYRICS_TITLE_RE.test(lowerRaw)) score += 600;
  if (v.item_type === 'song' && titleMatched && artistMatched) score -= 150;
  else if (v.item_type !== 'song') score += 50;
  return score;
}

export function rankFallbackSongCandidates(candidates = [], query = '') {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  const wantsLongForm = LONG_FORM_QUERY_RE.test(query);
  const wantsLyrics = /\b(?:lyrics?|lirik)\b/i.test(query);
  const primary = [];
  const secondary = [];
  for (const item of candidates) {
    const isLong = !wantsLongForm && parseDurationSecs(item?.duration) > 600;
    const isDerivative = isKaraokeOrDerivative(item?.title, item?.channel, query);
    const isLyrics = !wantsLyrics && LYRICS_TITLE_RE.test(item?.title || '');
    if (isLong || isDerivative || isLyrics) secondary.push(item);
    else primary.push(item);
  }
  const pool = primary.length > 0 ? primary : secondary;
  const queryWords = cleanTitleForMatching(query).split(/\s+/).filter(Boolean);
  const sorted = [...pool].sort(
    (a, b) => scoreSearchCandidate(a, queryWords, query) - scoreSearchCandidate(b, queryWords, query)
  );
  return sorted.map(({ _is_topic, ...rest }) => rest);
}

export async function searchYouTube(query, searchType = 'song') {
  const cleanQuery = cleanTitleForMatching(query);
  const effectiveQuery = (/[\(\[]/.test(query) && cleanQuery) ? cleanQuery : query;
  const queryWords = cleanQuery.split(/\s+/).filter(Boolean);

  if (searchType === 'video') {
    try {
      const scraped = (await scrapeRegularYouTubeSearch(effectiveQuery, 'video')).filter(
        (v) => !v.is_playlist && v.item_type === 'video'
      );
      if (scraped.length > 0) return scraped;
    } catch {}
    return (await searchYouTubeMusic(effectiveQuery, 'video')).filter(
      (v) => !v.is_playlist && v.item_type === 'video'
    );
  }

  if (searchType === 'album') {
    try {
      const ytm = (await searchYouTubeMusic(effectiveQuery, 'album')).filter(
        (v) => v.is_playlist || v.item_type === 'album'
      );
      if (ytm.length > 0) return ytm;
    } catch {}
    return (await scrapeRegularYouTubeSearch(effectiveQuery, 'album')).filter(
      (v) => v.is_playlist || v.item_type === 'album'
    );
  }

  try {
    const ytm = (await searchYouTubeMusic(effectiveQuery, 'song')).filter(
      (v) => !v.is_playlist && v.item_type === 'song'
    );
    if (ytm.length > 0) {
      if (queryWords.length >= 2) {
        ytm.sort((a, b) => scoreSearchCandidate(a, queryWords, query) - scoreSearchCandidate(b, queryWords, query));
      }
      return ytm;
    }
  } catch {}
  const scrapedSongs = (await scrapeRegularYouTubeSearch(effectiveQuery, 'song')).filter(
    (v) => !v.is_playlist && v.item_type === 'song'
  );
  return rankFallbackSongCandidates(scrapedSongs, query);
}

function normArtistKey(v) {
  let ch = (v.channel || '').toLowerCase().replace(/-\s*topic|vevo|official/g, '').trim();
  if (!ch && v.title) {
    const m = v.title.split(/\s+[-~]\s+/);
    if (m.length > 1) ch = m[0].trim().toLowerCase();
  }
  return ch.replace(/[^\p{L}\p{N}]/gu, '');
}

function spaceOutArtistTracks(videos) {
  if (!videos || videos.length <= 2) return videos;
  const pool = [...videos];
  const out = [pool.shift()];
  while (pool.length > 0) {
    const recentKeys = out.slice(-7).map(normArtistKey).filter(Boolean);
    let pickIdx = pool.findIndex((cand) => {
      const ck = normArtistKey(cand);
      if (!ck) return true;
      return !recentKeys.some(
        (rk) => rk === ck || (rk.length > 3 && ck.length > 3 && (rk.includes(ck) || ck.includes(rk)))
      );
    });
    if (pickIdx === -1) pickIdx = 0;
    out.push(pool.splice(pickIdx, 1)[0]);
  }
  return out;
}

export async function getYouTubeMix(videoId) {
  if (!videoId) return [];
  try {
    const data = await ytmPost('next', {
      videoId,
      playlistId: `RDAMVM${videoId}`,
      isAudioOnly: true,
    });
    const contents =
      data?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer?.watchNextTabbedResultsRenderer
        ?.tabs?.[0]?.tabRenderer?.content?.musicQueueRenderer?.content?.playlistPanelRenderer?.contents || [];
    const videos = [];
    let mixRank = 0;
    for (const item of contents) {
      if (videos.length >= 50) break;
      const r = item.playlistPanelVideoRenderer;
      if (!r?.videoId) continue;
      const rank = mixRank++;
      const title = r.title?.runs?.[0]?.text || r.title?.simpleText || 'Unknown';
      const bylineRuns = r.longBylineText?.runs || r.shortBylineText?.runs || [];
      const channel = bylineRuns[0]?.text || '';
      const artistBrowseId = extractArtistBrowseIdFromRuns(bylineRuns, channel);
      const albumMeta = extractAlbumFromRuns(bylineRuns);
      const duration = r.lengthText?.runs?.[0]?.text || r.lengthText?.simpleText || '';
      if (r.videoId !== videoId) {
        if (isKaraokeOrDerivative(title, channel, '')) continue;
        const durSecs = parseDurationSecs(duration);
        if (durSecs > 0 && (durSecs < 90 || durSecs > 600)) continue;
      }
      const thumbs = r.thumbnail?.thumbnails || [];
      videos.push({
        id: r.videoId,
        title,
        thumbnail: (thumbs[thumbs.length - 1] || thumbs[0])?.url || '',
        duration,
        channel,
        artist_browse_id: artistBrowseId,
        album: albumMeta.album || null,
        album_browse_id: albumMeta.albumBrowseId || null,
        is_playlist: false,
        item_type: inferVideoOrSongType(title, channel, 'song'),
        mix_rank: rank,
      });
    }
    if (videos.length > 0) return spaceOutArtistTracks(videos);
  } catch {}

  const url = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&list=RD${encodeURIComponent(videoId)}`;
  const contents = await htmlScrapeLimiter.run(async () => {
    const res = await fetchWithTimeout(url, { headers: YT_HTML_HEADERS }, 15000);
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch {}
      return [];
    }
    const html = await res.text();
    const playlistBox = extractBalancedJson(html, /"playlist"\s*:\s*\{\s*"playlist"\s*:\s*\{/);
    if (Array.isArray(playlistBox?.playlist?.contents) && playlistBox.playlist.contents.length > 0) {
      return playlistBox.playlist.contents;
    }
    const data = extractBalancedJson(html, /var ytInitialData\s*=/);
    return data?.contents?.twoColumnWatchNextResults?.playlist?.playlist?.contents || [];
  });
  const videos = [];
  let mixRank = 0;
  for (const item of contents) {
    if (videos.length >= 25) break;
    const r = item.playlistPanelVideoRenderer;
    if (!r?.videoId) continue;
    const rank = mixRank++;
    const title = r.title?.runs?.[0]?.text || r.title?.simpleText || 'Unknown';
    const bylineRuns = r.longBylineText?.runs || r.shortBylineText?.runs || [];
    const channel = bylineRuns[0]?.text || '';
    const artistBrowseId = extractArtistBrowseIdFromRuns(bylineRuns, channel);
    const duration = r.lengthText?.simpleText || '';
    if (r.videoId !== videoId) {
      if (isKaraokeOrDerivative(title, channel, '')) continue;
      const durSecs = parseDurationSecs(duration);
      if (durSecs > 0 && (durSecs < 90 || durSecs > 600)) continue;
    }
    videos.push({
      id: r.videoId,
      title,
      thumbnail: r.thumbnail?.thumbnails?.[0]?.url || '',
      duration,
      channel,
      artist_browse_id: artistBrowseId,
      is_playlist: false,
      item_type: channel.toLowerCase().endsWith('- topic') ? 'song' : 'video',
      mix_rank: rank,
    });
  }
  return spaceOutArtistTracks(videos);
}

function extractYtmBrowseTracks(browsePayload, meta = {}) {
  const {
    headerTitle = '',
    headerArtist = '',
    headerArtistBrowseId = null,
    headerThumb = '',
    albumBrowseId = null,
  } = meta;
  const items =
    browsePayload?.contents?.twoColumnBrowseResultsRenderer?.secondaryContents?.sectionListRenderer
      ?.contents?.[0]?.musicPlaylistShelfRenderer?.contents ||
    browsePayload?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
      ?.sectionListRenderer?.contents?.[0]?.musicPlaylistShelfRenderer?.contents ||
    browsePayload?.contents?.twoColumnBrowseResultsRenderer?.secondaryContents?.sectionListRenderer
      ?.contents?.[0]?.musicShelfRenderer?.contents ||
    browsePayload?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
      ?.sectionListRenderer?.contents?.[0]?.musicShelfRenderer?.contents ||
    [];

  const tracks = [];
  for (const item of items) {
    if (tracks.length >= 200) break;
    const parsed = parseYtmItemWithType(item?.musicResponsiveListItemRenderer, 'song');
    if (!parsed) continue;
    if (headerArtist && (!parsed.channel || parsed.channel === 'Unknown Artist')) {
      parsed.channel = headerArtist;
    }
    if (!parsed.artist_browse_id && headerArtistBrowseId) {
      if (!headerArtist || parsed.channel?.toLowerCase().includes(headerArtist.toLowerCase())) {
        parsed.artist_browse_id = headerArtistBrowseId;
      }
    }
    if (
      headerTitle &&
      (!parsed.album || (headerArtist && parsed.album.toLowerCase() === headerArtist.toLowerCase()))
    ) {
      parsed.album = headerTitle;
    }
    if (!parsed.thumbnail && headerThumb) {
      parsed.thumbnail = headerThumb;
    }
    if (albumBrowseId && !parsed.album_browse_id) {
      parsed.album_browse_id = albumBrowseId;
    }
    tracks.push(parsed);
  }
  return tracks;
}

export async function getYouTubePlaylist(playlistId, firstVideoId = '') {
  if (!playlistId) return [];
  try {
    const browseId =
      playlistId.startsWith('VL') || playlistId.startsWith('MPRE') ? playlistId : `VL${playlistId}`;
    const data = await ytmPost('browse', { browseId });
    const hdr =
      data?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
        ?.sectionListRenderer?.contents?.[0]?.musicResponsiveHeaderRenderer ||
      data?.header?.musicDetailHeaderRenderer ||
      null;
    const headerTitle = (hdr?.title?.runs || []).map((r) => r.text).join('').trim();
    const headerArtist = (hdr?.straplineTextOne?.runs || []).map((r) => r.text).join('').trim();
    const headerArtistBrowseId = extractArtistBrowseIdFromRuns(
      hdr?.straplineTextOne?.runs || [],
      headerArtist
    );
    const hdrThumbs = hdr?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
    const headerThumb = (hdrThumbs[hdrThumbs.length - 1] || hdrThumbs[0])?.url || '';
    const meta = {
      headerTitle,
      headerArtist,
      headerArtistBrowseId,
      headerThumb,
      albumBrowseId: browseId.startsWith('MPRE') ? browseId : null,
    };

    if (browseId.startsWith('MPRE')) {
      const audioPlaylistId = extractAudioPlaylistIdFromAlbumBrowse(data);
      if (audioPlaylistId) {
        try {
          const audioData = await ytmPost('browse', { browseId: `VL${audioPlaylistId}` });
          const audioTracks = extractYtmBrowseTracks(audioData, meta);
          if (audioTracks.length > 0) return audioTracks;
        } catch {}
      }
    }

    const tracks = extractYtmBrowseTracks(data, meta);
    if (tracks.length > 0) return tracks;
  } catch {}

  const url = firstVideoId
    ? `https://www.youtube.com/watch?v=${encodeURIComponent(firstVideoId)}&list=${encodeURIComponent(playlistId)}`
    : `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`;
  const data = await htmlScrapeLimiter.run(async () => {
    const res = await fetchWithTimeout(url, { headers: YT_HTML_HEADERS }, 15000);
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch {}
      return null;
    }
    const html = await res.text();
    return extractBalancedJson(html, /var ytInitialData\s*=/);
  });
  if (!data) return [];

  const panelItems = data?.contents?.twoColumnWatchNextResults?.playlist?.playlist?.contents || [];
  const tracks = [];
  if (panelItems.length > 0) {
    for (const item of panelItems) {
      if (tracks.length >= 200) break;
      const r = item.playlistPanelVideoRenderer;
      if (!r?.videoId) continue;
      const channel = r.shortBylineText?.runs?.[0]?.text || '';
      tracks.push({
        id: r.videoId,
        title: r.title?.simpleText || r.title?.runs?.[0]?.text || 'Unknown',
        thumbnail: r.thumbnail?.thumbnails?.[0]?.url || '',
        duration: r.lengthText?.simpleText || '',
        channel,
        is_playlist: false,
        item_type: channel.toLowerCase().endsWith('- topic') ? 'song' : 'video',
      });
    }
    return tracks;
  }

  const listItems =
    data?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer
      ?.contents?.[0]?.itemSectionRenderer?.contents?.[0]?.playlistVideoListRenderer?.contents || [];
  for (const item of listItems) {
    if (tracks.length >= 200) break;
    const r = item.playlistVideoRenderer;
    if (!r?.videoId) continue;
    const channel = r.shortBylineText?.runs?.[0]?.text || '';
    tracks.push({
      id: r.videoId,
      title: r.title?.runs?.[0]?.text || 'Unknown',
      thumbnail: r.thumbnail?.thumbnails?.[0]?.url || '',
      duration: r.lengthText?.simpleText || '',
      channel,
      is_playlist: false,
      item_type: channel.toLowerCase().endsWith('- topic') ? 'song' : 'video',
    });
  }
  return tracks;
}

export async function getSpotifyPlaylist(playlistId) {
  const url = `https://open.spotify.com/embed/playlist/${encodeURIComponent(playlistId)}`;
  const res = await fetchWithTimeout(
    url,
    { headers: { 'User-Agent': YT_HTML_UA, 'Accept-Language': 'en-US,en;q=0.9' } },
    15000
  );
  if (!res.ok) throw new Error(`Spotify embed HTTP ${res.status}`);
  const html = await res.text();
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) throw new Error('Spotify embed __NEXT_DATA__ not found');
  const nextData = JSON.parse(m[1]);
  const list = nextData?.props?.pageProps?.state?.data?.entity?.trackList || [];
  return list.map((t) => {
    const title = t.title || '';
    const artist = t.subtitle || '';
    const searchTitle = cleanSpotifyTitle(title) || title;
    return {
      title,
      artist,
      query: `${searchTitle} ${artist}`.trim(),
      duration_ms: Number(t.duration) || 0,
    };
  });
}

export async function getPlaylistTitle(platform, playlistId) {
  if (platform === 'spotify') {
    try {
      const res = await fetchWithTimeout(
        `https://open.spotify.com/embed/playlist/${encodeURIComponent(playlistId)}`,
        { headers: { 'User-Agent': YT_HTML_UA } },
        10000
      );
      if (!res.ok) {
        try { await res.body?.cancel?.(); } catch {}
      } else {
        const html = await res.text();
        const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
        if (m) {
          const nextData = JSON.parse(m[1]);
          const name = nextData?.props?.pageProps?.state?.data?.entity?.name;
          if (name) return detachString(name);
        }
      }
    } catch {}
    return 'Imported Spotify Playlist';
  }

  try {
    const title = await htmlScrapeLimiter.run(async () => {
      const res = await fetchWithTimeout(
        `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`,
        { headers: YT_HTML_HEADERS },
        10000
      );
      if (!res.ok) {
        try { await res.body?.cancel?.(); } catch {}
        return '';
      }
      const html = await res.text();
      const data = extractBalancedJson(html, /var ytInitialData\s*=/);
      return data?.header?.playlistHeaderRenderer?.title?.simpleText || '';
    });
    if (title) return detachString(title);
  } catch {}
  return 'Imported YouTube Playlist';
}

const SUPPORTED_KWORB_REGIONS = new Set([
  'global', 'id', 'us', 'gb', 'jp', 'kr', 'my', 'sg', 'ph',
  'th', 'vn', 'in', 'au', 'br', 'de', 'fr', 'ca', 'mx', 'tw',
]);

const KWORB_CHART_TTL_MS = 15 * 60 * 1000;
const SPOTIFY_THUMB_TTL_MS = 24 * 60 * 60 * 1000;
const SPOTIFY_THUMB_CACHE_MAX = 2000;
const kworbChartCache = new Map();
const kworbChartInFlight = new Map();
const spotifyThumbCache = new Map();

function setSpotifyThumbCache(spotifyId, url) {
  const cleanId = detachString(spotifyId);
  const cleanUrl = detachString(url);
  if (spotifyThumbCache.has(cleanId)) spotifyThumbCache.delete(cleanId);
  spotifyThumbCache.set(cleanId, { url: cleanUrl, ts: Date.now() });
  if (spotifyThumbCache.size > SPOTIFY_THUMB_CACHE_MAX) {
    const oldest = spotifyThumbCache.keys().next().value;
    if (oldest !== undefined) spotifyThumbCache.delete(oldest);
  }
}

async function fetchSpotifyTrackThumbnail(spotifyId) {
  if (!spotifyId) return null;
  const cached = spotifyThumbCache.get(spotifyId);
  if (cached && Date.now() - cached.ts < SPOTIFY_THUMB_TTL_MS) {
    return cached.url;
  }
  try {
    const res = await fetchWithTimeout(
      `https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/track/${spotifyId}`)}`,
      { headers: { 'User-Agent': YTM_UA, Accept: 'application/json' } },
      2500
    );
    if (!res.ok) return null;
    const data = await res.json();
    const thumb = typeof data?.thumbnail_url === 'string' && data.thumbnail_url.trim()
      ? data.thumbnail_url.trim()
      : null;
    if (thumb) setSpotifyThumbCache(spotifyId, thumb);
    return thumb;
  } catch {
    return null;
  }
}

async function enrichTracksWithThumbnails(tracks, concurrency = 12) {
  const pending = tracks.filter((t) => t.spotify_id);
  if (pending.length === 0) return;

  let cursor = 0;
  const worker = async () => {
    while (cursor < pending.length) {
      const item = pending[cursor++];
      item.thumbnail = await fetchSpotifyTrackThumbnail(item.spotify_id);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, worker));
}

function formatCompactPlays(count) {
  const n = Number(count);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n >= 1e9) {
    const val = n / 1e9;
    return `${val >= 10 ? Math.round(val) : Number(val.toFixed(1))}B plays`;
  }
  if (n >= 1e6) {
    const val = n / 1e6;
    return `${val >= 10 ? Math.round(val) : Number(val.toFixed(1))}M plays`;
  }
  if (n >= 1e3) {
    const val = n / 1e3;
    return `${val >= 10 ? Math.round(val) : Number(val.toFixed(1))}K plays`;
  }
  return `${Math.round(n)} plays`;
}

export async function getKworbChart(region = 'id') {
  const clean = String(region || 'id').trim().toLowerCase().replace(/[^a-z]/g, '');
  const code = SUPPORTED_KWORB_REGIONS.has(clean) ? clean : 'id';

  const cached = kworbChartCache.get(code);
  if (cached && Date.now() - cached.ts < KWORB_CHART_TTL_MS) {
    return cached.tracks;
  }

  if (kworbChartInFlight.has(code)) {
    return kworbChartInFlight.get(code);
  }

  const job = (async () => {
    const url = `https://kworb.net/spotify/country/${code}_daily.html`;
    const res = await fetchWithTimeout(
      url,
      { headers: { 'User-Agent': YTM_UA, 'Accept-Language': 'en-US,en;q=0.9' } },
      15000
    );
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch {}
      throw new Error(`Kworb HTTP ${res.status}`);
    }
    const html = await res.text();

    const tracks = [];
    const rowRe = /<tr>([\s\S]*?)<\/tr>/g;
    let rowMatch;
    while ((rowMatch = rowRe.exec(html)) !== null && tracks.length < 50) {
      const rowHtml = rowMatch[1];
      const cellMatch = rowHtml.match(/<td class="text mp"><div>([\s\S]*?)<\/div><\/td>/);
      if (!cellMatch) continue;
      const cellHtml = cellMatch[1];
      const raw = detachString(decodeHtmlEntities(cellHtml.replace(/<[^>]*>/g, ' ').replace(/[\n\r]/g, ' ')));
      if (!raw) continue;
      const dashIdx = raw.indexOf(' - ');
      const artist = dashIdx !== -1 ? detachString(raw.slice(0, dashIdx).trim()) : '';
      const title = dashIdx !== -1 ? detachString(raw.slice(dashIdx + 3).trim()) : raw;
      const spotifyMatch = cellHtml.match(/\/track\/([a-zA-Z0-9]+)\.html/);
      const tds = [...rowHtml.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) =>
        decodeHtmlEntities(m[1].replace(/<[^>]*>/g, ' ').replace(/[\n\r]/g, ' ')).trim()
      );
      const dailyNum = parseInt(String(tds[6] || '').replace(/,/g, ''), 10);
      const totalNum = parseInt(String(tds[tds.length - 1] || '').replace(/,/g, ''), 10);
      const totalStreams = Number.isFinite(totalNum) && totalNum > 0 ? totalNum : null;
      const dailyStreams = Number.isFinite(dailyNum) && dailyNum > 0 ? dailyNum : null;
      tracks.push({
        rank: tracks.length + 1,
        artist,
        title,
        query: raw,
        spotify_id: spotifyMatch?.[1] ? detachString(spotifyMatch[1]) : null,
        thumbnail: null,
        total_streams: totalStreams,
        daily_streams: dailyStreams,
        plays: formatCompactPlays(totalStreams),
      });
    }

    await enrichTracksWithThumbnails(tracks);
    kworbChartCache.set(code, { tracks, ts: Date.now() });
    return tracks;
  })();

  kworbChartInFlight.set(code, job);
  try {
    return await job;
  } finally {
    kworbChartInFlight.delete(code);
  }
}

export async function getVideoAlbumInfo(videoId) {
  if (!videoId) return { album: '', artist: '', album_browse_id: '', album_playlist_id: '' };

  let album = '';
  let artist = '';
  let albumBrowseId = '';
  let albumPlaylistId = '';

  try {
    const nextData = await ytmPost('next', { videoId });
    const panelContents =
      nextData?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer
        ?.watchNextTabbedResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.musicQueueRenderer
        ?.content?.playlistPanelRenderer?.contents || [];
    const panel =
      panelContents.find((item) => item?.playlistPanelVideoRenderer?.videoId === videoId)
        ?.playlistPanelVideoRenderer ||
      panelContents[0]?.playlistPanelVideoRenderer ||
      null;
    const bylineRuns = panel?.longBylineText?.runs || panel?.shortBylineText?.runs || [];
    const albumMeta = extractAlbumFromRuns(bylineRuns);
    if (albumMeta.albumBrowseId) {
      const artistRuns = [];
      for (const run of bylineRuns) {
        const txt = String(run?.text || '');
        if (txt.includes('•') || txt.includes('·')) break;
        artistRuns.push(txt);
      }
      const nextArtist = (
        artistRuns.join('').trim() ||
        (panel?.shortBylineText?.runs || []).map((r) => r.text || '').join('').trim()
      )
        .replace(/\s*-\s*Topic$/i, '')
        .trim();
      albumBrowseId = detachString(albumMeta.albumBrowseId);
      if (albumMeta.album) album = detachString(albumMeta.album);
      if (nextArtist) artist = detachString(nextArtist);
      if (album && albumBrowseId) {
        return {
          album,
          artist: artist || '',
          album_browse_id: albumBrowseId,
          album_playlist_id: '',
        };
      }
    }
  } catch {}

  try {
    const extracted = await htmlScrapeLimiter.run(async () => {
      const res = await fetchWithTimeout(
        `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
        { headers: YT_HTML_HEADERS },
        10000
      );
      if (!res.ok) {
        try { await res.body?.cancel?.(); } catch {}
        return null;
      }
      const html = await res.text();
      const olakMatch = html.match(/OLAK5uy_[a-zA-Z0-9_-]+/);
      let localPlaylistId = olakMatch ? detachString(olakMatch[0]) : '';

      const details = extractBalancedJson(html, /"videoDetails"\s*:\s*\{/);
      const micro =
        !details || !details.shortDescription
          ? extractBalancedJson(html, /"playerMicroformatRenderer"\s*:\s*\{/)
          : null;
      let localArtist = detachString(
        (details?.author || micro?.ownerChannelName || '').replace(/\s*-\s*Topic$/i, '').trim()
      );

      const desc = details?.shortDescription || micro?.description?.simpleText || '';
      const descMatch = desc.match(
        /(?:Auto-generated by YouTube\.|Provided to YouTube by)[\s\S]*?\n\n([^\n·]+)[\s\S]*?\n\n([^\n]+)\n/
      );
      let localAlbum = descMatch ? detachString((descMatch[2] || '').trim()) : '';

      const cardRenderers = extractAllBalancedJson(html, /"horizontalCardListRenderer"\s*:\s*\{/g, 6);
      for (const renderer of cardRenderers) {
        const cards = renderer?.cards || [];
        for (const c of cards) {
          const m = c?.videoAttributeViewModel;
          if (!m) continue;
          if (!localAlbum && m.secondarySubtitle?.content) {
            localAlbum = detachString(m.secondarySubtitle.content.trim());
          }
          if (m.subtitle && (!localArtist || /vevo$/i.test(localArtist))) {
            localArtist = detachString(m.subtitle.trim());
          }
          if (!localPlaylistId) {
            const cardPid =
              m.secondarySubtitle?.commandRuns?.[0]?.onTap?.innertubeCommand?.watchPlaylistEndpoint?.playlistId;
            if (cardPid) localPlaylistId = detachString(cardPid);
          }
        }
      }

      return {
        album: localAlbum,
        artist: localArtist,
        albumPlaylistId: localPlaylistId,
      };
    });

    if (extracted) {
      if (!album) album = extracted.album || '';
      if (!artist) artist = extracted.artist || '';
      albumPlaylistId = extracted.albumPlaylistId || '';
    }
  } catch {}

  if (!album || !albumBrowseId) {
    try {
      const searchRes = await searchYouTubeMusic(videoId, 'song');
      if (!album && searchRes[0]?.album) album = detachString(searchRes[0].album);
      if (!albumBrowseId && searchRes[0]?.album_browse_id) {
        albumBrowseId = detachString(searchRes[0].album_browse_id);
      }
      if (!artist && searchRes[0]?.channel) artist = detachString(searchRes[0].channel);
    } catch {}
  }

  return {
    album: album || '',
    artist: artist || '',
    album_browse_id: albumBrowseId || '',
    album_playlist_id: albumPlaylistId || '',
  };
}

function parseArtistSong(c, defaultArtist = '') {
  const r = c?.musicResponsiveListItemRenderer || c;
  if (!r) return null;
  const col0Runs = r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
  const id =
    r.playlistItemData?.videoId ||
    r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint
      ?.watchEndpoint?.videoId ||
    col0Runs[0]?.navigationEndpoint?.watchEndpoint?.videoId;
  if (!id) return null;

  const title = col0Runs[0]?.text || 'Unknown';
  const col1Runs = r.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
  const artist = col1Runs.map((x) => x.text || '').join('').trim() || defaultArtist;
  const artistBrowseId = extractArtistBrowseIdFromRuns(col1Runs, artist);

  let plays = null;
  let album = null;
  let albumId = null;
  let albumPlaylistId = null;

  for (const colIdx of [2, 3]) {
    const runs = r.flexColumns?.[colIdx]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
    const text = runs.map((x) => x.text || '').join('').trim();
    if (!text) continue;
    if (/play|view/i.test(text)) {
      plays = text;
    } else if (!album) {
      album = text;
    }
    for (const run of runs) {
      const browse = run.navigationEndpoint?.browseEndpoint;
      const pid = run.navigationEndpoint?.watchEndpoint?.playlistId;
      if (pid && pid.startsWith('OLAK5uy_')) albumPlaylistId = pid;
      if (browse?.browseId && browse.browseId.startsWith('MPREb_')) albumId = browse.browseId;
    }
  }

  const duration =
    r.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text?.runs?.[0]?.text || null;
  const thumbs = r.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
  const thumbnail = (thumbs[thumbs.length - 1] || thumbs[0])?.url || '';

  return {
    id,
    title,
    artist,
    artist_browse_id: artistBrowseId,
    plays,
    album,
    album_id: albumId,
    album_playlist_id: albumPlaylistId,
    duration,
    thumbnail,
  };
}

function normArtistToken(v) {
  return String(v || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function songArtistMatches(candChannel, targetArtist) {
  const normTarget = normArtistToken(targetArtist);
  const normCand = normArtistToken(candChannel);
  if (!normTarget || !normCand) return false;
  if (normCand === normTarget) return true;
  const parts = normCand.split(/\s*(?:,|&|feat\.?|ft\.?|x)\s*/i).map((p) => p.trim());
  return parts.includes(normTarget);
}

async function resolveArtistBrowseIdFromContext(artistName, context = {}) {
  const videoId = String(context?.videoId || '').trim();
  const trackTitle = String(context?.trackTitle || '').trim();
  const album = String(context?.album || '').trim();

  // 1. Direct YTM `next` lookup for YouTube video IDs (carries exact MUSIC_PAGE_TYPE_ARTIST browseId)
  if (/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    try {
      const nextData = await ytmPost('next', { videoId, isAudioOnly: true });
      const panelItems =
        nextData?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer
          ?.watchNextTabbedResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.musicQueueRenderer
          ?.content?.playlistPanelRenderer?.contents || [];
      const matchItem =
        panelItems.find((it) => it?.playlistPanelVideoRenderer?.videoId === videoId) ||
        panelItems[0];
      const r = matchItem?.playlistPanelVideoRenderer;
      const bylineRuns = r?.longBylineText?.runs || r?.shortBylineText?.runs || [];
      const fromNext = extractArtistBrowseIdFromRuns(bylineRuns, artistName);
      if (fromNext) return fromNext;
    } catch {}
  }

  // 2. Contextual YTM song search (handles Monochrome IDs & older cached queue items)
  if (trackTitle) {
    try {
      const q = `${artistName} ${trackTitle}${album ? ` ${album}` : ''}`.trim();
      const songs = await searchYouTubeMusic(q, 'song');
      const normTitle = normArtistToken(trackTitle);
      const normAlbum = normArtistToken(album);
      const rawTarget = String(artistName || '').trim();

      let bestId = null;
      let bestScore = -1;
      for (const s of songs) {
        if (!s?.artist_browse_id) continue;
        if (!songArtistMatches(s.channel, artistName)) continue;

        const sTitle = normArtistToken(s.title);
        const sAlbum = normArtistToken(s.album);
        let score = 0;
        if (sTitle === normTitle) score += 10;
        else if (sTitle.includes(normTitle) || normTitle.includes(sTitle)) score += 5;
        else continue;

        if (normAlbum && sAlbum && (sAlbum === normAlbum || sAlbum.includes(normAlbum))) score += 6;
        if (String(s.channel || '').trim() === rawTarget) score += 4;
        if (normArtistToken(s.channel) === normArtistToken(artistName)) score += 3;

        if (score > bestScore) {
          bestScore = score;
          bestId = s.artist_browse_id;
        }
      }
      if (bestId) return bestId;
    } catch {}
  }

  return null;
}

export function extractYtmArtistSearchMatch(searchData, artistName = '') {
  const sections =
    searchData?.contents?.tabbedSearchResultsRenderer?.tabs?.[0]?.tabRenderer?.content
      ?.sectionListRenderer?.contents || [];
  const candidates = [];
  for (const s of sections) {
    const items = s?.musicShelfRenderer?.contents || [];
    for (const it of items) {
      if (it?.musicResponsiveListItemRenderer) {
        const r = it.musicResponsiveListItemRenderer;
        const name =
          r?.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.text || '';
        const browseId =
          r?.navigationEndpoint?.browseEndpoint?.browseId ||
          r?.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]
            ?.navigationEndpoint?.browseEndpoint?.browseId ||
          null;
        const thumbs = r?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
        const avatar = (thumbs[thumbs.length - 1] || thumbs[0])?.url || null;
        if (browseId || name) candidates.push({ name, browseId, avatar });
      } else if (it?.musicTwoColumnItemRenderer) {
        const r = it.musicTwoColumnItemRenderer;
        const name = (r?.title?.runs || []).map((x) => x.text || '').join('').trim();
        const browseId = r?.navigationEndpoint?.browseEndpoint?.browseId || null;
        const thumbs = r?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
        const avatar = (thumbs[thumbs.length - 1] || thumbs[0])?.url || null;
        if (browseId || name) candidates.push({ name, browseId, avatar });
      }
    }
  }
  if (candidates.length === 0) return null;
  const target = String(artistName || '').trim();
  const targetLower = target.toLowerCase();
  return (
    candidates.find((c) => c.name.trim() === target && c.browseId) ||
    candidates.find((c) => c.name.trim().toLowerCase() === targetLower && c.browseId) ||
    candidates.find((c) => Boolean(c.browseId)) ||
    candidates[0]
  );
}

export async function getArtistDetails(artistName, artistBrowseId = null, context = {}) {
  let browseId = artistBrowseId || null;
  let searchAvatar = null;

  if (!browseId && (context?.videoId || context?.trackTitle)) {
    browseId = await resolveArtistBrowseIdFromContext(artistName, context);
  }

  if (!browseId) {
    const searchData = await ytmSearchPost({
      query: artistName,
      params: 'EgWKAQIgAWoOEAQQAxAFEAkQEBAKEBU%3D',
    });
    const picked = extractYtmArtistSearchMatch(searchData, artistName);
    browseId = picked?.browseId || null;
    searchAvatar = picked?.avatar || null;
  }

  if (!browseId) throw new Error(`Artist not found: ${artistName}`);

  const browseData = await ytmPost('browse', { browseId });
  const header =
    browseData?.header?.musicImmersiveHeaderRenderer ||
    browseData?.header?.musicVisualHeaderRenderer ||
    browseData?.header?.musicHeaderRenderer;

  const resolvedName = header?.title?.runs?.[0]?.text || artistName;
  const hThumbs = header?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
  const bgImg = (hThumbs[hThumbs.length - 1] || hThumbs[0])?.url || searchAvatar;
  const subscribers =
    header?.subscriptionButton?.subscribeButtonRenderer?.subscriberCountText?.runs?.[0]?.text || null;
  const monthlyAudience = header?.monthlyListenerCount?.runs?.[0]?.text || null;

  let description =
    header?.description?.runs?.map((r) => r.text).join('') || header?.description?.simpleText || null;

  const sections =
    browseData?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
      ?.sectionListRenderer?.contents || [];

  let topSongs = [];
  let topSongsPlaylistId = null;

  for (const sec of sections) {
    if (!description && sec.musicDescriptionShelfRenderer) {
      const dr = sec.musicDescriptionShelfRenderer.description;
      description = dr?.runs?.map((r) => r.text).join('') || dr?.simpleText || null;
    }
    const shelf = sec.musicShelfRenderer;
    const shelfTitle = shelf?.title?.runs?.[0]?.text?.toLowerCase() || '';
    if (shelf && (shelfTitle.includes('song') || shelfTitle.includes('top')) && topSongs.length === 0) {
      topSongsPlaylistId = shelf.bottomEndpoint?.browseEndpoint?.browseId || null;
      topSongs = (shelf.contents || [])
        .map((c) => parseArtistSong(c, resolvedName))
        .filter(Boolean)
        .map((song) => ({
          ...song,
          artist_browse_id:
            song.artist_browse_id ||
            (songArtistMatches(song.artist || resolvedName, resolvedName) ? browseId : null),
        }));
    }
  }

  if (topSongs.length === 0) {
    const fallback = (await searchYouTubeMusic(resolvedName, 'song')).slice(0, 10);
    topSongs = fallback.map((v) => ({
      id: v.id,
      title: v.title,
      artist: v.channel || resolvedName,
      artist_browse_id:
        v.artist_browse_id ||
        (songArtistMatches(v.channel || resolvedName, resolvedName) ? browseId : null),
      plays: null,
      album: v.album || null,
      album_id: null,
      album_playlist_id: null,
      duration: v.duration || null,
      thumbnail: v.thumbnail,
    }));
  }

  return {
    name: resolvedName,
    browse_id: browseId,
    background_image: bgImg,
    avatar: searchAvatar || bgImg,
    subscribers,
    monthly_audience: monthlyAudience,
    description,
    top_songs: topSongs,
    top_songs_playlist_id: topSongsPlaylistId,
  };
}

export async function getArtistTopSongs(playlistId) {
  if (!playlistId) return [];
  const browseId = playlistId.startsWith('VL') ? playlistId : `VL${playlistId}`;
  try {
    const data = await ytmPost('browse', { browseId });
    const items =
      data?.contents?.twoColumnBrowseResultsRenderer?.secondaryContents?.sectionListRenderer?.contents?.[0]
        ?.musicPlaylistShelfRenderer?.contents ||
      data?.contents?.twoColumnBrowseResultsRenderer?.secondaryContents?.sectionListRenderer?.contents?.[0]
        ?.musicShelfRenderer?.contents ||
      data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer
        ?.contents?.[0]?.musicPlaylistShelfRenderer?.contents ||
      data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer
        ?.contents?.[0]?.musicShelfRenderer?.contents ||
      [];
    const songs = items.map((it) => parseArtistSong(it, '')).filter(Boolean);
    if (songs.length > 0) return songs;
  } catch {}

  const fallback = await getYouTubePlaylist(playlistId.replace(/^VL/, ''), '');
  return fallback.map((v) => ({
    id: v.id,
    title: v.title,
    artist: v.channel,
    plays: null,
    album: v.album || null,
    album_id: null,
    album_playlist_id: null,
    duration: v.duration || null,
    thumbnail: v.thumbnail,
  }));
}

let cachedYtVisitorData = null;
let cachedYtVisitorTs = 0;
const YT_VISITOR_TTL_MS = 30 * 60 * 1000;

/**
 * Select the best adaptive audio format and progressive mp4a fallback from streamingData.
 */
export function selectPlayableAudioFormat(streamingData, { preferProgressive = false } = {}) {
  const adaptiveList = Array.isArray(streamingData?.adaptiveFormats) ? streamingData.adaptiveFormats : [];
  const progressiveList = Array.isArray(streamingData?.formats) ? streamingData.formats : [];

  const audioFormats = adaptiveList
    .filter((f) => f?.url && String(f.mimeType || '').startsWith('audio/'))
    .sort((a, b) => {
      const aM4a = String(a.mimeType).includes('audio/mp4') ? 1 : 0;
      const bM4a = String(b.mimeType).includes('audio/mp4') ? 1 : 0;
      if (aM4a !== bM4a) return bM4a - aM4a;
      return (b.bitrate || 0) - (a.bitrate || 0);
    });

  const progressiveFormats = progressiveList
    .filter((f) => f?.url && String(f.mimeType || '').includes('mp4a'))
    .sort((a, b) => {
      const aItag18 = Number(a.itag) === 18 ? 1 : 0;
      const bItag18 = Number(b.itag) === 18 ? 1 : 0;
      if (aItag18 !== bItag18) return bItag18 - aItag18;
      return (a.bitrate || 0) - (b.bitrate || 0);
    });

  const adaptive = audioFormats[0] || null;
  const progressive = progressiveFormats[0] || null;
  const chosen = preferProgressive ? progressive || adaptive : adaptive || progressive;
  return { adaptive, progressive, chosen };
}

async function getYouTubeVisitorData() {
  if (cachedYtVisitorData && Date.now() - cachedYtVisitorTs < YT_VISITOR_TTL_MS) {
    return cachedYtVisitorData;
  }
  try {
    const res = await fetchWithTimeout(
      'https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': YTM_UA,
        },
        body: JSON.stringify({
          context: {
            client: { clientName: 'WEB', clientVersion: '2.20250312.04.00', hl: 'en', gl: 'US' },
          },
        }),
      },
      4500
    );
    if (res.ok) {
      const data = await res.json();
      const vd = data?.responseContext?.visitorData;
      if (vd) {
        cachedYtVisitorData = String(vd);
        cachedYtVisitorTs = Date.now();
        return cachedYtVisitorData;
      }
    }
  } catch {}
  return cachedYtVisitorData || null;
}

export async function extractYouTubeAudioUrl(
  videoId,
  { excludeClients = [], preferProgressive = true } = {}
) {
  if (!videoId) throw new Error('Missing videoId');

  const excluded = new Set(Array.isArray(excludeClients) ? excludeClients : []);
  const visitorData = await getYouTubeVisitorData();

  // 1. Try InnerTube ANDROID (exposes progressive itag 18 that never 403s past 1 MiB) then IOS / ANDROID_VR
  const clients = [
    {
      clientId: '3',
      clientName: 'ANDROID',
      clientVersion: '20.10.38',
      deviceMake: 'Google',
      deviceModel: 'Pixel 8',
      osName: 'Android',
      osVersion: '14',
      ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip',
    },
    {
      clientId: '5',
      clientName: 'IOS',
      clientVersion: '20.10.4',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
      ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
    },
    {
      clientId: '28',
      clientName: 'ANDROID_VR',
      clientVersion: '1.60.19',
      deviceMake: 'Oculus',
      deviceModel: 'Quest 3',
      osName: 'Android',
      osVersion: '12',
      ua: 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12; Quest 3 Build/SQ3A.220605.009.A1) gzip',
    },
  ];

  const attemptModes = getRelayUrls().length > 0 ? [false, true] : [false];
  let fallbackAdaptive = null;

  for (const bypassRelay of attemptModes) {
    for (const c of clients) {
      if (excluded.has(c.clientName)) continue;
      try {
        const res = await fetchWithTimeout(
          'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
          {
            method: 'POST',
            bypassRelay,
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': c.ua,
              'X-YouTube-Client-Name': c.clientId,
              'X-YouTube-Client-Version': c.clientVersion,
              ...(visitorData ? { 'X-Goog-Visitor-Id': visitorData } : {}),
            },
            body: JSON.stringify({
              videoId,
              context: {
                client: {
                  clientName: c.clientName,
                  clientVersion: c.clientVersion,
                  deviceMake: c.deviceMake,
                  deviceModel: c.deviceModel,
                  osName: c.osName,
                  osVersion: c.osVersion,
                  hl: 'en',
                  gl: 'US',
                  ...(visitorData ? { visitorData } : {}),
                },
              },
            }),
          },
          10000
        );
        if (!res.ok) continue;
        const data = await res.json();
        const { adaptive, progressive } = selectPlayableAudioFormat(data?.streamingData, {
          preferProgressive,
        });

        if (preferProgressive && progressive?.url) {
          return {
            url: progressive.url,
            mimeType: progressive.mimeType || 'video/mp4',
            userAgent: c.ua,
            contentLength: Number(progressive.contentLength) || 0,
            clientName: c.clientName,
            isProgressive: true,
          };
        }

        if (adaptive?.url) {
          const entry = {
            url: adaptive.url,
            mimeType: adaptive.mimeType || 'audio/mp4',
            userAgent: c.ua,
            contentLength: Number(adaptive.contentLength) || 0,
            clientName: c.clientName,
            isProgressive: false,
          };
          if (!preferProgressive) return entry;
          if (!fallbackAdaptive) fallbackAdaptive = entry;
        } else if (progressive?.url) {
          return {
            url: progressive.url,
            mimeType: progressive.mimeType || 'video/mp4',
            userAgent: c.ua,
            contentLength: Number(progressive.contentLength) || 0,
            clientName: c.clientName,
            isProgressive: true,
          };
        }
      } catch {}
    }
  }

  if (fallbackAdaptive) {
    return fallbackAdaptive;
  }

  // 2. Fallback to yt-dlp if installed on the host
  try {
    const { stdout } = await execFileAsync(
      'yt-dlp',
      ['--encoding', 'utf-8', '-g', '-f', 'bestaudio[ext=m4a]/bestaudio', `https://www.youtube.com/watch?v=${videoId}`],
      { timeout: 25000 }
    );
    const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
    if (lines[0]) {
      return { url: lines[0], mimeType: 'audio/mp4', userAgent: CHROME_130_UA, clientName: 'yt-dlp', isProgressive: false };
    }
  } catch {}

  throw new Error('Could not extract YouTube audio stream URL');
}
