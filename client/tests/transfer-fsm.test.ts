import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  LEGAL_TRANSFER_TRANSITIONS,
  canTransitionTransferState,
  deriveTransferFlags,
  reduceTransferState,
  resolveTransferStateForPhase,
  sanitizeSnapshotWithFsm,
  type TransferState,
} from '../src/lib/transfer-fsm.js';
import { WebRTCSession } from '../src/lib/webrtc-session.js';
import type { SessionSnapshot, TransferItem } from '../src/types/transfer.js';
import { BatchTransferLedger, ControlBatchQueue } from '../src/lib/transfer-pipeline.js';

function baseSnapshot(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
  const session = new WebRTCSession(() => {});
  const internal = session as unknown as { opfsSessionReg: { release: () => void } | null };
  internal.opfsSessionReg?.release();
  return {
    ...session.getSnapshot(),
    ...overrides,
  };
}

describe('Single Authoritative Transfer State Machine (transfer-fsm.ts)', () => {
  it('enforces strict legal transitions and blocks illegal resurrections from terminal states', () => {
    // Full happy path: idle -> pairing -> connecting -> ready -> offering -> transferring -> verifying -> completed
    let state: TransferState = 'idle';
    state = reduceTransferState(state, { type: 'START_PAIRING' });
    assert.equal(state, 'pairing');
    state = reduceTransferState(state, { type: 'START_CONNECTING' });
    assert.equal(state, 'connecting');
    state = reduceTransferState(state, { type: 'PEER_READY' });
    assert.equal(state, 'ready');
    state = reduceTransferState(state, { type: 'OFFER_SENT_OR_RECEIVED' });
    assert.equal(state, 'offering');
    state = reduceTransferState(state, { type: 'TRANSFER_STARTED' });
    assert.equal(state, 'transferring');
    state = reduceTransferState(state, { type: 'PAUSE' });
    assert.equal(state, 'paused');
    state = reduceTransferState(state, { type: 'RESUME' });
    assert.equal(state, 'transferring');
    state = reduceTransferState(state, { type: 'CONNECTION_LOST' });
    assert.equal(state, 'reconnecting');
    state = reduceTransferState(state, { type: 'CONNECTION_RESTORED', hasBatch: true });
    assert.equal(state, 'transferring');
    state = reduceTransferState(state, { type: 'ENTER_VERIFYING' });
    assert.equal(state, 'verifying');
    state = reduceTransferState(state, { type: 'COMPLETE' });
    assert.equal(state, 'completed');

    // Completed, cancelled, error, and idle MUST NOT resurrect into reconnecting or paused!
    for (const locked of ['idle', 'cancelled', 'completed', 'error'] as const) {
      assert.equal(reduceTransferState(locked, { type: 'CONNECTION_LOST' }), locked);
      assert.equal(reduceTransferState(locked, { type: 'PAUSE' }), locked);
      assert.equal(reduceTransferState(locked, { type: 'RESUME' }), locked);
    }

    // Check explicit legality table sanity
    assert.equal(canTransitionTransferState('idle', 'transferring'), false);
    assert.equal(canTransitionTransferState('paused', 'reconnecting'), true);
    assert.equal(canTransitionTransferState('cancelled', 'reconnecting'), false);
    assert.ok(LEGAL_TRANSFER_TRANSITIONS.transferring.has('paused'));
    assert.ok(LEGAL_TRANSFER_TRANSITIONS.paused.has('transferring'));
  });

  it('derives mutually exclusive action capability flags across every FSM state', () => {
    const allStates: TransferState[] = [
      'idle',
      'pairing',
      'connecting',
      'ready',
      'offering',
      'transferring',
      'paused',
      'reconnecting',
      'verifying',
      'completed',
      'cancelled',
      'error',
    ];

    for (const st of allStates) {
      const flags = deriveTransferFlags(st);
      // Structurally impossible to have Pause + Resume + Retry simultaneously!
      const activeControlCount = [flags.canPause, flags.canResume, flags.canRetry].filter(Boolean).length;
      assert.ok(activeControlCount <= 1, `State ${st} enabled multiple exclusive controls`);
      assert.equal(flags.canPause, st === 'transferring');
      assert.equal(flags.canResume, st === 'paused');
      assert.equal(flags.canRetry, st === 'reconnecting');
      assert.equal(flags.canEndSession, st !== 'idle');
      assert.equal(flags.canSend, st === 'ready' || st === 'completed' || st === 'cancelled');
    }
  });

  it('sanitizeSnapshotWithFsm makes contradictory split-brain combinations structurally impossible', () => {
    // Attempt to create the exact live split-brain bug:
    // paused=true + phase='reconnecting' + error='...' + speed=5MB/s + reconnectCountdownSec=4
    const dirtyPaused = baseSnapshot({
      transferState: 'paused',
      phase: 'reconnecting',
      paused: false,
      pausedBy: 'reconnect',
      error: 'Old error',
      reconnectCountdownSec: 4,
      telemetry: {
        ...baseSnapshot().telemetry,
        speedBytesPerSec: 5_000_000,
        speedMbps: 40,
      },
      transfers: [
        {
          id: 't1',
          fileIndex: 0,
          name: 'movie.mp4',
          size: 3_000_000_000,
          type: 'video/mp4',
          totalChunks: 100,
          bytesTransferred: 0,
          speedBytesPerSec: 1_000_000,
          speedMbps: 8,
          etaSec: 10,
          status: 'transferring',
        },
      ],
    });
    const cleanPaused = sanitizeSnapshotWithFsm(dirtyPaused, true);
    assert.equal(cleanPaused.phase, 'connected');
    assert.equal(cleanPaused.paused, true);
    assert.equal(cleanPaused.pausedBy, 'local'); // 'reconnect' coerced cleanly
    assert.equal(cleanPaused.error, null);
    assert.equal(cleanPaused.reconnectCountdownSec, null);
    assert.equal(cleanPaused.telemetry.speedBytesPerSec, 0);
    assert.equal(cleanPaused.canPause, false);
    assert.equal(cleanPaused.canResume, true);
    assert.equal(cleanPaused.canRetry, false);
    assert.equal(cleanPaused.transfers[0]?.status, 'paused');

    // Attempt contradictory reconnecting state with paused=true + error set
    const dirtyReconnecting = baseSnapshot({
      transferState: 'reconnecting',
      phase: 'connected',
      paused: true,
      pausedBy: 'local',
      error: 'Stale error',
    });
    const cleanReconnecting = sanitizeSnapshotWithFsm(dirtyReconnecting, true);
    assert.equal(cleanReconnecting.phase, 'reconnecting');
    assert.equal(cleanReconnecting.paused, false);
    assert.equal(cleanReconnecting.pausedBy, null);
    assert.equal(cleanReconnecting.error, null);
    assert.equal(cleanReconnecting.canRetry, true);
    assert.equal(cleanReconnecting.canPause, false);
    assert.equal(cleanReconnecting.canResume, false);

    // Attempt contradictory ready state with paused/batchActive/error left over
    const dirtyReady = baseSnapshot({
      transferState: 'ready',
      phase: 'reconnecting',
      batchActive: true,
      paused: true,
      pausedBy: 'reconnect',
      error: 'Zombie error',
      reconnectCountdownSec: 3,
    });
    const cleanReady = sanitizeSnapshotWithFsm(dirtyReady, false);
    assert.equal(cleanReady.phase, 'connected');
    assert.equal(cleanReady.batchActive, false);
    assert.equal(cleanReady.paused, false);
    assert.equal(cleanReady.pausedBy, null);
    assert.equal(cleanReady.error, null);
    assert.equal(cleanReady.reconnectCountdownSec, null);
    assert.equal(cleanReady.canSend, true);
    assert.equal(cleanReady.canRetry, false);
  });

  it('resolveTransferStateForPhase never flips paused or cancelled batches erroneously', () => {
    assert.equal(resolveTransferStateForPhase('paused', 'connected', true, false), 'paused');
    assert.equal(resolveTransferStateForPhase('verifying', 'connected', true, false), 'verifying');
    assert.equal(resolveTransferStateForPhase('cancelled', 'reconnecting', false, false), 'cancelled');
    assert.equal(resolveTransferStateForPhase('completed', 'reconnecting', false, false), 'completed');
    assert.equal(resolveTransferStateForPhase('transferring', 'reconnecting', true, false), 'reconnecting');
    assert.equal(resolveTransferStateForPhase('ready', 'connected', false, true), 'offering');
  });

  it('pauseTransfer suspends watchdogs & worker pull; remote resume respects local pause; cancel keeps session ready', async () => {
    const origWindow = (globalThis as unknown as { window?: unknown }).window;
    const origBroadcast = (globalThis as unknown as { BroadcastChannel?: unknown }).BroadcastChannel;
    (globalThis as unknown as { BroadcastChannel?: unknown }).BroadcastChannel = undefined;
    (globalThis as unknown as { window?: unknown }).window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
    };

    const snapshots: SessionSnapshot[] = [];
    const sentControl: Array<{ type: string; batchId?: string }> = [];
    const senderCmds: Array<{ type: string }> = [];
    const session = new WebRTCSession((snap) => snapshots.push(snap));
    const internal = session as unknown as {
      state: SessionSnapshot;
      opfsSessionReg: { release: () => void } | null;
      senderWorker: unknown;
      lanes: Map<number, {
        laneId: number;
        pc: { iceConnectionState: string; connectionState: string; sctp: null; close: () => void; onicecandidate: null; onconnectionstatechange: null; oniceconnectionstatechange: null; ondatachannel: null };
        controlChannel: { readyState: string; send: (s: string) => void; close: () => void; onopen: null; onmessage: null; onclose: null };
        dataChannel: { readyState: string; bufferedAmount: number; bufferedAmountLowThreshold: number; close: () => void; onopen: null; onmessage: null; onerror: null; onclose: null };
        enqueuedBytes: number;
        drainedBytes: number;
        bytesReceived: number;
        statsBytesSent: number;
        statsBytesBaseline: number;
        speedTracker: { reset: () => void; record: () => void; getSnapshot: () => { bytesPerSec: number; mbps: number; isStalled: boolean } };
        connectTimer: null;
        disconnectTimer: null;
        cancelDrain: null;
      }>;
      batch: {
        batchId: string;
        files: Array<{ id: string; name: string; size: number; type: string; totalChunks: number; chunkSize: number }>;
        turboLanes: number;
        orderedChannels: boolean;
        verifyIntegrity: boolean;
        negotiatedChunkSize: number;
        startedAtMs: number;
        totalBytes: number;
        totalEnqueuedBytes: number;
        enqueuedByFile: Float64Array;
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
        syncStatusWaiters: Map<number, unknown[]>;
        allAckedResolver: null;
        fileOpenedSeen: Set<number>;
        receivedBytesFiles: Set<number>;
        deferredHashesFlushed: boolean;
        hashBatchQueue: ControlBatchQueue<never>;
        receivedBatchQueue: ControlBatchQueue<never>;
      } | null;
      lastPayloadActivityMs: number;
      postSender: (cmd: { type: string }) => void;
      checkForStall: () => void;
      handleControlMessage: (msg: unknown) => void;
      handlePrimaryIceStateChange: (iceState: RTCIceConnectionState, epoch: number) => void;
      triggerAutoResume: (epoch: number) => void;
      sessionEpoch: number;
    };

    try {
      let terminated = 0;
      internal.senderWorker = {
        onmessage: null,
        onerror: null,
        postMessage: (cmd: { type: string }) => senderCmds.push(cmd),
        terminate: () => {
          terminated += 1;
        },
      };
      internal.postSender = (cmd) => senderCmds.push(cmd);
      internal.lanes.set(0, {
        laneId: 0,
        pc: {
          iceConnectionState: 'connected',
          connectionState: 'connected',
          sctp: null,
          close: () => {},
          onicecandidate: null,
          onconnectionstatechange: null,
          oniceconnectionstatechange: null,
          ondatachannel: null,
        },
        controlChannel: {
          readyState: 'open',
          send: (s) => sentControl.push(JSON.parse(s) as { type: string; batchId?: string }),
          close: () => {},
          onopen: null,
          onmessage: null,
          onclose: null,
        },
        dataChannel: {
          readyState: 'open',
          bufferedAmount: 0,
          bufferedAmountLowThreshold: 0,
          close: () => {},
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
        },
        enqueuedBytes: 0,
        drainedBytes: 0,
        bytesReceived: 0,
        statsBytesSent: 0,
        statsBytesBaseline: 0,
        speedTracker: { reset: () => {}, record: () => {}, getSnapshot: () => ({ bytesPerSec: 0, mbps: 0, isStalled: false }) },
        connectTimer: null,
        disconnectTimer: null,
        cancelDrain: null,
      });
      internal.batch = {
        batchId: 'b-fsm',
        files: [{ id: 'f0', name: 'video.mp4', size: 1000, type: 'video/mp4', totalChunks: 1, chunkSize: 1000 }],
        turboLanes: 4,
        orderedChannels: true,
        verifyIntegrity: true,
        negotiatedChunkSize: 1000,
        startedAtMs: 0,
        totalBytes: 1000,
        totalEnqueuedBytes: 0,
        enqueuedByFile: new Float64Array(1),
        drainedBytes: 0,
        ledger: new BatchTransferLedger(1),
        lastContiguousByFile: new Map(),
        sentTrackers: new Map(),
        sentFiles: new Set(),
        ackedFiles: new Set(),
        senderHashes: new Map(),
        receiverCompletions: new Map(),
        finalizedFiles: new Set(),
        statusResolvers: new Map(),
        syncStatusWaiters: new Map(),
        allAckedResolver: null,
        fileOpenedSeen: new Set([0]),
        receivedBytesFiles: new Set(),
        deferredHashesFlushed: false,
        hashBatchQueue: new ControlBatchQueue(20, 250, () => {}),
        receivedBatchQueue: new ControlBatchQueue(20, 250, () => {}),
      };
      internal.state = sanitizeSnapshotWithFsm(
        {
          ...internal.state,
          role: 'sender',
          phase: 'connected',
          transferState: 'transferring',
          batchActive: true,
          transfers: [
            {
              id: 'f0',
              fileIndex: 0,
              name: 'video.mp4',
              size: 1000,
              type: 'video/mp4',
              totalChunks: 1,
              bytesTransferred: 0,
              speedBytesPerSec: 100,
              speedMbps: 0.0008,
              etaSec: 10,
              status: 'transferring',
            },
          ],
        },
        true,
      );

      // Pause must send control { type: 'pause' }, pause worker, and freeze FSM in 'paused'.
      session.pauseTransfer();
      assert.equal(session.getSnapshot().transferState, 'paused');
      assert.equal(session.getSnapshot().pausedBy, 'local');
      assert.equal(session.getSnapshot().canResume, true);
      assert.equal(session.getSnapshot().canRetry, false);
      assert.ok(sentControl.some((m) => m.type === 'pause' && m.batchId === 'b-fsm'));
      assert.ok(senderCmds.some((c) => c.type === 'pause'));

      // Stall watchdog and ICE 'disconnected' MUST NOT flip a locally paused session into reconnecting!
      internal.lastPayloadActivityMs = performance.now() - 60_000;
      const beforeMsgs = sentControl.length;
      internal.checkForStall();
      assert.equal(sentControl.length, beforeMsgs);
      internal.handlePrimaryIceStateChange('disconnected', internal.sessionEpoch);
      assert.equal(session.getSnapshot().transferState, 'paused');

      // Remote resume-from must NOT override a local pause.
      internal.handleControlMessage({
        type: 'resume-from',
        batchId: 'b-fsm',
        fileIndex: 0,
        nextChunkIndex: 0,
      });
      assert.equal(session.getSnapshot().transferState, 'paused');

      // Explicit local resume sends { type: 'resume' } and resumes sender worker.
      await session.resumeTransfer();
      assert.equal(session.getSnapshot().transferState, 'transferring');
      assert.equal(session.getSnapshot().paused, false);
      assert.ok(sentControl.some((m) => m.type === 'resume' && m.batchId === 'b-fsm'));
      assert.ok(senderCmds.some((c) => c.type === 'resume'));

      // Cancel while primary transport is still open resets cleanly to 'ready' (no stale Cancelled row!) and terminates worker.
      session.cancelTransfer();
      const afterCancel = session.getSnapshot();
      assert.equal(afterCancel.transferState, 'ready');
      assert.equal(afterCancel.lastBatchOutcome, 'cancelled');
      assert.equal(afterCancel.batchActive, false);
      assert.equal(afterCancel.paused, false);
      assert.equal(afterCancel.canSend, true);
      assert.equal(afterCancel.canRetry, false);
      assert.equal(afterCancel.transfers.length, 0);
      assert.equal(terminated, 1);

      // Late triggerAutoResume after cancel MUST be a no-op!
      internal.triggerAutoResume(internal.sessionEpoch);
      assert.equal(session.getSnapshot().transferState, 'ready');
      assert.equal(session.getSnapshot().paused, false);
      assert.equal(session.getSnapshot().canRetry, false);

      assert.ok(snapshots.length > 0);
    } finally {
      internal.opfsSessionReg?.release();
      (globalThis as unknown as { window?: unknown }).window = origWindow;
      (globalThis as unknown as { BroadcastChannel?: unknown }).BroadcastChannel = origBroadcast;
    }
  });
});
