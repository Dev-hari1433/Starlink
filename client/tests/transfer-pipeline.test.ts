import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { decodeChunkFrame } from '../src/lib/chunk-frame.js';
import { ChunkTracker } from '../src/lib/chunk-tracker.js';
import { Sha256Hasher } from '../src/lib/sha256.js';
import {
  AdaptiveChunkController,
  BatchTransferLedger,
  CoalescingWriteBuffer,
  ControlBatchQueue,
  LaneScheduler,
  MIN_PARALLEL_BATCH_BYTES,
  PREFETCH_WINDOW_BYTES,
  RAM_POOL_BUDGET_BYTES,
  SMALL_FILE_RAM_LIMIT_BYTES,
  SUPER_BLOCK_BYTES,
  TURBO_MIN_FILE_SIZE_BYTES,
  WRITE_BUFFER_BYTES,
  packSuperBlockFrames,
  selectReceiverStorageTier,
  shouldOpenParallelLanes,
  shouldStripeAcrossTurboLanes,
} from '../src/lib/transfer-pipeline.js';
import { MAX_CHUNK_SIZE, computeTotalChunks } from '../src/lib/transfer-protocol.js';

function makeDeterministicBytes(size: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    bytes[i] = (i * 37 + seed * 17 + (i >>> 8)) & 0xff;
  }
  return bytes;
}

function nodeSha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function packAllFrames(fileIndex: number, chunkSize: number, source: Uint8Array): ArrayBuffer[] {
  const frames: ArrayBuffer[] = [];
  const alignedBlockBytes = Math.max(chunkSize, Math.floor(SUPER_BLOCK_BYTES / chunkSize) * chunkSize);
  let chunkIdx = 0;
  for (let offset = 0; offset < source.byteLength; offset += alignedBlockBytes) {
    const block = source.subarray(offset, Math.min(offset + alignedBlockBytes, source.byteLength));
    const packed = packSuperBlockFrames(fileIndex, chunkIdx, chunkSize, block);
    for (const entry of packed) {
      frames.push(entry.frame);
    }
    chunkIdx += packed.length;
  }
  return frames;
}

