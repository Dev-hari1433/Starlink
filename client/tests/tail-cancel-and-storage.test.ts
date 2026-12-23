import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  BlockMerkleAccumulator,
  MERKLE_BLOCK_BYTES,
  computeHardwareBlockDigest,
  computeMerkleRootHex,
  countMerkleBlocks,
} from '../src/lib/merkle-hash.js';
import {
  decodeLanSlabFrame,
  encodeLanSlabFrame,
} from '../src/lib/lan-crypto.js';
import { getFluxDropTempDirWithReason } from '../src/lib/opfs-cleanup.js';
import { parseControlMessage } from '../src/lib/transfer-protocol.js';
import { BatchTransferLedger, ControlBatchQueue } from '../src/lib/transfer-pipeline.js';
import { formatRouteLabel } from '../src/lib/telemetry.js';
import { SAFE_MEMORY_LIMIT_BYTES } from '../src/lib/storage/detect.js';
import { WebRTCSession } from '../src/lib/webrtc-session.js';
import type { SessionSnapshot, TransferItem } from '../src/types/transfer.js';

const CLIENT_ROOT = path.resolve(import.meta.dirname, '..');

function makeHangingWorker() {
  let terminated = 0;
  const posted: unknown[] = [];
  const worker = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    onerror: null as ((event: ErrorEvent) => void) | null,
    postMessage(msg: unknown) {
      posted.push(msg);
      // Intentionally never responds to simulate a busy/swapping worker thread.
    },
    terminate() {
      terminated += 1;
    },
  };
  return {
    worker,
    posted,
    getTerminated: () => terminated,
  };
}

