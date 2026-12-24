import type {
  BatchOutcome,
  PauseOrigin,
  SessionPhase,
  SessionSnapshot,
  TransferItem,
  TransferState,
} from '../types/transfer.js';

export type { BatchOutcome, PauseOrigin, TransferState };

export const LEGAL_TRANSFER_TRANSITIONS: Readonly<
  Record<TransferState, ReadonlySet<TransferState>>
> = {
  idle: new Set<TransferState>(['idle', 'pairing', 'error']),
  pairing: new Set<TransferState>(['pairing', 'connecting', 'ready', 'error', 'idle']),
  connecting: new Set<TransferState>([
    'connecting',
    'ready',
    'reconnecting',
    'error',
    'idle',
    'pairing',
  ]),
  ready: new Set<TransferState>([
    'ready',
    'offering',
    'transferring',
    'reconnecting',
    'pairing',
    'completed',
    'error',
    'idle',
  ]),
  offering: new Set<TransferState>([
    'offering',
    'transferring',
    'paused',
    'reconnecting',
    'cancelled',
    'ready',
    'error',
    'idle',
  ]),
  transferring: new Set<TransferState>([
    'transferring',
    'paused',
    'reconnecting',
    'verifying',
    'completed',
    'cancelled',
    'error',
    'ready',
    'idle',
  ]),
  paused: new Set<TransferState>([
    'paused',
    'transferring',
    'reconnecting',
    'verifying',
    'cancelled',
    'error',
    'ready',
    'idle',
  ]),
  reconnecting: new Set<TransferState>([
    'reconnecting',
    'transferring',
    'paused',
    'verifying',
    'completed',
    'cancelled',
    'error',
    'ready',
    'idle',
    'connecting',
  ]),
  verifying: new Set<TransferState>([
    'verifying',
    'completed',
    'paused',
    'reconnecting',
    'cancelled',
    'error',
    'ready',
    'idle',
  ]),
  completed: new Set<TransferState>([
    'completed',
    'ready',
    'offering',
    'transferring',
    'reconnecting',
    'pairing',
    'error',
    'idle',
  ]),
  cancelled: new Set<TransferState>([
    'cancelled',
    'ready',
    'offering',
    'pairing',
    'error',
    'idle',
  ]),
  error: new Set<TransferState>([
    'error',
    'idle',
    'pairing',
    'connecting',
    'ready',
    'reconnecting',
  ]),
};

export interface TransferFsmDerivedFlags {
  transferState: TransferState;
  isBatchInFlight: boolean;
  canSend: boolean;
  canPause: boolean;
  canResume: boolean;
  canRetry: boolean;
  canCancel: boolean;
  canEndSession: boolean;
}

export type TransferFsmEvent =
  | { type: 'START_PAIRING' }
  | { type: 'START_CONNECTING' }
  | { type: 'PEER_READY' }
  | { type: 'OFFER_SENT_OR_RECEIVED' }
  | { type: 'OFFER_DECLINED' }
  | { type: 'TRANSFER_STARTED' }
  | { type: 'PAUSE' }
  | { type: 'RESUME' }
  | { type: 'CONNECTION_LOST' }
  | { type: 'CONNECTION_RESTORED'; hasBatch: boolean; restorePaused?: boolean }
  | { type: 'ENTER_VERIFYING' }
  | { type: 'COMPLETE' }
  | { type: 'CANCEL'; stayConnected: boolean }
  | { type: 'FAIL' }
  | { type: 'END_SESSION' }
  | { type: 'RESET' };

export function canTransitionTransferState(from: TransferState, to: TransferState): boolean {
  return LEGAL_TRANSFER_TRANSITIONS[from].has(to);
}

/**
 * Pure transition function for the single authoritative Transfer State Machine.
 * Illegal transitions are rejected cleanly by returning the current state so
 * late async callbacks (e.g., ICE disconnect firing after cancel/error) can
 * never corrupt UI state into contradictory combinations.
 */
