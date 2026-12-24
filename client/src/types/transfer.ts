import type { ChunkSizeOption, ChunkSizePreference } from '../lib/transfer-protocol.js';
import type { AuthMode, FileManifestItem, NetworkMode, PeerRole, TransferItemKind } from './protocol.js';

export type StorageBackendKind = 'fsa' | 'opfs' | 'sw-stream' | 'memory';

export type TransferState =
  | 'idle'
  | 'pairing'
  | 'connecting'
  | 'ready'
  | 'offering'
  | 'transferring'
  | 'paused'
  | 'reconnecting'
  | 'verifying'
  | 'completed'
  | 'cancelled'
  | 'error';

export type BatchOutcome = 'completed' | 'cancelled' | 'declined' | 'error';

export type PauseOrigin = 'local' | 'remote' | 'reconnect';

export type WorkerLifecycleState = 'idle' | 'active' | 'paused' | 'terminated';

export type SessionPhase =
  | 'idle'
  | 'connecting-signaling'
  | 'waiting-for-peer'
  | 'authenticating'
  | 'connecting-webrtc'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'error';

export type TransferItemStatus =
  | 'queued'
  | 'awaiting-acceptance'
  | 'transferring'
  | 'verifying'
  | 'paused'
  | 'completed'
  | 'declined'
  | 'cancelled'
  | 'failed';

export type RouteKind = 'lan-direct' | 'p2p-direct' | 'turn-relay' | 'cloud-pipe' | 'unknown';
export type TransportEngine = 'webrtc' | 'lan-tcp' | 'cloud-pipe';

export type SessionErrorKind =
  | 'lan-timeout'
  | 'room-invalid'
  | 'auth-failed'
  | 'connection-lost'
  | 'save-failed'
  | 'generic';

export interface BatchSummary {
  totalFiles: number;
  totalBytes: number;
  elapsedSec: number;
  avgSpeedBytesPerSec: number;
  avgSpeedMbps: number;
  allVerified: boolean;
  transportVerifiedOnly?: boolean;
  /** Receiver only: time from the last byte to a verified, saved file. */
  verifyMs?: number;
  savedDirectly: boolean;
  routeKind: RouteKind;
  transportEngine: TransportEngine;
}

export interface SecurityTelemetry {
  hmacVerified: boolean;
  dtlsState: string;
  tlsVersion: string | null;
  dtlsCipher: string | null;
  routeKind: RouteKind;
  localCandidateType: string | null;
  remoteCandidateType: string | null;
}

export interface LaneTelemetry {
  laneId: number;
  state: RTCDataChannelState | 'connecting' | 'closed';
  bufferedAmount: number;
  speedBytesPerSec: number;
  speedMbps: number;
  bytesTransferred: number;
  error?: string;
}

export interface BenchmarkState {
  status: 'idle' | 'running' | 'completed' | 'error';
  totalBytes: number;
  bytesTransferred: number;
  speedBytesPerSec: number;
  speedMbps: number;
  elapsedMs: number;
  laneBreakdown: Array<{ laneId: number; bytes: number; mbps: number }>;
  error?: string;
}

export interface LiveTelemetry {
  speedBytesPerSec: number;
  speedMbps: number;
  peakSpeedBytesPerSec: number;
  peakSpeedMbps: number;
  avgSpeedBytesPerSec: number;
  avgSpeedMbps: number;
  bytesTransferred: number;
  drainedBytes: number;
  totalBytes: number;
  etaSec: number | null;
  activeLanes: number;
  targetLanes: number;
  chunkSizeBytes: number;
  channelMode: string;
  transportEngine: TransportEngine;
  orderedChannels: boolean;
  rttMs: number | null;
  packetsLost?: number | null;
  packetLossPct?: number | null;
  retransmits?: number | null;
  senderReadRateBytesPerSec?: number | null;
  compressionRatio?: number | null;
  compressionSavingsBytes?: number;
  bottleneckStatus?: string | null;
  bottleneckLevel?: 'ok' | 'info' | 'warn';
  recycledLanesCount?: number;
  mainThreadLagMs: number;
  receiverSpeedBytesPerSec: number | null;
  receiverSpeedMbps: number | null;
  finalizing?: boolean;
  finalizeElapsedMs?: number | null;
  storageFallbackReason?: string | null;
  iceConnectionState: string;
  connectionState: string;
  candidatePairSummary: string | null;
  senderWorkerState: WorkerLifecycleState;
  receiverWorkerState: WorkerLifecycleState;
  lastErrorReason: string | null;
  lanes: LaneTelemetry[];
}

