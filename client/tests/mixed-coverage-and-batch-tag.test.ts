import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ByteIntervalTracker } from '../src/lib/byte-interval-tracker.js';
import { ChunkTracker } from '../src/lib/chunk-tracker.js';
import {
  decodeChunkFrame,
  decodeCompressedChunkFrame,
  encodeChunkFrame,
  encodeCompressedChunkFrame,
  stampChunkFrameBatchTag,
  stripAndCheckChunkFrameBatchTag,
} from '../src/lib/chunk-frame.js';
import {
  LAN_FRAME_SLAB,
  LanFrameCipher,
} from '../src/lib/lan-crypto.js';
import {
  BlockMerkleAccumulator,
  MERKLE_BLOCK_BYTES,
  computeBufferMerkleRootHex,
} from '../src/lib/merkle-hash.js';
import { bytesToBase64Url } from '../src/lib/crypto.js';
import {
  BENCHMARK_FILE_INDEX,
  parseControlMessage,
} from '../src/lib/transfer-protocol.js';

function makeSecret(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

describe('ByteIntervalTracker (mixed WebRTC -> Cloud Pipe deduplication)', () => {
  it('merges overlapping WebRTC chunks and aligned/unaligned Cloud Pipe slabs with exact byte count and matching Merkle root', async () => {
    const fileSize = 5 * 1024 * 1024 + 137; // > 4 MB Merkle block boundary, unaligned tail
    const webrtcChunkSize = 32_756; // real Chromium/WAN chunk size (not 256 KB aligned!)
    const cloudPipeSlabSize = 262_144;

    const fullData = new Uint8Array(fileSize);
    for (let i = 0; i < fileSize; i += 1) {
      fullData[i] = (i * 31 + 17) & 0xff;
    }

    const totalWebRtcChunks = Math.ceil(fileSize / webrtcChunkSize);
    const webrtcTracker = new ChunkTracker(totalWebRtcChunks);
    const assembled = new Uint8Array(fileSize);
    const merkle = new BlockMerkleAccumulator(fileSize, 4, MERKLE_BLOCK_BYTES);

    // Phase 1: Deliver first 47 WebRTC chunks (~1.54 MB, unaligned offset 1,539,532).
    const firstPhaseChunks = 47;
    for (let idx = 0; idx < firstPhaseChunks; idx += 1) {
      webrtcTracker.markReceived(idx);
      const start = idx * webrtcChunkSize;
      const end = Math.min(start + webrtcChunkSize, fileSize);
      const slice = fullData.subarray(start, end);
      assembled.set(slice, start);
      merkle.pushSlice(start, slice);
    }

    // Switch mid-file to Cloud Pipe slabs aligned down to 262,144 B (overlaps WebRTC chunks!).
    const coverage = new ByteIntervalTracker(fileSize);
    coverage.seedFromChunkTracker(webrtcTracker, webrtcChunkSize);
    const seededBytes = coverage.coveredBytes;
    assert.equal(seededBytes, firstPhaseChunks * webrtcChunkSize);

    const alignedStart = Math.floor(seededBytes / cloudPipeSlabSize) * cloudPipeSlabSize;
    assert.ok(alignedStart < seededBytes, 'Expected intentional overlap on switch boundary');

    let uniqueBytesWritten = seededBytes;

    // Also deliver one duplicate late WebRTC chunk that arrived after the switch.
    const lateChunkStart = (firstPhaseChunks - 1) * webrtcChunkSize;
    const lateChunkEnd = Math.min(lateChunkStart + webrtcChunkSize, fileSize);
    assert.deepEqual(coverage.markRange(lateChunkStart, lateChunkEnd), []);

    // Deliver overlapping unaligned slab AND aligned Cloud Pipe slabs through EOF.
    const pushSlab = (offset: number, length: number) => {
      const end = Math.min(offset + length, fileSize);
      const payload = fullData.subarray(offset, end);
      const uncovered = coverage.markRange(offset, end);
      for (const [uStart, uEnd] of uncovered) {
        const sub = payload.subarray(uStart - offset, uEnd - offset);
        assembled.set(sub, uStart);
        merkle.pushSlice(uStart, sub);
        uniqueBytesWritten += sub.byteLength;
      }
    };

    // Unaligned switch slab (simulates legacy/requeued unaligned range).
    pushSlab(seededBytes - 10_000, 50_000);
    // Regular aligned 256 KB slabs from alignedStart to EOF, plus duplicate replay of the last slab.
    for (let off = alignedStart; off < fileSize; off += cloudPipeSlabSize) {
      pushSlab(off, cloudPipeSlabSize);
    }
    const lastSlabStart = Math.floor((fileSize - 1) / cloudPipeSlabSize) * cloudPipeSlabSize;
    pushSlab(lastSlabStart, cloudPipeSlabSize);

    assert.equal(coverage.isComplete, true);
    assert.equal(uniqueBytesWritten, fileSize);
    assert.deepEqual(coverage.getMissingBlockRanges(cloudPipeSlabSize), []);
    assert.equal(coverage.contiguousPrefixEnd, fileSize);
    assert.deepEqual(assembled, fullData);

    const mixedRoot = await merkle.finalizeRootHex();
    const expectedRoot = await computeBufferMerkleRootHex(fullData, MERKLE_BLOCK_BYTES);
    assert.equal(mixedRoot, expectedRoot);
  });

  it('quantizes out-of-order byte gaps to merged block ranges without looping at 100%', () => {
    const tracker = new ByteIntervalTracker(1_000_000);
    tracker.markRange(0, 262_144);
    tracker.markRange(300_000, 400_000);
    tracker.markRange(524_288, 1_000_000);

    assert.equal(tracker.isComplete, false);
    assert.equal(tracker.contiguousPrefixEnd, 262_144);
    const missingBlocks = tracker.getMissingBlockRanges(262_144);
    // Missing bytes: [262_144, 300_000) and [400_000, 524_288) -> both inside block 1.
    assert.deepEqual(missingBlocks, [[1, 1]]);

    // Fill block 1 -> completes cleanly with zero missing ranges.
    const newlyAdded = tracker.markRange(262_144, 524_288);
    assert.deepEqual(newlyAdded, [
      [262_144, 300_000],
      [400_000, 524_288],
    ]);
    assert.equal(tracker.isComplete, true);
    assert.deepEqual(tracker.getMissingBlockRanges(262_144), []);
  });
});

describe('LAN/Cloud Pipe batchTag isolation (post-cancel stale packet guard)', () => {
  it('round-trips 3-bit batchTag inside LanFrameCipher AAD header and rejects tampering', async () => {
    const secret = makeSecret();
    const sender = await LanFrameCipher.create(secret, 'sender');
    const receiver = await LanFrameCipher.create(secret, 'receiver');
    const payload = new Uint8Array([1, 2, 3, 4, 5]);

    for (let tag = 0; tag <= 7; tag += 1) {
      const pkt = await sender.encrypt(LAN_FRAME_SLAB, 2, payload, tag);
      const dec = await receiver.decrypt(pkt);
      assert.equal(dec.msgType, LAN_FRAME_SLAB);
      assert.equal(dec.batchTag, tag);
      assert.deepEqual(new Uint8Array(dec.plaintext), payload);
    }

    // Tampering with header[5] batchTag bits must fail AES-GCM auth tag check.
    const pktBatch1 = await sender.encrypt(LAN_FRAME_SLAB, 0, payload, 1);
    const tampered = new Uint8Array(pktBatch1.slice(0));
    tampered[5] = (tampered[5]! & 0x8f) | (2 << 4);
    await assert.rejects(() => receiver.decrypt(tampered.buffer));
  });

  it('validates optional lanBatchTag (0..7) on manifest control messages', () => {
    const valid = parseControlMessage(
      JSON.stringify({
        type: 'manifest',
        batchId: 'b1',
        lanBatchTag: 3,
        files: [
          {
            id: 'f1',
            name: 'random-2mb.bin',
            size: 1024,
            type: 'application/octet-stream',
            totalChunks: 1,
            chunkSize: 16384,
          },
        ],
      }),
    );
    assert.ok(valid && valid.type === 'manifest');
    assert.equal(valid.lanBatchTag, 3);

    const invalid = parseControlMessage(
      JSON.stringify({
        type: 'manifest',
        batchId: 'b1',
        lanBatchTag: 8,
        files: [
          {
            id: 'f1',
            name: 'random-2mb.bin',
            size: 1024,
            type: 'application/octet-stream',
            totalChunks: 1,
            chunkSize: 16384,
          },
        ],
      }),
    );
    assert.equal(invalid, null);
  });

  it('stamps, isolates, and strips 3-bit batch tags on WebRTC raw and compressed frames without touching benchmark frames', () => {
    const payload = new Uint8Array([10, 20, 30, 40]);

    // Raw chunk from Batch 1 dropped when Batch 2 is active, accepted when Batch 1 is active.
    const rawFrame = encodeChunkFrame(0, 120, payload);
    stampChunkFrameBatchTag(rawFrame, 1);
    assert.equal(stripAndCheckChunkFrameBatchTag(rawFrame.slice(0), 2), false);
    const rawCopy = rawFrame.slice(0);
    assert.equal(stripAndCheckChunkFrameBatchTag(rawCopy, 1), true);
    assert.equal(decodeChunkFrame(rawCopy).fileIndex, 0);
    assert.equal(decodeChunkFrame(rawCopy).chunkIndex, 120);

    // Compressed chunk frame follows the same isolation.
    const compFrame = encodeCompressedChunkFrame(3, 5, 100, payload);
    stampChunkFrameBatchTag(compFrame, 7);
    assert.equal(stripAndCheckChunkFrameBatchTag(compFrame.slice(0), 1), false);
    const compCopy = compFrame.slice(0);
    assert.equal(stripAndCheckChunkFrameBatchTag(compCopy, 7), true);
    assert.equal(decodeCompressedChunkFrame(compCopy).fileIndex, 3);

    // Reserved benchmark frame passes untouched.
    const benchFrame = encodeChunkFrame(BENCHMARK_FILE_INDEX, 0, payload);
    stampChunkFrameBatchTag(benchFrame, 4);
    assert.equal(stripAndCheckChunkFrameBatchTag(benchFrame, 2), true);
    assert.equal(decodeChunkFrame(benchFrame).fileIndex, BENCHMARK_FILE_INDEX);
  });
});