export function reduceTransferState(
  current: TransferState,
  event: TransferFsmEvent,
): TransferState {
  switch (event.type) {
    case 'START_PAIRING':
      return canTransitionTransferState(current, 'pairing') ? 'pairing' : current;

    case 'START_CONNECTING':
      return canTransitionTransferState(current, 'connecting') ? 'connecting' : current;

    case 'PEER_READY':
      return canTransitionTransferState(current, 'ready') ? 'ready' : current;

    case 'OFFER_SENT_OR_RECEIVED':
      return canTransitionTransferState(current, 'offering') ? 'offering' : current;

    case 'OFFER_DECLINED':
      return current === 'offering' ? 'ready' : current;

    case 'TRANSFER_STARTED':
      return canTransitionTransferState(current, 'transferring') ? 'transferring' : current;

    case 'PAUSE':
      // Only active transferring/verifying batches can pause.
      if (current !== 'transferring' && current !== 'verifying') return current;
      return 'paused';

    case 'RESUME':
      if (current !== 'paused') return current;
      return 'transferring';

    case 'CONNECTION_LOST':
      // Never resurrect a cancelled/completed/idle/error session into reconnecting!
      if (
        current === 'idle' ||
        current === 'cancelled' ||
        current === 'completed' ||
        current === 'error'
      ) {
        return current;
      }
      return canTransitionTransferState(current, 'reconnecting') ? 'reconnecting' : current;

    case 'CONNECTION_RESTORED':
      if (current !== 'reconnecting' && current !== 'connecting') return current;
      if (!event.hasBatch) return 'ready';
      if (event.restorePaused) return 'paused';
      return 'transferring';

    case 'ENTER_VERIFYING':
      return current === 'transferring' || current === 'reconnecting' ? 'verifying' : current;

    case 'COMPLETE':
      if (current === 'idle' || current === 'cancelled' || current === 'error') return current;
      return canTransitionTransferState(current, 'completed') ? 'completed' : current;

    case 'CANCEL':
      if (current === 'idle') return 'idle';
      return event.stayConnected ? 'ready' : 'idle';

    case 'FAIL':
      return canTransitionTransferState(current, 'error') ? 'error' : current;

    case 'END_SESSION':
    case 'RESET':
      return 'idle';
  }
}

export function deriveTransferFlags(state: TransferState): TransferFsmDerivedFlags {
  const isBatchInFlight =
    state === 'offering' ||
    state === 'transferring' ||
    state === 'paused' ||
    state === 'reconnecting' ||
    state === 'verifying';

  return {
    transferState: state,
    isBatchInFlight,
    canSend: state === 'ready' || state === 'completed' || state === 'cancelled',
    canPause: state === 'transferring',
    canResume: state === 'paused',
    canRetry: state === 'reconnecting',
    canCancel: isBatchInFlight,
    canEndSession: state !== 'idle',
  };
}

/**
 * Maps a raw connection `SessionPhase` change into the matching `TransferState`
 * ONLY when no active batch is claiming the FSM (or when entering error/idle).
 */
export function resolveTransferStateForPhase(
  current: TransferState,
  phase: SessionPhase,
  hasActiveBatch: boolean,
  hasPendingOffer: boolean,
): TransferState {
  switch (phase) {
    case 'idle':
      return 'idle';
    case 'connecting-signaling':
    case 'waiting-for-peer':
    case 'authenticating':
      return 'pairing';
    case 'connecting-webrtc':
      return hasActiveBatch && current === 'reconnecting' ? 'reconnecting' : 'connecting';
    case 'connected':
      if (hasActiveBatch) {
        if (current === 'offering' || current === 'paused' || current === 'verifying') {
          return current;
        }
        return 'transferring';
      }
      if (hasPendingOffer) return 'offering';
      if (current === 'completed' || current === 'cancelled') return current;
      return 'ready';
    case 'reconnecting':
      return reduceTransferState(current, { type: 'CONNECTION_LOST' });
    case 'disconnected':
      return 'idle';
    case 'error':
      return 'error';
  }
}

/**
 * Enforces hard mutual-exclusion invariants across `SessionSnapshot` so
 * contradictory states (Paused + Connection interrupted + Cancelled + Ready)
 * are structurally impossible to emit to the UI.
 */
