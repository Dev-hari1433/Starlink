import type { RouteKind, TransportEngine } from '../types/transfer.js';

export interface SpeedSample {
  bytes: number;
  timeMs: number;
}

export interface SpeedSnapshot {
  bytesPerSec: number;
  mbps: number;
  isStalled: boolean;
}

export interface PeakSpeedSnapshot {
  bytesPerSec: number;
  mbps: number;
}

export interface SpeedTrackerOptions {
  windowMs?: number;
  stallThresholdMs?: number;
}

/**
 * Tracks peak observed throughput (B/s and Mbps) over the lifetime of a batch.
 */
export class PeakSpeedTracker {
  private peakBytesPerSec = 0;

  reset(): void {
    this.peakBytesPerSec = 0;
  }

  record(bytesPerSec: number): PeakSpeedSnapshot {
    if (Number.isFinite(bytesPerSec) && bytesPerSec > this.peakBytesPerSec) {
      this.peakBytesPerSec = bytesPerSec;
    }
    return this.getSnapshot();
  }

  getSnapshot(): PeakSpeedSnapshot {
    return {
      bytesPerSec: this.peakBytesPerSec,
      mbps: (this.peakBytesPerSec * 8) / 1_000_000,
    };
  }
}

/**
 * True 2-second sliding-window throughput tracker driven strictly by actual
 * application payload bytes. Immediately reports 0 B/s (isStalled: true) if no
 * new bytes advance for >= stallThresholdMs instead of decaying exponentially.
 */
export class SpeedTracker {
  private readonly windowMs: number;
  private readonly stallThresholdMs: number;
  private readonly samples: SpeedSample[] = [];
  private lastBytes = 0;
  private lastAdvanceTimeMs: number | null = null;

  constructor(options: SpeedTrackerOptions = {}) {
    this.windowMs = options.windowMs ?? 2000;
    this.stallThresholdMs = options.stallThresholdMs ?? 2000;
  }

  reset(): void {
    this.samples.length = 0;
    this.lastBytes = 0;
    this.lastAdvanceTimeMs = null;
  }

  record(totalBytes: number, timeMs: number): void {
    const safeBytes = Math.max(0, totalBytes);
    if (this.samples.length === 0) {
      this.samples.push({ bytes: safeBytes, timeMs });
      this.lastBytes = safeBytes;
      this.lastAdvanceTimeMs = safeBytes > 0 ? timeMs : null;
      return;
    }

    if (safeBytes > this.lastBytes) {
      this.lastAdvanceTimeMs = timeMs;
    } else if (safeBytes < this.lastBytes) {
      // Handle rewind/seek cleanly without negative deltas.
      this.samples.length = 0;
      this.lastAdvanceTimeMs = timeMs;
    }
    this.lastBytes = safeBytes;

    const lastSample = this.samples[this.samples.length - 1];
    if (lastSample && lastSample.timeMs === timeMs) {
      lastSample.bytes = safeBytes;
    } else {
      this.samples.push({ bytes: safeBytes, timeMs });
    }
    this.prune(timeMs);
  }

  getSnapshot(nowMs: number = this.samples[this.samples.length - 1]?.timeMs ?? 0): SpeedSnapshot {
    this.prune(nowMs);

    if (this.lastAdvanceTimeMs === null) {
      return { bytesPerSec: 0, mbps: 0, isStalled: false };
    }

    if (nowMs - this.lastAdvanceTimeMs >= this.stallThresholdMs) {
      return { bytesPerSec: 0, mbps: 0, isStalled: true };
    }

    if (this.samples.length < 2) {
      return { bytesPerSec: 0, mbps: 0, isStalled: false };
    }

    const oldest = this.samples[0];
    const newest = this.samples[this.samples.length - 1];
    const elapsedSec = (newest.timeMs - oldest.timeMs) / 1000;
    if (elapsedSec <= 0) {
      return { bytesPerSec: 0, mbps: 0, isStalled: false };
    }

    const deltaBytes = Math.max(0, newest.bytes - oldest.bytes);
    if (deltaBytes === 0) {
      return { bytesPerSec: 0, mbps: 0, isStalled: true };
    }

    const bytesPerSec = deltaBytes / elapsedSec;
    return {
      bytesPerSec,
      mbps: (bytesPerSec * 8) / 1_000_000,
      isStalled: false,
    };
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    // Drop samples strictly older than the 2s window while keeping the newest
    // sample if it precedes cutoff so subsequent advances measure clean deltas.
    while (this.samples.length > 1 && this.samples[0].timeMs < cutoff) {
      this.samples.shift();
    }
  }
}

