import { useCallback, useEffect, useRef, useState } from 'react';
import {
  HIFI_MATCHER_VERSION,
  getCachedAlbumForSong,
  isHifiCoolingDown,
  isHifiEligibleTrack,
  resolveHifiForTrack,
} from '../services/hifiResolver';
import { sanitizeTrackAlbum } from '../utils/albumMetadata';

function isNativeMonochromeItem(s) {
  return Boolean(
    s &&
      s.source === 'monochrome' &&
      s.stream_url &&
      (!s.hifi_id || String(s.hifi_id) === String(s.id))
  );
}

function needsHifiCheck(s, inFlightSet, albumCache) {
  if (!s || !s.id || s.is_playlist || s.item_type === 'album') return false;
  if (inFlightSet.has(String(s.id))) return false;
  if (s._userForcedYoutube || s._hifiFailed) return false;
  if (!isHifiEligibleTrack(s)) return false;
  if (isNativeMonochromeItem(s)) return false;

  if (s._hifiChecked && s._hifiVersion === HIFI_MATCHER_VERSION) {
    if (s._resolvedWithAlbum === false) {
      const alb = getCachedAlbumForSong(s, albumCache);
      if (alb) return true;
    }
    return false;
  }
  return true;
}

function applyHifiToTrack(track, hifi) {
  if (hifi?._hifiTransient) {
    return track;
  }

  if (hifi && hifi.stream_url) {
    const source =
      hifi.source ||
      (hifi.hifi_id && String(hifi.hifi_id).startsWith('wyy_')
        ? 'wyy'
        : hifi.hifi_id && String(hifi.hifi_id).startsWith('kuwo_')
        ? 'kuwo'
        : 'monochrome');
    return {
      ...track,
      stream_url: hifi.stream_url,
      source,
      hifi_id: hifi.hifi_id,
      album: sanitizeTrackAlbum(track.album, { ...track, source, hifi_id: hifi.hifi_id }) || null,
      _hifiFailed: false,
      _hifiChecked: true,
      _hifiGateTimedOut: false,
      _hifiTransient: false,
      _hifiVersion: HIFI_MATCHER_VERSION,
      _resolvedWithAlbum: Boolean(hifi._resolvedWithAlbum),
    };
  }

  if (track.stream_url) {
    // Preserve prior valid stream when an album-upgrade check finds no better match
    return {
      ...track,
      _hifiFailed: false,
      _hifiChecked: true,
      _hifiVersion: HIFI_MATCHER_VERSION,
      _resolvedWithAlbum: true,
    };
  }

  return {
    ...track,
    stream_url: null,
    source: null,
    hifi_id: null,
    _hifiFailed: false,
    _hifiChecked: true,
    _hifiVersion: HIFI_MATCHER_VERSION,
    _resolvedWithAlbum: false,
  };
}

function shouldApplyResult(existing, hifi) {
  if (!existing || hifi?._hifiTransient) return false;
  if (!existing.stream_url && Boolean(hifi?.stream_url) && Boolean(existing._hifiGateTimedOut || existing._hifiTransient)) {
    return true;
  }
  if (existing._hifiVersion !== HIFI_MATCHER_VERSION || !existing._hifiChecked) return true;
  if (existing._resolvedWithAlbum === false && hifi?._resolvedWithAlbum) return true;
  if (existing._resolvedWithAlbum === false && existing.stream_url && !hifi) return true;
  return false;
}

/**
 * Tiered background Hi-Fi FLAC resolver for the active Web queue:
 * - Tier 1 (currentIndex + upcomingIndex): mode 'play' (warms progressive download + verifies fLaC bytes).
 * - Tier 2 (currentIndex + 2, +3): mode 'probe' (lightweight Range header byte check, 300ms spacing).
 * - Tier 3 (rest of active queue): mode 'probe' (650ms spacing, pauses when tab hidden or cooling down).
 */
