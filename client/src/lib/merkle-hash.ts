/**
 * In-flight 4 MB Block Merkle Hasher powered by hardware-accelerated Web Crypto
 * (`crypto.subtle.digest('SHA-256', block)` — 1,000–3,000 MB/s via CPU SHA-NI).
 *
 * - Divides every file into fixed 4 MB logical blocks.
 * - Sender hashes each 4 MB block ONCE while it is already in RAM for sending.
 * - Receiver hashes each 4 MB block in RAM right as the block completes (keeping
 *   only 32 bytes per block: 24 KB total for a 3 GB file!), working seamlessly
 *   with out-of-order 6-lane delivery and zero full-file disk readback.
 * - On insecure plain HTTP LAN origins where `crypto.subtle` is absent, callers
 *   detect `isHardwareHashSupported() === false` and use transport-layer
 *   authentication (AES-256-GCM / DTLS 1.3) rather than stalling >60s in JS.
 */

export const MERKLE_BLOCK_BYTES = 4 * 1024 * 1024;
export const EMPTY_SHA256_HEX =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const HEX_DIGITS = '0123456789abcdef';

export type HashScheme = 'merkle-4m' | 'transport-only' | 'sha256';

export function isHardwareHashSupported(): boolean {
  return typeof globalThis.crypto?.subtle?.digest === 'function';
}

export function countMerkleBlocks(fileSize: number, blockSize: number = MERKLE_BLOCK_BYTES): number {
  if (fileSize <= 0) return 0;
  return Math.ceil(fileSize / blockSize);
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    out += HEX_DIGITS[b >>> 4] + HEX_DIGITS[b & 0x0f];
  }
  return out;
}

function toExactArrayBuffer(data: Uint8Array | ArrayBuffer): ArrayBuffer {
  if (data instanceof ArrayBuffer) return data;
  if (
    data.buffer instanceof ArrayBuffer &&
    data.byteOffset === 0 &&
    data.byteLength === data.buffer.byteLength
  ) {
    return data.buffer;
  }
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy.buffer;
}

export async function computeHardwareBlockDigest(
  data: Uint8Array | ArrayBuffer,
): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== 'function') {
    throw new Error('Hardware Web Crypto SHA-256 unavailable on this origin.');
  }
  const digest = await subtle.digest('SHA-256', toExactArrayBuffer(data));
  return new Uint8Array(digest);
}

/**
 * Computes `SHA-256(concat(blockHash_0, blockHash_1, ...))` as lowercase hex.
 * For a 3 GB file (768 blocks x 32 B = 24 KB), completes in < 1 ms.
 */
export async function computeMerkleRootHex(
  blockHashes: Array<Uint8Array | undefined>,
  totalFileSize?: number,
): Promise<string> {
  if (blockHashes.length === 0 || totalFileSize === 0) {
    return EMPTY_SHA256_HEX;
  }
  const combined = new Uint8Array(blockHashes.length * 32);
  for (let i = 0; i < blockHashes.length; i++) {
    const digest = blockHashes[i];
    if (!digest || digest.byteLength !== 32) {
      throw new Error(`Missing 4 MB block hash at index ${i}.`);
    }
    combined.set(digest, i * 32);
  }
  const root = await computeHardwareBlockDigest(combined);
  return bytesToHex(root);
}

interface ActiveMerkleBlock {
  blockIndex: number;
  expectedBytes: number;
  receivedBytes: number;
  buffer: Uint8Array<ArrayBuffer>;
  lastTouchedSeq: number;
  // Optional exact byte coverage intervals? Wait: callers only push each unique chunk once (guarded by ChunkTracker).
}

/**
 * Bounded out-of-order 4 MB Block Merkle Accumulator.
 *
 * Tracks up to `maxActiveBlocks` concurrent in-flight 4 MB blocks in RAM
 * (e.g. 4 desktop = 16 MB, 2 mobile = 8 MB). The instant a block receives all
 * its bytes, it triggers hardware SHA-256, saves only the 32-byte digest, and
 * releases the 4 MB buffer immediately. If extreme out-of-order skew forces
 * eviction of an incomplete block, its index is recorded in `evictedBlocks` so
 * finalize can read back ONLY that single evicted 4 MB block from disk.
 */