export function computeEtaSeconds(
  totalBytes: number,
  transferredBytes: number,
  bytesPerSec: number,
): number | null {
  const remaining = Math.max(0, totalBytes - transferredBytes);
  if (remaining === 0) return 0;
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return null;
  return remaining / bytesPerSec;
}

export function formatEta(
  seconds: number | null,
  _options?: { calculating?: boolean },
): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) {
    return 'Calculating…';
  }
  const rounded = Math.ceil(seconds);
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  if (mins < 60) return `${mins}m ${secs}s`;
  const hours = Math.floor(mins / 60);
  return `${hours}h ${mins % 60}m`;
}

export function formatMbps(mbps: number): string {
  if (!Number.isFinite(mbps) || mbps <= 0) return '0 Mbps';
  return `${mbps >= 100 ? mbps.toFixed(0) : mbps >= 10 ? mbps.toFixed(1) : mbps.toFixed(2)} Mbps`;
}

/**
 * Computes monotonically non-decreasing wire-drained bytes from enqueued bytes
 * minus currently buffered SCTP bytes so sender speed never reflects instant
 * RAM enqueue spikes.
 */
export function computeDrainedBytes(
  totalEnqueuedBytes: number,
  totalBufferedBytes: number,
  prevDrainedBytes: number = 0,
): number {
  const safeEnqueued = Math.max(0, Number.isFinite(totalEnqueuedBytes) ? totalEnqueuedBytes : 0);
  const safeBuffered = Math.max(0, Number.isFinite(totalBufferedBytes) ? totalBufferedBytes : 0);
  const safePrev = Math.max(0, Number.isFinite(prevDrainedBytes) ? prevDrainedBytes : 0);
  return Math.max(safePrev, Math.max(0, safeEnqueued - safeBuffered));
}

export function isLocalNetworkIpOrHost(addr?: string | null): boolean {
  if (!addr || typeof addr !== 'string') return false;
  let cleaned = addr.trim().toLowerCase();
  if (!cleaned) return false;
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    cleaned = cleaned.slice(1, -1);
  }
  const zoneIdx = cleaned.indexOf('%');
  if (zoneIdx !== -1) {
    cleaned = cleaned.slice(0, zoneIdx);
  }
  if (!cleaned) return false;
  cleaned = cleaned.replace(/\.+$/, '');
  if (!cleaned) return false;
  if (cleaned.endsWith('.local')) return true;
  if (cleaned === '::1') return true;
  if (cleaned.startsWith('::ffff:')) {
    return isLocalNetworkIpOrHost(cleaned.slice('::ffff:'.length));
  }
  if (/^fe[89ab][0-9a-f]:/.test(cleaned) || /^f[cd][0-9a-f]{2}:/.test(cleaned)) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(cleaned);
  if (ipv4Match) {
    const a = Number.parseInt(ipv4Match[1], 10);
    const b = Number.parseInt(ipv4Match[2], 10);
    const c = Number.parseInt(ipv4Match[3], 10);
    const d = Number.parseInt(ipv4Match[4], 10);
    if (a > 255 || b > 255 || c > 255 || d > 255) return false;
    if (a === 10 || a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
  }
  return false;
}

export function classifyRouteKind(
  localType: string | null,
  remoteType: string | null,
  localAddress?: string | null,
  remoteAddress?: string | null,
): RouteKind {
  if (!localType && !remoteType) return 'unknown';
  if (localType === 'relay' || remoteType === 'relay') return 'turn-relay';
  if (localType === 'host' && remoteType === 'host') return 'lan-direct';

  const localIsLan = isLocalNetworkIpOrHost(localAddress);
  const remoteIsLan = isLocalNetworkIpOrHost(remoteAddress);
  if (localIsLan && remoteIsLan) return 'lan-direct';
  if ((localType === 'host' && remoteIsLan) || (remoteType === 'host' && localIsLan)) {
    return 'lan-direct';
  }

  if (
    localType === 'srflx' ||
    remoteType === 'srflx' ||
    localType === 'prflx' ||
    remoteType === 'prflx'
  ) {
    return 'p2p-direct';
  }
  return 'unknown';
}

