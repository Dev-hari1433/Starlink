import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ChunkTracker } from '../src/lib/chunk-tracker.js';

describe('ChunkTracker (BitSet)', () => {
  it('tracks contiguous watermark across in-order and out-of-order arrivals from 4+ lanes', () => {
    const tracker = new ChunkTracker(16);
    assert.equal(tracker.nextContiguousChunk, 0);
    assert.equal(tracker.receivedCount, 0);
    assert.equal(tracker.isComplete, false);
    assert.deepEqual(tracker.getMissingRanges(), [[0, 15]]);

    // Simulate out-of-order arrivals across 4 parallel lanes (lane 0..3)
    const arrivalOrder = [
      3, 7, 11, 15, // lane 3 arrives first
      2, 6, 10, 14, // lane 2
      1, 5, 9, 13,  // lane 1
      0,            // lane 0 chunk 0 closes gap up to 4
    ];

    for (const idx of arrivalOrder) {
      assert.equal(tracker.markReceived(idx), true);
      assert.equal(tracker.has(idx), true);
    }

    assert.equal(tracker.nextContiguousChunk, 4);
    assert.equal(tracker.receivedCount, 13);
    assert.equal(tracker.isComplete, false);
    assert.deepEqual(tracker.getMissingRanges(), [
      [4, 4],
      [8, 8],
      [12, 12],
    ]);

    // Duplicates are ignored without changing counts or ranges
    assert.equal(tracker.markReceived(2), false);
    assert.equal(tracker.markReceived(15), false);
    assert.equal(tracker.markReceived(0), false);
    assert.equal(tracker.receivedCount, 13);

    // Remaining lane 0 chunks close the file completely
    assert.equal(tracker.markReceived(8), true);
    assert.equal(tracker.nextContiguousChunk, 4);
    assert.equal(tracker.markReceived(4), true);
    assert.equal(tracker.nextContiguousChunk, 12);
    assert.deepEqual(tracker.getMissingRanges(), [[12, 12]]);
    assert.equal(tracker.markReceived(12), true);

    assert.equal(tracker.nextContiguousChunk, 16);
    assert.equal(tracker.receivedCount, 16);
    assert.equal(tracker.isComplete, true);
    assert.deepEqual(tracker.getMissingRanges(), []);
  });

  it('reports accurate inclusive missing ranges and enforces maxRanges cap', () => {
    const tracker = new ChunkTracker(12);
    for (const idx of [2, 3, 6, 9]) {
      assert.equal(tracker.markReceived(idx), true);
    }

    assert.deepEqual(tracker.getMissingRanges(), [
      [0, 1],
      [4, 5],
      [7, 8],
      [10, 11],
    ]);
    assert.deepEqual(tracker.getMissingRanges(2), [
      [0, 1],
      [4, 5],
    ]);
    assert.equal(tracker.has(2), true);
    assert.equal(tracker.has(4), false);
    assert.equal(tracker.isComplete, false);
  });

  it('handles zero-chunk files as immediately complete with no missing ranges', () => {
    const tracker = new ChunkTracker(0);
    assert.equal(tracker.isComplete, true);
    assert.equal(tracker.nextContiguousChunk, 0);
    assert.equal(tracker.receivedCount, 0);
    assert.deepEqual(tracker.getMissingRanges(), []);
  });

  it('rejects out-of-range chunk indices', () => {
    const tracker = new ChunkTracker(3);
    assert.equal(tracker.markReceived(-1), false);
    assert.equal(tracker.markReceived(3), false);
    assert.equal(tracker.has(-1), false);
    assert.equal(tracker.has(3), false);
    assert.deepEqual(tracker.getMissingRanges(), [[0, 2]]);
  });

  it('handles large BitSet chunk counts (20,000+ chunks) accurately across 6 lanes', () => {
    const totalChunks = 20_003; // non-byte-aligned to verify trailing bit masking
    const tracker = new ChunkTracker(totalChunks);

    // Deliver lanes 1..5 first in reverse order
    for (let lane = 5; lane >= 1; lane--) {
      for (let idx = lane; idx < totalChunks; idx += 6) {
        assert.equal(tracker.markReceived(idx), true);
      }
    }

    // Watermark stays at 0 because chunk 0 has not arrived
    assert.equal(tracker.nextContiguousChunk, 0);
    assert.equal(tracker.isComplete, false);

    // Spot-check duplicates and missing ranges cap
    assert.equal(tracker.markReceived(1), false);
    assert.equal(tracker.markReceived(totalChunks - 1), false);
    const capped = tracker.getMissingRanges(5);
    assert.deepEqual(capped, [
      [0, 0],
      [6, 6],
      [12, 12],
      [18, 18],
      [24, 24],
    ]);

    // Deliver lane 0 chunks except the very last one (19998)
    let lastLane0 = 0;
    for (let idx = 0; idx < totalChunks; idx += 6) {
      lastLane0 = idx;
    }
    for (let idx = 0; idx < lastLane0; idx += 6) {
      assert.equal(tracker.markReceived(idx), true);
    }

    assert.equal(tracker.nextContiguousChunk, lastLane0);
    assert.equal(tracker.isComplete, false);
    assert.equal(tracker.receivedCount, totalChunks - 1);
    assert.deepEqual(tracker.getMissingRanges(), [[lastLane0, lastLane0]]);

    // Closing the final gap completes the entire BitSet
    assert.equal(tracker.markReceived(lastLane0), true);
    assert.equal(tracker.nextContiguousChunk, totalChunks);
    assert.equal(tracker.receivedCount, totalChunks);
    assert.equal(tracker.isComplete, true);
    assert.deepEqual(tracker.getMissingRanges(), []);
  });
});