export function useHifiResolver({
  queue,
  setQueue,
  currentIndex,
  upcomingIndex,
  isHifiEnabled,
  albumCache,
}) {
  const inFlightRef = useRef(new Set());
  const isHifiEnabledRef = useRef(isHifiEnabled);
  isHifiEnabledRef.current = isHifiEnabled;

  const queueRef = useRef(queue);
  queueRef.current = queue;

  const albumCacheRef = useRef(albumCache);
  albumCacheRef.current = albumCache;

  const [visibilityTick, setVisibilityTick] = useState(0);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        setVisibilityTick((n) => n + 1);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  const patchTrack = useCallback(
    (song, hifi) => {
      if (!isHifiEnabledRef.current || !song) return;
      setQueue((prev) => {
        let changed = false;
        const updated = prev.map((item) => {
          const matches =
            (item.uid && song.uid && item.uid === song.uid) ||
            (item.id && song.id && String(item.id) === String(song.id));
          if (matches && shouldApplyResult(item, hifi)) {
            changed = true;
            return applyHifiToTrack(item, hifi);
          }
          return item;
        });
        return changed ? updated : prev;
      });
    },
    [setQueue]
  );

  const activeNext =
    upcomingIndex !== undefined && upcomingIndex !== null && upcomingIndex >= 0
      ? upcomingIndex
      : currentIndex + 1;
  const curTrack = Array.isArray(queue) && currentIndex >= 0 ? queue[currentIndex] : null;
  const nextTrack = Array.isArray(queue) && activeNext >= 0 ? queue[activeNext] : null;
  const lookaheadTrack = Array.isArray(queue) && activeNext >= 0 ? queue[activeNext + 1] : null;

  // Tier 1 (current + upcoming track in play mode) + immediate lookahead probe:
  // runs immediately even in background tabs and never discards completed patches on unrelated renders.
  useEffect(() => {
    const list = queueRef.current;
    if (!isHifiEnabled || !Array.isArray(list) || list.length === 0) {
      return undefined;
    }

    const runTier1 = async () => {
      const currentList = queueRef.current || [];
      let prioritizedUncachedStream = false;

      if (currentIndex >= 0 && currentIndex < currentList.length) {
        const curSong = currentList[currentIndex];
        const curNeedsCheck =
          !(curSong?.stream_url && curSong._hifiVersion === HIFI_MATCHER_VERSION) &&
          needsHifiCheck(curSong, inFlightRef.current, albumCacheRef.current);
        if (curNeedsCheck) {
          const sid = String(curSong.id);
          inFlightRef.current.add(sid);
          let hifi = null;
          try {
            hifi = await resolveHifiForTrack(curSong, {
              mode: 'play',
              albumCacheMap: albumCacheRef.current,
            });
          } catch {
            hifi = { stream_url: null, _hifiTransient: true };
          } finally {
            inFlightRef.current.delete(sid);
          }
          patchTrack(curSong, hifi);
          if (hifi?.stream_url && !hifi?.is_cached) {
            prioritizedUncachedStream = true;
          }
        }
      }

      if (prioritizedUncachedStream) {
        await new Promise((r) => setTimeout(r, 600));
      }

      const refreshedList = queueRef.current || [];
      if (
        isHifiEnabledRef.current &&
        activeNext >= 0 &&
        activeNext < refreshedList.length &&
        activeNext !== currentIndex
      ) {
        const nextSong = refreshedList[activeNext];
        const curId =
          currentIndex >= 0 && currentIndex < refreshedList.length
            ? String(refreshedList[currentIndex]?.id || '')
            : '';
        if (
          nextSong &&
          String(nextSong.id) !== curId &&
          needsHifiCheck(nextSong, inFlightRef.current, albumCacheRef.current)
        ) {
          const sid = String(nextSong.id);
          inFlightRef.current.add(sid);
          let hifi = null;
          try {
            hifi = await resolveHifiForTrack(nextSong, {
              mode: 'play',
              albumCacheMap: albumCacheRef.current,
            });
          } catch {
            hifi = { stream_url: null, _hifiTransient: true };
          } finally {
            inFlightRef.current.delete(sid);
          }
          patchTrack(nextSong, hifi);
        }
      }

      const latestList = queueRef.current || [];
      const lookaheadIdx = activeNext >= 0 ? activeNext + 1 : -1;
      if (
        isHifiEnabledRef.current &&
        lookaheadIdx >= 0 &&
        lookaheadIdx < latestList.length &&
        lookaheadIdx !== currentIndex &&
        lookaheadIdx !== activeNext &&
        !isHifiCoolingDown()
      ) {
        const song = latestList[lookaheadIdx];
        if (needsHifiCheck(song, inFlightRef.current, albumCacheRef.current)) {
          inFlightRef.current.add(String(song.id));
          let hifi = null;
          try {
            hifi = await resolveHifiForTrack(song, {
              mode: 'probe',
              albumCacheMap: albumCacheRef.current,
            });
          } catch {
            hifi = { stream_url: null, _hifiTransient: true };
          } finally {
            inFlightRef.current.delete(String(song.id));
          }
          patchTrack(song, hifi);
        }
      }
    };

    runTier1();
    return undefined;
  }, [
    isHifiEnabled,
    currentIndex,
    activeNext,
    curTrack?.id,
    curTrack?._hifiChecked,
    curTrack?.stream_url,
    curTrack?._userForcedYoutube,
    curTrack?._hifiFailed,
    nextTrack?.id,
    nextTrack?._hifiChecked,
    nextTrack?.stream_url,
    nextTrack?._userForcedYoutube,
    nextTrack?._hifiFailed,
    lookaheadTrack?.id,
    lookaheadTrack?._hifiChecked,
    lookaheadTrack?.stream_url,
    patchTrack,
  ]);

  const albumCacheCount = albumCache ? Object.keys(albumCache).length : 0;

  // Tier 2 & Tier 3 progressive sweep
  useEffect(() => {
    if (!isHifiEnabled || !Array.isArray(queue) || queue.length === 0) {
      return undefined;
    }

    let isCancelled = false;
    const curId = curTrack?.id ? String(curTrack.id) : null;
    const curBusy = Boolean(
      curTrack &&
        ((curId && inFlightRef.current.has(curId)) ||
          needsHifiCheck(curTrack, inFlightRef.current, albumCacheRef.current))
    );
    const startDelayMs = curBusy ? 1200 : 150;

    const timer = setTimeout(async () => {
      const activeCurId = queueRef.current?.[currentIndex]?.id ? String(queueRef.current[currentIndex].id) : null;
      if (isCancelled || (activeCurId && inFlightRef.current.has(activeCurId))) return;

      // 2. Tier 2: Near lookahead (currentIndex + 2, +3) with lightweight byte probe
      const tier2Indices = [currentIndex + 2, currentIndex + 3].filter(
        (idx) =>
          idx >= 0 &&
          idx < queue.length &&
          idx !== activeNext &&
          needsHifiCheck(queue[idx], inFlightRef.current, albumCacheRef.current)
      );

      for (const idx of tier2Indices) {
        if (isCancelled || isHifiCoolingDown()) break;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') break;
        const song = queue[idx];
        if (!needsHifiCheck(song, inFlightRef.current, albumCacheRef.current)) continue;

        inFlightRef.current.add(String(song.id));
        let hifi = null;
        try {
          hifi = await resolveHifiForTrack(song, {
            mode: 'probe',
            albumCacheMap: albumCacheRef.current,
          });
        } catch {
          hifi = { stream_url: null, _hifiTransient: true };
        } finally {
          inFlightRef.current.delete(String(song.id));
        }

        if (isCancelled) break;
        patchTrack(song, hifi);
        await new Promise((r) => setTimeout(r, 300));
      }

      if (isCancelled) return;

      // 3. Tier 3: Active queue progressive sweep (mode: 'probe', polite spacing)
      const tier3Indices = [];
      const seenIdx = new Set([currentIndex, activeNext, currentIndex + 2, currentIndex + 3]);
      for (let i = Math.max(0, currentIndex + 4); i < queue.length; i++) {
        if (!seenIdx.has(i) && needsHifiCheck(queue[i], inFlightRef.current, albumCacheRef.current)) {
          tier3Indices.push(i);
          seenIdx.add(i);
        }
      }
      for (let i = 0; i < Math.min(Math.max(0, currentIndex), queue.length); i++) {
        if (!seenIdx.has(i) && needsHifiCheck(queue[i], inFlightRef.current, albumCacheRef.current)) {
          tier3Indices.push(i);
          seenIdx.add(i);
        }
      }

      for (const idx of tier3Indices) {
        if (isCancelled || isHifiCoolingDown()) break;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') break;
        const song = queue[idx];
        if (!needsHifiCheck(song, inFlightRef.current, albumCacheRef.current)) continue;

        inFlightRef.current.add(String(song.id));
        let hifi = null;
        try {
          hifi = await resolveHifiForTrack(song, {
            mode: 'probe',
            albumCacheMap: albumCacheRef.current,
          });
        } catch {
          hifi = { stream_url: null, _hifiTransient: true };
        } finally {
          inFlightRef.current.delete(String(song.id));
        }

        if (isCancelled) break;
        patchTrack(song, hifi);
        await new Promise((r) => setTimeout(r, 650));
      }
    }, startDelayMs);

    return () => {
      isCancelled = true;
      clearTimeout(timer);
    };
  }, [queue, currentIndex, activeNext, isHifiEnabled, patchTrack, albumCacheCount, visibilityTick]);
}
