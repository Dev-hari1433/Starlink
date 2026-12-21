/**
 * Pure TypeScript incremental FIPS 180-4 SHA-256 hasher with constant-size
 * snapshot/restore checkpoints so multi-gigabyte file streams can be hashed
 * inside Web Workers and paused/resumed without reloading whole files.
 */
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const INITIAL_H = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const HEX_DIGITS = '0123456789abcdef';

/** Max payload size routed directly through Web Crypto SHA-256 (hardware SHA-NI). Hard-capped at 8 MB to prevent OOM reloads. */
export const SUBTLE_SHA256_MAX_BYTES = 8 * 1024 * 1024;

const FALLBACK_STREAM_SLICE_BYTES = 1 * 1024 * 1024;

function digestBytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    hex += HEX_DIGITS[b >>> 4] + HEX_DIGITS[b & 0x0f];
  }
  return hex;
}

function toArrayBuffer(data: Uint8Array | ArrayBuffer): ArrayBuffer {
  if (data instanceof ArrayBuffer) {
    return data;
  }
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

/**
 * Computes lowercase hex SHA-256 using native Web Crypto (hardware SHA-NI when
 * available) for buffers/blobs up to 8 MB. Any Blob larger than 8 MB is
 * automatically streamed in 1 MB slices through Sha256Hasher so whole-file
 * `arrayBuffer()` reads can never trigger mobile OOM crashes.
 */
export async function computeFastSha256Hex(
  data: Uint8Array | ArrayBuffer | Blob,
): Promise<string> {
  if (data instanceof Blob && data.size > SUBTLE_SHA256_MAX_BYTES) {
    const hasher = new Sha256Hasher();
    for (let offset = 0; offset < data.size; offset += FALLBACK_STREAM_SLICE_BYTES) {
      const end = Math.min(offset + FALLBACK_STREAM_SLICE_BYTES, data.size);
      const sliceBuf = await data.slice(offset, end).arrayBuffer();
      hasher.update(new Uint8Array(sliceBuf));
    }
    return hasher.digestHex();
  }

  const buffer = data instanceof Blob ? await data.arrayBuffer() : data;
  const byteLen = buffer instanceof ArrayBuffer ? buffer.byteLength : buffer.byteLength;
  if (byteLen <= SUBTLE_SHA256_MAX_BYTES) {
    const subtle = globalThis.crypto?.subtle;
    if (subtle && typeof subtle.digest === 'function') {
      const arrayBuffer = toArrayBuffer(buffer);
      const digest = await subtle.digest('SHA-256', arrayBuffer);
      return digestBytesToHex(new Uint8Array(digest));
    }
  }

  const hasher = new Sha256Hasher();
  hasher.update(buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer));
  return hasher.digestHex();
}

export interface Sha256Snapshot {
  h: Uint32Array;
  block: Uint8Array;
  blockLength: number;
  totalBytes: number;
}

export class Sha256Hasher {
  private readonly h = new Uint32Array(INITIAL_H);
  private readonly block = new Uint8Array(64);
  private readonly w = new Uint32Array(64);
  private blockLength = 0;
  private totalBytes = 0;

  static fromSnapshot(snapshot: Sha256Snapshot): Sha256Hasher {
    const hasher = new Sha256Hasher();
    hasher.h.set(snapshot.h);
    hasher.block.set(snapshot.block);
    hasher.blockLength = snapshot.blockLength;
    hasher.totalBytes = snapshot.totalBytes;
    return hasher;
  }

  snapshot(): Sha256Snapshot {
    return {
      h: new Uint32Array(this.h),
      block: new Uint8Array(this.block),
      blockLength: this.blockLength,
      totalBytes: this.totalBytes,
    };
  }

  update(data: Uint8Array): void {
    const len = data.length;
    if (len === 0) return;

    this.totalBytes += len;
    let offset = 0;

    if (this.blockLength > 0) {
      const needed = 64 - this.blockLength;
      if (len < needed) {
        this.block.set(data, this.blockLength);
        this.blockLength += len;
        return;
      }
      this.block.set(data.subarray(0, needed), this.blockLength);
      this.compress(this.block, 0);
      this.blockLength = 0;
      offset = needed;
    }

    while (offset + 64 <= len) {
      this.compress(data, offset);
      offset += 64;
    }

    if (offset < len) {
      const remainder = data.subarray(offset);
      this.block.set(remainder, 0);
      this.blockLength = remainder.length;
    }
  }

  /**
   * Computes the final digest without mutating this hasher's streaming state.
   */
  digest(): Uint8Array {
    const savedH = new Uint32Array(this.h);
    const savedBlock = new Uint8Array(this.block);
    const savedBlockLength = this.blockLength;

    const total = this.totalBytes;
    this.block[this.blockLength++] = 0x80;

    if (this.blockLength > 56) {
      this.block.fill(0, this.blockLength, 64);
      this.compress(this.block, 0);
      this.blockLength = 0;
    }

    this.block.fill(0, this.blockLength, 56);

    // 64-bit big-endian bit length supporting multi-TB files without 32-bit shift overflow.
    const highBits = Math.floor(total / 0x20000000) >>> 0;
    const lowBits = (total * 8) >>> 0;
    const view = new DataView(this.block.buffer, this.block.byteOffset, 64);
    view.setUint32(56, highBits, false);
    view.setUint32(60, lowBits, false);
    this.compress(this.block, 0);

    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) {
      outView.setUint32(i * 4, this.h[i], false);
    }

    this.h.set(savedH);
    this.block.set(savedBlock);
    this.blockLength = savedBlockLength;

    return out;
  }

  digestHex(): string {
    const bytes = this.digest();
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      hex += HEX_DIGITS[b >>> 4] + HEX_DIGITS[b & 0x0f];
    }
    return hex;
  }

  private compress(input: Uint8Array, offset: number): void {
    const w = this.w;
    const k = K;
    const state = this.h;
    for (let i = 0; i < 16; i++) {
      const j = offset + (i << 2);
      w[i] =
        ((input[j] << 24) |
          (input[j + 1] << 16) |
          (input[j + 2] << 8) |
          input[j + 3]) >>>
        0;
    }

    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15];
      const w2 = w[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }

    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    let e = state[4];
    let f = state[5];
    let g = state[6];
    let h = state[7];

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + k[i] + w[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }

    state[0] = (state[0] + a) >>> 0;
    state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0;
    state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0;
    state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0;
    state[7] = (state[7] + h) >>> 0;
  }
}
