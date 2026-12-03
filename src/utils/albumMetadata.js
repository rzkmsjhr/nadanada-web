const CJK_OR_HANGUL_REGEX =
  /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF\u3400-\u4DBF\uAC00-\uD7AF\u1100-\u11FF]/;

const HIFI_COMPILATION_REGEX =
  /(?:合集|珍藏|精选|精選|英文|欧美|歐美|金曲|老歌|天籁|天籟|系列|第[一二三四五六七八九十\d]+[辑輯]|팝송|베스트|모음|컴필레이션)/i;

/**
 * Check whether a track is backed by Kuwo or NetEase (WYY) Hi-Fi streams.
 */
export function isKuwoOrWyyTrack(track) {
  if (!track || typeof track !== 'object') return false;
  if (track.source === 'kuwo' || track.source === 'wyy') return true;
  const hifiId = String(track.hifi_id || '');
  return hifiId.startsWith('kuwo_') || hifiId.startsWith('wyy_');
}

/**
 * Detect Chinese/Korean compilation album strings leaked from Kuwo/WYY onto
 * non-CJK tracks while preserving legitimate CJK tracks and mixed-script albums.
 */
export function isLikelyPoisonedHifiAlbum(album, track) {
  const cleanAlbum = String(album || '').trim();
  if (!cleanAlbum || !track || !isKuwoOrWyyTrack(track)) return false;

  const trackIdentity = `${track.title || ''} ${track.channel || ''} ${track.artist || ''}`;
  if (CJK_OR_HANGUL_REGEX.test(trackIdentity)) return false;
  if (!CJK_OR_HANGUL_REGEX.test(cleanAlbum)) return false;

  return !/[A-Za-z]/.test(cleanAlbum) || HIFI_COMPILATION_REGEX.test(cleanAlbum);
}

/**
 * Return a trimmed album string or empty string if poisoned by Kuwo/WYY compilation metadata.
 */
export function sanitizeTrackAlbum(album, track) {
  const trimmed = String(album || '').trim();
  if (!trimmed) return '';
  if (isLikelyPoisonedHifiAlbum(trimmed, track)) return '';
  return trimmed;
}

/**
 * Prefer authoritative YouTube album metadata over stored track.album,
 * filtering out leaked Kuwo/WYY compilation names when YouTube info is absent.
 */
export function resolveDisplayAlbumTitle(track, cachedAlbumInfo = null) {
  const authoritative = String(cachedAlbumInfo?.album || '').trim();
  if (authoritative) return authoritative;
  return sanitizeTrackAlbum(track?.album, track);
}

const GENERIC_ARTIST_NAMES = new Set(['unknown artist', 'various artists', 'youtube', 'album']);
const RELEASE_TYPE_TOKENS = new Set([
  'album',
  'ep',
  'single',
  'live album',
  'compilation',
  'soundtrack',
  'playlist',
  'song',
  'video',
]);

function isMetadataSubtitleSegment(part) {
  const clean = String(part || '').trim();
  if (!clean) return true;
  if (RELEASE_TYPE_TOKENS.has(clean.toLowerCase())) return true;
  if (/^(?:19|20)\d{2}$/.test(clean)) return true;
  if (/^\d+\s+(?:songs?|tracks?)$/i.test(clean)) return true;
  return false;
}

function cleanArtistLabel(raw) {
  let text = String(raw || '').trim();
  if (/[•·]/.test(text)) {
    const candidates = text
      .split(/\s*[•·]\s*/)
      .map((part) => part.trim())
      .filter((part) => !isMetadataSubtitleSegment(part));
    text = candidates[0] || '';
  }

  const cleaned = text
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/\bVEVO$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || GENERIC_ARTIST_NAMES.has(cleaned.toLowerCase())) return '';
  return cleaned;
}

/**
 * Format default library save name for an album as "Artist - Album Title",
 * inferring the dominant artist from tracks if the album artist is absent.
 */