export class BlockMerkleAccumulator {
  readonly fileSize: number;
  readonly blockSize: number;
  readonly totalBlocks: number;
  private readonly maxActiveBlocks: number;
  private readonly blockHashes: Array<Uint8Array | undefined>;
  private readonly activeBlocks = new Map<number, ActiveMerkleBlock>();
  private readonly evictedBlockIndices = new Set<number>();
  private readonly pendingDigests: Promise<void>[] = [];
  private touchSeq = 0;
  private hashError: Error | null = null;

  constructor(
    fileSize: number,
    maxActiveBlocks: number = 4,
    blockSize: number = MERKLE_BLOCK_BYTES,
  ) {
    this.fileSize = Math.max(0, Math.floor(fileSize));
    this.blockSize = Math.max(1024, Math.floor(blockSize));
    this.totalBlocks = countMerkleBlocks(this.fileSize, this.blockSize);
    this.maxActiveBlocks = Math.max(1, Math.floor(maxActiveBlocks));
    this.blockHashes = new Array<Uint8Array | undefined>(this.totalBlocks);
  }

  get evictedCount(): number {
    return this.evictedBlockIndices.size;
  }

  get activeBufferBytes(): number {
    let total = 0;
    for (const blk of this.activeBlocks.values()) {
      total += blk.buffer.byteLength;
    }
    return total;
  }

  /**
   * Feeds a unique (deduplicated) byte range `[offset, offset + data.byteLength)`
   * which may span 1 or more 4 MB block boundaries and arrive in any order.
   */
  pushSlice(offset: number, data: Uint8Array, skipCopy = false): void {
    if (this.fileSize === 0 || data.byteLength === 0 || this.hashError) return;

    let pos = 0;
    while (pos < data.byteLength) {
      const absOffset = offset + pos;
      if (absOffset >= this.fileSize) break;
      const blockIndex = Math.floor(absOffset / this.blockSize);
      const blockStart = blockIndex * this.blockSize;
      const blockEnd = Math.min(blockStart + this.blockSize, this.fileSize);
      const expectedBytes = blockEnd - blockStart;
      const relOffset = absOffset - blockStart;
      const take = Math.min(data.byteLength - pos, expectedBytes - relOffset);
      if (take <= 0) break;

      if (!this.blockHashes[blockIndex] && !this.evictedBlockIndices.has(blockIndex)) {
        // Fast path: full single-block payload arrives at once — hash directly without allocating an assembly buffer.
        if (relOffset === 0 && take === expectedBytes && !this.activeBlocks.has(blockIndex)) {
          if (
            skipCopy &&
            pos === 0 &&
            take === data.byteLength &&
            data.buffer instanceof ArrayBuffer &&
            data.byteOffset === 0 &&
            data.byteLength === data.buffer.byteLength
          ) {
            this.scheduleBlockHash(blockIndex, data as Uint8Array<ArrayBuffer>);
          } else {
            const copy = new Uint8Array(take);
            copy.set(data.subarray(pos, pos + take));
            this.scheduleBlockHash(blockIndex, copy);
          }
        } else {
          let active = this.activeBlocks.get(blockIndex);
          if (!active) {
            this.ensureCapacityForNewBlock();
            active = {
              blockIndex,
              expectedBytes,
              receivedBytes: 0,
              buffer: new Uint8Array(expectedBytes),
              lastTouchedSeq: ++this.touchSeq,
            };
            this.activeBlocks.set(blockIndex, active);
          } else {
            active.lastTouchedSeq = ++this.touchSeq;
          }

          active.buffer.set(data.subarray(pos, pos + take), relOffset);
          active.receivedBytes += take;

          if (active.receivedBytes >= active.expectedBytes) {
            this.activeBlocks.delete(blockIndex);
            this.scheduleBlockHash(blockIndex, active.buffer);
          }
        }
      }

      pos += take;
    }
  }

  /**
   * Sets a precomputed 32-byte digest for a sequential sender block (single-pass).
   */
  setBlockDigest(blockIndex: number, digest: Uint8Array): void {
    if (blockIndex >= 0 && blockIndex < this.totalBlocks && digest.byteLength === 32) {
      this.blockHashes[blockIndex] = digest;
      this.activeBlocks.delete(blockIndex);
      this.evictedBlockIndices.delete(blockIndex);
    }
  }

