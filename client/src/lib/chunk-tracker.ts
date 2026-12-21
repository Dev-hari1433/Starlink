/**
 * Tracks received chunks across sequential or out-of-order parallel lanes using
 * a compact Uint8Array BitSet and exposes both the highest contiguous watermark
 * and inclusive missing ranges for exact recovery and stall sync.
 */
export class ChunkTracker {
  readonly totalChunks: number;
  private readonly bits: Uint8Array;
  private watermark = 0;
  private count = 0;

  constructor(totalChunks: number) {
    this.totalChunks = Number.isFinite(totalChunks) ? Math.max(0, Math.floor(totalChunks)) : 0;
    this.bits = new Uint8Array(Math.ceil(this.totalChunks / 8));
  }

  get nextContiguousChunk(): number {
    return this.watermark;
  }

  get receivedCount(): number {
    return this.count;
  }

  get isComplete(): boolean {
    return this.count >= this.totalChunks;
  }

  has(chunkIndex: number): boolean {
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= this.totalChunks) {
      return false;
    }
    return this.hasBit(chunkIndex);
  }

  /**
   * Returns true if this chunk index was newly recorded, false for duplicates
   * or out-of-range indices.
   */
  markReceived(chunkIndex: number): boolean {
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= this.totalChunks) {
      return false;
    }
    const byteIndex = chunkIndex >>> 3;
    const mask = 1 << (chunkIndex & 7);
    const current = this.bits[byteIndex]!;
    if ((current & mask) !== 0) {
      return false;
    }

    this.bits[byteIndex] = current | mask;
    this.count += 1;

    if (chunkIndex === this.watermark) {
      this.watermark += 1;
      while (this.watermark < this.totalChunks) {
        if ((this.watermark & 7) === 0 && this.bits[this.watermark >>> 3] === 0xff) {
          this.watermark = Math.min(this.totalChunks, this.watermark + 8);
          continue;
        }
        if (!this.hasBit(this.watermark)) {
          break;
        }
        this.watermark += 1;
      }
    }
    return true;
  }

  /**
   * Returns up to maxRanges inclusive [start, end] ranges of chunks not yet
   * received at or above nextContiguousChunk.
   */
  getMissingRanges(maxRanges = 256): Array<[number, number]> {
    const limit = Math.max(0, Math.floor(maxRanges));
    if (limit === 0 || this.count >= this.totalChunks) {
      return [];
    }

    const ranges: Array<[number, number]> = [];
    let i = this.watermark;
    while (i < this.totalChunks && ranges.length < limit) {
      if ((i & 7) === 0 && this.bits[i >>> 3] === 0xff) {
        i += 8;
        continue;
      }
      if (this.hasBit(i)) {
        i += 1;
        continue;
      }
      const start = i;
      i += 1;
      while (i < this.totalChunks) {
        if ((i & 7) === 0 && this.bits[i >>> 3] === 0x00) {
          i = Math.min(this.totalChunks, i + 8);
          continue;
        }
        if (this.hasBit(i)) {
          break;
        }
        i += 1;
      }
      ranges.push([start, i - 1]);
    }

    return ranges;
  }

  private hasBit(chunkIndex: number): boolean {
    return (this.bits[chunkIndex >>> 3]! & (1 << (chunkIndex & 7))) !== 0;
  }
}
