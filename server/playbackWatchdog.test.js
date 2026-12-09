import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AUDIO_STALL_TIMEOUT_MS,
  SEEK_STALL_TIMEOUT_MS,
  RECOVERY_STALL_TIMEOUT_MS,
  SEEK_RECOVERY_TIMEOUT_MS,
  NEAR_END_STALL_TIMEOUT_MS,
  YT_END_OVERSHOOT_GRACE_MS,
  YT_NEAR_END_STALL_TIMEOUT_MS,
  YT_HIDDEN_STALL_TIMEOUT_MS,
  YT_VISIBLE_STALL_TIMEOUT_MS,
  YT_BUFFERING_STALL_TIMEOUT_MS,
  evaluateAudioWatchdog,
  evaluateYouTubeWatchdog,
  evaluateRecoveryTimeout,
  isAudioRecoveryComplete,
  classifyAudioEnded,
  shouldRetryAudioError,
  resolveEffectiveAudioDuration,
  doesAudioSrcMatchTrack,
  doesYouTubePlayerMatchTrack,
} from '../src/utils/playbackWatchdog.js';

test('evaluateAudioWatchdog resets retry budget on healthy progress and detects throttled or near-end stalls', () => {
  const key = 't1:/hifi/stream?id=1';

  let res = evaluateAudioWatchdog({
    key,
    time: 1.0,
    duration: 180,
    paused: false,
    seekOnLoad: 0,
    nowMs: 1000,
    tracker: null,
  });
  assert.equal(res.action, 'none');
  assert.equal(res.resetRetryBudget, false);

  res = evaluateAudioWatchdog({
    key,
    time: 3.5,
    duration: 180,
    paused: false,
    seekOnLoad: 0,
    nowMs: 3500,
    tracker: res.nextTracker,
  });
  assert.equal(res.action, 'none');
  assert.equal(res.resetRetryBudget, true);

  assert.equal(AUDIO_STALL_TIMEOUT_MS, 5000);
  // Simulate background timer throttling: single tick 5s later with unchanged currentTime
  res = evaluateAudioWatchdog({
    key,
    time: 3.5,
    duration: 180,
    paused: false,
    seekOnLoad: 0,
    nowMs: 3500 + AUDIO_STALL_TIMEOUT_MS,
    tracker: res.nextTracker,
  });
  assert.equal(res.action, 'recover');

  // Paused audio must never trigger stall recovery
  const pausedRes = evaluateAudioWatchdog({
    key,
    time: 3.5,
    duration: 180,
    paused: true,
    seekOnLoad: 0,
    nowMs: 50000,
    tracker: res.nextTracker,
  });
  assert.equal(pausedRes.action, 'none');

  // Near-end stall (within final 1.5s for 2.5s) advances as ended instead of stuck buffering
  let endRes = evaluateAudioWatchdog({
    key,
    time: 178.9,
    duration: 180,
    paused: false,
    seekOnLoad: 0,
    nowMs: 60000,
    tracker: pausedRes.nextTracker,
  });
  assert.equal(endRes.action, 'none');
  endRes = evaluateAudioWatchdog({
    key,
    time: 178.9,
    duration: 180,
    paused: false,
    seekOnLoad: 0,
    nowMs: 60000 + NEAR_END_STALL_TIMEOUT_MS,
    tracker: endRes.nextTracker,
  });
  assert.equal(endRes.action, 'ended');
});

