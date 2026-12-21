import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHUNK_HEADER_BYTES,
  decodeChunkFrame,
  encodeChunkFrame,
} from '../src/lib/chunk-frame.js';

describe('chunk-frame (12-byte big-endian header)', () => {
  it('encodes and decodes header fields in big-endian byte order', () => {
    const payload = new Uint8Array([10, 20, 30, 40, 50]);
    const frame = encodeChunkFrame(0x01020304, 0x05060708, payload);

    assert.equal(frame.byteLength, CHUNK_HEADER_BYTES + payload.byteLength);
    const view = new DataView(frame);
    assert.equal(view.getUint32(0, false), 0x01020304);
    assert.equal(view.getUint32(4, false), 0x05060708);
    assert.equal(view.getUint32(8, false), 5);

    const decoded = decodeChunkFrame(frame);
    assert.equal(decoded.fileIndex, 0x01020304);
    assert.equal(decoded.chunkIndex, 0x05060708);
    assert.equal(decoded.payloadLength, 5);
    assert.deepEqual(decoded.payload, payload);
  });

  it('handles zero-length payload frames cleanly', () => {
    const frame = encodeChunkFrame(0, 0, new Uint8Array(0));
    const decoded = decodeChunkFrame(frame);
    assert.equal(decoded.fileIndex, 0);
    assert.equal(decoded.chunkIndex, 0);
    assert.equal(decoded.payloadLength, 0);
    assert.equal(decoded.payload.byteLength, 0);
  });

  it('rejects truncated frames and mismatched payloadLength', () => {
    assert.throws(() => decodeChunkFrame(new ArrayBuffer(11)), /header/i);

    const frame = encodeChunkFrame(0, 1, new Uint8Array([1, 2, 3, 4]));
    new DataView(frame).setUint32(8, 99, false);
    assert.throws(() => decodeChunkFrame(frame), /length/i);
  });

  it('rejects negative or non-uint32 indices', () => {
    assert.throws(() => encodeChunkFrame(-1, 0, new Uint8Array(1)), /uint32/i);
    assert.throws(() => encodeChunkFrame(0, 0x1_0000_0000, new Uint8Array(1)), /uint32/i);
  });
});
