/**
 * Chooses how many WebRTC connections a transfer uses when the user has not picked a number.
 *
 * Browsers grow a connection's speed by a fixed step per round trip and cut it on every lost
 * packet. Nearby, four connections already fill the link, and more only compete with each other.
 * Over the internet each one stays slow, so the total grows with their number.
 */

export const BASE_WEBRTC_LANES = 4;
/** Below this round trip the two devices are practically on one network. */
export const NEARBY_RTT_MS = 12;
/** How long a new lane count runs before its speed is judged. */
export const LANE_TRIAL_MS = 2500;
/** More lanes stay worthwhile only while each step brings at least this much. */
const MIN_GAIN = 1.15;
/** With less than this left, new connections would open too late to help. */
const MIN_SECONDS_LEFT = 4;

export function startingWebRtcLanes(rttMs: number | null, farLanes: number): number {
  return rttMs !== null && rttMs < NEARBY_RTT_MS
    ? Math.min(BASE_WEBRTC_LANES, farLanes)
    : farLanes;
}

export interface LaneScaleSample {
  nowMs: number;
  openLanes: number;
  targetLanes: number;
  bytesPerSec: number;
  remainingBytes: number;
  /** The send buffers have data waiting, so the link and not the disk sets the speed. */
  linkLimited: boolean;
}

/** Doubles the lanes while that measurably speeds the transfer up, then leaves them alone. */
export class LaneScaler {
  private trialSinceMs: number | null = null;
  private speedBeforeStep = 0;
  private settled = false;

  constructor(private readonly maxLanes: number) {}

  /** Returns a higher lane target, or null to stay. */
  next(sample: LaneScaleSample): number | null {
    if (this.settled || sample.targetLanes >= this.maxLanes) return null;
    // Speed says nothing while lanes are still connecting or the link is not the limit.
    if (sample.openLanes < sample.targetLanes || !sample.linkLimited) {
      this.trialSinceMs = null;
      return null;
    }
    if (this.trialSinceMs === null) {
      this.trialSinceMs = sample.nowMs;
      return null;
    }
    if (sample.nowMs - this.trialSinceMs < LANE_TRIAL_MS) return null;
    if (sample.bytesPerSec < this.speedBeforeStep * MIN_GAIN) {
      this.settled = true;
      return null;
    }
    if (sample.remainingBytes < sample.bytesPerSec * MIN_SECONDS_LEFT) return null;
    this.speedBeforeStep = sample.bytesPerSec;
    this.trialSinceMs = null;
    return Math.min(this.maxLanes, sample.targetLanes * 2);
  }
}