test('evaluateYouTubeWatchdog detects ended state, near-end freeze, wall-clock overshoot, and hidden iframe stalls', () => {
  const key = 'yt1:0';

  const endedDirect = evaluateYouTubeWatchdog({
    key,
    playerState: 0,
    time: 120,
    duration: 120,
    isHidden: true,
    nowMs: 1000,
    tracker: null,
  });
  assert.equal(endedDirect.action, 'ended');

  // Near-end freeze while playerState stays 1 or 3
  let nearEnd = evaluateYouTubeWatchdog({
    key,
    playerState: 1,
    time: 198.7,
    duration: 200,
    isHidden: true,
    nowMs: 10000,
    tracker: null,
  });
  assert.equal(nearEnd.action, 'none');
  nearEnd = evaluateYouTubeWatchdog({
    key,
    playerState: 1,
    time: 198.7,
    duration: 200,
    isHidden: true,
    nowMs: 10000 + YT_NEAR_END_STALL_TIMEOUT_MS,
    tracker: nearEnd.nextTracker,
  });
  assert.equal(nearEnd.action, 'ended');

  // Wall-clock overshoot: iframe throttled state 0 while reporting stale state 1 & stale currentTime
  let overshoot = evaluateYouTubeWatchdog({
    key: 'yt2:0',
    playerState: 1,
    time: 190,
    duration: 200,
    isHidden: true,
    nowMs: 20000,
    tracker: null,
  });
  assert.equal(overshoot.action, 'none');
  overshoot = evaluateYouTubeWatchdog({
    key: 'yt2:0',
    playerState: 1,
    time: 190,
    duration: 200,
    isHidden: true,
    nowMs: 20000 + 10000 + YT_END_OVERSHOOT_GRACE_MS,
    tracker: overshoot.nextTracker,
  });
  assert.equal(overshoot.action, 'ended');

  // Hidden non-playing stall triggers fallback after 3.5s, visible non-playing does not
  let hiddenStall = evaluateYouTubeWatchdog({
    key: 'yt3:0',
    playerState: 2,
    time: 10,
    duration: 200,
    isHidden: true,
    nowMs: 30000,
    tracker: null,
  });
  assert.equal(hiddenStall.action, 'none');
  const visibleSame = evaluateYouTubeWatchdog({
    key: 'yt3:0',
    playerState: 2,
    time: 10,
    duration: 200,
    isHidden: false,
    nowMs: 30000 + YT_HIDDEN_STALL_TIMEOUT_MS,
    tracker: hiddenStall.nextTracker,
  });
  assert.equal(visibleSame.action, 'none');

  hiddenStall = evaluateYouTubeWatchdog({
    key: 'yt3:0',
    playerState: 2,
    time: 10,
    duration: 200,
    isHidden: true,
    nowMs: 30000 + YT_HIDDEN_STALL_TIMEOUT_MS,
    tracker: hiddenStall.nextTracker,
  });
  assert.equal(hiddenStall.action, 'fallback');

  // If background audio fallback already failed, a hidden stalled YT player skips rather than freezing
  const visibleBgFailed = evaluateYouTubeWatchdog({
    key: 'yt4:0',
    playerState: 2,
    time: 0,
    duration: 200,
    isHidden: false,
    bgAudioFailed: true,
    nowMs: 40000 + YT_HIDDEN_STALL_TIMEOUT_MS,
    tracker: {
      key: 'yt4:0',
      lastTime: 0,
      lastAdvanceMs: 40000,
      stateSinceMs: 40000,
      lastState: 2,
    },
  });
  assert.equal(visibleBgFailed.action, 'none');

  const hiddenBgFailed = evaluateYouTubeWatchdog({
    key: 'yt4:0',
    playerState: 2,
    time: 0,
    duration: 200,
    isHidden: true,
    bgAudioFailed: true,
    nowMs: 40000 + YT_HIDDEN_STALL_TIMEOUT_MS,
    tracker: {
      key: 'yt4:0',
      lastTime: 0,
      lastAdvanceMs: 40000,
      stateSinceMs: 40000,
      lastState: 2,
    },
  });
  assert.equal(hiddenBgFailed.action, 'skip');
});