export function sanitizeSnapshotWithFsm(
  snapshot: SessionSnapshot,
  hasActiveBatch: boolean,
): SessionSnapshot {
  const state = snapshot.transferState;
  const flags = deriveTransferFlags(state);

  let phase: SessionPhase = snapshot.phase;
  let batchActive = snapshot.batchActive;
  let paused = snapshot.paused;
  let pausedBy: PauseOrigin | null = snapshot.pausedBy;
  let reconnectAttempt = snapshot.reconnectAttempt;
  let reconnectCountdownSec = snapshot.reconnectCountdownSec;
  let pendingOffer = snapshot.pendingOffer;
  let error = snapshot.error;
  let errorKind = snapshot.errorKind;
  let speedBytesPerSec = snapshot.telemetry.speedBytesPerSec;
  let speedMbps = snapshot.telemetry.speedMbps;
  let transfers: TransferItem[] = snapshot.transfers;
  let lastBatchOutcome: BatchOutcome | null = snapshot.lastBatchOutcome;

  switch (state) {
    case 'idle':
      phase = snapshot.phase === 'disconnected' ? 'disconnected' : 'idle';
      batchActive = false;
      paused = false;
      pausedBy = null;
      reconnectAttempt = 0;
      reconnectCountdownSec = null;
      pendingOffer = null;
      speedBytesPerSec = 0;
      speedMbps = 0;
      break;

    case 'pairing':
      if (
        phase !== 'connecting-signaling' &&
        phase !== 'waiting-for-peer' &&
        phase !== 'authenticating'
      ) {
        phase = 'connecting-signaling';
      }
      batchActive = false;
      paused = false;
      pausedBy = null;
      reconnectAttempt = 0;
      reconnectCountdownSec = null;
      pendingOffer = null;
      speedBytesPerSec = 0;
      speedMbps = 0;
      break;

    case 'connecting':
      phase = 'connecting-webrtc';
      batchActive = false;
      paused = false;
      pausedBy = null;
      reconnectCountdownSec = null;
      pendingOffer = null;
      speedBytesPerSec = 0;
      speedMbps = 0;
      break;

    case 'ready':
      phase = 'connected';
      batchActive = false;
      paused = false;
      pausedBy = null;
      reconnectAttempt = 0;
      reconnectCountdownSec = null;
      pendingOffer = null;
      // Why the last transfer could not be saved stays visible until the next one.
      if (errorKind !== 'save-failed') {
        error = null;
        errorKind = null;
      }
      speedBytesPerSec = 0;
      speedMbps = 0;
      break;

    case 'offering':
      phase = 'connected';
      batchActive = hasActiveBatch;
      paused = false;
      pausedBy = null;
      reconnectAttempt = 0;
      reconnectCountdownSec = null;
      error = null;
      errorKind = null;
      speedBytesPerSec = 0;
      speedMbps = 0;
      break;

    case 'transferring':
      phase = 'connected';
      batchActive = true;
      paused = false;
      pausedBy = null;
      reconnectAttempt = 0;
      reconnectCountdownSec = null;
      error = null;
      errorKind = null;
      transfers = transfers.map((item) =>
        item.status === 'paused' ? { ...item, status: 'transferring' } : item,
      );
      break;

    case 'paused':
      phase = 'connected';
      batchActive = true;
      paused = true;
      pausedBy = pausedBy === 'remote' ? 'remote' : 'local';
      reconnectAttempt = 0;
      reconnectCountdownSec = null;
      error = null;
      errorKind = null;
      speedBytesPerSec = 0;
      speedMbps = 0;
      transfers = transfers.map((item) =>
        item.status === 'transferring'
          ? { ...item, status: 'paused', speedBytesPerSec: 0, speedMbps: 0, etaSec: null }
          : item,
      );
      break;

    case 'reconnecting':
      phase = 'reconnecting';
      batchActive = hasActiveBatch;
      paused = false;
      pausedBy = null;
      error = null;
      errorKind = null;
      speedBytesPerSec = 0;
      speedMbps = 0;
      break;

    case 'verifying':
      phase = 'connected';
      batchActive = true;
      paused = false;
      pausedBy = null;
      reconnectAttempt = 0;
      reconnectCountdownSec = null;
      error = null;
      errorKind = null;
      speedBytesPerSec = 0;
      speedMbps = 0;
      break;

    case 'completed':
      phase = 'connected';
      batchActive = false;
      paused = false;
      pausedBy = null;
      reconnectAttempt = 0;
      reconnectCountdownSec = null;
      pendingOffer = null;
      error = null;
      errorKind = null;
      speedBytesPerSec = 0;
      speedMbps = 0;
      lastBatchOutcome = 'completed';
      break;

    case 'cancelled':
      batchActive = false;
      paused = false;
      pausedBy = null;
      reconnectAttempt = 0;
      reconnectCountdownSec = null;
      pendingOffer = null;
      error = null;
      errorKind = null;
      speedBytesPerSec = 0;
      speedMbps = 0;
      lastBatchOutcome = 'cancelled';
      if (phase === 'reconnecting') {
        phase = 'connected';
      }
      break;

    case 'error':
      phase = 'error';
      batchActive = false;
      paused = false;
      pausedBy = null;
      reconnectCountdownSec = null;
      pendingOffer = null;
      speedBytesPerSec = 0;
      speedMbps = 0;
      break;
  }

  const telemetryChanged =
    speedBytesPerSec !== snapshot.telemetry.speedBytesPerSec ||
    speedMbps !== snapshot.telemetry.speedMbps;

  return {
    ...snapshot,
    ...flags,
    lastBatchOutcome,
    phase,
    batchActive,
    paused,
    pausedBy,
    reconnectAttempt,
    reconnectCountdownSec,
    pendingOffer,
    error,
    errorKind,
    transfers,
    telemetry: telemetryChanged
      ? {
          ...snapshot.telemetry,
          speedBytesPerSec,
          speedMbps,
        }
      : snapshot.telemetry,
  };
}
