const MB = 1024 * 1024;

/** Bytes a WebRTC lane may hold in its send buffer. Chromium's hard limit is 16 MB. */
export interface LaneWindowLimits {
  startBytes: number;
  maxBytes: number;
}

export const DESKTOP_LANE_WINDOW: LaneWindowLimits = { startBytes: 3 * MB, maxBytes: 6 * MB };
export const MOBILE_LANE_WINDOW: LaneWindowLimits = { startBytes: 1.5 * MB, maxBytes: 3 * MB };

const GROWTH_STEP_BYTES = MB / 2;
const MAX_GROWTH_RTT_MS = 120;

export interface LaneWindowSample {
  drainedDeltaBytes: number;
  bufferedBytes: number;
  rttMs: number | null;
}

/** Grows while the lane drains cleanly and falls back to the start size when it does not. */
export function nextLaneWindow(
  current: number,
  sample: LaneWindowSample,
  limits: LaneWindowLimits,
): number {
  const slowPath = sample.rttMs !== null && sample.rttMs >= MAX_GROWTH_RTT_MS;
  const stuck = sample.drainedDeltaBytes <= 0 && sample.bufferedBytes > 0;
  if (stuck) return limits.startBytes;
  if (slowPath || sample.drainedDeltaBytes <= 0) return current;
  return Math.min(limits.maxBytes, current + GROWTH_STEP_BYTES);
}