test('evaluateYouTubeWatchdog handles visible-tab CUED/UNSTARTED stalls, prolonged buffering stalls, and normal playback', () => {
  assert.equal(YT_VISIBLE_STALL_TIMEOUT_MS, 7000);
  assert.equal(YT_BUFFERING_STALL_TIMEOUT_MS, 9500);

  // Visible CUED (5) stays 'none' below timeout, then falls back at YT_VISIBLE_STALL_TIMEOUT_MS
  let vis = evaluateYouTubeWatchdog({
    key: 'vis1:0',
    playerState: 5,
    time: 0,
    duration: 210,
    isHidden: false,
    nowMs: 1000,
    tracker: null,
  });
  assert.equal(vis.action, 'none');

  vis = evaluateYouTubeWatchdog({
    key: 'vis1:0',
    playerState: 5,
    time: 0,
    duration: 210,
    isHidden: false,
    nowMs: 1000 + YT_VISIBLE_STALL_TIMEOUT_MS - 100,
    tracker: vis.nextTracker,
  });
  assert.equal(vis.action, 'none');

  vis = evaluateYouTubeWatchdog({
    key: 'vis1:0',
    playerState: 2, // oscillating CUED -> PAUSED without advancing
    time: 0,
    duration: 210,
    isHidden: false,
    nowMs: 1000 + YT_VISIBLE_STALL_TIMEOUT_MS,
    tracker: vis.nextTracker,
  });
  assert.equal(vis.action, 'fallback');

  const visSkip = evaluateYouTubeWatchdog({
    key: 'vis1:0',
    playerState: -1,
    time: 0,
    duration: 210,
    isHidden: false,
    bgAudioFailed: true,
    nowMs: 1000 + YT_VISIBLE_STALL_TIMEOUT_MS,
    tracker: {
      key: 'vis1:0',
      lastTime: 0,
      lastAdvanceMs: 1000,
      stateSinceMs: 1000,
      lastState: -1,
    },
  });
  assert.equal(visSkip.action, 'skip');

  // Stuck BUFFERING (3) triggers fallback at YT_BUFFERING_STALL_TIMEOUT_MS if time does not advance
  let buf = evaluateYouTubeWatchdog({
    key: 'buf1:0',
    playerState: 3,
    time: 12,
    duration: 210,
    isHidden: false,
    nowMs: 5000,
    tracker: null,
  });
  assert.equal(buf.action, 'none');

  buf = evaluateYouTubeWatchdog({
    key: 'buf1:0',
    playerState: 3,
    time: 12,
    duration: 210,
    isHidden: false,
    nowMs: 5000 + YT_VISIBLE_STALL_TIMEOUT_MS,
    tracker: buf.nextTracker,
  });
  assert.equal(buf.action, 'none');

  buf = evaluateYouTubeWatchdog({
    key: 'buf1:0',
    playerState: 3,
    time: 12,
    duration: 210,
    isHidden: false,
    nowMs: 5000 + YT_BUFFERING_STALL_TIMEOUT_MS,
    tracker: buf.nextTracker,
  });
  assert.equal(buf.action, 'fallback');

  // Buffering that makes time progress does not trip the watchdog
  let healthyBuf = evaluateYouTubeWatchdog({
    key: 'buf2:0',
    playerState: 3,
    time: 12,
    duration: 210,
    isHidden: false,
    nowMs: 10000,
    tracker: null,
  });
  healthyBuf = evaluateYouTubeWatchdog({
    key: 'buf2:0',
    playerState: 3,
    time: 13.5,
    duration: 210,
    isHidden: false,
    nowMs: 10000 + YT_BUFFERING_STALL_TIMEOUT_MS,
    tracker: healthyBuf.nextTracker,
  });
  assert.equal(healthyBuf.action, 'none');

  // Healthy active playback (state 1) never triggers stall
  let playing = evaluateYouTubeWatchdog({
    key: 'play1:0',
    playerState: 1,
    time: 20,
    duration: 210,
    isHidden: false,
    nowMs: 20000,
    tracker: null,
  });
  playing = evaluateYouTubeWatchdog({
    key: 'play1:0',
    playerState: 1,
    time: 30,
    duration: 210,
    isHidden: false,
    nowMs: 30000,
    tracker: playing.nextTracker,
  });
  assert.equal(playing.action, 'none');
});

