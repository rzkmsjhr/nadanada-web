import React, { useLayoutEffect, useRef, useState } from 'react';
import { computeMarqueeMetrics } from '../utils/marquee';

/**
 * Renders single-line text or inline interactive links that gently ping-pong
 * marquee only when overflowing, pausing at each end and on pointer/focus interaction.
 */
export default function OverflowMarquee({
  as: Tag = 'span',
  className = '',
  style = undefined,
  measureKey = '',
  title = undefined,
  children,
}) {
  const wrapRef = useRef(null);
  const innerRef = useRef(null);
  const [metrics, setMetrics] = useState({ isOverflowing: false, shiftPx: 0, durationSec: 0 });

  useLayoutEffect(() => {
    const wrapEl = wrapRef.current;
    const innerEl = innerRef.current;
    if (!wrapEl || !innerEl) return undefined;

    let rafId = 0;
    const measure = () => {
      rafId = 0;
      const next = computeMarqueeMetrics({
        clientWidth: wrapEl.clientWidth,
        scrollWidth: innerEl.scrollWidth,
      });
      setMetrics((prev) =>
        prev.isOverflowing === next.isOverflowing &&
        prev.shiftPx === next.shiftPx &&
        prev.durationSec === next.durationSec
          ? prev
          : next
      );
    };

    const scheduleMeasure = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(measure);
    };

    scheduleMeasure();

    let ro = null;
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(scheduleMeasure);
      ro.observe(wrapEl);
      ro.observe(innerEl);
    }

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (ro) ro.disconnect();
    };
  }, [measureKey]);

  const mergedStyle = metrics.isOverflowing
    ? {
        ...style,
        '--marquee-shift': `-${metrics.shiftPx}px`,
        '--marquee-duration': `${metrics.durationSec}s`,
      }
    : style;

  return (
    <Tag
      ref={wrapRef}
      title={title}
      className={`overflow-marquee ${metrics.isOverflowing ? 'is-overflowing' : ''} ${className}`.trim()}
      style={mergedStyle}
    >
      <span ref={innerRef} className="overflow-marquee-inner">
        {children}
      </span>
    </Tag>
  );
}
