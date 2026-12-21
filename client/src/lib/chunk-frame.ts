/**
 * Binary chunk framing format (12-byte big-endian header):
 *   Bytes 0..3:  uint32 fileIndex
 *   Bytes 4..7:  uint32 chunkIndex
 *   Bytes 8..11: uint32 payloadLength
 *   Bytes 12+:   raw file chunk bytes
 */
export const CHUNK_HEADER_BYTES = 12;
export const COMPRESSED_CHUNK_MAGIC = 0xffff_fffd;
export const COMPRESSED_CHUNK_HEADER_BYTES = 20; // magic(4) + fileIndex(4) + chunkIndex(4) + rawLength(4) + compLength(4)

export function encodeCompressedChunkFrame(
  fileIndex: number,
  chunkIndex: number,
  rawLength: number,
  compressedPayload: Uint8Array,
): ArrayBuffer {
  const frame = new ArrayBuffer(COMPRESSED_CHUNK_HEADER_BYTES + compressedPayload.byteLength);
  const view = new DataView(frame);
  view.setUint32(0, COMPRESSED_CHUNK_MAGIC, false);
  view.setUint32(4, fileIndex >>> 0, false);
  view.setUint32(8, chunkIndex >>> 0, false);
  view.setUint32(12, rawLength >>> 0, false);
  view.setUint32(16, compressedPayload.byteLength >>> 0, false);
  new Uint8Array(frame, COMPRESSED_CHUNK_HEADER_BYTES).set(compressedPayload);
  return frame;
}

export function isCompressedChunkFrame(buffer: ArrayBuffer): boolean {
  return (
    buffer.byteLength >= COMPRESSED_CHUNK_HEADER_BYTES &&
    new DataView(buffer).getUint32(0, false) === COMPRESSED_CHUNK_MAGIC
  );
}

export interface DecodedCompressedChunkFrame {
  fileIndex: number;
  chunkIndex: number;
  rawLength: number;
  compressedLength: number;
  compressedPayload: Uint8Array;
}

export function decodeCompressedChunkFrame(buffer: ArrayBuffer): DecodedCompressedChunkFrame {
  if (buffer.byteLength < COMPRESSED_CHUNK_HEADER_BYTES) {
    throw new Error('Compressed chunk frame is truncated.');
  }
  const view = new DataView(buffer);
  const magic = view.getUint32(0, false);
  if (magic !== COMPRESSED_CHUNK_MAGIC) {
    throw new Error('Not a compressed chunk frame.');
  }
  const fileIndex = view.getUint32(4, false);
  const chunkIndex = view.getUint32(8, false);
  const rawLength = view.getUint32(12, false);
  const compressedLength = view.getUint32(16, false);
  if (COMPRESSED_CHUNK_HEADER_BYTES + compressedLength !== buffer.byteLength) {
    throw new Error('Compressed chunk frame length mismatch.');
  }
  return {
    fileIndex,
    chunkIndex,
    rawLength,
    compressedLength,
    compressedPayload: new Uint8Array(buffer, COMPRESSED_CHUNK_HEADER_BYTES, compressedLength),
  };
}
const MAX_UINT32 = 0xffff_ffff;

export interface DecodedChunkFrame {
  fileIndex: number;
  chunkIndex: number;
  payloadLength: number;
  payload: Uint8Array;
}

function assertUint32(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_UINT32) {
    throw new Error(`${label} must be a uint32 integer.`);
  }
}

export function encodeChunkFrame(
  fileIndex: number,
  chunkIndex: number,
  payload: Uint8Array,
): ArrayBuffer {
  assertUint32(fileIndex, 'fileIndex');
  assertUint32(chunkIndex, 'chunkIndex');
  const payloadLength = payload.byteLength;
  assertUint32(payloadLength, 'payloadLength');

  const frame = new ArrayBuffer(CHUNK_HEADER_BYTES + payloadLength);
  const view = new DataView(frame);
  view.setUint32(0, fileIndex, false);
  view.setUint32(4, chunkIndex, false);
  view.setUint32(8, payloadLength, false);
  if (payloadLength > 0) {
    new Uint8Array(frame, CHUNK_HEADER_BYTES).set(payload);
  }
  return frame;
}

export function decodeChunkFrame(buffer: ArrayBuffer): DecodedChunkFrame {
  if (buffer.byteLength < CHUNK_HEADER_BYTES) {
    throw new Error(
      `Invalid chunk frame: expected at least ${CHUNK_HEADER_BYTES}-byte header, got ${buffer.byteLength}.`,
    );
  }

  const view = new DataView(buffer);
  const fileIndex = view.getUint32(0, false);
  const chunkIndex = view.getUint32(4, false);
  const payloadLength = view.getUint32(8, false);

  if (buffer.byteLength !== CHUNK_HEADER_BYTES + payloadLength) {
    throw new Error(
      `Invalid chunk frame length: header declares ${payloadLength} bytes, buffer has ${
        buffer.byteLength - CHUNK_HEADER_BYTES
      }.`,
    );
  }

  return {
    fileIndex,
    chunkIndex,
    payloadLength,
    payload: new Uint8Array(buffer, CHUNK_HEADER_BYTES, payloadLength),
  };
}