test('evaluateRecoveryTimeout bounds stuck audio recovery attempts cleanly', () => {
  assert.equal(RECOVERY_STALL_TIMEOUT_MS, 10000);
  assert.equal(SEEK_RECOVERY_TIMEOUT_MS, 18000);
  assert.equal(evaluateRecoveryTimeout({ isRecovering: false, recoveringSinceMs: 1000, nowMs: 50000 }), false);
  assert.equal(evaluateRecoveryTimeout({ isRecovering: true, recoveringSinceMs: 1000, nowMs: 10000 }), false);
  assert.equal(
    evaluateRecoveryTimeout({ isRecovering: true, recoveringSinceMs: 1000, nowMs: 1000 + RECOVERY_STALL_TIMEOUT_MS }),
    true
  );
  assert.equal(
    evaluateRecoveryTimeout({
      isRecovering: true,
      recoveringSinceMs: 1000,
      nowMs: 1000 + RECOVERY_STALL_TIMEOUT_MS,
      timeoutMs: SEEK_RECOVERY_TIMEOUT_MS,
    }),
    false
  );
  assert.equal(
    evaluateRecoveryTimeout({
      isRecovering: true,
      recoveringSinceMs: 1000,
      nowMs: 1000 + SEEK_RECOVERY_TIMEOUT_MS,
      timeoutMs: SEEK_RECOVERY_TIMEOUT_MS,
    }),
    true
  );
});

test('isAudioRecoveryComplete and evaluateAudioWatchdog tolerate active mid-song Range seeks', () => {
  assert.equal(SEEK_STALL_TIMEOUT_MS, 12000);

  // Even if audio.currentTime already jumped to seekOnLoad, recovery is NOT complete while seeking or readyState < 3
  assert.equal(
    isAudioRecoveryComplete({ time: 45, seekOnLoad: 45, seeking: true, readyState: 2, paused: false }),
    false
  );
  assert.equal(
    isAudioRecoveryComplete({ time: 45, seekOnLoad: 45, seeking: false, readyState: 2, paused: false }),
    false
  );
  assert.equal(
    isAudioRecoveryComplete({ time: 45, seekOnLoad: 45, seeking: false, readyState: 3, paused: true }),
    false
  );
  assert.equal(
    isAudioRecoveryComplete({ time: 45, seekOnLoad: 45, seeking: false, readyState: 3, paused: false }),
    true
  );

  // Mid-song seek still fetching Range bytes must NOT abort at 5s; only at SEEK_STALL_TIMEOUT_MS (12s)
  const key = 't-seek:/hifi/stream?id=1&retry=manual';
  let wd = evaluateAudioWatchdog({
    key,
    time: 45,
    duration: 240,
    paused: false,
    seekOnLoad: 45,
    seeking: true,
    readyState: 1,
    nowMs: 1000,
    tracker: null,
  });
  wd = evaluateAudioWatchdog({
    key,
    time: 45,
    duration: 240,
    paused: false,
    seekOnLoad: 45,
    seeking: true,
    readyState: 1,
    nowMs: 1000 + AUDIO_STALL_TIMEOUT_MS,
    tracker: wd.nextTracker,
  });
  assert.equal(wd.action, 'none');

  wd = evaluateAudioWatchdog({
    key,
    time: 45,
    duration: 240,
    paused: false,
    seekOnLoad: 45,
    seeking: true,
    readyState: 1,
    nowMs: 1000 + SEEK_STALL_TIMEOUT_MS,
    tracker: wd.nextTracker,
  });
  assert.equal(wd.action, 'recover');
});

test('classifyAudioEnded ignores silent wav unlock pulses and flags premature truncated EOF', () => {
  assert.equal(
    classifyAudioEnded({
      currentSrc: 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA',
      currentTime: 0,
      duration: 0.01,
    }),
    'ignore'
  );

  assert.equal(
    classifyAudioEnded({
      currentSrc: 'https://example.com/hifi/stream?id=kuwo_123',
      currentTime: 0,
      duration: 192,
    }),
    'premature_eof'
  );

  assert.equal(
    classifyAudioEnded({
      currentSrc: 'https://example.com/hifi/stream?id=kuwo_123',
      currentTime: 12,
      duration: 192,
    }),
    'premature_eof'
  );

  assert.equal(
    classifyAudioEnded({
      currentSrc: 'https://example.com/hifi/stream?id=kuwo_123',
      currentTime: 190,
      duration: 192,
    }),
    'ended'
  );

  assert.equal(
    classifyAudioEnded({
      currentSrc: 'https://example.com/hifi/stream?id=kuwo_123',
      currentTime: 10,
      duration: 10,
    }),
    'ended'
  );
});