export function buildAlbumLibraryName({ albumTitle = '', albumArtist = '', tracks = [] } = {}) {
  let artist = cleanArtistLabel(albumArtist);
  if (!artist && Array.isArray(tracks) && tracks.length > 0) {
    const counts = new Map();
    for (const track of tracks) {
      const candidate = cleanArtistLabel(track?.artist || track?.channel);
      if (!candidate) continue;
      counts.set(candidate, (counts.get(candidate) || 0) + 1);
    }
    let bestCount = 0;
    for (const [candidate, count] of counts.entries()) {
      if (count > bestCount) {
        bestCount = count;
        artist = candidate;
      }
    }
  }

  const title = String(albumTitle || '')
    .replace(/^\s*Album:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (artist && title) {
    if (title.toLowerCase().startsWith(`${artist.toLowerCase()} - `)) {
      return title;
    }
    return `${artist} - ${title}`;
  }
  return title || artist || 'My Album';
}

/**
 * Return true when the active center tracklist represents a single album
 * (direct album view, saved album tagged isAlbum, or legacy saved album playlist
 * whose name includes the single shared album title of its tracks).
 */
export function isAlbumTracklistView({
  centerMode = '',
  tracks = [],
  albumCache = null,
  playlist = null,
} = {}) {
  if (centerMode === 'album') return true;
  if (centerMode !== 'playlist') return false;
  if (playlist?.isAlbum) return true;
  if (!Array.isArray(tracks) || tracks.length === 0) return false;

  let sharedAlbumNorm = null;
  let resolvedCount = 0;
  let songCount = 0;

  for (const track of tracks) {
    if (!track || track.is_playlist || track.item_type === 'album') continue;
    songCount += 1;
    const cachedInfo = albumCache?.[track.id] || null;
    const displayAlbum = resolveDisplayAlbumTitle(track, cachedInfo);
    if (!displayAlbum) continue;
    const norm = displayAlbum.toLowerCase();
    if (sharedAlbumNorm === null) {
      sharedAlbumNorm = norm;
    } else if (sharedAlbumNorm !== norm) {
      return false;
    }
    resolvedCount += 1;
  }

  if (!sharedAlbumNorm || resolvedCount === 0) return false;
  const plName = String(playlist?.name || '').toLowerCase();
  if (!plName || !plName.includes(sharedAlbumNorm)) return false;
  return resolvedCount === songCount || resolvedCount >= Math.ceil(songCount * 0.8);
}

const EDITION_SUFFIX_REGEX =
  /\s*[\(\[]\s*(?:deluxe|expanded|special|anniversary|collector'?s|standard|complete|explicit|clean|bonus\s+track|remaster(?:ed)?|mono|stereo|reissue|edition|version|\d{4}\s+remaster)[^\)\]]*[\)\]]\s*/gi;

function normalizeAlbumCompareText(raw) {
  return String(raw || '')
    .normalize('NFKC')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripAlbumEditionSuffix(raw) {
  return String(raw || '').replace(EDITION_SUFFIX_REGEX, ' ').replace(/\s+/g, ' ').trim();
}

function artistNamesMatch(candArtist, targetArtist) {
  const normCand = normalizeAlbumCompareText(candArtist);
  const normTarget = normalizeAlbumCompareText(targetArtist);
  if (!normTarget) return { matched: true, bonus: 0 };
  if (!normCand) return { matched: false, bonus: 0 };
  if (normCand === normTarget) return { matched: true, bonus: 60 };
  if (
    (normCand.length >= 3 && normTarget.includes(normCand)) ||
    (normTarget.length >= 3 && normCand.includes(normTarget))
  ) {
    return { matched: true, bonus: 40 };
  }
  const candTokens = normCand.split(' ').filter((t) => t.length >= 2);
  const targetTokens = normTarget.split(' ').filter((t) => t.length >= 2);
  if (
    candTokens.length > 0 &&
    targetTokens.length > 0 &&
    candTokens.some((t) => targetTokens.includes(t))
  ) {
    return { matched: true, bonus: 25 };
  }
  return { matched: false, bonus: 0 };
}

/**
 * Pick the strongest YouTube Music album search candidate matching a track's
 * album title and artist, preferring full Albums over Singles when appropriate.
 */
export function pickBestAlbumSearchMatch(candidates = [], targetAlbum = '', targetArtist = '') {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;

  const targetFullNorm = normalizeAlbumCompareText(targetAlbum);
  const targetBaseNorm = normalizeAlbumCompareText(stripAlbumEditionSuffix(targetAlbum));
  if (!targetFullNorm && !targetBaseNorm) return null;

  const cleanTargetArtist = cleanArtistLabel(targetArtist) || String(targetArtist || '').trim();
  const editionKeywords = ['deluxe', 'live', 'acoustic', 'expanded', 'anniversary'];

  let best = null;
  let bestScore = -Infinity;

  for (const cand of candidates) {
    if (!cand?.id) continue;
    const candTitle = String(cand.title || '').trim();
    const candFullNorm = normalizeAlbumCompareText(candTitle);
    const candBaseNorm = normalizeAlbumCompareText(stripAlbumEditionSuffix(candTitle));
    if (!candFullNorm && !candBaseNorm) continue;

    let score = 0;
    if (candFullNorm === targetFullNorm) {
      score = 100;
    } else if (targetBaseNorm && candBaseNorm && candBaseNorm === targetBaseNorm) {
      score = 80;
    } else {
      const shorter =
        targetBaseNorm && candBaseNorm
          ? Math.min(targetBaseNorm.length, candBaseNorm.length)
          : Math.min(targetFullNorm.length, candFullNorm.length);
      const tNorm = targetBaseNorm || targetFullNorm;
      const cNorm = candBaseNorm || candFullNorm;
      if (shorter >= 4 && (cNorm.includes(tNorm) || tNorm.includes(cNorm))) {
        score = 50;
      } else {
        continue;
      }
    }

    if (cleanTargetArtist) {
      const candArtist = cleanArtistLabel(cand.channel || cand.artist || '');
      const artistCheck = artistNamesMatch(candArtist, cleanTargetArtist);
      if (!artistCheck.matched) continue;
      score += artistCheck.bonus;
    }

    const channelStr = String(cand.channel || '');
    if (!/\bsingle\b/i.test(targetAlbum || '')) {
      if (/^album\s*[•·]/i.test(channelStr)) score += 12;
      else if (/^single\s*[•·]/i.test(channelStr)) score -= 5;
    }

    for (const kw of editionKeywords) {
      const targetHasKw = targetFullNorm.includes(kw);
      const candHasKw = candFullNorm.includes(kw);
      if (targetHasKw && candHasKw) score += 15;
    }

    if (score >= 50 && score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }

  return best;
}
