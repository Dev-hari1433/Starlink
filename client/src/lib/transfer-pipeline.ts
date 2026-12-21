import { encodeChunkFrame } from './chunk-frame.js';
import { MAX_CHUNK_SIZE } from './transfer-protocol.js';

/** Read files in 4 MB super-blocks on desktop (1 MB on mobile via device profile) to avoid per-chunk Blob IPC stalls. */
export const SUPER_BLOCK_BYTES = 4 * 1024 * 1024;

/** Keep a 24 MB credit-based prefetch window on desktop (6 MB on mobile via device profile). */
export const PREFETCH_WINDOW_BYTES = 24 * 1024 * 1024;

/** Coalesce incoming chunks into 4 MB contiguous disk writes on mobile/desktop storage. */
export const WRITE_BUFFER_BYTES = 4 * 1024 * 1024;

/** Spin up parallel PeerConnection lanes when a batch exceeds 2 MB. */
export const MIN_PARALLEL_BATCH_BYTES = 2 * 1024 * 1024;

/** Backward-compatible alias for MIN_PARALLEL_BATCH_BYTES. */
export const TURBO_MIN_FILE_SIZE_BYTES = MIN_PARALLEL_BATCH_BYTES;

/** Keep small files up to 8 MB in a contiguous RAM buffer to avoid OPFS handle thrashing. */
export const SMALL_FILE_RAM_LIMIT_BYTES = 8 * 1024 * 1024;

/** Cap total in-flight RAM-pool bytes across concurrent small files to 256 MB. */
export const RAM_POOL_BUDGET_BYTES = 256 * 1024 * 1024;

export type StorageTier = 'ram-pool' | 'disk-stream' | 'fsa';

export interface ReceiverTierBudget {
  smallFileLimitBytes?: number;
  ramPoolBudgetBytes?: number;
}

export function selectReceiverStorageTier(
  fileSize: number,
  ramPoolUsedBytes: number,
  hasFsaHandle: boolean,
  budget?: ReceiverTierBudget,
): StorageTier {
  const smallFileLimit = budget?.smallFileLimitBytes ?? SMALL_FILE_RAM_LIMIT_BYTES;
  const ramPoolBudget = budget?.ramPoolBudgetBytes ?? RAM_POOL_BUDGET_BYTES;
  if (
    fileSize >= 0 &&
    fileSize <= smallFileLimit &&
    ramPoolUsedBytes + fileSize <= ramPoolBudget
  ) {
    return 'ram-pool';
  }
  return hasFsaHandle ? 'fsa' : 'disk-stream';
}

export interface PackedChunkFrame {
  chunkIndex: number;
  payloadLength: number;
  frame: ArrayBuffer;
}

export interface FlushedWriteBlock {
  offset: number;
  data: Uint8Array<ArrayBuffer>;
}

export interface ScheduledChunkRef {
  fileIndex: number;
  chunkIndex: number;
  payloadLength: number;
}

export function shouldOpenParallelLanes(
  batchTotalBytes: number,
  requestedLanes: number,
): boolean {
  return requestedLanes > 1 && batchTotalBytes > MIN_PARALLEL_BATCH_BYTES;
}

export function shouldStripeAcrossTurboLanes(
  fileSize: number,
  openLaneCount: number,
  chunkSize: number = MAX_CHUNK_SIZE,
): boolean {
  return openLaneCount > 1 && fileSize > chunkSize;
}

/**
 * Tracks in-flight chunks across parallel data-channel lanes, selects the
 * least-buffered open lane below highWater with round-robin tie-breaking, and
 * requeues every unacknowledged chunk if an auxiliary lane drops mid-transfer.
 */
export class LaneScheduler {
  private readonly inFlightByLane = new Map<number, Map<number, Map<number, ScheduledChunkRef>>>();
  private readonly retransmitKeys = new Map<number, Set<number>>();
  private retransmitQueue: ScheduledChunkRef[] = [];
  private retransmitHead = 0;
  private rrCursor = 0;