describe('99% stall, 3.2 GB verification, instant cancel, and >500 MB storage safety', () => {
  it('verifies a simulated 3.2 GB file (>2 GB offsets + partial <4 MB tail) in <200 ms with zero 32-bit overflow', async () => {
    const fileSize = 3_200_123_456; // ~2.98 GiB > 2 GiB signed int32 boundary
    const totalBlocks = countMerkleBlocks(fileSize, MERKLE_BLOCK_BYTES);
    const tailOffset = (totalBlocks - 1) * MERKLE_BLOCK_BYTES;
    const tailSize = fileSize - tailOffset;
    assert.ok(tailOffset > 0x8000_0000, 'tail offset must exceed signed 32-bit int max');
    assert.ok(tailSize > 0 && tailSize < MERKLE_BLOCK_BYTES, 'tail block must be non-aligned < 4 MB');

    // Verify LAN slab 16-byte header preserves uint53 byte offsets past 2 GB and 3.2 GB without overflow.
    const samplePayload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const encodedTail = encodeLanSlabFrame(0, tailOffset, samplePayload);
    const decodedTail = decodeLanSlabFrame(encodedTail);
    assert.equal(decodedTail.fileIndex, 0);
    assert.equal(decodedTail.offsetBytes, tailOffset);
    assert.deepEqual(Array.from(decodedTail.payload), Array.from(samplePayload));

    const acc = new BlockMerkleAccumulator(fileSize, 2, MERKLE_BLOCK_BYTES);
    const allDigests: Uint8Array[] = [];
    const syntheticBlockDigest = await computeHardwareBlockDigest(new Uint8Array([42]));
    for (let i = 0; i < totalBlocks - 1; i += 1) {
      allDigests.push(syntheticBlockDigest);
      acc.setBlockDigest(i, syntheticBlockDigest);
    }

    const tailBytes = new Uint8Array(tailSize);
    for (let i = 0; i < tailSize; i += 4096) {
      tailBytes[i] = i & 0xff;
    }
    allDigests.push(await computeHardwareBlockDigest(tailBytes));

    // Push final partial tail block in-flight and finalize root hash.
    const startMs = performance.now();
    acc.pushSlice(tailOffset, tailBytes);
    const rootHex = await acc.finalizeRootHex();
    const elapsedMs = performance.now() - startMs;

    const expectedRootHex = await computeMerkleRootHex(allDigests, fileSize);
    assert.equal(rootHex, expectedRootHex);
    assert.equal(acc.evictedCount, 0);
    assert.ok(elapsedMs < 200, `Expected < 200 ms finalization on 3.2 GB file, got ${elapsedMs.toFixed(1)} ms`);
  });

  it('triggers the 2-second Tail Watchdog at 99% (2.97 GB / 3.00 GB) and recovers missing LAN slabs', () => {
    const sentControl: Array<Record<string, unknown>> = [];
    const senderWorkerMsgs: Array<Record<string, unknown>> = [];

    const session = new WebRTCSession(() => {});
    const internal = session as unknown as {
      state: SessionSnapshot;
      batch: {
        batchId: string;
        files: Array<{
          id: string;
          name: string;
          size: number;
          type: string;
          totalChunks: number;
          chunkSize: number;
        }>;
        turboLanes: number;
        orderedChannels: boolean;
        verifyIntegrity: boolean;
        negotiatedChunkSize: number;
        startedAtMs: number;
        totalBytes: number;
        totalEnqueuedBytes: number;
        drainedBytes: number;
        ledger: BatchTransferLedger<TransferItem>;
        lastContiguousByFile: Map<number, number>;
        sentTrackers: Map<number, unknown>;
        sentFiles: Set<number>;
        ackedFiles: Set<number>;
        senderHashes: Map<number, string>;
        receiverCompletions: Map<number, unknown>;
        finalizedFiles: Set<number>;
        statusResolvers: Map<number, unknown[]>;
        allAckedResolver: null;
        fileOpenedSeen: Set<number>;
        receivedBytesFiles: Set<number>;
        deferredHashesFlushed: boolean;
        hashBatchQueue: ControlBatchQueue<never>;
        receivedBatchQueue: ControlBatchQueue<never>;
      };
      lanTcpLaneStates: Map<
        number,
        {
          state: 'connecting' | 'open' | 'closed';
          bufferedAmount: number;
          enqueuedBytes: number;
          bytesReceived: number;
          speedTracker: { reset: () => void; record: () => void; getSnapshot: () => { bytesPerSec: number; mbps: number; isStalled: boolean } };
          drainedBytes: number;
        }
      >;
      lastPayloadActivityMs: number;
      workerAllFilesSent: boolean;
      sendControl: (msg: Record<string, unknown>) => void;
      postSender: (cmd: Record<string, unknown>) => void;
      checkForStall: () => void;
      handleControlMessage: (msg: unknown) => void;
      isLanTcpActive: () => boolean;
      deviceProfile: { lanSlabBytes: number };
    };

    const totalBytes = 3_000_000_000;
    const receivedBytes = 2_970_000_000; // 99%
    const ledger = new BatchTransferLedger<TransferItem>(1);
    ledger.setBytes(0, receivedBytes);

    internal.state.role = 'sender';
    internal.state.phase = 'connected';
    internal.state.transferState = 'transferring';
    internal.state.batchActive = true;
    internal.state.paused = false;
    internal.state.transportEngine = 'lan-tcp';
    internal.isLanTcpActive = () => true;
    internal.workerAllFilesSent = true;
    internal.sendControl = (msg) => sentControl.push(msg);
    internal.postSender = (cmd) => senderWorkerMsgs.push(cmd);

    // 4 of 6 lanes open, 2 failed mid-transfer.
    const noopTracker = {
      reset: () => {},
      record: () => {},
      getSnapshot: () => ({ bytesPerSec: 0, mbps: 0, isStalled: false }),
    };
    for (let i = 0; i < 6; i += 1) {
      internal.lanTcpLaneStates.set(i, {
        state: i < 4 ? 'open' : 'closed',
        bufferedAmount: 0,
        enqueuedBytes: 0,
        bytesReceived: 0,
        speedTracker: noopTracker,
        drainedBytes: 0,
      });
    }

    internal.batch = {
      batchId: 'b-tail',
      files: [
        {
          id: 'f0',
          name: 'big-video.mp4',
          size: totalBytes,
          type: 'video/mp4',
          totalChunks: Math.ceil(totalBytes / 65_524),
          chunkSize: 65_524,
        },
      ],
      turboLanes: 6,
      orderedChannels: true,
      verifyIntegrity: true,
      negotiatedChunkSize: 65_524,
      startedAtMs: 0,
      totalBytes,
      totalEnqueuedBytes: totalBytes,
      drainedBytes: receivedBytes,
      ledger,
      lastContiguousByFile: new Map(),
      sentTrackers: new Map(),
      sentFiles: new Set([0]),
      ackedFiles: new Set(),
      senderHashes: new Map(),
      receiverCompletions: new Map(),
      finalizedFiles: new Set(),
      statusResolvers: new Map(),
      allAckedResolver: null,
      fileOpenedSeen: new Set([0]),
      receivedBytesFiles: new Set(),
      deferredHashesFlushed: false,
      hashBatchQueue: new ControlBatchQueue(20, 250, () => {}),
      receivedBatchQueue: new ControlBatchQueue(20, 250, () => {}),
    };

    // Only 1.5s idle: Tail Watchdog must NOT fire yet.
    internal.lastPayloadActivityMs = performance.now() - 1500;
    internal.checkForStall();
    assert.equal(sentControl.length, 0);

    // 2.1s idle at 99%: Tail Watchdog MUST fire (well before the old 5s timeout).
    internal.lastPayloadActivityMs = performance.now() - 2100;
    internal.checkForStall();
    assert.ok(
      sentControl.some((m) => m.type === 'sync-request' && m.batchId === 'b-tail' && m.fileIndex === 0),
      'expected sync-request after 2s idle at 99%',
    );

    // Receiver replies with LAN slab missing ranges; parseControlMessage must preserve isLanSlab & slabSize.
    const parsed = parseControlMessage(
      JSON.stringify({
        type: 'sync-status',
        batchId: 'b-tail',
        fileIndex: 0,
        nextChunkIndex: 5665,
        missingRanges: [[5665, 5722]],
        completed: false,
        isLanSlab: true,
        slabSize: 512 * 1024,
      }),
    );
    assert.ok(parsed && parsed.type === 'sync-status');
    assert.equal(parsed.isLanSlab, true);
    assert.equal(parsed.slabSize, 512 * 1024);

    internal.handleControlMessage(parsed);
    const requeueCmd = senderWorkerMsgs.find((m) => m.type === 'lan-requeue-ranges');
    assert.ok(requeueCmd, 'expected sender worker to receive lan-requeue-ranges');
    assert.deepEqual(requeueCmd.ranges, [[5665, 5722]]);
    assert.equal(requeueCmd.slabBytes, 512 * 1024);
  });

  it('cancels and disconnects instantly (<50 ms) by terminating hanging workers immediately', async () => {
    const origWindow = (globalThis as unknown as { window?: unknown }).window;
    const origBroadcastChannel = (globalThis as unknown as { BroadcastChannel?: unknown }).BroadcastChannel;
    const origRevoke = URL.revokeObjectURL;
    const revokedUrls: string[] = [];
    let latest: SessionSnapshot | null = null;

    (globalThis as unknown as { BroadcastChannel?: unknown }).BroadcastChannel = undefined;
    (globalThis as unknown as { window?: unknown }).window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
    };
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };

    try {
      for (const action of ['cancelTransfer', 'disconnect'] as const) {
        const sender = makeHangingWorker();
        const receiver = makeHangingWorker();
        let pcClosed = 0;
        const sentControl: unknown[] = [];

        const session = new WebRTCSession((snap) => {
          latest = snap;
        });
        const internal = session as unknown as {
          state: SessionSnapshot;
          opfsSessionReg: { release: () => void } | null;
          senderWorker: unknown;
          receiverWorker: unknown;
          activeBatchAbort: AbortController | null;
          batch: {
            batchId: string;
            hashBatchQueue: ControlBatchQueue<never>;
            receivedBatchQueue: ControlBatchQueue<never>;
            ledger: BatchTransferLedger<TransferItem>;
          } | null;
          lanes: Map<number, {
            laneId: number;
            pc: { close: () => void; onicecandidate: null; onconnectionstatechange: null; oniceconnectionstatechange: null; ondatachannel: null };
            controlChannel: null;
            dataChannel: null;
            connectTimer: null;
            disconnectTimer: null;
            cancelDrain: null;
          }>;
          sendControl: (msg: unknown) => void;
        };

        try {
          internal.senderWorker = sender.worker;
          internal.receiverWorker = receiver.worker;
          internal.activeBatchAbort = new AbortController();
          internal.batch = {
            batchId: 'b-hang',
            hashBatchQueue: new ControlBatchQueue(20, 250, () => {}),
            receivedBatchQueue: new ControlBatchQueue(20, 250, () => {}),
            ledger: new BatchTransferLedger(1),
          };
          internal.lanes.set(0, {
            laneId: 0,
            pc: {
              close: () => {
                pcClosed += 1;
              },
              onicecandidate: null,
              onconnectionstatechange: null,
              oniceconnectionstatechange: null,
              ondatachannel: null,
            },
            controlChannel: null,
            dataChannel: null,
            connectTimer: null,
            disconnectTimer: null,
            cancelDrain: null,
          });
          internal.sendControl = (msg) => sentControl.push(msg);
          internal.state.role = 'receiver';
          internal.state.phase = 'connected';
          internal.state.batchActive = true;
          internal.state.transfers = [
            {
              id: 't0',
              fileIndex: 0,
              name: 'huge.mkv',
              size: 3_000_000_000,
              type: 'video/x-matroska',
              totalChunks: 45000,
              bytesTransferred: 2_970_000_000,
              speedBytesPerSec: 0,
              speedMbps: 0,
              etaSec: null,
              status: 'transferring',
              downloadUrl: `blob:${action}-dl`,
              previewUrl: `blob:${action}-pv`,
            },
          ];

          const t0 = performance.now();
          session[action]();
          const elapsedMs = performance.now() - t0;

          assert.ok(elapsedMs < 50, `${action} took ${elapsedMs.toFixed(1)} ms (must be < 50 ms)`);
          assert.equal(sender.getTerminated(), 1, `${action} must immediately terminate senderWorker`);
          assert.equal(receiver.getTerminated(), 1, `${action} must immediately terminate receiverWorker`);
          // Closing can block on the network thread, so it must not delay the page's reset.
          assert.equal(pcClosed, 0, `${action} must reset the page before closing connections`);
          await new Promise((resolve) => setTimeout(resolve, 5));
          assert.equal(pcClosed, 1, `${action} must close RTCPeerConnection right after`);
          assert.ok(revokedUrls.includes(`blob:${action}-dl`), `${action} must revoke download URL immediately`);
          assert.ok(revokedUrls.includes(`blob:${action}-pv`), `${action} must revoke preview URL immediately`);
          assert.equal(latest!.phase, 'idle');
          assert.equal(latest!.batchActive, false);
          assert.equal(latest!.transfers.length, 0);
          assert.ok(sentControl.some((m) => (m as { type?: string }).type === 'cancel'));
        } finally {
          internal.opfsSessionReg?.release();
        }
      }
    } finally {
      (globalThis as unknown as { window?: unknown }).window = origWindow;
      (globalThis as unknown as { BroadcastChannel?: unknown }).BroadcastChannel = origBroadcastChannel;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('invokes showSaveFilePicker synchronously inside acceptOffer and blocks >500 MB silent memory fallback', async () => {
    const origWindow = (globalThis as unknown as { window?: unknown }).window;
    const origBroadcastChannel = (globalThis as unknown as { BroadcastChannel?: unknown }).BroadcastChannel;
    const origNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const callOrder: string[] = [];
    (globalThis as unknown as { BroadcastChannel?: unknown }).BroadcastChannel = undefined;

    try {
      // 1. Verify showSaveFilePicker is invoked synchronously BEFORE any async microtask/await hop.
      (globalThis as unknown as { window?: unknown }).window = {
        addEventListener: () => {},
        removeEventListener: () => {},
        showSaveFilePicker: () => {
          callOrder.push('showSaveFilePicker-called');
          return Promise.reject(Object.assign(new Error('User cancelled'), { name: 'AbortError' }));
        },
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
        setTimeout: globalThis.setTimeout.bind(globalThis),
        setInterval: globalThis.setInterval.bind(globalThis),
      };
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0' },
      });

      let latest: SessionSnapshot | null = null;
      const session = new WebRTCSession((snap) => {
        latest = snap;
      });
      const internal = session as unknown as {
        state: SessionSnapshot;
        opfsSessionReg: { release: () => void } | null;
      };
      try {
        internal.state.role = 'receiver';
        internal.state.pendingOffer = {
          batchId: 'b-fsa',
          files: [
            {
              id: 'f1',
              name: 'movie.mp4',
              size: 3_000_000_000,
              type: 'video/mp4',
              totalChunks: 45782,
              chunkSize: 65_524,
            },
          ],
          totalSize: 3_000_000_000,
          turboLanes: 4,
          verifyIntegrity: true,
        };

        const acceptPromise = session.acceptOffer();
        callOrder.push('after-sync-call');
        await acceptPromise;
        assert.deepEqual(
          callOrder,
          ['showSaveFilePicker-called', 'after-sync-call'],
          'showSaveFilePicker must run synchronously before any await inside acceptOffer',
        );
      } finally {
        internal.opfsSessionReg?.release();
      }

      // 2. Verify >500 MB offer is HARD-BLOCKED (not silently routed to Browser memory) when FSA & OPFS fail.
      (globalThis as unknown as { window?: unknown }).window = {
        addEventListener: () => {},
        removeEventListener: () => {},
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
        setTimeout: globalThis.setTimeout.bind(globalThis),
        setInterval: globalThis.setInterval.bind(globalThis),
      };
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          storage: {
            getDirectory: () =>
              Promise.reject(Object.assign(new Error('Insecure origin'), { name: 'SecurityError' })),
          },
        },
      });

      const reasonCheck = await getFluxDropTempDirWithReason(undefined, true);
      assert.equal(reasonCheck.dir, null);
      assert.ok(reasonCheck.reason?.includes('SecurityError'), 'must preserve exact OPFS failure reason');

      const session2 = new WebRTCSession((snap) => {
        latest = snap;
      });
      const internal2 = session2 as unknown as {
        state: SessionSnapshot;
        opfsSessionReg: { release: () => void } | null;
      };
      try {
        internal2.state.role = 'receiver';
        internal2.state.transferState = 'offering';
        internal2.state.pendingOffer = {
          batchId: 'b-block',
          files: [
            {
              id: 'f2',
              name: 'archive.iso',
              size: SAFE_MEMORY_LIMIT_BYTES + 1024,
              type: 'application/octet-stream',
              totalChunks: 8000,
              chunkSize: 65_524,
            },
          ],
          totalSize: SAFE_MEMORY_LIMIT_BYTES + 1024,
          turboLanes: 4,
          verifyIntegrity: true,
        };

        await session2.acceptOffer();
        assert.equal(latest!.batchActive, false);
        assert.equal(latest!.storageBackend, 'memory');
        assert.equal(latest!.error, null, 'must not duplicate storageBlockedReason into error');
        assert.ok(latest!.pendingOffer?.storageBlockedReason?.includes('insecure HTTP'));
        assert.ok(latest!.telemetry.storageFallbackReason?.includes('insecure HTTP'));
      } finally {
        internal2.opfsSessionReg?.release();
      }
    } finally {
      (globalThis as unknown as { window?: unknown }).window = origWindow;
      (globalThis as unknown as { BroadcastChannel?: unknown }).BroadcastChannel = origBroadcastChannel;
      if (origNavigator) {
        Object.defineProperty(globalThis, 'navigator', origNavigator);
      }
    }
  });

  it('keeps route pill unified and enforces worker invariants (repump guard, 32 MB JS hash ban, 500 MB guard)', () => {
    // Route label single source of truth
    assert.equal(formatRouteLabel('lan-direct', 'lan-tcp'), 'Direct LAN · TCP Turbo');
    assert.equal(formatRouteLabel('lan-direct', 'webrtc'), 'Direct LAN · WebRTC');

    const signalBridgeSrc = fs.readFileSync(path.join(CLIENT_ROOT, 'src/components/SignalBridge.tsx'), 'utf8');
    const telemetryBarSrc = fs.readFileSync(path.join(CLIENT_ROOT, 'src/components/TelemetryBar.tsx'), 'utf8');
    const completionCardSrc = fs.readFileSync(path.join(CLIENT_ROOT, 'src/components/CompletionCard.tsx'), 'utf8');
    const securityBadgeSrc = fs.readFileSync(path.join(CLIENT_ROOT, 'src/components/SecurityBadge.tsx'), 'utf8');

    assert.ok(signalBridgeSrc.includes('formatRouteLabel(routeKind, transportEngine)'));
    assert.ok(telemetryBarSrc.includes('transportEngine={telemetry.transportEngine}'));
    assert.ok(completionCardSrc.includes('transportEngine={effectiveEngine}'));
    assert.ok(securityBadgeSrc.includes('formatRouteLabel(security.routeKind, transportEngine)'));

    const senderWorkerSrc = fs.readFileSync(path.join(CLIENT_ROOT, 'src/workers/sender.worker.ts'), 'utf8');
    const receiverWorkerSrc = fs.readFileSync(path.join(CLIENT_ROOT, 'src/workers/receiver.worker.ts'), 'utf8');

    // The receive path is purely event driven (see flow-control.test.ts for the sender).
    assert.equal(/\b(setTimeout|setInterval)\s*\(/.test(receiverWorkerSrc), false);

    // Sender repump guard + LAN requeue + 32 MB pure-JS SHA-256 ban
    assert.ok(senderWorkerSrc.includes('lanRepumpPending = true'));
    assert.ok(senderWorkerSrc.includes("case 'lan-requeue-ranges'"));
    assert.ok(senderWorkerSrc.includes('PURE_JS_SHA256_MAX_BYTES = 32 * 1024 * 1024'));
    assert.ok(senderWorkerSrc.includes("hashScheme: 'transport-only'"));

    // Receiver 500 MB hard block + separate memorySlabs + zero copy in Blob assembly
    assert.ok(receiverWorkerSrc.includes('SAFE_MEMORY_LIMIT_BYTES'));
    assert.ok(receiverWorkerSrc.includes('memorySlabs'));
    assert.equal(receiverWorkerSrc.includes('copy.set(part)'), false);
    assert.ok(receiverWorkerSrc.includes('useLanSlabs'));
  });
});