test('shouldRetryAudioError allows decode error retries before falling back and preserves attempt caps', () => {
  // MEDIA_ERR_DECODE (3) retries up to 2 attempts instead of instant zero-retry fallback
  assert.equal(shouldRetryAudioError({ errorCode: 3, attempts: 0, pos: 14 }), true);
  assert.equal(shouldRetryAudioError({ errorCode: 3, attempts: 1, pos: 14 }), true);
  assert.equal(shouldRetryAudioError({ errorCode: 3, attempts: 2, pos: 14 }), false);

  // MEDIA_ERR_SRC_NOT_SUPPORTED (4) retries up to 3 attempts
  assert.equal(shouldRetryAudioError({ errorCode: 4, attempts: 0, pos: 14 }), true);
  assert.equal(shouldRetryAudioError({ errorCode: 4, attempts: 2, pos: 14 }), true);
  assert.equal(shouldRetryAudioError({ errorCode: 4, attempts: 3, pos: 14 }), false);

  // Early stall (pos < 1.5s) caps at 3 attempts
  assert.equal(shouldRetryAudioError({ errorCode: 2, attempts: 2, pos: 0.5 }), true);
  assert.equal(shouldRetryAudioError({ errorCode: 2, attempts: 3, pos: 0.5 }), false);

  // Mid-song network error (code 2) retries up to maxAttempts (4)
  assert.equal(shouldRetryAudioError({ errorCode: 2, attempts: 3, pos: 45, maxAttempts: 4 }), true);
  assert.equal(shouldRetryAudioError({ errorCode: 2, attempts: 4, pos: 45, maxAttempts: 4 }), false);
});

test('resolveEffectiveAudioDuration, doesAudioSrcMatchTrack, and doesYouTubePlayerMatchTrack block stale or truncated skip cascades', () => {
  // Truncated progressive FLAC duration (4.2s) vs expected track length (240s) uses 240s so it flags premature EOF
  assert.equal(resolveEffectiveAudioDuration(4.2, 240), 240);
  assert.equal(resolveEffectiveAudioDuration(238.5, 240), 238.5);

  assert.equal(
    classifyAudioEnded({
      currentSrc: 'https://example.com/hifi/stream?id=kuwo_222',
      expectedUrl: '/hifi/stream?id=kuwo_222',
      currentTime: 4.2,
      duration: 4.2,
      expectedDuration: 240,
    }),
    'premature_eof'
  );

  // Stale audio element still holding previous track (kuwo_111) while deck switched to kuwo_222 must be ignored
  assert.equal(
    doesAudioSrcMatchTrack('https://example.com/hifi/stream?id=kuwo_111', '/hifi/stream?id=kuwo_222'),
    false
  );
  assert.equal(
    doesAudioSrcMatchTrack('https://example.com/hifi/stream?id=kuwo_222&retry=1&t=999', '/hifi/stream?id=kuwo_222'),
    true
  );
  assert.equal(
    classifyAudioEnded({
      currentSrc: 'https://example.com/hifi/stream?id=kuwo_111',
      expectedUrl: '/hifi/stream?id=kuwo_222',
      currentTime: 190,
      duration: 192,
      expectedDuration: 240,
    }),
    'ignore'
  );

  assert.equal(doesYouTubePlayerMatchTrack('AAAAAAAAAAA', 'BBBBBBBBBBB'), false);
  assert.equal(doesYouTubePlayerMatchTrack('BBBBBBBBBBB', 'BBBBBBBBBBB'), true);
  assert.equal(doesYouTubePlayerMatchTrack('', 'BBBBBBBBBBB'), true);
});