export function formatRouteLabel(
  routeKind: RouteKind,
  transportEngine: TransportEngine = 'webrtc',
): string {
  if (transportEngine === 'cloud-pipe' || routeKind === 'cloud-pipe') {
    return 'E2EE Turbo Relay (Port 443)';
  }
  switch (routeKind) {
    case 'lan-direct':
      return transportEngine === 'lan-tcp'
        ? 'Direct LAN · TCP Turbo'
        : 'Direct LAN · WebRTC';
    case 'p2p-direct':
      return 'Direct P2P · WebRTC';
    case 'turn-relay':
      return 'Encrypted Relay (TURN)';
    default:
      return 'Negotiating route…';
  }
}

export const SLOW_LANE_EVAL_INTERVAL_MS = 3000;
export const SLOW_LANE_HOLD_MS = 10_000;
export const SLOW_LANE_MEDIAN_RATIO = 0.2;
export const SLOW_LANE_ABS_FLOOR_BPS = 250 * 1024;
export const SLOW_LANE_BUFFERED_FLOOR_BYTES = 512 * 1024;
export const SLOW_LANE_COOLDOWN_MS = 20_000;

export interface LaneHealthSample {
  laneId: number;
  speedBytesPerSec: number;
  bufferedAmount: number;
  isOpen: boolean;
}

/**
 * Detects auxiliary WebRTC lanes suffering SCTP congestion collapse
 * (< 20% of healthy median speed OR < 250 KB/s with > 512 KB buffered
 * for 6 consecutive seconds) so the session can requeue and recycle them.
 */
export class SlowLaneRecycler {
  private readonly degradedSinceMs = new Map<number, number>();
  private readonly lastRecycledMs = new Map<number, number>();
  private lastEvalMs = 0;

  reset(): void {
    this.degradedSinceMs.clear();
    this.lastRecycledMs.clear();
    this.lastEvalMs = 0;
  }

  evaluate(nowMs: number, lanes: LaneHealthSample[]): number[] {
    if (this.lastEvalMs !== 0 && nowMs - this.lastEvalMs < SLOW_LANE_EVAL_INTERVAL_MS) {
      return [];
    }
    this.lastEvalMs = nowMs;

    const openLanes = lanes.filter((l) => l.isOpen);
    if (openLanes.length < 2) {
      return [];
    }

    const activeSpeeds = openLanes
      .map((l) => l.speedBytesPerSec)
      .filter((s) => s > 0)
      .sort((a, b) => a - b);

    const median =
      activeSpeeds.length === 0
        ? 0
        : activeSpeeds.length % 2 === 1
          ? activeSpeeds[(activeSpeeds.length - 1) / 2]!
          : (activeSpeeds[activeSpeeds.length / 2 - 1]! + activeSpeeds[activeSpeeds.length / 2]!) / 2;

    const toRecycle: number[] = [];

    for (const lane of openLanes) {
      if (lane.laneId === 0) continue; // Never drop primary control lane.
      const lastRecycled = this.lastRecycledMs.get(lane.laneId) ?? 0;
      if (lastRecycled > 0 && nowMs - lastRecycled < SLOW_LANE_COOLDOWN_MS) {
        continue;
      }

      const collapsedVsMedian =
        median >= SLOW_LANE_ABS_FLOOR_BPS && lane.speedBytesPerSec < median * SLOW_LANE_MEDIAN_RATIO;
      const stalledWithBuffer =
        lane.bufferedAmount > SLOW_LANE_BUFFERED_FLOOR_BYTES &&
        lane.speedBytesPerSec < SLOW_LANE_ABS_FLOOR_BPS;

      if (collapsedVsMedian || stalledWithBuffer) {
        const since = this.degradedSinceMs.get(lane.laneId) ?? nowMs;
        this.degradedSinceMs.set(lane.laneId, since);
        if (nowMs - since >= SLOW_LANE_HOLD_MS) {
          this.degradedSinceMs.delete(lane.laneId);
          this.lastRecycledMs.set(lane.laneId, nowMs);
          toRecycle.push(lane.laneId);
        }
      } else {
        this.degradedSinceMs.delete(lane.laneId);
      }
    }

    return toRecycle;
  }
}

