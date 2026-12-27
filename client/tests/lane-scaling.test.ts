import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LaneScaler, startingWebRtcLanes } from '../src/lib/lane-scaling.js';
import { DESKTOP_LANE_WINDOW } from '../src/lib/lane-window.js';
import { LaneScheduler } from '../src/lib/transfer-pipeline.js';

const MB = 1024 * 1024;

describe('startingWebRtcLanes', () => {
  it('uses four lanes nearby and the full set over the internet or when unsure', () => {
    assert.equal(startingWebRtcLanes(1, 16), 4);
    assert.equal(startingWebRtcLanes(40, 16), 16);
    assert.equal(startingWebRtcLanes(null, 16), 16);
    assert.equal(startingWebRtcLanes(1, 2), 2);
  });
});

describe('LaneScaler', () => {
  const sample = (nowMs: number, targetLanes: number, mbPerSec: number) => ({
    nowMs,
    openLanes: targetLanes,
    targetLanes,
    bytesPerSec: mbPerSec * MB,
    remainingBytes: 2000 * MB,
    linkLimited: true,
  });

  it('adds lanes while they help and then stops for good', () => {
    const scaler = new LaneScaler(32);
    assert.equal(scaler.next(sample(0, 4, 5)), null);
    assert.equal(scaler.next(sample(2500, 4, 5)), 8);
    assert.equal(scaler.next(sample(3000, 8, 9)), null);
    assert.equal(scaler.next(sample(5500, 8, 10)), 16);
    assert.equal(scaler.next(sample(6000, 16, 10)), null);
    assert.equal(scaler.next(sample(8500, 16, 10.5)), null, 'five percent is not worth more lanes');
    assert.equal(scaler.next(sample(30_000, 16, 50)), null);
  });

  it('waits for lanes to open, for a busy link, and never grows for the last seconds', () => {
    const scaler = new LaneScaler(16);
    scaler.next(sample(0, 4, 5));
    assert.equal(scaler.next({ ...sample(2500, 4, 5), openLanes: 3 }), null);
    assert.equal(scaler.next(sample(2600, 4, 5)), null, 'the trial starts over');
    assert.equal(scaler.next({ ...sample(5200, 4, 5), linkLimited: false }), null);
    scaler.next(sample(5300, 4, 5));
    assert.equal(scaler.next({ ...sample(7900, 4, 5), remainingBytes: 10 * MB }), null);
    assert.equal(scaler.next(sample(8000, 4, 5)), 8);
  });
});

describe('first send window', () => {
  it('starts small enough that the first burst does not freeze the connection', () => {
    assert.ok(DESKTOP_LANE_WINDOW.startBytes <= MB / 2);
  });
});

describe('LaneScheduler at the end of a transfer', () => {
  it('treats a chunk stuck behind a slow lane as late, but one about to leave as on its way', () => {
    const scheduler = new LaneScheduler();
    const ref = (chunkIndex: number, laneEndBytes: number) => ({
      fileIndex: 0,
      chunkIndex,
      payloadLength: 100,
      laneEndBytes,
    });
    scheduler.recordDispatched(1, ref(1, 1100), 0);
    scheduler.recordDispatched(1, ref(2, 9000), 0);
    // 1000 bytes per second.
    for (let t = 0; t <= 1000; t += 200) scheduler.noteDrained(1, t, t);
    assert.equal(scheduler.isAwaitingDelivery(0, 1, 1000, 500, true), true);
    assert.equal(scheduler.isAwaitingDelivery(0, 2, 1000, 500, true), false);
    assert.equal(scheduler.isAwaitingDelivery(0, 2, 1000, 500), true, 'unchanged mid-transfer');
  });
});