export interface TransferItem {
  id: string;
  fileIndex: number;
  name: string;
  size: number;
  type: string;
  kind?: TransferItemKind;
  storageBackend?: StorageBackendKind;
  totalChunks: number;
  bytesTransferred: number;
  speedBytesPerSec: number;
  speedMbps: number;
  etaSec: number | null;
  status: TransferItemStatus;
  sha256?: string;
  sha256Verified?: boolean;
  verificationSkipped?: boolean;
  hashScheme?: 'merkle-4m' | 'transport-only' | 'sha256';
  savedDirectly?: boolean;
  opfsTempName?: string;
  savedToDevice?: boolean;
  tempFreed?: boolean;
  blob?: Blob;
  downloadUrl?: string;
  previewUrl?: string;
  textContent?: string;
  error?: string;
}

export interface PendingOffer {
  batchId: string;
  files: FileManifestItem[];
  totalSize: number;
  turboLanes: number;
  verifyIntegrity: boolean;
  sctpMaxMessageSize?: number;
  preferredChunkSize?: number;
  orderedChannels?: boolean;
  lanBatchTag?: number;
  storageWarning?: string;
  storageBlockedReason?: string;
}

export interface PendingApproval {
  roomId: string;
  sasCode: string;
}

export interface SessionSnapshot {
  role: PeerRole | null;
  mode: NetworkMode;
  authMode: AuthMode;
  phase: SessionPhase;
  transferState: TransferState;
  lastBatchOutcome: BatchOutcome | null;
  canSend: boolean;
  canPause: boolean;
  canResume: boolean;
  canRetry: boolean;
  canCancel: boolean;
  canEndSession: boolean;
  isBatchInFlight: boolean;
  roomId: string | null;
  sessionSecret: string | null;
  shareUrl: string | null;
  expiresAt: number | null;
  pendingApproval: PendingApproval | null;
  localSasCode: string | null;
  senderAway: boolean;
  turboLanes: number;
  chunkSizePreference: ChunkSizePreference;
  preferredChunkSize: ChunkSizeOption;
  adaptiveChunkNotice: string | null;
  orderedChannels: boolean;
  lanTcpEnabled: boolean;
  compressionEnabled: boolean;
  autoSpeedBoost: boolean;
  cloudPipeAvailable: boolean;
  cloudPipeSuggested: boolean;
  preferredWanEngine: 'webrtc' | 'cloud-pipe';
  transportEngine: TransportEngine;
  verifyIntegrity: boolean;
  storageBackend: StorageBackendKind;
  tempStorageBytes: number;
  storageStatusNote: string | null;
  security: SecurityTelemetry;
  telemetry: LiveTelemetry;
  benchmark: BenchmarkState;
  pendingOffer: PendingOffer | null;
  transfers: TransferItem[];
  receivedClearedAll: boolean;
  batchActive: boolean;
  paused: boolean;
  pausedBy: PauseOrigin | null;
  reconnectAttempt: number;
  reconnectMaxAttempts: number;
  reconnectCountdownSec: number | null;
  lastCompletedSummary: BatchSummary | null;
  error: string | null;
  errorKind: SessionErrorKind | null;
  notice: string | null;
}