  /**
   * Directly hashes a complete in-order block buffer (used by Sender Worker).
   */
  pushCompleteBlock(blockIndex: number, blockBytes: Uint8Array): void {
    if (blockIndex < 0 || blockIndex >= this.totalBlocks || this.hashError) return;
    if (this.blockHashes[blockIndex]) return;
    const owned = new Uint8Array(blockBytes.byteLength);
    owned.set(blockBytes);
    this.scheduleBlockHash(blockIndex, owned);
  }

  /**
   * Finalizes all pending block hashes, optionally reading back ONLY any
   * evicted incomplete 4 MB block via `readEvictedBlock(offset, length)`,
   * and returns the 64-char hex Root Hash in < 1 ms.
   */
  async finalizeRootHex(
    readEvictedBlock?: (offset: number, length: number) => Promise<Uint8Array>,
  ): Promise<string> {
    if (this.fileSize === 0) return EMPTY_SHA256_HEX;
    if (this.hashError) throw this.hashError;

    // Wait for all already-dispatched hardware digests to settle.
    while (this.pendingDigests.length > 0) {
      const batch = this.pendingDigests.splice(0);
      await Promise.all(batch);
    }
    if (this.hashError) throw this.hashError;

    // Check for any incomplete/evicted blocks (only happens under extreme out-of-order skew).
    for (let i = 0; i < this.totalBlocks; i++) {
      if (this.blockHashes[i]) continue;
      const active = this.activeBlocks.get(i);
      if (active) {
        this.activeBlocks.delete(i);
        if (active.receivedBytes >= active.expectedBytes) {
          this.blockHashes[i] = await computeHardwareBlockDigest(active.buffer);
          continue;
        }
        this.evictedBlockIndices.add(i);
      }
      if (!readEvictedBlock) {
        throw new Error(`Incomplete 4 MB Merkle block ${i} with no readback adapter.`);
      }
      const start = i * this.blockSize;
      const len = Math.min(this.blockSize, this.fileSize - start);
      const bytes = await readEvictedBlock(start, len);
      this.blockHashes[i] = await computeHardwareBlockDigest(bytes);
    }

    return computeMerkleRootHex(this.blockHashes, this.fileSize);
  }

  clear(): void {
    this.activeBlocks.clear();
    this.evictedBlockIndices.clear();
    this.pendingDigests.length = 0;
  }

  private ensureCapacityForNewBlock(): void {
    while (this.activeBlocks.size >= this.maxActiveBlocks) {
      let oldestKey = -1;
      let oldestSeq = Infinity;
      for (const [key, blk] of this.activeBlocks) {
        if (blk.lastTouchedSeq < oldestSeq) {
          oldestSeq = blk.lastTouchedSeq;
          oldestKey = key;
        }
      }
      if (oldestKey === -1) break;
      this.activeBlocks.delete(oldestKey);
      this.evictedBlockIndices.add(oldestKey);
    }
  }

  private scheduleBlockHash(blockIndex: number, ownedBuffer: Uint8Array<ArrayBuffer>): void {
    const p = computeHardwareBlockDigest(ownedBuffer).then(
      (digest) => {
        this.blockHashes[blockIndex] = digest;
      },
      (err: unknown) => {
        if (!this.hashError) {
          this.hashError = err instanceof Error ? err : new Error('Block SHA-256 failed.');
        }
      },
    );
    this.pendingDigests.push(p);
  }
}

/**
 * Convenience helper for hashing an in-memory buffer/Uint8Array with the exact
 * same 4 MB Block Merkle Root scheme (useful for tests and small files).
 */
export async function computeBufferMerkleRootHex(
  data: Uint8Array,
  blockSize: number = MERKLE_BLOCK_BYTES,
): Promise<string> {
  if (data.byteLength === 0) return EMPTY_SHA256_HEX;
  const totalBlocks = countMerkleBlocks(data.byteLength, blockSize);
  const digests: Uint8Array[] = [];
  for (let i = 0; i < totalBlocks; i++) {
    const start = i * blockSize;
    const end = Math.min(start + blockSize, data.byteLength);
    digests.push(await computeHardwareBlockDigest(data.subarray(start, end)));
  }
  return computeMerkleRootHex(digests, data.byteLength);
}
