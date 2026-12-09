/**
 * Wall-clock playback stall & missed-end watchdogs resilient to background tab timer throttling.
 */

export const AUDIO_STALL_TIMEOUT_MS = 5000;
export const SEEK_STALL_TIMEOUT_MS = 12000;
export const RECOVERY_STALL_TIMEOUT_MS = 10000;
export const SEEK_RECOVERY_TIMEOUT_MS = 18000;
export const NEAR_END_STALL_TIMEOUT_MS = 2500;
export const YT_END_OVERSHOOT_GRACE_MS = 2500;
export const YT_NEAR_END_STALL_TIMEOUT_MS = 2000;
export const YT_HIDDEN_STALL_TIMEOUT_MS = 3500;
export const YT_VISIBLE_STALL_TIMEOUT_MS = 7000;
export const YT_BUFFERING_STALL_TIMEOUT_MS = 9500;

export function resolveEffectiveAudioDuration(audioDuration, expectedDuration) {
  const aDur = Number(audioDuration);
  const eDur = Number(expectedDuration);
  if (Number.isFinite(eDur) && eDur > 20 && Number.isFinite(aDur) && aDur > 0 && aDur < eDur * 0.75) {
    return eDur;
  }
  if (Number.isFinite(aDur) && aDur > 0) return aDur;
  if (Number.isFinite(eDur) && eDur > 0) return eDur;
  return 0;
}

export function doesAudioSrcMatchTrack(currentSrc = '', expectedUrl = '') {
  const cur = String(currentSrc || '').trim();
  const exp = String(expectedUrl || '').trim();
  if (!cur || !exp) return true;
  if (cur.startsWith('data:audio/wav')) return false;
  try {
    const uCur = new URL(cur, 'http://localhost');
    const uExp = new URL(exp, 'http://localhost');
    if (uCur.pathname !== uExp.pathname) return false;
    if (uExp.searchParams.has('id') || uCur.searchParams.has('id')) {
      return (uCur.searchParams.get('id') || '') === (uExp.searchParams.get('id') || '');
    }
    if (uExp.searchParams.has('videoId') || uCur.searchParams.has('videoId')) {
      return (uCur.searchParams.get('videoId') || '') === (uExp.searchParams.get('videoId') || '');
    }
    return true;
  } catch {
    const strip = (s) =>
      String(s || '')
        .replace(/([?&])(retry|t)=[^&]*/g, '')
        .replace(/[?&]+$/, '');
    return cur.includes(strip(exp));
  }
}

export function doesYouTubePlayerMatchTrack(loadedVideoId = '', expectedVideoId = '') {
  const loaded = String(loadedVideoId || '').trim();
  const expected = String(expectedVideoId || '').trim();
  if (!loaded || !expected) return true;
  return loaded === expected;
}

export function classifyAudioEnded({
  currentSrc = '',
  expectedUrl = '',
  currentTime = 0,
  duration = 0,
  expectedDuration = 0,
} = {}) {
  if (String(currentSrc || '').startsWith('data:audio/wav')) {
    return 'ignore';
  }
  if (expectedUrl && currentSrc && !doesAudioSrcMatchTrack(currentSrc, expectedUrl)) {
    return 'ignore';
  }
  const effDur = resolveEffectiveAudioDuration(duration, expectedDuration);
  if (Number.isFinite(effDur) && effDur > 15 && Number(currentTime || 0) < effDur - 8) {
    return 'premature_eof';
  }
  return 'ended';
}

export function shouldRetryAudioError({ errorCode = 0, attempts = 0, pos = 0, maxAttempts = 4 } = {}) {
  const cap =
    errorCode === 3
      ? Math.min(2, maxAttempts)
      : errorCode === 4 || pos < 1.5
      ? Math.min(3, maxAttempts)
      : maxAttempts;
  return attempts < cap;
}

export function isAudioRecoveryComplete({
  time = 0,
  seekOnLoad = 0,
  seeking = false,
  readyState = 4,
  paused = false,
} = {}) {
  if (seeking || paused || readyState < 3) return false;
  if (!(time > 0.25)) return false;
  if (seekOnLoad > 0 && Math.abs(time - seekOnLoad) > 3) return false;
  return true;
}

export function evaluateRecoveryTimeout({
  isRecovering,
  recoveringSinceMs,
  nowMs,
  timeoutMs = RECOVERY_STALL_TIMEOUT_MS,
}) {
  if (!isRecovering || !(recoveringSinceMs > 0)) return false;
  return Math.max(0, nowMs - recoveringSinceMs) >= timeoutMs;
}

