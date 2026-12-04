import test from 'node:test';
import assert from 'node:assert/strict';

import { computeMarqueeMetrics } from '../src/utils/marquee.js';

test('computeMarqueeMetrics stays static when content fits or within 2px tolerance', () => {
  assert.deepEqual(computeMarqueeMetrics({ clientWidth: 0, scrollWidth: 120 }), {
    isOverflowing: false,
    shiftPx: 0,
    durationSec: 0,
  });

  assert.deepEqual(computeMarqueeMetrics({ clientWidth: 240, scrollWidth: 240 }), {
    isOverflowing: false,
    shiftPx: 0,
    durationSec: 0,
  });

  assert.deepEqual(computeMarqueeMetrics({ clientWidth: 240, scrollWidth: 242 }), {
    isOverflowing: false,
    shiftPx: 0,
    durationSec: 0,
  });
});

test('computeMarqueeMetrics calculates shift distance and clamps animation duration', () => {
  const small = computeMarqueeMetrics({ clientWidth: 200, scrollWidth: 220.4 });
  assert.equal(small.isOverflowing, true);
  assert.equal(small.shiftPx, 21);
  assert.equal(small.durationSec, 6);

  const medium = computeMarqueeMetrics({ clientWidth: 200, scrollWidth: 340 });
  assert.equal(medium.isOverflowing, true);
  assert.equal(medium.shiftPx, 140);
  assert.equal(medium.durationSec, 8.5);

  const huge = computeMarqueeMetrics({ clientWidth: 180, scrollWidth: 900 });
  assert.equal(huge.isOverflowing, true);
  assert.equal(huge.shiftPx, 720);
  assert.equal(huge.durationSec, 18);
});
