import {
  EMPTY_SHA256_HEX,
  MERKLE_BLOCK_BYTES,
  computeHardwareBlockDigest,
  computeMerkleRootHex,
  countMerkleBlocks,
} from './merkle-hash.js';

interface OpenBlock {
  buffer: Uint8Array<ArrayBuffer>;
  received: number;
  /** Sorted, merged `[start, end)` ranges relative to the block. */
  ranges: Array<[number, number]>;
  lastTouched: number;
}

export interface BlockAssemblerOptions {
  maxOpenBlocks: number;
  hash: boolean;
  /** Receives whole blocks in the common case. A returned promise delays buffer reuse. */
  write: (offset: number, bytes: Uint8Array<ArrayBuffer>) => void | Promise<void>;
  /**
   * Reads back written bytes while the file is still open, if storage allows it. A block
   * that had to be written in pieces is then hashed as soon as its last piece lands.
   */
  readWritten?: (offset: number, length: number) => Uint8Array<ArrayBuffer>;
  blockSize?: number;
}

const MAX_POOLED_BUFFERS = 4;

/**
 * Collects out-of-order slices into 4 MB blocks, then hashes and writes each
 * finished block from the same buffer: one copy per byte, one large sequential
 * disk write per block, and no read-back when verifying.
 *
 * If more blocks are open than `maxOpenBlocks` allows, the least recently used
 * one is written out partially and its hash is recovered from disk later.
 * Callers must pass each byte exactly once.
 */
export class BlockAssembler {
  private readonly blockSize: number;
  private readonly totalBlocks: number;
  private readonly digests: Array<Uint8Array | undefined>;
  private readonly open = new Map<number, OpenBlock>();
  /** Bytes received so far for each block that was written out before it was complete. */
  private readonly spilled = new Map<number, number>();
  private readonly pool: Array<Uint8Array<ArrayBuffer>> = [];
  private readonly pending = new Set<Promise<void>>();
  private hashError: unknown = null;
  private clock = 0;

  constructor(
    private readonly fileSize: number,
    private readonly options: BlockAssemblerOptions,
  ) {
    this.blockSize = options.blockSize ?? MERKLE_BLOCK_BYTES;
    this.totalBlocks = countMerkleBlocks(fileSize, this.blockSize);
    this.digests = new Array<Uint8Array | undefined>(this.totalBlocks);
  }

  get openBlockCount(): number {
    return this.open.size;
  }

  get spilledBlockCount(): number {
    return this.spilled.size;
  }

  push(offset: number, data: Uint8Array): void {
    let pos = 0;
    while (pos < data.byteLength) {
      const absolute = offset + pos;
      const index = Math.floor(absolute / this.blockSize);
      const within = absolute - index * this.blockSize;
      const length = this.blockLength(index);
      const take = Math.min(data.byteLength - pos, length - within);
      if (take <= 0) throw new Error('Received bytes past the end of the file.');
      const slice = data.subarray(pos, pos + take);
      const spilledBytes = this.spilled.get(index);
      if (spilledBytes !== undefined) {
        void this.options.write(absolute, slice.slice());
        this.spilled.set(index, spilledBytes + take);
        if (spilledBytes + take === length && this.options.hash && this.options.readWritten) {
          this.hash(index, this.options.readWritten(index * this.blockSize, length));
        }
      } else {
        this.addToBlock(index, within, slice, length);
      }
      pos += take;
    }
  }

  /** Writes whatever incomplete blocks remain. */
  flush(): void {
    for (const index of [...this.open.keys()]) this.spill(index);
  }

  async finalizeRootHex(
    readBack: (offset: number, length: number) => Promise<Uint8Array>,
  ): Promise<string> {
    if (this.fileSize === 0) return EMPTY_SHA256_HEX;
    await Promise.all(this.pending);
    if (this.hashError) throw this.hashError;
    for (let index = 0; index < this.totalBlocks; index += 1) {
      if (this.digests[index]) continue;
      const bytes = await readBack(index * this.blockSize, this.blockLength(index));
      this.digests[index] = await computeHardwareBlockDigest(bytes);
    }
    return computeMerkleRootHex(this.digests, this.fileSize);
  }

  clear(): void {
    this.open.clear();
    this.spilled.clear();
    this.pool.length = 0;
  }

  private blockLength(index: number): number {
    return Math.min(this.blockSize, this.fileSize - index * this.blockSize);
  }

  private addToBlock(index: number, within: number, slice: Uint8Array, length: number): void {
    let block = this.open.get(index);
    if (!block) {
      if (this.open.size >= this.options.maxOpenBlocks) this.spillOldest();
      const reuse = length === this.blockSize ? this.pool.pop() : undefined;
      block = {
        buffer: reuse ?? new Uint8Array(length),
        received: 0,
        ranges: [],
        lastTouched: 0,
      };
      this.open.set(index, block);
    }
    block.lastTouched = ++this.clock;
    block.buffer.set(slice, within);
    block.received += slice.byteLength;
    addRange(block.ranges, within, within + slice.byteLength);
    if (block.received === length) this.complete(index, block.buffer);
  }

  private complete(index: number, buffer: Uint8Array<ArrayBuffer>): void {
    this.open.delete(index);
    if (this.options.hash) this.hash(index, buffer);
    // Web Crypto copies its input when called, so only the write can still need the buffer.
    const written = this.options.write(index * this.blockSize, buffer);
    if (written) void written.then(() => this.recycle(buffer));
    else this.recycle(buffer);
  }

  private hash(index: number, bytes: Uint8Array): void {
    const work = computeHardwareBlockDigest(bytes).then(
      (digest) => {
        this.digests[index] = digest;
      },
      (err: unknown) => {
        this.hashError ??= err;
      },
    );
    this.pending.add(work);
    void work.then(() => this.pending.delete(work));
  }

  private recycle(buffer: Uint8Array<ArrayBuffer>): void {
    if (buffer.byteLength === this.blockSize && this.pool.length < MAX_POOLED_BUFFERS) {
      this.pool.push(buffer);
    }
  }

  private spillOldest(): void {
    let oldest = -1;
    let oldestTouch = Infinity;
    for (const [index, block] of this.open) {
      if (block.lastTouched < oldestTouch) {
        oldestTouch = block.lastTouched;
        oldest = index;
      }
    }
    if (oldest >= 0) this.spill(oldest);
  }

  private spill(index: number): void {
    const block = this.open.get(index);
    if (!block) return;
    this.open.delete(index);
    this.spilled.set(index, block.received);
    for (const [start, end] of block.ranges) {
      void this.options.write(index * this.blockSize + start, block.buffer.slice(start, end));
    }
  }
}

function addRange(ranges: Array<[number, number]>, start: number, end: number): void {
  let i = 0;
  while (i < ranges.length && ranges[i]![1] < start) i += 1;
  let mergedStart = start;
  let mergedEnd = end;
  let j = i;
  while (j < ranges.length && ranges[j]![0] <= mergedEnd) {
    mergedStart = Math.min(mergedStart, ranges[j]![0]);
    mergedEnd = Math.max(mergedEnd, ranges[j]![1]);
    j += 1;
  }
  ranges.splice(i, j - i, [mergedStart, mergedEnd]);
}