  recordDispatched(laneId: number, ref: ScheduledChunkRef): void {
    let byFile = this.inFlightByLane.get(laneId);
    if (!byFile) {
      byFile = new Map();
      this.inFlightByLane.set(laneId, byFile);
    }
    let byChunk = byFile.get(ref.fileIndex);
    if (!byChunk) {
      byChunk = new Map();
      byFile.set(ref.fileIndex, byChunk);
    }
    byChunk.set(ref.chunkIndex, {
      fileIndex: ref.fileIndex,
      chunkIndex: ref.chunkIndex,
      payloadLength: ref.payloadLength,
    });
  }

  acknowledgeFile(fileIndex: number): void {
    for (const [laneId, byFile] of this.inFlightByLane) {
      byFile.delete(fileIndex);
      if (byFile.size === 0) {
        this.inFlightByLane.delete(laneId);
      }
    }
    if (this.retransmitKeys.delete(fileIndex)) {
      const remaining: ScheduledChunkRef[] = [];
      for (let i = this.retransmitHead; i < this.retransmitQueue.length; i += 1) {
        const entry = this.retransmitQueue[i]!;
        if (entry.fileIndex !== fileIndex) {
          remaining.push(entry);
        }
      }
      this.retransmitQueue = remaining;
      this.retransmitHead = 0;
    }
  }

  requeueLane(laneId: number): ScheduledChunkRef[] {
    const byFile = this.inFlightByLane.get(laneId);
    if (!byFile) return [];
    this.inFlightByLane.delete(laneId);

    const requeued: ScheduledChunkRef[] = [];
    for (const byChunk of byFile.values()) {
      for (const ref of byChunk.values()) {
        requeued.push(ref);
      }
    }
    requeued.sort((a, b) => a.fileIndex - b.fileIndex || a.chunkIndex - b.chunkIndex);

    for (const ref of requeued) {
      let chunkSet = this.retransmitKeys.get(ref.fileIndex);
      if (!chunkSet) {
        chunkSet = new Set();
        this.retransmitKeys.set(ref.fileIndex, chunkSet);
      }
      if (!chunkSet.has(ref.chunkIndex)) {
        chunkSet.add(ref.chunkIndex);
        this.retransmitQueue.push(ref);
      }
    }

    return requeued;
  }

  drainRetransmitQueue(maxCount: number): ScheduledChunkRef[] {
    const limit = Math.max(0, Math.floor(maxCount));
    if (limit === 0 || this.retransmitHead >= this.retransmitQueue.length) {
      return [];
    }

    const end = Math.min(this.retransmitQueue.length, this.retransmitHead + limit);
    const out: ScheduledChunkRef[] = [];
    for (let i = this.retransmitHead; i < end; i += 1) {
      const ref = this.retransmitQueue[i]!;
      out.push(ref);
      const chunkSet = this.retransmitKeys.get(ref.fileIndex);
      if (chunkSet) {
        chunkSet.delete(ref.chunkIndex);
        if (chunkSet.size === 0) {
          this.retransmitKeys.delete(ref.fileIndex);
        }
      }
    }
    this.retransmitHead = end;

    if (this.retransmitHead === this.retransmitQueue.length) {
      this.retransmitQueue = [];
      this.retransmitHead = 0;
    } else if (this.retransmitHead > 64 && this.retransmitHead * 2 >= this.retransmitQueue.length) {
      this.retransmitQueue = this.retransmitQueue.slice(this.retransmitHead);
      this.retransmitHead = 0;
    }

    return out;
  }

  getPendingRetransmitCount(): number {
    return this.retransmitQueue.length - this.retransmitHead;
  }

  clear(): void {
    this.inFlightByLane.clear();
    this.retransmitKeys.clear();
    this.retransmitQueue = [];
    this.retransmitHead = 0;
    this.rrCursor = 0;
  }