export function evaluateAudioWatchdog({
  key,
  time,
  duration,
  paused,
  seekOnLoad = 0,
  seeking = false,
  readyState = 4,
  nowMs,
  tracker,
}) {
  if (!tracker || tracker.key !== key) {
    return {
      action: 'none',
      resetRetryBudget: false,
      nextTracker: { key, lastTime: time, sinceMs: nowMs },
    };
  }

  if (paused || !(duration > 10)) {
    return {
      action: 'none',
      resetRetryBudget: false,
      nextTracker: { key, lastTime: time, sinceMs: nowMs },
    };
  }

  if (Math.abs(time - tracker.lastTime) >= 0.05) {
    const resetRetryBudget = !seeking && readyState >= 3 && time - tracker.lastTime > 0.05 && time > seekOnLoad + 2;
    return {
      action: 'none',
      resetRetryBudget,
      nextTracker: { key, lastTime: time, sinceMs: nowMs },
    };
  }

  const stalledMs = Math.max(0, nowMs - tracker.sinceMs);
  const recoverTimeoutMs = seeking || readyState < 3 ? SEEK_STALL_TIMEOUT_MS : AUDIO_STALL_TIMEOUT_MS;
  if (time >= duration - 1.5) {
    if (stalledMs >= NEAR_END_STALL_TIMEOUT_MS) {
      return {
        action: 'ended',
        resetRetryBudget: false,
        nextTracker: { key, lastTime: time, sinceMs: nowMs },
      };
    }
  } else if (stalledMs >= recoverTimeoutMs) {
    return {
      action: 'recover',
      resetRetryBudget: false,
      nextTracker: { key, lastTime: time, sinceMs: nowMs },
    };
  }

  return {
    action: 'none',
    resetRetryBudget: false,
    nextTracker: tracker,
  };
}

export function evaluateYouTubeWatchdog({
  key,
  playerState,
  time,
  duration,
  isHidden,
  bgAudioFailed = false,
  nowMs,
  tracker,
}) {
  if (playerState === 0) {
    return {
      action: 'ended',
      nextTracker: {
        key,
        lastTime: time,
        lastAdvanceMs: nowMs,
        stateSinceMs: nowMs,
        lastState: 0,
      },
    };
  }

  if (!tracker || tracker.key !== key) {
    return {
      action: 'none',
      nextTracker: {
        key,
        lastTime: time,
        lastAdvanceMs: nowMs,
        stateSinceMs: nowMs,
        lastState: playerState,
      },
    };
  }

  const advanced = time > tracker.lastTime + 0.05;
  const nextLastTime = advanced ? time : tracker.lastTime;
  const nextLastAdvanceMs = advanced ? nowMs : tracker.lastAdvanceMs;
  const nextStateSinceMs = playerState !== tracker.lastState ? nowMs : tracker.stateSinceMs;
  const nextTracker = {
    key,
    lastTime: nextLastTime,
    lastAdvanceMs: nextLastAdvanceMs,
    stateSinceMs: nextStateSinceMs,
    lastState: playerState,
  };

  if (duration > 10) {
    if (nextLastTime >= duration - 1.5 && nowMs - nextLastAdvanceMs >= YT_NEAR_END_STALL_TIMEOUT_MS) {
      return { action: 'ended', nextTracker };
    }
    if (
      playerState === 1 &&
      nextLastTime > 0 &&
      nextLastTime + (nowMs - nextLastAdvanceMs) / 1000 >= duration + YT_END_OVERSHOOT_GRACE_MS / 1000
    ) {
      return { action: 'ended', nextTracker };
    }
  }

  if (
    isHidden &&
    playerState !== 1 &&
    playerState !== 3 &&
    nowMs - nextStateSinceMs >= YT_HIDDEN_STALL_TIMEOUT_MS
  ) {
    return { action: bgAudioFailed ? 'skip' : 'fallback', nextTracker };
  }

  if (
    !isHidden &&
    playerState !== 1 &&
    playerState !== 3 &&
    nowMs - nextLastAdvanceMs >= YT_VISIBLE_STALL_TIMEOUT_MS &&
    (nowMs - nextStateSinceMs >= YT_VISIBLE_STALL_TIMEOUT_MS || playerState === -1 || playerState === 2 || playerState === 5)
  ) {
    return { action: bgAudioFailed ? 'skip' : 'fallback', nextTracker };
  }

  if (
    playerState === 3 &&
    nowMs - nextStateSinceMs >= YT_BUFFERING_STALL_TIMEOUT_MS &&
    nowMs - nextLastAdvanceMs >= YT_BUFFERING_STALL_TIMEOUT_MS
  ) {
    return { action: bgAudioFailed ? 'skip' : 'fallback', nextTracker };
  }

  return { action: 'none', nextTracker };
}