export const SCTP_DEADLOCK_BUFFERED_MIN_BYTES = 512 * 1024;
export const SCTP_DEADLOCK_HOLD_MS = 4000;
export const SCTP_DEADLOCK_COOLDOWN_MS = 15_000;
export const SCTP_ALL_STALL_MIN_BPS = 1024 * 1024;

export interface SctpLaneHealthSample {
  laneId: number;
  bufferedAmount: number;
  drainedBytes: number;
  speedBytesPerSec: number;
  isOpen: boolean;
}

export interface SctpDeadlockEvaluation {
  deadlockedAuxLanes: number[];
  primaryDeadlocked: boolean;
  allStalled: boolean;
}

/**
 * Monitors every open WebRTC lane for dcSCTP deadlocks (bufferedAmount >= 512 KB
 * with zero bytes drained for >= 4 consecutive seconds) and detects batch-wide
 * stalls (< 1 MB/s including 0 B/s while buffered) so the session can recycle
 * deadlocked lanes or trigger Auto Speed Boost cleanly.
 */
export class SctpDeadlockBreaker {
  private readonly lastProgressByLane = new Map<number, { bytes: number; atMs: number }>();
  private readonly lastActionMs = new Map<number, number>();
  private allStalledSinceMs: number | null = null;

  reset(): void {
    this.lastProgressByLane.clear();
    this.lastActionMs.clear();
    this.allStalledSinceMs = null;
  }

  evaluate(nowMs: number, lanes: SctpLaneHealthSample[]): SctpDeadlockEvaluation {
    const openLanes = lanes.filter((l) => l.isOpen);
    const deadlockedAuxLanes: number[] = [];
    let primaryDeadlocked = false;

    const openIds = new Set<number>();
    let totalBuffered = 0;
    let totalSpeedBps = 0;

    for (const lane of openLanes) {
      openIds.add(lane.laneId);
      totalBuffered += Math.max(0, lane.bufferedAmount);
      totalSpeedBps += Math.max(0, lane.speedBytesPerSec);

      const prev = this.lastProgressByLane.get(lane.laneId);
      if (!prev || lane.drainedBytes > prev.bytes) {
        this.lastProgressByLane.set(lane.laneId, { bytes: lane.drainedBytes, atMs: nowMs });
        continue;
      }

      if (lane.bufferedAmount < SCTP_DEADLOCK_BUFFERED_MIN_BYTES) {
        this.lastProgressByLane.set(lane.laneId, { bytes: lane.drainedBytes, atMs: nowMs });
        continue;
      }

      const lastAction = this.lastActionMs.get(lane.laneId) ?? 0;
      if (lastAction > 0 && nowMs - lastAction < SCTP_DEADLOCK_COOLDOWN_MS) {
        continue;
      }

      if (nowMs - prev.atMs >= SCTP_DEADLOCK_HOLD_MS) {
        this.lastActionMs.set(lane.laneId, nowMs);
        this.lastProgressByLane.set(lane.laneId, { bytes: lane.drainedBytes, atMs: nowMs });
        if (lane.laneId === 0) {
          primaryDeadlocked = true;
        } else {
          deadlockedAuxLanes.push(lane.laneId);
        }
      }
    }

    for (const id of [...this.lastProgressByLane.keys()]) {
      if (!openIds.has(id)) {
        this.lastProgressByLane.delete(id);
      }
    }

    let allStalled = false;
    if (
      openLanes.length > 0 &&
      totalBuffered >= SCTP_DEADLOCK_BUFFERED_MIN_BYTES &&
      totalSpeedBps < SCTP_ALL_STALL_MIN_BPS
    ) {
      if (this.allStalledSinceMs === null) {
        this.allStalledSinceMs = nowMs;
      } else if (nowMs - this.allStalledSinceMs >= SCTP_DEADLOCK_HOLD_MS) {
        allStalled = true;
      }
    } else {
      this.allStalledSinceMs = null;
    }

    return { deadlockedAuxLanes, primaryDeadlocked, allStalled };
  }
}