  pickLane(
    openLaneIds: number[],
    bufferedAmounts: Map<number, number>,
    highWater: number,
  ): number | null {
    const count = openLaneIds.length;
    if (count === 0) return null;

    const start = this.rrCursor % count;
    let bestLane: number | null = null;
    let bestBuffered = Infinity;
    let bestIdx = -1;

    for (let offset = 0; offset < count; offset += 1) {
      const idx = (start + offset) % count;
      const laneId = openLaneIds[idx]!;
      const buffered = bufferedAmounts.get(laneId) ?? 0;
      if (buffered >= highWater) continue;
      if (buffered < bestBuffered) {
        bestBuffered = buffered;
        bestLane = laneId;
        bestIdx = idx;
      }
    }

    if (bestLane !== null) {
      this.rrCursor = (bestIdx + 1) % count;
    }
    return bestLane;
  }
}

/**
 * Slices a pre-read super-block synchronously into 12-byte-framed packets so
 * the Sender Worker performs a single disk read per 8 MB block.
 */
export function packSuperBlockFrames(
  fileIndex: number,
  startChunkIndex: number,
  chunkSize: number,
  blockBytes: Uint8Array,
): PackedChunkFrame[] {
  const frames: PackedChunkFrame[] = [];
  let offset = 0;
  let chunkIndex = startChunkIndex;

  while (offset < blockBytes.byteLength) {
    const end = Math.min(offset + chunkSize, blockBytes.byteLength);
    const slice = blockBytes.subarray(offset, end);
    const frame = encodeChunkFrame(fileIndex, chunkIndex, slice);
    frames.push({
      chunkIndex,
      payloadLength: slice.byteLength,
      frame,
    });
    offset = end;
    chunkIndex += 1;
  }

  return frames;
}

/**
 * Accumulates contiguous incoming chunks into a single reusable 4 MB buffer
 * before issuing a disk write, preventing severe Flash/OPFS I/O stalls from
 * per-chunk 16 KB / 64 KB / 256 KB writes. Non-contiguous out-of-order Turbo chunks
 * flush the pending contiguous buffer cleanly and write at their exact offset.
 */
export class CoalescingWriteBuffer {
  private readonly capacity: number;
  private buffer: Uint8Array<ArrayBuffer>;
  private startOffset = -1;
  private length = 0;

  constructor(capacity: number = WRITE_BUFFER_BYTES) {
    this.capacity = Math.max(1024, capacity);
    this.buffer = new Uint8Array(this.capacity);
  }

  get bufferedBytes(): number {
    return this.length;
  }

  push(offset: number, data: Uint8Array): FlushedWriteBlock[] {
    if (data.byteLength === 0) return [];
    const out: FlushedWriteBlock[] = [];

    // Out-of-order chunk: flush pending contiguous range, then emit directly.
    if (this.length > 0 && offset !== this.startOffset + this.length) {
      out.push(this.takeBuffered());
    }

    // Chunk larger than buffer capacity bypasses buffering directly.
    if (data.byteLength >= this.capacity) {
      if (this.length > 0) {
        out.push(this.takeBuffered());
      }
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      out.push({ offset, data: copy });
      return out;
    }

    if (this.length + data.byteLength > this.capacity) {
      out.push(this.takeBuffered());
    }

    if (this.length === 0) {
      this.startOffset = offset;
    }
    this.buffer.set(data, this.length);
    this.length += data.byteLength;

    if (this.length >= this.capacity) {
      out.push(this.takeBuffered());
    }

    return out;
  }

  flush(): FlushedWriteBlock[] {
    if (this.length === 0) return [];
    return [this.takeBuffered()];
  }

  clear(): void {
    this.startOffset = -1;
    this.length = 0;
  }

  private takeBuffered(): FlushedWriteBlock {
    const data = this.buffer.slice(0, this.length);
    const offset = this.startOffset;
    this.startOffset = -1;
    this.length = 0;
    return { offset, data };
  }
}

/**
 * Zero-allocation per-file byte counter and throttled dirty-patch ledger for
 * large multi-file batches (e.g., 381+ files). Updates byte counters in a
 * Float64Array in O(1) without cloning the UI transfers array per chunk or file.
 */
