import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  migrateStaleChunkSizePreference,
  type PickerStorageLike,
} from '../src/lib/device-profile.js';
import { buildRtcConfiguration } from '../src/lib/ice.js';
import {
  SCTP_DEADLOCK_BUFFERED_MIN_BYTES,
  SCTP_DEADLOCK_HOLD_MS,
  SctpDeadlockBreaker,
  SlowLaneRecycler,
  SpeedTracker,
  computePerFileDrainedBytes,
} from '../src/lib/telemetry.js';
import { WebRTCSession } from '../src/lib/webrtc-session.js';
import { LaneScheduler, StripedWriteCoalescer } from '../src/lib/transfer-pipeline.js';
import { parseControlMessage } from '../src/lib/transfer-protocol.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function createMemoryStorage(initial: Record<string, string>): PickerStorageLike {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, val) => {
      map.set(key, val);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

describe('Anywhere (WAN) deadlock, aux ICE, and honest speed fixes', () => {
  it('migrates both legacy 256 KB and 128 KB persisted chunk preferences back to auto', () => {
    const store = createMemoryStorage({
      'fluxdrop-chunk-pref': '262144',
      'fluxdrop-chunk-size': '131072',
    });
    assert.equal(migrateStaleChunkSizePreference(store), true);
    assert.equal(store.getItem('fluxdrop-chunk-pref'), 'auto');
    assert.equal(store.getItem('fluxdrop-chunk-size'), 'auto');
  });

  it('SctpDeadlockBreaker catches buffered lanes with 0 bytes drained for 4s (aux & all-stalled)', () => {
    const breaker = new SctpDeadlockBreaker();

    // Baseline at t = 0
    assert.deepEqual(
      breaker.evaluate(0, [
        { laneId: 0, bufferedAmount: 2 * 1024 * 1024, drainedBytes: 56 * 1024 * 1024, speedBytesPerSec: 0, isOpen: true },
        { laneId: 1, bufferedAmount: 2 * 1024 * 1024, drainedBytes: 56 * 1024 * 1024, speedBytesPerSec: 0, isOpen: true },
      ]),
      { deadlockedAuxLanes: [], primaryDeadlocked: false, allStalled: false },
    );

    // Not yet 4s
    assert.deepEqual(
      breaker.evaluate(SCTP_DEADLOCK_HOLD_MS - 100, [
        { laneId: 0, bufferedAmount: 2 * 1024 * 1024, drainedBytes: 56 * 1024 * 1024, speedBytesPerSec: 0, isOpen: true },
        { laneId: 1, bufferedAmount: 2 * 1024 * 1024, drainedBytes: 56 * 1024 * 1024, speedBytesPerSec: 0, isOpen: true },
      ]),
      { deadlockedAuxLanes: [], primaryDeadlocked: false, allStalled: false },
    );

    // At 8s: flags deadlocked aux lane 1, primary lane 0, AND allStalled!
    assert.deepEqual(
      breaker.evaluate(SCTP_DEADLOCK_HOLD_MS, [
        { laneId: 0, bufferedAmount: 2 * 1024 * 1024, drainedBytes: 56 * 1024 * 1024, speedBytesPerSec: 0, isOpen: true },
        { laneId: 1, bufferedAmount: 2 * 1024 * 1024, drainedBytes: 56 * 1024 * 1024, speedBytesPerSec: 0, isOpen: true },
      ]),
      { deadlockedAuxLanes: [1], primaryDeadlocked: true, allStalled: true },
    );

    // Healthy draining lane never trips deadlock breaker.
    breaker.reset();
    assert.deepEqual(
      breaker.evaluate(0, [
        { laneId: 0, bufferedAmount: SCTP_DEADLOCK_BUFFERED_MIN_BYTES, drainedBytes: 1_000_000, speedBytesPerSec: 5_000_000, isOpen: true },
      ]),
      { deadlockedAuxLanes: [], primaryDeadlocked: false, allStalled: false },
    );
    assert.deepEqual(
      breaker.evaluate(SCTP_DEADLOCK_HOLD_MS + 1000, [
        { laneId: 0, bufferedAmount: SCTP_DEADLOCK_BUFFERED_MIN_BYTES, drainedBytes: 25_000_000, speedBytesPerSec: 5_000_000, isOpen: true },
      ]),
      { deadlockedAuxLanes: [], primaryDeadlocked: false, allStalled: false },
    );
  });

  it('computePerFileDrainedBytes prevents fake 168 MB / 324 MB/s spikes when wire drain stalls at 112 MB', () => {
    // File 0 (10 MB) fully enqueued, File 1 (3 GB) enqueued up to 158 MB -> totalEnqueued 168 MB.
    // Wire drained stalled at 112 MB (56 MB stuck inside deadlocked DataChannel buffers).
    const MB = 1024 * 1024;
    const perFile = computePerFileDrainedBytes([10 * MB, 158 * MB], 112 * MB);
    assert.deepEqual(perFile, [10 * MB, 102 * MB]);
    assert.equal(perFile[0]! + perFile[1]!, 112 * MB);

    // SpeedTracker fed real drained bytes cleanly decays to 0 B/s when frozen for >= 2s.
    const tracker = new SpeedTracker({ windowMs: 2000, stallThresholdMs: 2000 });
    tracker.record(0, 0);
    tracker.record(102 * MB, 1000);
    tracker.record(102 * MB, 2000);
    tracker.record(102 * MB, 3100);
    assert.equal(tracker.getSnapshot(3100).bytesPerSec, 0);
    assert.equal(tracker.getSnapshot(3100).isStalled, true);
  });

  it('locks WebRTCSession WAN defaults (16 lanes, ordered: true, 64 KB auto, <= 64 KB cap, up to 16 lanes) without regressing LAN mode', () => {
    const session = new WebRTCSession(() => {});
    const init = session.getSnapshot();
    assert.equal(init.mode, 'wan');
    assert.equal(init.turboLanes, 16);
    assert.equal(init.orderedChannels, true);
    assert.equal(init.preferredChunkSize, 65_536);
    assert.equal(init.autoSpeedBoost, true);
    assert.equal(init.preferredWanEngine, 'webrtc');
    assert.equal(init.cloudPipeAvailable, false); // Hidden until /health confirms cloudPipe: true

    // Rejects manual 256 KB & caps WebRTC WAN at 16 lanes.
    session.setPreferredChunkSize(262_144);
    assert.equal(session.getSnapshot().preferredChunkSize, 65_536);
    session.setTurboLanes(8);
    assert.equal(session.getSnapshot().turboLanes, 8);
    session.setTurboLanes(17);
    assert.equal(session.getSnapshot().turboLanes, 16);

    // Switching to Same Wi-Fi (LAN) preserves original LAN profile & defaults cleanly.
    const fresh = new WebRTCSession(() => {});
    fresh.setMode('lan');
    const lan = fresh.getSnapshot();
    assert.equal(lan.mode, 'lan');
    assert.equal(lan.turboLanes, 6);
    assert.equal(lan.orderedChannels, true);
    assert.equal(lan.preferredChunkSize, 65_536);
    assert.equal(lan.autoSpeedBoost, false);
    fresh.setTurboLanes(8);
    assert.equal(fresh.getSnapshot().turboLanes, 8);
    fresh.setPreferredChunkSize(262_144);
    assert.equal(fresh.getSnapshot().preferredChunkSize, 262_144);
  });

  it('staggers aux lanes cleanly with iceCandidatePoolSize=2 and matching ordered flag', async () => {
    const auxCfg = buildRtcConfiguration('wan', {}, null, true);
    assert.equal(auxCfg.iceCandidatePoolSize, 2);

    // Verify source invariants: aux lanes inherit orderedChannels, queue remote ICE, stagger in WAN.
    const testDir = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(resolve(testDir, '../src/lib/webrtc-session.ts'), 'utf8');
    assert.match(
      src,
      /this\.batch\?\.sequentialStream === true \|\|\s*\(this\.batch\?\.orderedChannels \?\?\s*this\.state\.pendingOffer\?\.orderedChannels \?\?\s*this\.state\.orderedChannels\)/,
      'auxiliary DataChannels must honor orderedChannels and receiver pendingOffer instead of hardcoding',
    );
    assert.match(
      src,
      /buildRtcConfiguration\(\s*this\.state\.mode,\s*undefined,\s*this\.serverIceServers,\s*laneId > 0/,
      'auxiliary PeerConnections must pass isAuxiliary=true (iceCandidatePoolSize: 2)',
    );
    assert.match(
      src,
      /WAN_AUX_LANE_STAGGER_MS = 40;/,
      'WAN auxiliary lanes must stagger by 40 ms',
    );
    assert.match(
      src,
      /linkMbps < WAN_AUTO_BOOST_MIN_MBPS && totalBuffered >= 512 \* 1024/,
      'Auto Speed Boost must trigger even at 0 B/s when buffered',
    );

    // Simulate staggered 4-lane aux ICE arrival before and after setRemoteDescription.
    const appliedByLane = new Map<number, string[]>();
    const pendingByLane = new Map<number, string[]>();
    const remoteSet = new Set<number>();

    const onIce = (laneId: number, cand: string) => {
      if (remoteSet.has(laneId)) {
        const list = appliedByLane.get(laneId) ?? [];
        list.push(cand);
        appliedByLane.set(laneId, list);
      } else {
        const list = pendingByLane.get(laneId) ?? [];
        list.push(cand);
        pendingByLane.set(laneId, list);
      }
    };
    const onSdp = (laneId: number) => {
      remoteSet.add(laneId);
      const queued = pendingByLane.get(laneId) ?? [];
      pendingByLane.set(laneId, []);
      const list = appliedByLane.get(laneId) ?? [];
      list.push(...queued);
      appliedByLane.set(laneId, list);
    };

    for (let laneId = 1; laneId <= 3; laneId++) {
      onIce(laneId, `cand-${laneId}-early`);
      onSdp(laneId);
      onIce(laneId, `cand-${laneId}-late`);
      assert.deepEqual(appliedByLane.get(laneId), [
        `cand-${laneId}-early`,
        `cand-${laneId}-late`,
      ]);
    }
  });

  it('prevents lane 0 destruction race, buffers early signals, adds WAN connect timeout, and uses O(1) dispatch queue', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(resolve(testDir, '../src/lib/webrtc-session.ts'), 'utf8');
    const sendPanelSrc = readFileSync(resolve(testDir, '../src/components/SendPanel.tsx'), 'utf8');

    // Regression 1: Never close/replace an existing lane 0 after await fetchServerIceConfig() resolves.
    assert.match(
      src,
      /if \(!this\.lanes\.has\(0\)\) \{\s*this\.createLanePeer\(0, epoch, this\.state\.role === 'sender'\);\s*\}/,
      'startWebRtcConnection must preserve an already-created receiver lane 0',
    );
    assert.match(
      src,
      /this\.replayEarlySignals\(epoch\);/,
      'startWebRtcConnection must replay early buffered signals',
    );

    // Regression 2: Early signals during async auth verification are buffered (not dropped).
    assert.match(
      src,
      /if \(this\.earlySignals\.length < MAX_EARLY_SIGNALS\)/,
      'early signals arriving before local auth finishes must be buffered',
    );

    // Regression 3: WAN mode must time out cleanly even when Cloud Pipe is unavailable.
    assert.match(
      src,
      /const WAN_DIRECT_CONNECT_TIMEOUT_MS = 20_000;/,
      'WAN direct connect timeout must be defined',
    );

    // Regression 4: Hot dispatch loop uses O(1) cursor (no Array.shift() on every chunk).
    assert.match(src, /this\.popPendingDispatchHead\(\);/);
    assert.doesNotMatch(src, /this\.pendingDispatchQueue\.shift\(\)/);

    // Regression 5: SendPanel shows clear connecting status in post-pairing phases before Send button unlocks.
    assert.match(
      sendPanelSrc,
      /transferState === 'connecting'|phase === 'connecting-webrtc'/,
      'SendPanel must display connecting button state while establishing direct link',
    );

    // Behavioral check: simulate receiver receiving sender SDP offer while /api/ice-config is still in flight.
    const session = new WebRTCSession(() => {}) as unknown as {
      sessionEpoch: number;
      state: { role: string; mode: string; authMode: string; phase: string; roomId: string | null };
      auth: { remoteMacVerified: boolean; remoteConfirmedUs: boolean };
      earlySignals: Array<{ lane: number; signal: unknown }>;
      lanes: Map<number, { pc: { localDescription: unknown }; laneId: number }>;
      serverIceServers: RTCIceServer[] | null;
      handleSignalingMessage: (msg: unknown, epoch: number) => Promise<void>;
      startWebRtcConnection: (epoch: number) => Promise<void>;
      replayEarlySignals: (epoch: number) => void;
    };
    session.state.role = 'receiver';
    session.state.mode = 'wan';
    session.state.roomId = 'TEST99';
    session.serverIceServers = [{ urls: ['stun:stun.cloudflare.com:3478'] }];

    // Signal arriving while local auth verification is still pending must be queued, not dropped.
    void session.handleSignalingMessage(
      {
        type: 'signal',
        roomId: 'TEST99',
        from: 'sender',
        signal: { kind: 'sdp', description: { type: 'offer', sdp: 'v=0' } },
      },
      session.sessionEpoch,
    );
    assert.equal(session.earlySignals.length, 1);

    // Existing lane 0 sentinel must survive startWebRtcConnection untouched even without window global mocked by browser.
    const existingLane0 = { laneId: 0, pc: { localDescription: { type: 'answer' } } };
    session.lanes.set(0, existingLane0);
    session.auth.remoteMacVerified = true;
    session.auth.remoteConfirmedUs = true;
    session.earlySignals.length = 0; // avoid invoking real RTCPeerConnection in node:test
    const scheduledTimeouts: Array<{ fn: () => void; ms: number }> = [];
    const prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      setTimeout: (fn: () => void, ms: number) => {
        scheduledTimeouts.push({ fn, ms });
        return scheduledTimeouts.length;
      },
      clearTimeout: () => {},
    };
    return session
      .startWebRtcConnection(session.sessionEpoch)
      .then(() => {
        assert.equal(session.lanes.get(0), existingLane0);
        assert.equal(scheduledTimeouts.length, 1);
        assert.equal(scheduledTimeouts[0]!.ms, 5_000);
      })
      .finally(() => {
        if (prevWindow === undefined) {
          delete (globalThis as Record<string, unknown>).window;
        } else {
          (globalThis as Record<string, unknown>).window = prevWindow;
        }
      });
  });

  it('never resends a chunk that is still on its way over a slow lane', () => {
    const scheduler = new LaneScheduler();
    const chunk = 65536;
    // 6 MB handed to one lane at once; the link moves 64 KB every 250 ms.
    for (let c = 0; c < 96; c += 1) {
      const ref = { fileIndex: 0, chunkIndex: c, payloadLength: chunk, laneEndBytes: (c + 1) * chunk };
      scheduler.recordDispatched(1, ref, 0);
    }
    for (let t = 0; t <= 12_000; t += 250) scheduler.noteDrained(1, (t / 250) * chunk, t);

    assert.equal(scheduler.isAwaitingDelivery(0, 90, 12_000, 4000), true, 'still in the send buffer');
    assert.equal(scheduler.isAwaitingDelivery(0, 40, 12_000, 4000), true, 'left it 2 seconds ago');
    assert.equal(scheduler.isAwaitingDelivery(0, 5, 12_000, 4000), false, 'left it long ago, so it is lost');

    // A lane that stops moving altogether gives its chunks up, and so does a closed one.
    scheduler.noteDrained(1, 48 * chunk, 19_000);
    assert.equal(scheduler.isAwaitingDelivery(0, 90, 19_000, 4000), true);
    assert.equal(scheduler.isAwaitingDelivery(0, 90, 20_500, 4000), false);
    scheduler.dropLane(1);
    assert.equal(scheduler.isAwaitingDelivery(0, 40, 12_000, 4000), false);
  });

  it('leaves lanes alone when the whole link is slow', () => {
    const recycler = new SlowLaneRecycler();
    const breaker = new SctpDeadlockBreaker();
    for (let t = 0; t <= 60_000; t += 500) {
      const lanes = [0, 1, 2, 3].map((laneId) => ({
        laneId,
        bufferedAmount: 2 * 1024 * 1024,
        drainedBytes: 60 * t,
        speedBytesPerSec: 60_000,
        isOpen: true,
      }));
      assert.deepEqual(recycler.evaluate(t, lanes), []);
      assert.deepEqual(breaker.evaluate(t, lanes), {
        deadlockedAuxLanes: [],
        primaryDeadlocked: false,
        allStalled: false,
      });
    }
  });

  it('prunes acked in-flight chunks, drops dead lanes cleanly, coalesces 4-lane interleaved writes, and validates rx-stats ackedFiles', () => {
    const scheduler = new LaneScheduler();
    for (let c = 0; c < 100; c += 1) {
      scheduler.recordDispatched(c % 4, { fileIndex: 0, chunkIndex: c, payloadLength: 65536 }, 1000);
    }
    assert.equal(scheduler.isAwaitingDelivery(0, 50, 2000, 3000), true);
    assert.equal(scheduler.isAwaitingDelivery(0, 50, 5000, 3000), false);
    assert.equal(scheduler.pruneAckedUpTo(0, 80), 80);
    assert.equal(scheduler.isAwaitingDelivery(0, 10, 1500, 3000), false);
    assert.equal(scheduler.isAwaitingDelivery(0, 85, 1500, 3000), true);
    // Dropping lane 1 removes only the 5 remaining unacked chunks on lane 1 (81,85,89,93,97).
    assert.equal(scheduler.dropLane(1), 5);
    assert.equal(scheduler.isAwaitingDelivery(0, 85, 1500, 3000), false);
    assert.equal(scheduler.isAwaitingDelivery(0, 84, 1500, 3000), true);

    // StripedWriteCoalescer turns 64 interleaved 64 KB chunks across 4 lanes into <= 12 disk writes with exact bytes.
    const chunkSize = 64 * 1024;
    const totalChunks = 64; // 4 MB
    const source = new Uint8Array(totalChunks * chunkSize);
    for (let i = 0; i < source.length; i += 1) source[i] = (i * 31 + (i >>> 10)) & 0xff;
    const expected = createHash('sha256').update(source).digest('hex');

    const coalescer = new StripedWriteCoalescer(512 * 1024, 8);
    const disk = new Uint8Array(source.length);
    let writeCount = 0;
    const apply = (blocks: Array<{ offset: number; data: Uint8Array }>) => {
      for (const blk of blocks) {
        disk.set(blk.data, blk.offset);
        writeCount += 1;
      }
    };
    // Simulate 4 parallel lanes delivering contiguous runs of 16 chunks interleaved round-robin.
    for (let step = 0; step < 16; step += 1) {
      for (let lane = 0; lane < 4; lane += 1) {
        const chunkIdx = lane * 16 + step;
        const start = chunkIdx * chunkSize;
        apply(coalescer.push(start, source.subarray(start, start + chunkSize)));
      }
    }
    apply(coalescer.flush());
    assert.ok(writeCount <= 12, `expected <= 12 coalesced writes for 4 interleaved lanes, got ${writeCount}`);
    assert.equal(createHash('sha256').update(disk).digest('hex'), expected);

    // rx-stats ackedFiles validation.
    const valid = parseControlMessage(
      JSON.stringify({
        type: 'rx-stats',
        batchId: 'b1',
        bytesPerSec: 12000000,
        mbps: 96,
        ackedFiles: [{ fileIndex: 0, nextChunk: 512 }],
      }),
    );
    assert.deepEqual(valid, {
      type: 'rx-stats',
      batchId: 'b1',
      bytesPerSec: 12000000,
      mbps: 96,
      ackedFiles: [{ fileIndex: 0, nextChunk: 512 }],
    });
    assert.equal(
      parseControlMessage(
        JSON.stringify({
          type: 'rx-stats',
          batchId: 'b1',
          bytesPerSec: 1,
          mbps: 1,
          ackedFiles: [{ fileIndex: -1, nextChunk: 10 }],
        }),
      ),
      null,
    );
  });
});
