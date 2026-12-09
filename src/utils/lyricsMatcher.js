function stripParentheticals(s = '') {
  return String(s || '')
    .replace(/[\(\[\{（【][^\)\]\}）】]*[\)\]\}）】]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normComp(s = '') {
  return stripParentheticals(s)
    .toLowerCase()
    .replace(/^the\s+/i, '')
    .replace(/[^\p{L}\p{N}]/gu, '');
}

function extractSubArtists(artist = '') {
  const clean = String(artist || '')
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/\s*Official$/i, '')
    .replace(/\s*VEVO$/i, '')
    .trim();
  if (!clean) return [];
  const subs = clean
    .split(/\s+(?:and|&|feat\.?|ft\.?|x|with)\s+|[,/]\s*/i)
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([clean, ...subs])];
}

function isArtistMatchFlexible(targetArtist = '', itemArtist = '') {
  const targetClean = String(targetArtist || '').trim();
  const itemClean = String(itemArtist || '').trim();
  if (!targetClean || !itemClean) return { ok: true, exact: false };

  const targetSubs = extractSubArtists(targetClean);
  const itemSubs = extractSubArtists(itemClean);
  const iNormFull = normComp(itemClean);

  for (const ts of targetSubs) {
    const tNorm = normComp(ts);
    if (!tNorm) continue;
    for (const is of itemSubs) {
      if (tNorm === normComp(is)) return { ok: true, exact: true };
    }
    if (
      iNormFull &&
      ((tNorm.length >= 3 && iNormFull.includes(tNorm)) || (iNormFull.length >= 3 && tNorm.includes(iNormFull)))
    ) {
      return { ok: true, exact: false };
    }
  }
  return { ok: false, exact: false };
}

function isTitleMatchFlexible(targetTitle = '', itemTitle = '') {
  const tClean = String(targetTitle || '').trim();
  const iClean = String(itemTitle || '').trim();
  if (!tClean || !iClean) return { ok: true, exact: false };
  const tNorm = normComp(tClean);
  const iNorm = normComp(iClean);
  if (!tNorm || !iNorm) return { ok: false, exact: false };
  if (tNorm === iNorm) return { ok: true, exact: true };
  if (iNorm.startsWith(tNorm) || tNorm.startsWith(iNorm)) return { ok: true, exact: false };
  return { ok: false, exact: false };
}

function isAlbumMatch(targetAlbum = '', itemAlbum = '') {
  const tNorm = normComp(targetAlbum);
  const iNorm = normComp(itemAlbum);
  if (!tNorm || !iNorm) return false;
  if (tNorm === iNorm) return true;
  if (tNorm.length >= 4 && iNorm.length >= 4 && (iNorm.includes(tNorm) || tNorm.includes(iNorm))) {
    return true;
  }
  return false;
}

const CJK_CHAR_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const CJK_CREDITS_RE = /(?:作词|作曲|编曲|制作人|混音|词\s*[:：]|曲\s*[:：])/;
const CREDIT_META_RE =
  /^(?:作词|作曲|编曲|制作人|混音|母带|录音|和声|吉他|贝斯|鼓|弦乐|监制|词|曲|lyrics?\s*by|composed\s*by|written\s+by|produced\s+by)\s*[:：]/i;
const PURE_SYMBOL_LINE_RE = /^[\s♪♫•·.,!?\-–—_*~()[\]{}]+$/;
const LRC_TIME_RE = /\[(\d{1,2}):(\d{2})(?:[.:](\d{2,3}))?\]/g;

export function hasCjkChars(str = '') {
  return CJK_CHAR_RE.test(String(str || ''));
}

export function isCreditMetadataLine(text = '') {
  return CREDIT_META_RE.test(String(text || '').trim());
}

export function parseSyncedLrcLines(syncedLyrics = '') {
  if (!syncedLyrics || typeof syncedLyrics !== 'string') return [];
  const result = [];
  for (const rawLine of syncedLyrics.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const matches = [...trimmed.matchAll(LRC_TIME_RE)];
    if (matches.length === 0) continue;
    const text = trimmed.replace(LRC_TIME_RE, '').trim();
    if (!text) continue;
    for (const match of matches) {
      const min = parseInt(match[1], 10);
      const sec = parseInt(match[2], 10);
      const ms = match[3] ? parseInt(match[3].padEnd(3, '0').slice(0, 3), 10) : 0;
      result.push({ time: min * 60 + sec + ms / 1000, text });
    }
  }
  return result.sort((a, b) => a.time - b.time);
}

