import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  isFirefoxBrowser,
  migrateStaleChunkSizePreference,
} from '../src/lib/device-profile.js';
import {
  markDownloadTriggered,
  releaseFileInputLock,
  resetPickerAndDownloadLocks,
  tryAcquireFileInputLock,
} from '../src/lib/picker-guard.js';
import { pickFsaHandlesForOffer } from '../src/lib/storage/fsa-adapter.js';
import {
  SW_STREAM_CREDIT_STEP_BYTES,
  SW_STREAM_WINDOW_BYTES,
  SwStreamWriter,
  openSwDownloadStream,
  resetTriggeredStreamIds,
} from '../src/lib/storage/sw-stream-adapter.js';
import { parseControlMessage } from '../src/lib/transfer-protocol.js';
import { BatchTransferLedger, LaneScheduler } from '../src/lib/transfer-pipeline.js';
import { WebRTCSession } from '../src/lib/webrtc-session.js';
import type { SessionSnapshot, TransferItem } from '../src/types/transfer.js';

const CLIENT_ROOT = path.resolve(import.meta.dirname, '..');

function makeFakeWindow(overrides: Record<string, unknown> = {}) {
  return {
    isSecureContext: true,
    location: {
      protocol: 'https:',
      hostname: 'localhost',
      host: 'localhost:5173',
      origin: 'https://localhost:5173',
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    ...overrides,
  };
}

describe('E2E stability hardening: sw-stream credits, mutex guards, lane failure & chunk migration', () => {
  it('streams a full 3.0 GB transfer across 6 jittery lanes under stream-credit with peak buffer <= 12 MB and zero overflows', () => {
    const TOTAL_BYTES = 3 * 1024 * 1024 * 1024;
    const CHUNK_BYTES = 256 * 1024; // 12,288 chunks = exact 3.0 GiB (fast deterministic simulation)
    const TOTAL_CHUNKS = TOTAL_BYTES / CHUNK_BYTES;
    const LANES = 6;

    const payloadTemplate = new Uint8Array(CHUNK_BYTES);
    payloadTemplate.fill(0x5a);

    let maxByteOffset = SW_STREAM_WINDOW_BYTES;
    let flushedBytes = 0;
    let ended = false;
    let aborted = false;
    let creditAdvances = 0;
    let gapSyncRequests = 0;

    const writer = new SwStreamWriter(
      {
        sendChunk(bytes) {
          flushedBytes += bytes.byteLength;
        },
        sendEnd() {
          ended = true;
        },
        sendAbort() {
          aborted = true;
        },
      },
      {
        totalSize: TOTAL_BYTES,
        initialCredits: 1_000_000,
        creditStepBytes: SW_STREAM_CREDIT_STEP_BYTES,
        onAdvance(nextContiguousOffset) {
          creditAdvances += 1;
          maxByteOffset = Math.max(maxByteOffset, nextContiguousOffset + SW_STREAM_WINDOW_BYTES);
        },
        onMissingGap() {
          gapSyncRequests += 1;
        },
      },
    );
    writer.markReady();

    // Deterministic PRNG for reproducible jitter across 6 parallel lanes.
    let seed = 0x1337c0de;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed;
    };

    // Simulate 6 lanes delivering chunks out-of-order while honoring `maxByteOffset`.
    const laneBuffers: number[][] = Array.from({ length: LANES }, () => []);
    let nextChunkToSend = 0;

    while (flushedBytes < TOTAL_BYTES) {
      // Sender strictly honors `stream-credit`: never sends chunks past `maxByteOffset`.
      while (nextChunkToSend < TOTAL_CHUNKS) {
        const startOffset = nextChunkToSend * CHUNK_BYTES;
        const endOffset = startOffset + CHUNK_BYTES;
        if (endOffset > maxByteOffset) break;
        const laneIdx = nextRand() % LANES;
        laneBuffers[laneIdx]!.push(startOffset);
        nextChunkToSend += 1;
      }

      // Deliver a random jittered batch from any non-empty lane (guaranteed scan).
      let delivered = false;
      const startLane = nextRand() % LANES;
      for (let attempt = 0; attempt < LANES; attempt++) {
        const laneIdx = (startLane + attempt) % LANES;
        const buf = laneBuffers[laneIdx]!;
        if (buf.length === 0) continue;
        // Simulate jitter by occasionally picking an out-of-order chunk inside the lane.
        const pickIdx = buf.length > 1 && (nextRand() & 3) === 0 ? Math.min(buf.length - 1, 1 + (nextRand() % 4)) : 0;
        const offset = buf.splice(pickIdx, 1)[0]!;
        writer.push(offset, payloadTemplate);
        delivered = true;
        break;
      }

      assert.equal(delivered, true, `deadlock at flushedBytes=${flushedBytes} maxByteOffset=${maxByteOffset}`);
      assert.ok(
        writer.pendingBytes <= SW_STREAM_WINDOW_BYTES,
        `pendingBytes (${writer.pendingBytes}) exceeded 12 MB window`,
      );
    }

    writer.finish();
    assert.equal(aborted, false);
    assert.equal(ended, true);
    assert.equal(flushedBytes, TOTAL_BYTES);
    assert.equal(writer.bytesFlushed, TOTAL_BYTES);
    assert.equal(writer.droppedOutOfWindowChunks, 0);
    assert.equal(gapSyncRequests, 0);
    assert.ok(creditAdvances >= 500, `expected frequent coalesced 2 MB credit advances, got ${creditAdvances}`);
    assert.ok(writer.peakPendingBytes <= SW_STREAM_WINDOW_BYTES);
  });

  it('never throws fatal overflow error when out-of-window jitter chunks arrive and triggers gap sync', () => {
    let gapFrom: number | null = null;
    let aborted = false;
    const chunk = new Uint8Array(1024 * 1024);

    const writer = new SwStreamWriter(
      {
        sendChunk() {},
        sendEnd() {},
        sendAbort() {
          aborted = true;
        },
      },
      {
        totalSize: 100 * 1024 * 1024,
        maxBufferedBytes: 2 * 1024 * 1024,
        initialCredits: 100,
        onMissingGap(offset) {
          gapFrom = offset;
        },
      },
    );
    writer.markReady();

    // Omit offset 0 and push 4 MB ahead of the gap -> must NOT throw or abort.
    assert.equal(writer.push(1 * 1024 * 1024, chunk), true);
    assert.equal(writer.push(2 * 1024 * 1024, chunk), true);
    assert.equal(writer.push(3 * 1024 * 1024, chunk), false);
    assert.equal(aborted, false);
    assert.equal(gapFrom, 0);
    assert.ok(writer.droppedOutOfWindowChunks >= 1);
    assert.ok(writer.pendingBytes <= 2 * 1024 * 1024);
  });

  it('verifies fluxdrop-sw.js answers sw-keepalive and deduplicates stream registrations', () => {
    const swPath = path.join(CLIENT_ROOT, 'public', 'fluxdrop-sw.js');
    const swSrc = fs.readFileSync(swPath, 'utf8');
    assert.match(swSrc, /data\.type === 'sw-keepalive'/);
    assert.match(swSrc, /sw-keepalive-ack/);
    assert.match(swSrc, /if \(activeStreams\.has\(streamId\)\)/);
    assert.match(swSrc, /activeStreams\.delete\(streamId\)/);
  });

  it('enforces single-invocation mutex guards across file input, FSA pickers, acceptOffer, and sw-stream iframe triggers', async () => {
    resetPickerAndDownloadLocks();
    resetTriggeredStreamIds();

    // 1. Rapid 10x file input clicks -> strictly 1 allowed while open.
    let fileInputClicks = 0;
    for (let i = 0; i < 10; i++) {
      if (tryAcquireFileInputLock()) {
        fileInputClicks += 1;
      }
    }
    assert.equal(fileInputClicks, 1);
    releaseFileInputLock();
    assert.equal(tryAcquireFileInputLock(), true);
    releaseFileInputLock();

    // 2. Rapid 10x download dedup triggers -> strictly 1 allowed per ID.
    let downloadMarks = 0;
    for (let i = 0; i < 10; i++) {
      if (markDownloadTriggered('save:file-1')) {
        downloadMarks += 1;
      }
    }
    assert.equal(downloadMarks, 1);

    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevDocument = (globalThis as Record<string, unknown>).document;
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const prevBroadcast = (globalThis as Record<string, unknown>).BroadcastChannel;
    const prevMessageChannel = (globalThis as Record<string, unknown>).MessageChannel;

    try {
      let pickerCalls = 0;
      let releasePicker!: () => void;
      const pickerGate = new Promise<void>((resolve) => {
        releasePicker = resolve;
      });
      const fakeHandle = {
        name: 'movie.mkv',
        kind: 'file',
        createWritable: async () => ({
          write: async () => {},
          close: async () => {},
          abort: async () => {},
        }),
      } as unknown as FileSystemFileHandle;

      const fakeWindow = makeFakeWindow({
        showSaveFilePicker: async () => {
          pickerCalls += 1;
          await pickerGate;
          return fakeHandle;
        },
      });
      (globalThis as Record<string, unknown>).window = fakeWindow;
      (globalThis as Record<string, unknown>).BroadcastChannel = undefined;

      // 3. Rapid 10x concurrent pickFsaHandlesForOffer -> strictly 1 showSaveFilePicker call.
      const manifest = [
        {
          id: 'f1',
          name: 'movie.mkv',
          size: 3 * 1024 * 1024 * 1024,
          type: 'video/x-matroska',
          chunkSize: 65524,
          totalChunks: Math.ceil((3 * 1024 * 1024 * 1024) / 65524),
        },
      ];
      const fsaAttempts = Array.from({ length: 10 }, () => pickFsaHandlesForOffer(manifest));
      releasePicker();
      const fsaResults = await Promise.all(fsaAttempts);
      assert.equal(pickerCalls, 1);
      assert.equal(fsaResults.filter((r) => r.status === 'picked').length, 1);

      // 4. Rapid 10x concurrent acceptOffer -> strictly 1 showSaveFilePicker call.
      pickerCalls = 0;
      let releaseAcceptPicker!: () => void;
      const acceptGate = new Promise<void>((resolve) => {
        releaseAcceptPicker = resolve;
      });
      fakeWindow.showSaveFilePicker = async () => {
        pickerCalls += 1;
        await acceptGate;
        return fakeHandle;
      };
      const snapshots: SessionSnapshot[] = [];
      const session = new WebRTCSession((snap) => snapshots.push(snap));
      const internal = session as unknown as {
        state: SessionSnapshot;
        opfsSessionReg: { release: () => void } | null;
        ensureReceiverWorker: () => void;
        sendControl: () => void;
        swStreamFallbackActive: boolean;
        batch: {
          batchId: string;
          files: typeof manifest;
          ledger: BatchTransferLedger<TransferItem>;
          hashBatchQueue: { clear: () => void };
          receivedBatchQueue: { clear: () => void };
          turboLanes: number;
        } | null;
        openedSwFiles: Set<string>;
        failedSwFiles: Set<string>;
        handleReceiverWorkerEvent: (event: unknown) => void;
        ensureSwDownloadStream: (batch: unknown, fileIndex: number) => void;
      };
      internal.ensureReceiverWorker = () => {};
      internal.state = {
        ...internal.state,
        role: 'receiver',
        phase: 'connected',
        pendingOffer: {
          batchId: 'batch-mutex',
          files: manifest,
          totalSize: manifest[0]!.size,
          turboLanes: 4,
          verifyIntegrity: true,
        },
      };
      internal.sendControl = () => {};

      const acceptAttempts = Array.from({ length: 10 }, () => session.acceptOffer());
      releaseAcceptPicker();
      await Promise.all(acceptAttempts);
      assert.equal(pickerCalls, 1);
      (internal as unknown as { stopStallWatchdog?: () => void }).stopStallWatchdog?.();
      internal.opfsSessionReg?.release();

      // 5. Duplicate openSwDownloadStream with the same streamKey -> strictly 1 iframe created.
      let iframeCount = 0;
      class FakePort {
        peer!: FakePort;
        onmessage: ((ev: { data: unknown }) => void) | null = null;
        start() {}
        close() {}
        postMessage(data: unknown) {
          queueMicrotask(() => {
            this.peer?.onmessage?.({ data });
          });
        }
      }
      class FakeMessageChannel {
        port1 = new FakePort();
        port2 = new FakePort();
        constructor() {
          this.port1.peer = this.port2;
          this.port2.peer = this.port1;
        }
      }
      const fakeWorker = {
        postMessage(data: { streamId?: string }, ports?: FakePort[]) {
          const port = ports?.[0];
          if (port && data.streamId) {
            queueMicrotask(() => {
              port.postMessage({ type: 'ack', streamId: data.streamId });
            });
          }
        },
      };
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          userAgent: 'Mozilla/5.0 Firefox/135.0',
          serviceWorker: {
            controller: fakeWorker,
            register: async () => ({ active: fakeWorker }),
            ready: Promise.resolve({ active: fakeWorker }),
          },
        },
      });
      (globalThis as Record<string, unknown>).MessageChannel = FakeMessageChannel;
      (globalThis as Record<string, unknown>).document = {
        addEventListener() {},
        removeEventListener() {},
        createElement: (tag: string) => {
          if (tag === 'iframe') iframeCount += 1;
          return {
            style: {},
            setAttribute() {},
            remove() {},
            src: '',
          };
        },
        body: {
          appendChild() {},
        },
      };

      const s1 = await openSwDownloadStream({
        streamKey: 'batch-sw:0',
        filename: 'movie.mkv',
        size: 1024,
      });
      await assert.rejects(
        () =>
          openSwDownloadStream({
            streamKey: 'batch-sw:0',
            filename: 'movie.mkv',
            size: 1024,
          }),
        /already triggered/,
      );
      assert.equal(iframeCount, 1);
      s1.close();

      // 6. Failed sw-stream open never retries on subsequent chunks.
      const prevController = fakeWorker;
      let swRegisterCalls = 0;
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          userAgent: 'Mozilla/5.0 Firefox/135.0',
          serviceWorker: {
            controller: null,
            register: async () => {
              swRegisterCalls += 1;
              return null;
            },
            ready: Promise.resolve({ active: null }),
          },
        },
      });
      void prevController;

      const failSession = new WebRTCSession(() => {});
      const failInternal = failSession as unknown as typeof internal;
      failInternal.batch = {
        batchId: 'fail-batch',
        files: manifest,
        ledger: new BatchTransferLedger<TransferItem>(manifest.length),
        hashBatchQueue: { clear: () => {} },
        receivedBatchQueue: { clear: () => {} },
        turboLanes: 1,
      };
      failInternal.handleReceiverWorkerEvent({
        type: 'sw-stream-chunk',
        fileIndex: 0,
        fileId: 'f1',
        offsetBytes: 0,
        bytes: new Uint8Array(64).buffer,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const callsAfterFirstFail = swRegisterCalls;
      assert.equal(callsAfterFirstFail, 1);

      for (let i = 1; i <= 10; i++) {
        failInternal.handleReceiverWorkerEvent({
          type: 'sw-stream-chunk',
          fileIndex: 0,
          fileId: 'f1',
          offsetBytes: i * 64,
          bytes: new Uint8Array(64).buffer,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(swRegisterCalls, callsAfterFirstFail);
      (failInternal as unknown as { stopStallWatchdog?: () => void }).stopStallWatchdog?.();
      (failInternal as unknown as { stopSwKeepaliveTimer?: () => void }).stopSwKeepaliveTimer?.();
      failInternal.opfsSessionReg?.release();
    } finally {
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).document = prevDocument;
      (globalThis as Record<string, unknown>).BroadcastChannel = prevBroadcast;
      (globalThis as Record<string, unknown>).MessageChannel = prevMessageChannel;
      if (prevNavigator) {
        Object.defineProperty(globalThis, 'navigator', prevNavigator);
      }
      resetPickerAndDownloadLocks();
      resetTriggeredStreamIds();
    }
  });

  it('requeues in-flight chunks and finishes cleanly when 2 of 4 auxiliary lanes fail mid-transfer', () => {
    const scheduler = new LaneScheduler();
    const totalChunks = 40;
    const delivered = new Set<number>();

    // Track 4 lanes: 0, 1, 2, 3.
    const healthy = new Set<number>([0, 1, 2, 3]);
    let nextChunk = 0;

    // Dispatch first 20 chunks across all 4 lanes.
    while (nextChunk < 20) {
      const laneId = nextChunk % 4;
      scheduler.recordDispatched(laneId, {
        fileIndex: 0,
        chunkIndex: nextChunk,
        payloadLength: 65_524,
      });
      nextChunk += 1;
    }

    // Lane 0 and Lane 1 deliver their chunks; Lanes 2 and 3 die mid-transfer.
    for (let c = 0; c < 20; c++) {
      if (c % 4 === 0 || c % 4 === 1) {
        delivered.add(c);
      }
    }

    const lostFrom2 = scheduler.requeueLane(2);
    const lostFrom3 = scheduler.requeueLane(3);
    healthy.delete(2);
    healthy.delete(3);

    assert.equal(lostFrom2.length, 5);
    assert.equal(lostFrom3.length, 5);

    const retransmits = scheduler.drainRetransmitQueue(lostFrom2.length + lostFrom3.length);
    assert.equal(retransmits.length, 10);

    // Resend lost chunks + remaining 20 chunks on healthy lanes 0 and 1.
    const healthyArr = Array.from(healthy);
    for (let i = 0; i < retransmits.length; i++) {
      const ref = retransmits[i]!;
      const laneId = healthyArr[i % healthyArr.length]!;
      scheduler.recordDispatched(laneId, {
        fileIndex: ref.fileIndex,
        chunkIndex: ref.chunkIndex,
        payloadLength: 65_524,
      });
      delivered.add(ref.chunkIndex);
    }
    while (nextChunk < totalChunks) {
      const laneId = healthyArr[nextChunk % healthyArr.length]!;
      scheduler.recordDispatched(laneId, {
        fileIndex: 0,
        chunkIndex: nextChunk,
        payloadLength: 65_524,
      });
      delivered.add(nextChunk);
      nextChunk += 1;
    }

    assert.equal(delivered.size, totalChunks);
    scheduler.acknowledgeFile(0);
    assert.equal(scheduler.getPendingRetransmitCount(), 0);
  });

  it('migrates stale 262144 localStorage preferences, detects Firefox, and validates stream-credit / accept protocol fields', () => {
    const store = new Map<string, string>([
      ['fluxdrop-chunk-pref', '262144'],
      ['directdrop-chunk-size', '262144'],
      ['fluxdrop-chunk-size', '65536'],
    ]);
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };

    const migrated = migrateStaleChunkSizePreference(fakeStorage);
    assert.equal(migrated, true);
    assert.equal(store.get('fluxdrop-chunk-pref'), 'auto');
    assert.equal(store.get('directdrop-chunk-size'), 'auto');
    assert.equal(store.get('fluxdrop-chunk-size'), '65536');

    assert.equal(isFirefoxBrowser('Mozilla/5.0 (Windows NT 10.0; rv:135.0) Gecko/20100101 Firefox/135.0'), true);
    assert.equal(isFirefoxBrowser('Mozilla/5.0 AppleWebKit/537.36 Chrome/133.0.0.0 Safari/537.36'), false);

    const parsedAccept = parseControlMessage(
      JSON.stringify({
        type: 'accept',
        batchId: 'b1',
        negotiatedChunkSize: 65524,
        sequentialStream: true,
        maxLanes: 2,
      }),
    );
    assert.deepEqual(parsedAccept, {
      type: 'accept',
      batchId: 'b1',
      negotiatedChunkSize: 65524,
      sequentialStream: true,
      maxLanes: 2,
    });

    assert.equal(
      parseControlMessage(JSON.stringify({ type: 'accept', batchId: 'b1', maxLanes: 9 })),
      null,
    );

    const parsedCredit = parseControlMessage(
      JSON.stringify({
        type: 'stream-credit',
        batchId: 'b1',
        fileIndex: 0,
        maxByteOffset: 12 * 1024 * 1024,
      }),
    );
    assert.deepEqual(parsedCredit, {
      type: 'stream-credit',
      batchId: 'b1',
      fileIndex: 0,
      maxByteOffset: 12 * 1024 * 1024,
    });

    assert.equal(
      parseControlMessage(
        JSON.stringify({
          type: 'stream-credit',
          batchId: 'b1',
          fileIndex: 0,
          maxByteOffset: -1,
        }),
      ),
      null,
    );
  });
});