export class BatchTransferLedger<TItem extends { fileIndex: number }> {
  readonly fileBytes: Float64Array;
  private totalBytesCount = 0;
  private dirty = new Map<number, Partial<TItem>>();
  private lastFlushMs = 0;

  constructor(fileCount: number) {
    this.fileBytes = new Float64Array(Math.max(0, fileCount));
  }

  get totalBytesTransferred(): number {
    return this.totalBytesCount;
  }

  get dirtyCount(): number {
    return this.dirty.size;
  }

  getBytes(fileIndex: number): number {
    if (fileIndex < 0 || fileIndex >= this.fileBytes.length) return 0;
    return this.fileBytes[fileIndex]!;
  }

  setBytes(fileIndex: number, nextBytes: number): number {
    if (fileIndex < 0 || fileIndex >= this.fileBytes.length) return 0;
    const safe = Math.max(0, Number.isFinite(nextBytes) ? nextBytes : 0);
    const prev = this.fileBytes[fileIndex]!;
    this.fileBytes[fileIndex] = safe;
    this.totalBytesCount = Math.max(0, this.totalBytesCount + (safe - prev));
    return safe;
  }

  markDirty(fileIndex: number, patch: Partial<TItem>): void {
    const existing = this.dirty.get(fileIndex);
    if (existing) {
      Object.assign(existing, patch);
    } else {
      this.dirty.set(fileIndex, { ...patch });
    }
  }

  flush(
    items: TItem[],
    nowMs: number,
    minIntervalMs: number,
    force = false,
  ): { items: TItem[]; changed: boolean } {
    if (this.dirty.size === 0) {
      return { items, changed: false };
    }
    if (!force && nowMs - this.lastFlushMs < minIntervalMs) {
      return { items, changed: false };
    }

    this.lastFlushMs = nowMs;
    const next = items.slice();
    let changed = false;
    for (let i = 0; i < next.length; i++) {
      const item = next[i]!;
      const patch = this.dirty.get(item.fileIndex);
      if (patch) {
        next[i] = { ...item, ...patch };
        changed = true;
      }
    }
    this.dirty.clear();
    return { items: changed ? next : items, changed };
  }

  clear(): void {
    this.dirty.clear();
  }
}

/**
 * Coalesces per-file control notifications (e.g., file-hash, file-received) into
 * compact batches flushed at `maxBatchSize` items or after `flushIntervalMs`.
 */
export class ControlBatchQueue<T> {
  private readonly maxBatchSize: number;
  private readonly flushIntervalMs: number;
  private readonly onFlush: (items: T[]) => void;
  private queue: T[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    maxBatchSize: number,
    flushIntervalMs: number,
    onFlush: (items: T[]) => void,
  ) {
    this.maxBatchSize = Math.max(1, maxBatchSize);
    this.flushIntervalMs = Math.max(10, flushIntervalMs);
    this.onFlush = onFlush;
  }

  push(item: T): void {
    this.queue.push(item);
    if (this.queue.length >= this.maxBatchSize) {
      this.flush();
      return;
    }
    if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, this.flushIntervalMs);
    }
  }

  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.queue.length === 0) return;
    const batch = this.queue.splice(0);
    this.onFlush(batch);
  }

  clear(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.queue.length = 0;
  }
}

export const ADAPTIVE_CHUNK_STEPS = [65536, 32768, 16384] as const;
export const ADAPTIVE_RTT_SPIKE_MS = 120;
export const ADAPTIVE_RECOVERY_MAX_RTT_MS = 90;
export const ADAPTIVE_RECOVERY_HEALTHY_STREAK = 4;
export const ADAPTIVE_EVAL_INTERVAL_MS = 2000;
export const ADAPTIVE_STALL_BYTES_PER_SEC = 64 * 1024;

export interface AdaptiveSample {
  nowMs: number;
  rttMs: number | null;
  bytesPerSec: number;
  bufferedAmount: number;
  lowWaterBytes: number;
}

/**
 * Starts at 64 KB on clean Wi-Fi/5G links, automatically steps down
 * (64 KB -> 32 KB -> 16 KB) on RTT spikes or buffered stalls, and climbs back
 * up (16 KB -> 32 KB -> 64 KB) after sustained healthy low-latency windows so
 * transient jitter never permanently caps throughput.
 */