export function inspectSyncedLyricsQuality(syncedLyrics = '', { title = '', artist = '' } = {}) {
  const lines = parseSyncedLrcLines(syncedLyrics);
  const nonCreditLines = lines.filter(
    (l) => !isCreditMetadataLine(l.text) && !PURE_SYMBOL_LINE_RE.test(l.text)
  );

  const isNonCjkTrack = !hasCjkChars(`${title} ${artist}`);
  const hasCjkCredits =
    isNonCjkTrack && lines.slice(0, 8).some((l) => CJK_CREDITS_RE.test(l.text));

  const hasCensoredProfanity = nonCreditLines.some(
    (l) => /\*{3,}/.test(l.text) || /\b[a-z]\*{2,}[a-z]?\b/i.test(l.text)
  );

  const latinLines = nonCreditLines.filter((l) => /[A-Za-z]{3,}/.test(l.text));
  let isMostlyLowercase = false;
  if (latinLines.length >= 4) {
    let upperCount = 0;
    for (const l of latinLines) {
      const cleaned = l.text.replace(/^[\s"'“‘(\[]+/, '');
      if (/^[A-ZÀ-ÖØ-Þ]/.test(cleaned)) upperCount += 1;
    }
    if (upperCount / latinLines.length < 0.15) {
      isMostlyLowercase = true;
    }
  }

  const isTooSparse = nonCreditLines.length < 4;
  const firstSingSec = nonCreditLines.length > 0 ? nonCreditLines[0].time : null;

  let anchorSec = null;
  if (nonCreditLines.length > 0) {
    const sample = nonCreditLines
      .slice(0, Math.min(5, nonCreditLines.length))
      .map((l) => l.time)
      .sort((a, b) => a - b);
    anchorSec = sample[Math.floor(sample.length / 2)];
  }

  let qualityScore = 0;
  if (hasCjkCredits) qualityScore -= 900;
  if (hasCensoredProfanity) qualityScore -= 500;
  if (isMostlyLowercase) qualityScore -= 450;
  if (isTooSparse) qualityScore -= 300;
  if (nonCreditLines.length >= 10) qualityScore += 100;

  const isSuspect = hasCjkCredits || hasCensoredProfanity || isMostlyLowercase;

  return {
    lineCount: nonCreditLines.length,
    hasCjkCredits,
    hasCensoredProfanity,
    isMostlyLowercase,
    isTooSparse,
    isSuspect,
    firstSingSec,
    anchorSec,
    qualityScore,
  };
}

function durationScore(durDiff) {
  if (durDiff <= 1.5) return 1500 - durDiff * 20;
  if (durDiff <= 3.5) return 1000 - durDiff * 25;
  if (durDiff <= 6.0) return 500 - durDiff * 20;
  if (durDiff <= 10.0) return 150;
  return -100;
}

/**
 * Rank and pick the best LRCLIB candidate using duration alignment, metadata matching,
 * formatting/content quality checks, and multi-candidate timestamp consensus.
 */
export function pickBestLrclibCandidate(
  candidates = [],
  {
    targetTitle = '',
    targetArtist = '',
    targetDuration = null,
    targetAlbum = '',
    maxDurationDiffSecs = 12,
  } = {}
) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;

  const durNum =
    targetDuration !== null && targetDuration !== undefined && Number.isFinite(Number(targetDuration))
      ? Number(targetDuration)
      : 0;

  const deduped = [];
  const seenKeys = new Set();
  for (const item of candidates) {
    if (!item || typeof item !== 'object') continue;
    const key =
      item.id !== undefined && item.id !== null
        ? `id:${item.id}`
        : `k:${normComp(item.trackName || '')}|${normComp(item.artistName || '')}|${Math.round(Number(item.duration) || 0)}|${String(item.syncedLyrics || '').trim().slice(0, 64)}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    deduped.push(item);
  }

  const syncedPool = [];
  const fallbackPool = [];

  for (const item of deduped) {
    const hasSynced = Boolean(item.syncedLyrics && String(item.syncedLyrics).trim());
    const hasPlain = Boolean(item.plainLyrics && String(item.plainLyrics).trim());
    const isInst = Boolean(item.instrumental);
    if (!hasSynced && !hasPlain && !isInst) continue;

    let durDiff = 0;
    if (durNum > 0 && Number(item.duration) > 0) {
      durDiff = Math.abs(Number(item.duration) - durNum);
      if (durDiff > maxDurationDiffSecs) continue;
    }

    const aMatch = isArtistMatchFlexible(targetArtist, item.artistName || '');
    if (!aMatch.ok) continue;

    const tMatch = isTitleMatchFlexible(targetTitle, item.trackName || '');
    if (!tMatch.ok) continue;

    let baseScore = 0;
    if (hasSynced) baseScore += 1000;
    else if (isInst) baseScore += 200;
    else baseScore += 100;

    if (targetArtist && item.artistName) {
      baseScore += aMatch.exact ? 800 : 500;
    }
    if (targetTitle && item.trackName) {
      baseScore += tMatch.exact ? 800 : 400;
    }
    if (durNum > 0 && Number(item.duration) > 0) {
      baseScore += durationScore(durDiff);
    }
    if (targetAlbum && item.albumName && isAlbumMatch(targetAlbum, item.albumName)) {
      baseScore += 150;
    }

    if (hasSynced) {
      const quality = inspectSyncedLyricsQuality(item.syncedLyrics, {
        title: targetTitle || item.trackName || '',
        artist: targetArtist || item.artistName || '',
      });
      syncedPool.push({
        item,
        score: baseScore + quality.qualityScore,
        durDiff,
        quality,
      });
    } else {
      fallbackPool.push({
        item,
        score: baseScore,
        durDiff,
        quality: null,
      });
    }
  }

  if (syncedPool.length > 0) {
    const timingEntries = syncedPool.filter(
      (c) => c.quality.firstSingSec !== null && c.quality.anchorSec !== null
    );
    if (timingEntries.length >= 3) {
      let bestClusterCount = 0;
      let bestCenter = null;

      for (const cand of timingEntries) {
        let count = 0;
        for (const peer of timingEntries) {
          if (
            Math.abs(cand.quality.firstSingSec - peer.quality.firstSingSec) <= 3.5 &&
            Math.abs(cand.quality.anchorSec - peer.quality.anchorSec) <= 4.0
          ) {
            count += 1;
          }
        }
        if (
          count > bestClusterCount ||
          (count === bestClusterCount &&
            bestCenter &&
            (cand.quality.qualityScore > bestCenter.quality.qualityScore ||
              (cand.quality.qualityScore === bestCenter.quality.qualityScore &&
                cand.durDiff < bestCenter.durDiff)))
        ) {
          bestClusterCount = count;
          bestCenter = cand;
        }
      }

      if (bestClusterCount >= 2 && bestCenter) {
        const bonus = 350 * Math.min(bestClusterCount - 1, 4);
        for (const cand of timingEntries) {
          const dFirst = Math.abs(cand.quality.firstSingSec - bestCenter.quality.firstSingSec);
          const dAnchor = Math.abs(cand.quality.anchorSec - bestCenter.quality.anchorSec);
          if (dFirst <= 3.5 && dAnchor <= 4.0) {
            cand.score += bonus;
          } else if (dFirst > 6.0 || dAnchor > 6.0) {
            cand.score -= 700;
          }
        }
      }
    }

    syncedPool.sort(
      (a, b) =>
        b.score - a.score ||
        a.durDiff - b.durDiff ||
        b.quality.qualityScore - a.quality.qualityScore ||
        Number(a.quality.isSuspect) - Number(b.quality.isSuspect)
    );
    return syncedPool[0];
  }

  if (fallbackPool.length > 0) {
    fallbackPool.sort((a, b) => b.score - a.score || a.durDiff - b.durDiff);
    return fallbackPool[0];
  }

  return null;
}