describe('transfer-pipeline (4 MB super-blocks, lane striping, coalesced writes, pipelining)', () => {
  it('uses 4 MB super-blocks, 24 MB prefetch window, 4 MB write buffer, and 2 MB parallel batch threshold', () => {
    assert.equal(SUPER_BLOCK_BYTES, 4 * 1024 * 1024);
    assert.equal(PREFETCH_WINDOW_BYTES, 24 * 1024 * 1024);
    assert.equal(WRITE_BUFFER_BYTES, 4 * 1024 * 1024);
    assert.equal(MIN_PARALLEL_BATCH_BYTES, 2 * 1024 * 1024);
    assert.equal(TURBO_MIN_FILE_SIZE_BYTES, MIN_PARALLEL_BATCH_BYTES);

    assert.equal(shouldOpenParallelLanes(MIN_PARALLEL_BATCH_BYTES, 4), false);
    assert.equal(shouldOpenParallelLanes(MIN_PARALLEL_BATCH_BYTES + 1, 4), true);
    assert.equal(shouldOpenParallelLanes(50 * 1024 * 1024, 1), false);

    assert.equal(shouldStripeAcrossTurboLanes(MAX_CHUNK_SIZE, 4), false);
    assert.equal(shouldStripeAcrossTurboLanes(MAX_CHUNK_SIZE + 1, 4), true);
    assert.equal(shouldStripeAcrossTurboLanes(50 * 1024 * 1024, 1), false);
    assert.equal(shouldStripeAcrossTurboLanes(64 * 1024, 4, 64 * 1024), false);
    assert.equal(shouldStripeAcrossTurboLanes(64 * 1024 + 1, 4, 64 * 1024), true);
  });

  it('transfers mixed files cleanly with 256 KB-12 framed chunks and coalesced 4 MB writes', () => {
    const chunkSize = MAX_CHUNK_SIZE;
    const files = [
      makeDeterministicBytes(0, 1),
      makeDeterministicBytes(10 * 1024, 2),
      makeDeterministicBytes(350 * 1024, 3),
      makeDeterministicBytes(Math.round(1.17 * 1024 * 1024), 4),
      makeDeterministicBytes(Math.round(4.5 * 1024 * 1024), 5),
    ];

    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
      const source = files[fileIndex];
      const expectedHash = nodeSha256(source);
      const totalChunks = computeTotalChunks(source.byteLength, chunkSize);

      const senderHasher = new Sha256Hasher();
      const outgoingFrames: ArrayBuffer[] = [];
      const alignedBlockBytes = Math.max(chunkSize, Math.floor(SUPER_BLOCK_BYTES / chunkSize) * chunkSize);
      let chunkIdx = 0;
      for (let offset = 0; offset < source.byteLength; offset += alignedBlockBytes) {
        const block = source.subarray(offset, Math.min(offset + alignedBlockBytes, source.byteLength));
        senderHasher.update(block);
        const packed = packSuperBlockFrames(fileIndex, chunkIdx, chunkSize, block);
        for (const entry of packed) {
          outgoingFrames.push(entry.frame);
        }
        chunkIdx += packed.length;
      }

      assert.equal(outgoingFrames.length, totalChunks);
      assert.equal(senderHasher.digestHex(), expectedHash);

      const disk = new Uint8Array(source.byteLength);
      const writeCalls: number[] = [];
      const writer = new CoalescingWriteBuffer(WRITE_BUFFER_BYTES);
      const tracker = new ChunkTracker(totalChunks);

      const applyWrites = (blocks: Array<{ offset: number; data: Uint8Array }>) => {
        for (const blk of blocks) {
          disk.set(blk.data, blk.offset);
          writeCalls.push(blk.data.byteLength);
        }
      };

      for (const frame of outgoingFrames) {
        const decoded = decodeChunkFrame(frame);
        assert.equal(decoded.fileIndex, fileIndex);
        assert.equal(tracker.markReceived(decoded.chunkIndex), true);
        applyWrites(writer.push(decoded.chunkIndex * chunkSize, decoded.payload));
      }
      applyWrites(writer.flush());

      assert.equal(tracker.isComplete, true);
      const receiverHasher = new Sha256Hasher();
      receiverHasher.update(disk);
      assert.equal(receiverHasher.digestHex(), expectedHash);
      assert.equal(nodeSha256(disk), expectedHash);

      if (source.byteLength > WRITE_BUFFER_BYTES) {
        assert.ok(writeCalls.length <= 2, `expected <=2 batched writes, got ${writeCalls.length}`);
      }
    }
  });

  it('reconstructs out-of-order chunks across 4 lanes identically at exact byte offsets', () => {
    const chunkSize = 64 * 1024;
    const totalSize = 2 * 1024 * 1024 + 13_337; // unaligned tail chunk
    const source = makeDeterministicBytes(totalSize, 11);
    const expectedHash = nodeSha256(source);
    const totalChunks = computeTotalChunks(totalSize, chunkSize);
    const frames = packAllFrames(0, chunkSize, source);

    // Interleave frames simulating ordered:false arrival across 4 lanes (reversed per lane) + duplicates
    const receivedSequence: ArrayBuffer[] = [];
    for (let lane = 3; lane >= 0; lane--) {
      for (let idx = totalChunks - 1; idx >= 0; idx--) {
        if (idx % 4 === lane) {
          receivedSequence.push(frames[idx]);
          if (idx % 7 === 0) {
            receivedSequence.push(frames[idx]); // duplicate arrival
          }
        }
      }
    }

    const disk = new Uint8Array(totalSize);
    const writer = new CoalescingWriteBuffer(WRITE_BUFFER_BYTES);
    const tracker = new ChunkTracker(totalChunks);

    for (const frame of receivedSequence) {
      const decoded = decodeChunkFrame(frame);
      if (!tracker.markReceived(decoded.chunkIndex)) {
        continue; // ignore duplicates
      }
      for (const blk of writer.push(decoded.chunkIndex * chunkSize, decoded.payload)) {
        disk.set(blk.data, blk.offset);
      }
    }
    for (const blk of writer.flush()) {
      disk.set(blk.data, blk.offset);
    }

    assert.equal(tracker.isComplete, true);
    assert.deepEqual(tracker.getMissingRanges(), []);

    const receiverHasher = new Sha256Hasher();
    receiverHasher.update(disk);
    assert.equal(receiverHasher.digestHex(), expectedHash);
    assert.deepEqual(disk, source);
  });

  it('handles out-of-order writes in CoalescingWriteBuffer without corrupting byte offsets', () => {
    const chunkSize = 64 * 1024;
    const totalSize = 4 * chunkSize;
    const source = makeDeterministicBytes(totalSize, 9);
    const disk = new Uint8Array(totalSize);
    const writer = new CoalescingWriteBuffer(WRITE_BUFFER_BYTES);

    const packed = packSuperBlockFrames(0, 0, chunkSize, source);
    for (const orderIdx of [0, 2, 3, 1]) {
      const decoded = decodeChunkFrame(packed[orderIdx].frame);
      for (const blk of writer.push(decoded.chunkIndex * chunkSize, decoded.payload)) {
        disk.set(blk.data, blk.offset);
      }
    }
    for (const blk of writer.flush()) {
      disk.set(blk.data, blk.offset);
    }

    assert.equal(nodeSha256(disk), nodeSha256(source));
  });

  it('LaneScheduler stripes across 4 lanes by lowest bufferedAmount and recovers all chunks when lane 2 drops', () => {
    const chunkSize = 64 * 1024;
    const totalSize = 3 * 1024 * 1024;
    const source = makeDeterministicBytes(totalSize, 23);
    const expectedHash = nodeSha256(source);
    const totalChunks = computeTotalChunks(totalSize, chunkSize);
    const frames = packAllFrames(0, chunkSize, source);

    const scheduler = new LaneScheduler();
    const highWater = 8 * 1024 * 1024;

    // Pick lowest bufferedAmount below highWater
    const skewedAmounts = new Map<number, number>([
      [0, 5 * 1024 * 1024],
      [1, 8 * 1024 * 1024], // saturated (>= highWater)
      [2, 1 * 1024 * 1024],
      [3, 3 * 1024 * 1024],
    ]);
    assert.equal(scheduler.pickLane([0, 1, 2, 3], skewedAmounts, highWater), 2);
    assert.equal(scheduler.pickLane([1], skewedAmounts, highWater), null);
    assert.equal(scheduler.pickLane([], skewedAmounts, highWater), null);

    // Equal bufferedAmount uses round-robin tie-breaking across all 4 lanes
    const zeroAmounts = new Map<number, number>([
      [0, 0],
      [1, 0],
      [2, 0],
      [3, 0],
    ]);
    const dispatchedByLane = new Map<number, number[]>([
      [0, []],
      [1, []],
      [2, []],
      [3, []],
    ]);
    const seenPickOrder: number[] = [];

    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
      const laneId = scheduler.pickLane([0, 1, 2, 3], zeroAmounts, highWater);
      assert.notEqual(laneId, null);
      if (chunkIndex < 4) seenPickOrder.push(laneId!);
      const decoded = decodeChunkFrame(frames[chunkIndex]);
      scheduler.recordDispatched(laneId!, {
        fileIndex: 0,
        chunkIndex,
        payloadLength: decoded.payload.byteLength,
      });
      dispatchedByLane.get(laneId!)!.push(chunkIndex);
    }

    assert.equal(new Set(seenPickOrder).size, 4);
    const lane2Chunks = dispatchedByLane.get(2)!;
    assert.ok(lane2Chunks.length > 0);

    // Receiver receives lanes 0, 1, 3 — lane 2 drops mid-transfer!
    const disk = new Uint8Array(totalSize);
    const writer = new CoalescingWriteBuffer(WRITE_BUFFER_BYTES);
    const tracker = new ChunkTracker(totalChunks);

    for (const survivingLane of [0, 1, 3]) {
      for (const chunkIndex of dispatchedByLane.get(survivingLane)!) {
        const decoded = decodeChunkFrame(frames[chunkIndex]);
        assert.equal(tracker.markReceived(decoded.chunkIndex), true);
        for (const blk of writer.push(decoded.chunkIndex * chunkSize, decoded.payload)) {
          disk.set(blk.data, blk.offset);
        }
      }
    }

    assert.equal(tracker.isComplete, false);
    assert.ok(tracker.getMissingRanges().length > 0);

    // Requeue lane 2 and recover every in-flight chunk onto remaining lanes [0, 1, 3]
    const requeued = scheduler.requeueLane(2);
    assert.equal(requeued.length, lane2Chunks.length);
    assert.equal(scheduler.getPendingRetransmitCount(), lane2Chunks.length);

    const drainedFirst = scheduler.drainRetransmitQueue(4);
    assert.equal(drainedFirst.length, Math.min(4, lane2Chunks.length));
    const drainedRest = scheduler.drainRetransmitQueue(lane2Chunks.length);
    assert.equal(scheduler.getPendingRetransmitCount(), 0);

    for (const ref of [...drainedFirst, ...drainedRest]) {
      const targetLane = scheduler.pickLane([0, 1, 3], zeroAmounts, highWater);
      assert.ok(targetLane === 0 || targetLane === 1 || targetLane === 3);
      scheduler.recordDispatched(targetLane, ref);

      const decoded = decodeChunkFrame(frames[ref.chunkIndex]);
      assert.equal(tracker.markReceived(decoded.chunkIndex), true);
      for (const blk of writer.push(decoded.chunkIndex * chunkSize, decoded.payload)) {
        disk.set(blk.data, blk.offset);
      }
    }

    for (const blk of writer.flush()) {
      disk.set(blk.data, blk.offset);
    }

    assert.equal(tracker.isComplete, true);
    assert.deepEqual(tracker.getMissingRanges(), []);
    assert.equal(nodeSha256(disk), expectedHash);

    // acknowledgeFile removes tracked entries so subsequent requeueLane yields nothing for file 0
    scheduler.acknowledgeFile(0);
    assert.deepEqual(scheduler.requeueLane(0), []);
    scheduler.clear();
    assert.equal(scheduler.getPendingRetransmitCount(), 0);
  });

  it('pipelines multi-file writes so File N+1 arrives and flushes before File N SHA-256 verification completes', () => {
    const chunkSize = MAX_CHUNK_SIZE;
    const sources = [
      makeDeterministicBytes(Math.round(1.2 * 1024 * 1024), 31),
      makeDeterministicBytes(Math.round(1.0 * 1024 * 1024), 32),
      makeDeterministicBytes(512 * 1024 + 99, 33),
    ];

    const state = sources.map((source) => ({
      source,
      expectedHash: nodeSha256(source),
      disk: new Uint8Array(source.byteLength),
      writer: new CoalescingWriteBuffer(WRITE_BUFFER_BYTES),
      tracker: new ChunkTracker(computeTotalChunks(source.byteLength, chunkSize)),
      hashVerified: false,
    }));

    const deliverFrame = (frame: ArrayBuffer) => {
      const decoded = decodeChunkFrame(frame);
      const entry = state[decoded.fileIndex];
      assert.equal(entry.tracker.markReceived(decoded.chunkIndex), true);
      for (const blk of entry.writer.push(decoded.chunkIndex * chunkSize, decoded.payload)) {
        entry.disk.set(blk.data, blk.offset);
      }
    };

    const file0Frames = packAllFrames(0, chunkSize, sources[0]);
    const file1Frames = packAllFrames(1, chunkSize, sources[1]);
    const file2Frames = packAllFrames(2, chunkSize, sources[2]);

    // File 0 completes receiving and flushes, WITHOUT running SHA-256 yet
    for (const frame of file0Frames) {
      deliverFrame(frame);
    }
    for (const blk of state[0].writer.flush()) {
      state[0].disk.set(blk.data, blk.offset);
    }
    assert.equal(state[0].tracker.isComplete, true);
    assert.equal(state[0].hashVerified, false);

    // File 1 and File 2 arrive out-of-order and flush while File 0 hash is still pending
    for (const frame of [...file1Frames].reverse()) {
      deliverFrame(frame);
    }
    for (const frame of [...file2Frames].reverse()) {
      deliverFrame(frame);
    }
    for (const idx of [1, 2]) {
      for (const blk of state[idx].writer.flush()) {
        state[idx].disk.set(blk.data, blk.offset);
      }
      assert.equal(state[idx].tracker.isComplete, true);
      assert.equal(state[0].hashVerified, false);
    }

    // Now run deferred sequential SHA-256 verification for every file
    for (const entry of state) {
      const hasher = new Sha256Hasher();
      hasher.update(entry.disk);
      assert.equal(hasher.digestHex(), entry.expectedHash);
      entry.hashVerified = true;
    }
    assert.ok(state.every((entry) => entry.hashVerified));
  });

  it('selects Hybrid Smart Storage Tier based on 8 MB file limit and 256 MB RAM pool budget', () => {
    assert.equal(SMALL_FILE_RAM_LIMIT_BYTES, 8 * 1024 * 1024);
    assert.equal(RAM_POOL_BUDGET_BYTES, 256 * 1024 * 1024);

    // Small files (<= 8 MB) stay in ram-pool while budget holds (even if FSA handle exists)
    assert.equal(selectReceiverStorageTier(512 * 1024, 0, false), 'ram-pool');
    assert.equal(selectReceiverStorageTier(512 * 1024, 0, true), 'ram-pool');
    assert.equal(
      selectReceiverStorageTier(SMALL_FILE_RAM_LIMIT_BYTES, RAM_POOL_BUDGET_BYTES - SMALL_FILE_RAM_LIMIT_BYTES, true),
      'ram-pool',
    );

    // Overflowing the 256 MB RAM pool spills to fsa (if handle) or disk-stream
    assert.equal(
      selectReceiverStorageTier(SMALL_FILE_RAM_LIMIT_BYTES, RAM_POOL_BUDGET_BYTES - SMALL_FILE_RAM_LIMIT_BYTES + 1, true),
      'fsa',
    );
    assert.equal(
      selectReceiverStorageTier(SMALL_FILE_RAM_LIMIT_BYTES, RAM_POOL_BUDGET_BYTES - SMALL_FILE_RAM_LIMIT_BYTES + 1, false),
      'disk-stream',
    );

    // Files strictly larger than 8 MB bypass ram-pool immediately
    assert.equal(selectReceiverStorageTier(SMALL_FILE_RAM_LIMIT_BYTES + 1, 0, true), 'fsa');
    assert.equal(selectReceiverStorageTier(SMALL_FILE_RAM_LIMIT_BYTES + 1, 0, false), 'disk-stream');
  });

  it('LaneScheduler distributes across 4+ lanes concurrently without waiting on saturated Lane 0 and recovers dropped lanes', () => {
    const chunkSize = 64 * 1024;
    const totalChunks = 36;
    const totalSize = totalChunks * chunkSize;
    const source = makeDeterministicBytes(totalSize, 41);
    const expectedHash = nodeSha256(source);
    const frames = packAllFrames(0, chunkSize, source);
    const scheduler = new LaneScheduler();
    const highWater = 8 * 1024 * 1024;

    const lanes = [0, 1, 2, 3, 4, 5];
    const amounts = new Map<number, number>([
      [0, highWater], // Lane 0 saturated!
      [1, 0],
      [2, 0],
      [3, 0],
      [4, 0],
      [5, 0],
    ]);

    const assignedByLane = new Map<number, number[]>(lanes.map((id) => [id, []]));
    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      const picked = scheduler.pickLane(lanes, amounts, highWater);
      assert.ok(picked !== null && picked >= 1 && picked <= 5, `expected aux lane 1..5, got ${picked}`);
      const decoded = decodeChunkFrame(frames[chunkIndex]);
      scheduler.recordDispatched(picked, {
        fileIndex: 0,
        chunkIndex,
        payloadLength: decoded.payload.byteLength,
      });
      assignedByLane.get(picked)!.push(chunkIndex);
    }

    // All 5 auxiliary lanes actively pulled chunks with zero waiting on Lane 0
    assert.equal(assignedByLane.get(0)!.length, 0);
    for (const laneId of [1, 2, 3, 4, 5]) {
      assert.ok(assignedByLane.get(laneId)!.length >= 7);
    }

    // Drop lane 4 mid-transfer and recover onto lanes [0, 1, 2, 3, 5] once lane 0 drains
    const disk = new Uint8Array(totalSize);
    const writer = new CoalescingWriteBuffer(WRITE_BUFFER_BYTES);
    const tracker = new ChunkTracker(totalChunks);

    for (const surviving of [1, 2, 3, 5]) {
      for (const chunkIndex of assignedByLane.get(surviving)!) {
        const decoded = decodeChunkFrame(frames[chunkIndex]);
        assert.equal(tracker.markReceived(decoded.chunkIndex), true);
        for (const blk of writer.push(decoded.chunkIndex * chunkSize, decoded.payload)) {
          disk.set(blk.data, blk.offset);
        }
      }
    }
    assert.equal(tracker.isComplete, false);

    const requeued = scheduler.requeueLane(4);
    assert.equal(requeued.length, assignedByLane.get(4)!.length);
    amounts.set(0, 0);
    for (const ref of scheduler.drainRetransmitQueue(requeued.length)) {
      const target = scheduler.pickLane([0, 1, 2, 3, 5], amounts, highWater);
      assert.ok(target !== null && target !== 4);
      const decoded = decodeChunkFrame(frames[ref.chunkIndex]);
      assert.equal(tracker.markReceived(decoded.chunkIndex), true);
      for (const blk of writer.push(decoded.chunkIndex * chunkSize, decoded.payload)) {
        disk.set(blk.data, blk.offset);
      }
    }
    for (const blk of writer.flush()) {
      disk.set(blk.data, blk.offset);
    }

    assert.equal(tracker.isComplete, true);
    assert.deepEqual(tracker.getMissingRanges(), []);
    assert.equal(nodeSha256(disk), expectedHash);
  });

  it('tracks a 381-file batch with BatchTransferLedger (O(1) Float64Array, throttled ref stability) and coalesces ControlBatchQueue', async () => {
    interface Row {
      fileIndex: number;
      bytesTransferred: number;
      status: 'pending' | 'transferring' | 'verified';
    }
    const fileCount = 381;
    const rows: Row[] = Array.from({ length: fileCount }, (_, fileIndex) => ({
      fileIndex,
      bytesTransferred: 0,
      status: 'pending',
    }));
    const ledger = new BatchTransferLedger<Row>(fileCount);
    let expectedTotal = 0;

    // Seed initial updates and flush at t = 1000
    ledger.setBytes(0, 1024);
    expectedTotal += 1024;
    ledger.markDirty(0, { bytesTransferred: 1024, status: 'transferring' });
    const first = ledger.flush(rows, 1000, 300);
    assert.equal(first.changed, true);
    assert.notEqual(first.items, rows);
    assert.equal(first.items[0]!.bytesTransferred, 1024);
    assert.equal(first.items[1]!.bytesTransferred, 0);

    // Update all 381 files inside the 300 ms throttle window -> array reference MUST stay identical
    let current = first.items;
    for (let i = 0; i < fileCount; i++) {
      const size = (i + 1) * 2048;
      if (i === 0) expectedTotal += size - 1024;
      else expectedTotal += size;
      ledger.setBytes(i, size);
      ledger.markDirty(i, { bytesTransferred: size, status: 'verified' });
      const mid = ledger.flush(current, 1000 + Math.min(250, i), 300);
      assert.equal(mid.changed, false);
      assert.equal(mid.items, current);
    }
    assert.equal(ledger.totalBytesTransferred, expectedTotal);

    // After 300 ms elapses, a single flush commits all 381 updates at once
    const finalFlush = ledger.flush(current, 1301, 300);
    assert.equal(finalFlush.changed, true);
    assert.notEqual(finalFlush.items, current);
    assert.equal(finalFlush.items.every((r) => r.status === 'verified'), true);
    assert.equal(finalFlush.items[380]!.bytesTransferred, 381 * 2048);

    // Clean flush returns unchanged reference
    const noop = ledger.flush(finalFlush.items, 2000, 300);
    assert.equal(noop.changed, false);
    assert.equal(noop.items, finalFlush.items);

    // ControlBatchQueue coalesces 381 completions into 20-item batches + final timer flush
    const batches: number[][] = [];
    const queue = new ControlBatchQueue<number>(20, 40, (items) => batches.push(items));
    for (let i = 0; i < fileCount; i++) {
      queue.push(i);
    }
    assert.equal(batches.length, 19); // 19 * 20 = 380 emitted immediately
    assert.ok(batches.every((b) => b.length === 20));
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(batches.length, 20);
    assert.deepEqual(batches[19], [380]);
  });

  it('AdaptiveChunkController starts at 64 KB and steps down 64 -> 32 -> 16 KB on RTT spikes or buffered stalls', () => {
    const ctrl = new AdaptiveChunkController(true);
    assert.equal(ctrl.currentTargetBytes, 65536);

    // Clean link keeps 64 KB
    const healthy = ctrl.record({
      nowMs: 2000,
      rttMs: 42,
      bytesPerSec: 12_000_000,
      bufferedAmount: 2 * 1024 * 1024,
      lowWaterBytes: 1024 * 1024,
    });
    assert.equal(healthy.changed, false);
    assert.equal(ctrl.currentTargetBytes, 65536);

    // RTT spike > 250 ms steps down to 32 KB
    const spike = ctrl.record({
      nowMs: 4500,
      rttMs: 310,
      bytesPerSec: 2_000_000,
      bufferedAmount: 500_000,
      lowWaterBytes: 1024 * 1024,
    });
    assert.equal(spike.changed, true);
    assert.equal(ctrl.currentTargetBytes, 32768);

    // Buffered stall after cooldown steps down to 16 KB
    const stall = ctrl.record({
      nowMs: 9000,
      rttMs: 80,
      bytesPerSec: 16_000,
      bufferedAmount: 2 * 1024 * 1024,
      lowWaterBytes: 1024 * 1024,
    });
    assert.equal(stall.changed, true);
    assert.equal(ctrl.currentTargetBytes, 16384);
  });

  it('AdaptiveChunkController recovers back up 16 -> 32 -> 64 KB after sustained healthy low-RTT windows', () => {
    const ctrl = new AdaptiveChunkController(true, 16384);
    assert.equal(ctrl.currentTargetBytes, 16384);

    let t = 2000;
    for (let i = 0; i < 3; i++) {
      const res = ctrl.record({
        nowMs: t,
        rttMs: 45,
        bytesPerSec: 8 * 1024 * 1024,
        bufferedAmount: 1024 * 1024,
        lowWaterBytes: 1024 * 1024,
      });
      assert.equal(res.changed, false);
      t += 2100;
    }

    const up32 = ctrl.record({
      nowMs: t,
      rttMs: 45,
      bytesPerSec: 8 * 1024 * 1024,
      bufferedAmount: 1024 * 1024,
      lowWaterBytes: 1024 * 1024,
    });
    assert.equal(up32.changed, true);
    assert.equal(ctrl.currentTargetBytes, 32768);

    for (let i = 0; i < 4; i++) {
      t += 2100;
      ctrl.record({
        nowMs: t,
        rttMs: 38,
        bytesPerSec: 12 * 1024 * 1024,
        bufferedAmount: 1024 * 1024,
        lowWaterBytes: 1024 * 1024,
      });
    }
    assert.equal(ctrl.currentTargetBytes, 65536);
  });
});
