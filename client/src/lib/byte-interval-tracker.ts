import type { ChunkTracker } from './chunk-tracker.js';

/**
 * Tracks exact covered half-open byte intervals `[start, end)` across mixed
 * WebRTC chunks and aligned/unaligned Cloud Pipe / LAN TCP slabs.
 *
 * Guarantees:
 * - Zero double counting even when WebRTC chunks and Cloud Pipe slabs overlap.
 * - Exact contiguous prefix tracking for resumption & TailWatchdog progress.
 * - Accurate quantized missing block ranges so TailWatchdog never loops at 100%.
 */
export class ByteIntervalTracker {
  readonly totalSize: number;
  // Sorted, non-overlapping, non-adjacent half-open intervals [start, end).
  private readonly intervals: Array<[number, number]> = [];
  private covered = 0;

  constructor(totalSize: number) {
    this.totalSize = Number.isFinite(totalSize) ? Math.max(0, Math.floor(totalSize)) : 0;
  }

  get coveredBytes(): number {
    return this.covered;
  }

  get contiguousPrefixEnd(): number {
    const first = this.intervals[0];
    if (!first || first[0] > 0) return 0;
    return first[1];
  }

  get isComplete(): boolean {
    return this.covered >= this.totalSize;
  }

  get intervalCount(): number {
    return this.intervals.length;
  }

  /**
   * Marks `[rawStart, rawEnd)` as covered and returns the strictly newly covered,
   * sorted, disjoint half-open sub-ranges `[uStart, uEnd)`.
   */
  markRange(rawStart: number, rawEnd: number): Array<[number, number]> {
    if (this.totalSize === 0) return [];
    const start = Math.max(0, Math.floor(rawStart));
    const end = Math.min(this.totalSize, Math.floor(rawEnd));
    if (end <= start) return [];

    // Binary search for the first interval whose end >= start (candidate merge/overlap).
    let lo = 0;
    let hi = this.intervals.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.intervals[mid]![1] < start) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    const uncovered: Array<[number, number]> = [];
    let cursor = start;
    let mergedStart = start;
    let mergedEnd = end;
    let idx = lo;

    while (idx < this.intervals.length && this.intervals[idx]![0] <= end) {
      const [ivStart, ivEnd] = this.intervals[idx]!;
      if (ivStart < mergedStart) mergedStart = ivStart;
      if (ivEnd > mergedEnd) mergedEnd = ivEnd;

      if (cursor < ivStart) {
        uncovered.push([cursor, Math.min(ivStart, end)]);
      }
      if (ivEnd > cursor) {
        cursor = ivEnd;
      }
      idx += 1;
    }

    if (cursor < end) {
      uncovered.push([cursor, end]);
    }

    const replaceCount = idx - lo;
    if (replaceCount === 0) {
      this.intervals.splice(lo, 0, [mergedStart, mergedEnd]);
    } else {
      this.intervals.splice(lo, replaceCount, [mergedStart, mergedEnd]);
    }

    for (let i = 0; i < uncovered.length; i += 1) {
      const pair = uncovered[i]!;
      this.covered += pair[1] - pair[0];
    }

    return uncovered;
  }

  /**
   * Imports all received runs from a ChunkTracker using its fixed chunkSize.
   */
  seedFromChunkTracker(tracker: ChunkTracker, chunkSize: number): void {
    if (this.totalSize === 0 || tracker.receivedCount === 0 || chunkSize <= 0) return;
    let runStart = -1;
    for (let i = 0; i < tracker.totalChunks; i += 1) {
      if (tracker.has(i)) {
        if (runStart === -1) runStart = i;
      } else if (runStart !== -1) {
        this.markRange(runStart * chunkSize, Math.min(this.totalSize, i * chunkSize));
        runStart = -1;
      }
    }
    if (runStart !== -1) {
      this.markRange(runStart * chunkSize, this.totalSize);
    }
  }

  /**
   * Returns up to `maxRanges` uncovered half-open byte intervals `[start, end)`.
   */
  getMissingByteRanges(maxRanges = 256): Array<[number, number]> {
    const limit = Math.max(0, Math.floor(maxRanges));
    if (limit === 0 || this.covered >= this.totalSize) return [];

    const out: Array<[number, number]> = [];
    let cursor = 0;
    for (let i = 0; i < this.intervals.length && out.length < limit; i += 1) {
      const [ivStart, ivEnd] = this.intervals[i]!;
      if (cursor < ivStart) {
        out.push([cursor, ivStart]);
      }
      cursor = ivEnd;
    }
    if (cursor < this.totalSize && out.length < limit) {
      out.push([cursor, this.totalSize]);
    }
    return out;
  }

  /**
   * Returns up to `maxRanges` inclusive `[startBlock, endBlock]` ranges aligned
   * to `blockSize` covering every missing byte (adjacent ranges merged).
   */
  getMissingBlockRanges(blockSize: number, maxRanges = 256): Array<[number, number]> {
    const step = Math.max(1, Math.floor(blockSize));
    const missingBytes = this.getMissingByteRanges(maxRanges * 2);
    if (missingBytes.length === 0) return [];

    const out: Array<[number, number]> = [];
    for (const [bStart, bEnd] of missingBytes) {
      const startBlk = Math.floor(bStart / step);
      const endBlk = Math.floor((bEnd - 1) / step);
      const prev = out[out.length - 1];
      if (prev && startBlk <= prev[1] + 1) {
        if (endBlk > prev[1]) prev[1] = endBlk;
      } else {
        if (out.length >= maxRanges) break;
        out.push([startBlk, endBlk]);
      }
    }
    return out;
  }
}