export class AdaptiveChunkController {
  private stepIndex = 0;
  private lastEvalMs = 0;
  private lastDowngradeMs = 0;
  private healthyStreak = 0;
  private enabled: boolean;

  constructor(enabled: boolean = true, initialStep: number = 65536) {
    this.enabled = enabled;
    const found = ADAPTIVE_CHUNK_STEPS.indexOf(initialStep as 65536 | 32768 | 16384);
    this.stepIndex = found >= 0 ? found : 0;
  }

  get currentTargetBytes(): 65536 | 32768 | 16384 {
    return ADAPTIVE_CHUNK_STEPS[this.stepIndex]!;
  }

  reset(enabled: boolean = this.enabled, initialStep?: number): void {
    this.enabled = enabled;
    if (initialStep !== undefined) {
      const found = ADAPTIVE_CHUNK_STEPS.indexOf(initialStep as 65536 | 32768 | 16384);
      this.stepIndex = found >= 0 ? found : 0;
    } else {
      this.stepIndex = 0;
    }
    this.lastEvalMs = 0;
    this.lastDowngradeMs = 0;
    this.healthyStreak = 0;
  }

  record(sample: AdaptiveSample): { changed: boolean; nextTargetBytes: 65536 | 32768 | 16384; reason?: string } {
    if (!this.enabled) {
      return { changed: false, nextTargetBytes: this.currentTargetBytes };
    }
    if (this.lastEvalMs !== 0 && sample.nowMs - this.lastEvalMs < ADAPTIVE_EVAL_INTERVAL_MS) {
      return { changed: false, nextTargetBytes: this.currentTargetBytes };
    }
    this.lastEvalMs = sample.nowMs;

    const rttSpike = sample.rttMs !== null && sample.rttMs > ADAPTIVE_RTT_SPIKE_MS;
    const bufferedStall =
      sample.bufferedAmount >= sample.lowWaterBytes &&
      sample.bytesPerSec < ADAPTIVE_STALL_BYTES_PER_SEC;

    if (!rttSpike && !bufferedStall) {
      const cleanForRecovery =
        this.stepIndex > 0 &&
        (sample.rttMs === null || sample.rttMs <= ADAPTIVE_RECOVERY_MAX_RTT_MS) &&
        sample.bytesPerSec >= 1024 * 1024;
      if (cleanForRecovery) {
        this.healthyStreak += 1;
        if (this.healthyStreak >= ADAPTIVE_RECOVERY_HEALTHY_STREAK) {
          this.healthyStreak = 0;
          this.stepIndex -= 1;
          const rttNote = sample.rttMs !== null ? `RTT ${sample.rttMs.toFixed(0)} ms` : 'link clean';
          return {
            changed: true,
            nextTargetBytes: this.currentTargetBytes,
            reason: `recovered (${rttNote})`,
          };
        }
      } else {
        this.healthyStreak = 0;
      }
      return { changed: false, nextTargetBytes: this.currentTargetBytes };
    }

    this.healthyStreak = 0;
    if (this.stepIndex >= ADAPTIVE_CHUNK_STEPS.length - 1) {
      return { changed: false, nextTargetBytes: this.currentTargetBytes };
    }

    if (this.lastDowngradeMs !== 0 && sample.nowMs - this.lastDowngradeMs < ADAPTIVE_EVAL_INTERVAL_MS * 2) {
      return { changed: false, nextTargetBytes: this.currentTargetBytes };
    }

    this.stepIndex += 1;
    this.lastDowngradeMs = sample.nowMs;
    const reason = rttSpike
      ? `RTT ${sample.rttMs?.toFixed(0)} ms > ${ADAPTIVE_RTT_SPIKE_MS} ms`
      : `stalled (${Math.round(sample.bytesPerSec / 1024)} KB/s) with buffered data`;
    return {
      changed: true,
      nextTargetBytes: this.currentTargetBytes,
      reason,
    };
  }
}
