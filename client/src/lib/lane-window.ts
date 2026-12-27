const MB = 1024 * 1024;

/** Bytes a WebRTC lane may hold in its send buffer. Chromium's hard limit is 16 MB. */
export interface LaneWindowLimits {
  startBytes: number;
  minBytes: number;
  maxBytes: number;
}

// A connection sends its first bytes in bursts. With 2 MB waiting, a burst overflows the socket
// and every lane freezes for over a second, so each one starts small and grows as it drains.
export const DESKTOP_LANE_WINDOW: LaneWindowLimits = {
  startBytes: MB / 2,
  minBytes: MB / 2,
  maxBytes: 6 * MB,
};
export const MOBILE_LANE_WINDOW: LaneWindowLimits = {
  startBytes: MB / 2,
  minBytes: MB / 2,
  maxBytes: 3 * MB,
};

/**
 * Seconds of sending a lane keeps queued. Long enough to ride out a busy tab or a background
 * timer, short enough that a slow link is never minutes behind what the page believes it sent.
 */
const QUEUED_SECONDS = 1.5;
const GROWTH_STEP_BYTES = MB / 2;
/** The limits above are for this many lanes; more lanes share the same total. */
const FULL_WINDOW_LANES = 4;
const SMALLEST_WINDOW_BYTES = 192 * 1024;
/** Shrinks gradually, so one quiet interval does not starve a fast lane. */
const SHRINK_RATIO = 0.75;

export interface LaneWindowSample {
  drainedDeltaBytes: number;
  elapsedMs: number;
  bufferedBytes: number;
}

export function shareLaneWindow(limits: LaneWindowLimits, laneCount: number): LaneWindowLimits {
  const share = Math.min(1, FULL_WINDOW_LANES / Math.max(1, laneCount));
  const scale = (bytes: number): number => Math.max(SMALLEST_WINDOW_BYTES, bytes * share);
  return {
    startBytes: scale(limits.startBytes),
    minBytes: scale(limits.minBytes),
    maxBytes: scale(limits.maxBytes),
  };
}

/** Follows the speed at which the lane really drains. */
export function nextLaneWindow(
  current: number,
  sample: LaneWindowSample,
  limits: LaneWindowLimits,
): number {
  // An idle lane says nothing about the link.
  if (sample.elapsedMs <= 0 || (sample.drainedDeltaBytes <= 0 && sample.bufferedBytes <= 0)) {
    return current;
  }
  const bytesPerSec = (Math.max(0, sample.drainedDeltaBytes) * 1000) / sample.elapsedMs;
  const target = Math.min(limits.maxBytes, Math.max(limits.minBytes, bytesPerSec * QUEUED_SECONDS));
  if (target > current) return Math.min(target, current + GROWTH_STEP_BYTES);
  return Math.max(target, current * SHRINK_RATIO);
}