/**
 * Computes honest per-file wire-drained bytes from sequential per-file enqueue
 * counts and total wire-drained bytes across lanes. Guarantees:
 *   - 0 <= drained[i] <= enqueuedByFile[i]
 *   - sum(drained) === Math.min(sum(enqueuedByFile), totalDrainedBytes)
 * Eliminates fake enqueue progress/speed spikes when DataChannel buffers stall.
 */
export function computePerFileDrainedBytes(
  enqueuedByFile: ArrayLike<number>,
  totalDrainedBytes: number,
): number[] {
  const count = enqueuedByFile.length;
  const out = new Array<number>(count).fill(0);
  let totalEnqueued = 0;
  for (let i = 0; i < count; i++) {
    totalEnqueued += Math.max(0, enqueuedByFile[i] ?? 0);
  }
  const safeDrained = Math.max(0, Math.min(totalEnqueued, totalDrainedBytes));
  let queuedAhead = Math.max(0, totalEnqueued - safeDrained);

  for (let i = count - 1; i >= 0; i--) {
    const enq = Math.max(0, enqueuedByFile[i] ?? 0);
    if (queuedAhead <= 0) {
      out[i] = enq;
    } else if (enq >= queuedAhead) {
      out[i] = enq - queuedAhead;
      queuedAhead = 0;
    } else {
      out[i] = 0;
      queuedAhead -= enq;
    }
  }
  return out;
}

export interface BottleneckDiagnosticInput {
  routeKind: RouteKind;
  transportEngine: TransportEngine;
  isQuickTunnel: boolean;
  speedMbps: number;
  packetLossPct: number | null;
  rttMs: number | null;
  cloudPipeAvailable: boolean;
}

export function computeBottleneckStatus(input: BottleneckDiagnosticInput): {
  status: string;
  level: 'ok' | 'info' | 'warn';
} {
  if (input.transportEngine === 'lan-tcp') {
    return {
      status: 'Running at full local LAN speed (TCP Turbo · AES-256-GCM)',
      level: 'ok',
    };
  }
  if (input.transportEngine === 'cloud-pipe') {
    return {
      status: input.isQuickTunnel
        ? 'Running through temporary Cloudflare Quick Tunnel (deploy to a regional server for full speed)'
        : 'Running over the E2EE Turbo Relay (parallel encrypted streams on port 443)',
      level: input.isQuickTunnel ? 'warn' : 'ok',
    };
  }
  if (input.isQuickTunnel && input.speedMbps > 0 && input.speedMbps < 15) {
    return {
      status:
        'Running through temporary Cloudflare Quick Tunnel (bandwidth limited by tunnel — use direct LAN IP or deploy to a nearby regional server for full speed)',
      level: 'warn',
    };
  }
  if (input.packetLossPct !== null && input.packetLossPct >= 1.5) {
    return {
      status: input.cloudPipeAvailable
        ? 'UDP packet loss/throttling detected on WebRTC — switching to E2EE Cloud Pipe recommended'
        : `UDP packet loss detected (${input.packetLossPct.toFixed(1)}%) — auto-tuning chunk size down`,
      level: 'warn',
    };
  }
  if (input.speedMbps > 0 && input.speedMbps < 12 && input.rttMs !== null && input.rttMs > 120) {
    return {
      status: input.cloudPipeAvailable
        ? 'High latency / UDP throttling detected on WebRTC — E2EE Cloud Pipe may run faster'
        : 'High latency detected — using 16 KB chunks across parallel lanes',
      level: 'warn',
    };
  }
  if (input.routeKind === 'lan-direct') {
    return {
      status: 'Running at full link capacity (Direct LAN WebRTC)',
      level: 'ok',
    };
  }
  if (input.routeKind === 'p2p-direct') {
    return {
      status: 'Running direct peer-to-peer over WebRTC',
      level: 'ok',
    };
  }
  if (input.routeKind === 'turn-relay') {
    return {
      status: 'Using encrypted TURN relay (carrier/firewall blocked direct P2P)',
      level: 'info',
    };
  }
  return {
    status: 'Measuring network path…',
    level: 'info',
  };
}
