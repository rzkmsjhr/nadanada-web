/**
 * Computes marquee shift and duration from container and content widths.
 * Returns static metrics when content fits within the 2px rounding tolerance.
 */
export function computeMarqueeMetrics({ clientWidth = 0, scrollWidth = 0 } = {}) {
  const vw = Number(clientWidth) || 0;
  const sw = Number(scrollWidth) || 0;
  if (vw <= 0 || sw <= vw + 2) {
    return { isOverflowing: false, shiftPx: 0, durationSec: 0 };
  }
  const shiftPx = Math.ceil(sw - vw);
  const durationSec = Math.max(6, Math.min(18, Number((3.5 + shiftPx / 28).toFixed(2))));
  return { isOverflowing: true, shiftPx, durationSec };
}
