import type {
  ControlMessage,
  FileManifestItem,
  NetworkMode,
  PeerRole,
  ServerSignalingMessage,
  SignalPayload,
  TransferItemKind,
  TransportSignal,
} from '../types/protocol.js';
import type {
  BatchOutcome,
  BatchSummary,
  BenchmarkState,
  LaneTelemetry,
  LiveTelemetry,
  PauseOrigin,
  PendingOffer,
  SecurityTelemetry,
  SessionErrorKind,
  SessionPhase,
  SessionSnapshot,
  TransferItem,
  TransferState,
  WorkerLifecycleState,
} from '../types/transfer.js';
import {
  deriveTransferFlags,
  resolveTransferStateForPhase,
  sanitizeSnapshotWithFsm,
} from './transfer-fsm.js';
import {
  encodeChunkFrame,
  stampChunkFrameBatchTag,
  stripAndCheckChunkFrameBatchTag,
} from './chunk-frame.js';
import { ChunkTracker } from './chunk-tracker.js';
import {
  computeAuthMac,
  deriveEcdhSharedSecret,
  deriveSasCode,
  exportEcdhPublicKey,
  generateEcdhKeyPair,
  generateNonce,
  generateSessionSecret,
  isValidSessionSecret,
  verifyAuthMac,
} from './crypto.js';
import {
  CLOUD_PIPE_DEFAULT_LANES,
  CLOUD_PIPE_HIGH_WATER_BYTES,
  CLOUD_PIPE_LOW_WATER_BYTES,
  CLOUD_PIPE_SLAB_BYTES,
  canReserveBrowserStorage,
  estimateStorageQuota,
  getDeviceProfile,
  getEffectiveTransferProfile,
  isFirefoxBrowser,
  migrateStaleChunkSizePreference,
  type DeviceProfile,
} from './device-profile.js';
import {
  attachDrainWatcher,
  resolveBackpressureThresholds,
} from './flow-control.js';
import {
  buildRtcConfiguration,
  getAnswererCertificate,
  fetchServerIceConfig,
  filterSdpCandidates,
  isAllowedCandidate,
} from './ice.js';
import {
  buildShareUrl,
  isValidRoomId,
  normalizeRoomId,
  resolveShareOrigin,
  type PairingTarget,
} from './pairing.js';
import { planPipeResume } from './pipe-resume.js';
import {
  SignalingClient,
  resolveSignalingHttpBase,
  resolveSignalingUrl,
} from './signaling-client.js';
import type { PipeEndpoint, PipeKind } from './transport/pipe-socket.js';
import {
  DESKTOP_LANE_WINDOW,
  MOBILE_LANE_WINDOW,
  nextLaneWindow,
  shareLaneWindow,
} from './lane-window.js';
import { BASE_WEBRTC_LANES, LaneScaler, startingWebRtcLanes } from './lane-scaling.js';
import {
  SAFE_MEMORY_LIMIT_BYTES,
  buildStorageUnavailableMessage,
  describeSaveFailure,
  describeSaveFailureForSender,
  detectStorageBackend,
  hasFileSystemAccessApi,
  isBrowserSecureContext,
} from './storage/detect.js';
import { pickFsaHandlesForOffer } from './storage/fsa-adapter.js';
import {
  SW_KEEPALIVE_INTERVAL_MS,
  SW_STREAM_WINDOW_BYTES,
  isSwStreamApiSupported,
  isSwStreamReady,
  openSwDownloadStream,
  sendSwKeepalive,
  type ActiveSwDownloadStream,
} from './storage/sw-stream-adapter.js';
import {
  clearTriggeredDownload,
  markDownloadTriggered,
} from './picker-guard.js';
import {
  PeakSpeedTracker,
  SctpDeadlockBreaker,
  SlowLaneRecycler,
  SpeedTracker,
  classifyRouteKind,
  computeBottleneckStatus,
  computeDrainedBytes,
  computeEtaSeconds,
  computePerFileDrainedBytes,
} from './telemetry.js';
import { isCloudflareQuickTunnelHost, isLocalServerHost } from './lan-crypto.js';
import {
  deleteOpfsSessionFiles,
  getFluxDropTempDirWithReason,
  registerOpfsSessionAndSweep,
} from './opfs-cleanup.js';
import { ScreenWakeLockController } from './wake-lock.js';
import {
  inferItemKind,
  MAX_IMAGE_PREVIEW_BYTES,
  MAX_TEXT_PREVIEW_BYTES,
} from './clipboard.js';
import {
  AdaptiveChunkController,
  BatchTransferLedger,
  ControlBatchQueue,
  LaneScheduler,
  shouldOpenParallelLanes,
  shouldStripeAcrossTurboLanes,
} from './transfer-pipeline.js';
import {
  BENCHMARK_FILE_INDEX,
  BENCHMARK_TOTAL_BYTES,
  CHUNK_SIZE_OPTIONS,
  CONTROL_BATCH_FLUSH_MS,
  CONTROL_BATCH_SIZE,
  DEFAULT_CHUNK_SIZE,
  DEFAULT_CHUNK_SIZE_PREFERENCE,
  DEFAULT_SPEED_LANES,
  MAX_TURBO_LANES,
  WEBRTC_WAN_AUTO_CHUNK_SIZE,
  WEBRTC_WAN_MAX_CHUNK_SIZE,
  WEBRTC_MAX_LANES,
  WEBRTC_WAN_MAX_LANES,
  clampWebRtcWanChunkSize,
  computeTotalChunks,
  parseControlMessage,
  resolveAutoChunkSizeForMode,
  resolveFramedChunkSize,
  sanitizeFilename,
  type ChunkSizeOption,
  type ChunkSizePreference,
} from './transfer-protocol.js';
import { createStoreZipBlob, triggerZipDownload } from './zip-store.js';
import type {
  ReceiverWorkerCommand,
  ReceiverWorkerEvent,
} from '../workers/receiver.worker.js';
import type {
  SenderWorkerCommand,
  SenderWorkerEvent,
} from '../workers/sender.worker.js';

interface AuthState {
  localNonce: string | null;
  remoteNonce: string | null;
  macSent: boolean;
  remoteMac: string | null;
  remoteMacVerified: boolean;
  remoteConfirmedUs: boolean;
  verifying: boolean;
}

type PipeEngine = 'lan-tcp' | 'cloud-pipe';
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface PendingFrame {
  fileIndex: number;
  chunkIndex: number;
  payloadLength: number;
  frame: ArrayBuffer;
}

interface LanePeer {
  laneId: number;
  pc: RTCPeerConnection;
  controlChannel: RTCDataChannel | null;
  dataChannel: RTCDataChannel | null;
  pendingIce: RTCIceCandidateInit[];
  signalChain: Promise<void>;
  /** Current send-buffer allowance; grows while the lane drains cleanly. */
  windowBytes: number;
  windowDrainedMark: number;
  windowSampledAtMs: number;
  createdAtMs: number;
  waitingForDrain: boolean;
  cancelDrain: (() => void) | null;
  connectTimer: number | null;
  disconnectTimer: number | null;
  enqueuedBytes: number;
  drainedBytes: number;
  bytesReceived: number;
  statsBytesSent: number;
  statsBytesBaseline: number;
  localHostCandidates: number;
  remoteCandidates: number;
  receivedRemoteSdp: boolean;
  rttMs: number | null;
  speedTracker: SpeedTracker;
  answerWaiters: Array<() => void>;
  error?: string;
}

type ReceiverFileStatus = Extract<ReceiverWorkerEvent, { type: 'file-status' }>;

interface ActiveBatchContext {
  batchId: string;
  /** Kept until the receiver answers, so an interrupted offer can be repeated. */
  offer?: Extract<ControlMessage, { type: 'manifest' }>;
  /** The receiver's answer, repeated if the sender never got it. */
  acceptance?: Extract<ControlMessage, { type: 'accept' }>;
  lanBatchTag?: number;
  files: FileManifestItem[];
  sourceFiles?: File[];
  fsaHandles?: FileSystemFileHandle[];
  turboLanes: number;
  orderedChannels: boolean;
  sequentialStream?: boolean;
  verifyIntegrity: boolean;
  negotiatedChunkSize: number;
  startedAtMs: number;
  totalBytes: number;
  totalEnqueuedBytes: number;
  enqueuedByFile: Float64Array;
  /** Bytes thrown away with a closed lane's send buffer and not sent again yet. */
  discardedBytes: number;
  drainedBytes: number;
  ledger: BatchTransferLedger<TransferItem>;
  lastContiguousByFile: Map<number, number>;
  sentTrackers: Map<number, ChunkTracker>;
  sentFiles: Set<number>;
  ackedFiles: Set<number>;
  senderHashes: Map<number, string>;
  senderHashSchemes: Map<number, 'merkle-4m' | 'transport-only' | 'sha256'>;
  receiverCompletions: Map<number, Extract<ReceiverWorkerEvent, { type: 'file-complete' }>>;
  finalizedFiles: Set<number>;
  statusResolvers: Map<number, Array<(status: ReceiverFileStatus) => void>>;
  syncStatusWaiters: Map<
    number,
    Array<(status: Extract<ControlMessage, { type: 'sync-status' }>) => void>
  >;
  allAckedResolver: (() => void) | null;
  fileOpenedSeen: Set<number>;
  receivedBytesFiles: Set<number>;
  deferredHashesFlushed: boolean;
  hashBatchQueue: ControlBatchQueue<{
    fileId: string;
    fileIndex: number;
    sha256: string;
    hashScheme?: 'merkle-4m' | 'transport-only' | 'sha256';
  }>;
  receivedBatchQueue: ControlBatchQueue<{
    fileId: string;
    fileIndex: number;
    sha256: string;
    verified: boolean;
    skipped?: boolean;
    hashScheme?: 'merkle-4m' | 'transport-only' | 'sha256';
  }>;
}

interface ActiveBenchmarkContext {
  batchId: string;
  role: PeerRole;
  targetLanes: number;
  chunkSize: number;
  totalBytes: number;
  enqueuedBytes: number;
  drainedBytes: number;
  bytesReceived: number;
  startedAtMs: number;
  doneSent: boolean;
  frames: ArrayBuffer[];
  tailFrame: ArrayBuffer | null;
  tailPayloadLength: number;
  rrCursor: number;
  abortController: AbortController;
}

const STATS_POLL_INTERVAL_MS = 500;
const UI_UPDATE_INTERVAL_MS = 250;
const STALL_WATCHDOG_MS = 5000;
const TAIL_WATCHDOG_MS = 2000;
const STALL_WATCHDOG_POLL_MS = 500;
const SAVE_ALL_SPACING_MS = 250;
const AUX_LANE_CONNECT_TIMEOUT_MS = 15_000;
/** The peer answers in one round trip or not at all. */
const AUX_LANE_ANSWER_TIMEOUT_MS = 5000;
const AUX_LANE_RETRY_INTERVAL_MS = 3000;
const AUX_LANE_RETRY_MIN_BYTES = 8 * 1024 * 1024;
const MAX_AUX_LANE_RETRIES = 6;
const AUX_LANE_STAGGER_MS = 350;
const WAN_AUX_LANE_STAGGER_MS = 40;
const WAN_AUX_LANE_PARALLEL = 4;
const WAN_AUX_LANE_ANSWER_WAIT_MS = 1500;
const AUX_LANE_PREWARM_WAIT_MS = 350;
const AUX_LANE_DISCONNECT_GRACE_MS = 2000;
const LAN_CONNECT_TIMEOUT_MS = 6000;
/** Further time after the first 5 s, once the relay is ruled out and ICE was restarted. */
const WAN_DIRECT_CONNECT_TIMEOUT_MS = 20_000;
const MAX_EARLY_SIGNALS = 64;
const WAN_RELAY_FAILOVER_MS = 5000;
const RELAY_SWITCH_TIMEOUT_MS = 8000;
const RELAY_RETRY_COOLDOWN_MS = 20_000;
/** While transferring, the receiver reports every 500 ms; this much silence means it is gone. */
const PEER_SILENCE_LIMIT_MS = 10_000;
const RECOVERY_ATTEMPT_TIMEOUT_MS = 8000;
const DUPLICATE_OFFER_WINDOW_MS = 3000;
const PIPE_CONNECT_TIMEOUT_MS = 6000;
const WAN_AUTO_BOOST_MIN_BYTES = 10 * 1024 * 1024;
const WAN_AUTO_BOOST_MIN_MBPS = 25;
const WAN_AUTO_BOOST_WAIT_MS = 5000;
/** Promoting costs about a second, so skip it when little is left. */
const WAN_AUTO_BOOST_MIN_REMAINING_BYTES = 4 * 1024 * 1024;
const WAN_TURN_BOOST_WAIT_MS = 2000;
const WAN_SYNC_STATUS_TIMEOUT_MS = 4000;
const LAN_TCP_TOKEN_WAIT_MS = 600;
const ICE_DISCONNECT_GRACE_MS = 2000;
const MAX_AUTO_RESUME_ATTEMPTS = 5;
const MAX_SCTP_MESSAGE_SIZE_CAP = 16_777_216;
const MAX_REQUEUE_EXPAND_CHUNKS = 256;
const MIN_PULL_CHUNKS = 16;
const MAX_PULL_CHUNKS = 1024;
const MIN_REFILL_HEADROOM_BYTES = 1024 * 1024;
const SYNC_REQUEST_DEBOUNCE_MS = 1500;
/** Every file is verified by now, so do not wait for a last message on a stuck connection. */
const RECEIVER_COMPLETE_WAIT_MS = 200;
const STRAGGLER_SYNC_MS = 100;
/** See sendRepeatableControl. */
const REPEATABLE_CONTROL_TYPES: ReadonlySet<ControlMessage['type']> = new Set([
  'sync-request',
  'file-hash',
  'file-hash-batch',
]);
const STRAGGLER_MIN_GRACE_MS = 150;
const MAX_STRAGGLER_FILES = 8;
const STRAGGLER_CHUNKS_PER_IDLE_LANE = 6;
/** Lanes to start with when the other device is not nearby. */
const DESKTOP_FAR_LANES = 16;
const MOBILE_FAR_LANES = 8;
const DEADLOCK_SYNC_DEBOUNCE_MS = 4000;
const DRAIN_SAFETY_POLL_MS = 20;
const DISPATCH_BUDGET_MS = 8;
const CHUNK_HEADER_BYTES = 12;
const BENCHMARK_POOL_SIZE = 4;
const RECEIVER_IPC_BATCH_SIZE = 16;
/** Largest share of the free browser storage one batch may use before it goes to Downloads. */
const MAX_BROWSER_STORAGE_SHARE = 0.5;
/** Small files always fit; larger ones are checked with a little room to spare. */
const STORAGE_PROBE_MIN_BYTES = 64 * 1024 * 1024;
const STORAGE_PROBE_MARGIN = 1.25;
/** Received bytes still waiting for the disk at which the sender is held, and let go again. */
const DESKTOP_INTAKE_LIMITS = { highBytes: 32 * 1024 * 1024, lowBytes: 12 * 1024 * 1024 };
const MOBILE_INTAKE_LIMITS = { highBytes: 12 * 1024 * 1024, lowBytes: 4 * 1024 * 1024 };
/** A receiver that wants the sender held says so at least once a second. */
const RECEIVER_HOLD_EXPIRY_MS = 10_000;
const SIGNALING_RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000] as const;

function emptySecurity(): SecurityTelemetry {
  return {
    hmacVerified: false,
    dtlsState: 'pending',
    tlsVersion: null,
    dtlsCipher: null,
    routeKind: 'unknown',
    localCandidateType: null,
    remoteCandidateType: null,
  };
}

function channelModeLabel(
  orderedChannels: boolean,
  transportEngine: 'webrtc' | 'lan-tcp' | 'cloud-pipe' = 'webrtc',
): string {
  if (transportEngine === 'lan-tcp') return 'TCP Turbo (AES-256-GCM)';
  if (transportEngine === 'cloud-pipe') return 'E2EE Turbo Relay (AES-256-GCM)';
  return orderedChannels ? 'Ordered Reliable' : 'Unordered Reliable';
}

function emptyTelemetry(
  targetLanes: number = DEFAULT_SPEED_LANES,
  orderedChannels: boolean = true,
  transportEngine: 'webrtc' | 'lan-tcp' | 'cloud-pipe' = 'webrtc',
): LiveTelemetry {
  return {
    speedBytesPerSec: 0,
    speedMbps: 0,
    peakSpeedBytesPerSec: 0,
    peakSpeedMbps: 0,
    avgSpeedBytesPerSec: 0,
    avgSpeedMbps: 0,
    bytesTransferred: 0,
    drainedBytes: 0,
    totalBytes: 0,
    etaSec: null,
    activeLanes: 0,
    targetLanes,
    chunkSizeBytes: DEFAULT_CHUNK_SIZE,
    channelMode: channelModeLabel(orderedChannels, transportEngine),
    transportEngine,
    orderedChannels,
    rttMs: null,
    packetsLost: null,
    packetLossPct: null,
    retransmits: null,
    senderReadRateBytesPerSec: null,
    compressionRatio: null,
    compressionSavingsBytes: 0,
    bottleneckStatus: null,
    bottleneckLevel: 'info',
    recycledLanesCount: 0,
    mainThreadLagMs: 0,
    receiverSpeedBytesPerSec: null,
    receiverSpeedMbps: null,
    finalizing: false,
    finalizeElapsedMs: null,
    storageFallbackReason: null,
    iceConnectionState: transportEngine === 'webrtc' ? 'new' : 'n/a',
    connectionState: transportEngine === 'webrtc' ? 'new' : 'n/a',
    candidatePairSummary: transportEngine === 'webrtc' ? null : transportEngine,
    senderWorkerState: 'idle',
    receiverWorkerState: 'idle',
    lastErrorReason: null,
    lanes: [],
  };
}

function emptyBenchmark(): BenchmarkState {
  return {
    status: 'idle',
    totalBytes: BENCHMARK_TOTAL_BYTES,
    bytesTransferred: 0,
    speedBytesPerSec: 0,
    speedMbps: 0,
    elapsedMs: 0,
    laneBreakdown: [],
  };
}

function emptyAuthState(): AuthState {
  return {
    localNonce: null,
    remoteNonce: null,
    macSent: false,
    remoteMac: null,
    remoteMacVerified: false,
    remoteConfirmedUs: false,
    verifying: false,
  };
}

function decodeTlsVersion(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  const upper = raw.toUpperCase();
  if (upper === 'FEFC' || upper.includes('1.3')) return 'DTLS 1.3';
  if (upper === 'FEFD' || upper.includes('1.2')) return 'DTLS 1.2';
  if (upper === 'FEFF' || upper.includes('1.0')) return 'DTLS 1.0';
  return raw;
}

function sanitizeSctpMaxMessageSize(raw: number | null | undefined): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.min(MAX_SCTP_MESSAGE_SIZE_CAP, Math.floor(raw));
}

function isChunkSizeOption(value: number): value is ChunkSizeOption {
  return (CHUNK_SIZE_OPTIONS as readonly number[]).includes(value);
}

/** A replaced RTCPeerConnection has a new DTLS certificate; an ICE restart keeps the old one. */
function isOfferFromNewPeer(
  pc: RTCPeerConnection,
  description: { type: string; sdp: string },
): boolean {
  if (description.type !== 'offer' || !pc.remoteDescription) return false;
  const fingerprint = (sdp: string) => /^a=fingerprint:(.+)$/m.exec(sdp)?.[1]?.trim();
  return fingerprint(pc.remoteDescription.sdp) !== fingerprint(description.sdp);
}

function randomId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function expandMissingRanges(
  fileIndex: number,
  ranges: Array<[number, number]>,
  totalChunks: number,
  limit: number = MAX_REQUEUE_EXPAND_CHUNKS,
): Array<{ fileIndex: number; chunkIndex: number }> {
  const out: Array<{ fileIndex: number; chunkIndex: number }> = [];
  if (totalChunks <= 0) return out;
  for (const [rawStart, rawEnd] of ranges) {
    const start = Math.max(0, Math.floor(rawStart));
    const end = Math.min(totalChunks - 1, Math.floor(rawEnd));
    for (let idx = start; idx <= end; idx++) {
      out.push({ fileIndex, chunkIndex: idx });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function createSpeedTracker(): SpeedTracker {
  return new SpeedTracker({ windowMs: 1800, stallThresholdMs: 2000 });
}

export class WebRTCSession {
  private readonly onUpdate: (snapshot: SessionSnapshot) => void;
  private readonly deviceProfile = getDeviceProfile();
  private signaling: SignalingClient | null = null;
  private lanes = new Map<number, LanePeer>();
  private laneErrors = new Map<number, string>();
  private laneScheduler = new LaneScheduler();
  private pendingDispatchQueue: PendingFrame[] = [];
  private pendingDispatchHead = 0;
  private pendingDispatchBytes = 0;
  private dispatchContinuation: MessageChannel | null = null;
  private earlySignals: Array<{ lane: number; signal: SignalPayload }> = [];
  private workerPullInFlightBytes = 0;
  private workerPullInFlightChunks = 0;
  private workerAllFilesSent = false;
  private pendingRequeueKeys = new Set<string>();
  private pendingDispatchKeys = new Set<string>();
  private lastSyncRequestByFile = new Map<number, number>();
  private senderWorker: Worker | null = null;
  private receiverWorker: Worker | null = null;
  private statsTimer: number | null = null;
  private lastStatsExpectedMs = 0;
  private stallWatchdogTimer: number | null = null;
  private benchmarkQueryTimer: number | null = null;
  private lanTcpFallbackTimer: number | null = null;
  private lanStreamToken: string | null = null;
  private relay: {
    url: string;
    ticket: string;
    webTransport: { url: string; token: string; certHash?: string } | null;
  } | null = null;
  /** Set while this session runs on a stream pipe, including while that pipe is being reopened. */
  private pipeEngine: PipeEngine | null = null;
  private activePipeKind: PipeKind = 'websocket';
  private lanStreamSupported = true;
  private relayRetryAfterMs = 0;
  private lastPeerMessageMs = 0;
  private primaryOfferAtMs = Number.NEGATIVE_INFINITY;
  private recoveryTimer: number | null = null;
  /** The worker's queue was lost with its sockets and must be rebuilt from the BitSet. */
  private pipeReopened = false;
  private lanWorkerReady = false;
  private lanReadyResolver: ((openLanes: number) => void) | null = null;
  private lanTcpAttempted = false;
  private nextLanBatchTag = 1;
  private streamSwitchReadyWaiters = new Map<string, () => void>();
  private serverIceServers: RTCIceServer[] | null = null;
  private cloudPipeAvailable = false;
  private slowLaneRecycler = new SlowLaneRecycler();
  private sctpDeadlockBreaker = new SctpDeadlockBreaker();
  private recycledLanesCount = 0;
  private senderReadTracker = createSpeedTracker();
  private senderReadBytes = 0;
  private compressedRawBytes = 0;
  private compressedWireBytes = 0;
  private slowWanSinceMs: number | null = null;
  private turnRelaySinceMs: number | null = null;
  private cloudPipeSwitching = false;
  private userCustomizedLanes = false;
  /** Present while a WebRTC transfer may still open more lanes by itself. */
  private laneScaler: LaneScaler | null = null;
  /** Receipts of the last finished batch, in case the sender missed them. */
  private lastReceipts: Extract<ControlMessage, { type: 'file-received-batch' }> | null = null;
  private stragglerTimer: number | null = null;
  private userCustomizedAutoSpeedBoost = false;
  private userCustomizedOrderedChannels = false;
  private lanTcpLaneStates = new Map<
    number,
    {
      state: 'connecting' | 'open' | 'closed';
      bufferedAmount: number;
      enqueuedBytes: number;
      bytesReceived: number;
      error?: string;
      speedTracker: SpeedTracker;
      drainedBytes: number;
    }
  >();
  private opfsSessionId = randomId();
  private opfsSessionReg: { release: () => void; sweepPromise: Promise<{ removedCount: number; freedBytes: number }> } | null = null;
  private pageHideBound = false;
  private readonly onPageHide = () => {
    if (this.opfsSessionId) {
      this.postReceiver({ type: 'delete-session-opfs', sessionId: this.opfsSessionId });
    }
  };
  private opfsDeleteTimers = new Map<string, number>();
  private lastPayloadActivityMs = 0;
  private lastUiEmitMs = 0;
  private lastFinalizingStartMs: number | null = null;
  private lanLastObservedTxBytes = 0;
  private lanLastObservedRxBytes = 0;
  private acceptInFlight = false;
  private swStreamFallbackActive = false;
  private swStreams = new Map<number, ActiveSwDownloadStream>();
  private swStreamPromises = new Map<number, Promise<ActiveSwDownloadStream | null>>();
  private openedSwFiles = new Set<string>();
  private failedSwFiles = new Set<string>();
  private pendingSwChunks = new Map<number, Array<{ offsetBytes: number; bytes: Uint8Array }>>();
  private swKeepaliveTimer: number | null = null;
  private lastSwGapSyncAt = 0;
  private lanTimeoutTimer: number | null = null;
  private disconnectGraceTimer: number | null = null;
  private reconnectRetryTimer: number | null = null;
  private reconnectCountdownTimer: number | null = null;
  private reconnectAttempt = 0;
  private sessionEpoch = 0;
  private webrtcStarted = false;
  private senderReconnectToken: string | null = null;
  private manualSignalingClose = false;
  private signalingReconnectTimer: number | null = null;
  private signalingReconnectAttempt = 0;
  private signalingReconnecting = false;
  private visibilityBound = false;
  private preReconnectPausedBy: 'local' | 'remote' | null = null;
  /** Receiver: frame bytes handed to the worker, and how many of them it is done with. */
  private intakePostedBytes = 0;
  private intakeSettledBytes = 0;
  private intakeHold = false;
  /** Sender: when the receiver last asked it to wait; 0 while it may send. */
  private receiverHoldAtMs = 0;
  private pauseSeq = 0;
  private peerPauseSeq = { batchId: '', seq: 0 };
  private activeBatchAbortReason: 'user-cancel' | 'peer-cancel' | 'error' | null = null;
  private senderWorkerTerminated = false;
  private receiverWorkerTerminated = false;
  private lastAuxRetryMs = 0;
  private auxRetriesByLane = new Map<number, number>();
  private lastErrorReason: string | null = null;
  private ecdhKeyPair: CryptoKeyPair | null = null;
  private ecdhPublicKeySent = false;
  private sasApprovedBySender = false;
  private pendingReceiverFrames: ArrayBuffer[] = [];
  private receiverBatchScheduled = false;
  private wakeLock = new ScreenWakeLockController();
  private adaptiveChunk = new AdaptiveChunkController(true, WEBRTC_WAN_AUTO_CHUNK_SIZE);

  private readonly onVisibilityChange = () => {
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible' &&
      this.shouldKeepSignalingAlive() &&
      !this.signaling?.isOpen
    ) {
      this.scheduleSignalingReconnect(this.sessionEpoch, 0);
    }
  };

  private readonly onOffline = () => {
    if (
      this.batch &&
      this.state.transferState !== 'idle' &&
      this.state.transferState !== 'cancelled' &&
      this.state.transferState !== 'completed' &&
      this.state.transferState !== 'error'
    ) {
      this.triggerAutoResume(this.sessionEpoch);
    }
  };

  private readonly onOnline = () => {
    if (this.state.transferState === 'reconnecting') {
      this.retryReconnect();
      return;
    }
    if (this.shouldKeepSignalingAlive() && !this.signaling?.isOpen) {
      this.scheduleSignalingReconnect(this.sessionEpoch, 0);
    } else if (this.state.role === 'receiver' && !this.signaling?.isOpen && this.state.roomId) {
      void this.attemptReceiverRoomReconnect(this.sessionEpoch);
    }
  };

  private state: SessionSnapshot;
  private auth: AuthState = emptyAuthState();
  private activeBatchAbort: AbortController | null = null;
  private batch: ActiveBatchContext | null = null;
  private benchmark: ActiveBenchmarkContext | null = null;
  private batchSpeedTracker = createSpeedTracker();
  private peakSpeedTracker = new PeakSpeedTracker();
  private fileSpeedTrackers = new Map<number, SpeedTracker>();
  private controlWaiters: Array<{
    onMessage: (msg: ControlMessage) => boolean;
    onReject: (err: Error) => void;
  }> = [];

  constructor(onUpdate: (snapshot: SessionSnapshot) => void) {
    this.onUpdate = onUpdate;
    migrateStaleChunkSizePreference();
    const initialWanProfile = getEffectiveTransferProfile('wan', this.deviceProfile);
    const initialChunkSize = resolveAutoChunkSizeForMode('wan');
    this.state = {
      role: null,
      mode: 'wan',
      authMode: 'secret',
      phase: 'idle',
      lastBatchOutcome: null,
      ...deriveTransferFlags('idle'),
      roomId: null,
      sessionSecret: null,
      shareUrl: null,
      expiresAt: null,
      pendingApproval: null,
      localSasCode: null,
      senderAway: false,
      turboLanes: initialWanProfile.defaultLanes,
      chunkSizePreference: DEFAULT_CHUNK_SIZE_PREFERENCE,
      preferredChunkSize: initialChunkSize,
      adaptiveChunkNotice: null,
      orderedChannels: true,
      lanTcpEnabled: true,
      compressionEnabled: true,
      autoSpeedBoost: true,
      cloudPipeAvailable: false,
      cloudPipeSuggested: false,
      preferredWanEngine: 'webrtc',
      transportEngine: 'webrtc',
      verifyIntegrity: true,
      storageBackend: detectStorageBackend(),
      tempStorageBytes: 0,
      storageStatusNote: null,
      security: emptySecurity(),
      telemetry: {
        ...emptyTelemetry(initialWanProfile.defaultLanes, true, 'webrtc'),
        chunkSizeBytes: initialChunkSize - CHUNK_HEADER_BYTES,
      },
      benchmark: emptyBenchmark(),
      pendingOffer: null,
      transfers: [],
      receivedClearedAll: false,
      batchActive: false,
      paused: false,
      pausedBy: null,
      reconnectAttempt: 0,
      reconnectMaxAttempts: MAX_AUTO_RESUME_ATTEMPTS,
      reconnectCountdownSec: null,
      lastCompletedSummary: null,
      error: null,
      errorKind: null,
      notice: null,
    };
    this.initOpfsLifecycle();
    void this.probeServerCapabilities();
  }

  private async probeServerCapabilities(): Promise<void> {
    if (typeof window === 'undefined' || typeof fetch !== 'function') return;
    try {
      const res = await fetch(`${resolveSignalingHttpBase()}/health`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as { cloudPipe?: boolean; lanStream?: boolean };
      this.lanStreamSupported = data.lanStream !== false;
      const available = data.cloudPipe === true;
      this.cloudPipeAvailable = available;
      this.patch({
        cloudPipeAvailable: available,
        ...(!available && this.state.preferredWanEngine === 'cloud-pipe'
          ? { preferredWanEngine: 'webrtc' }
          : {}),
      });
    } catch {
      // Leave cloudPipeAvailable false until /health or /api/ice-config confirms support.
    }
  }

  private initOpfsLifecycle(): void {
    if (typeof window === 'undefined') return;
    this.opfsSessionReg = registerOpfsSessionAndSweep(this.opfsSessionId);
    void this.opfsSessionReg.sweepPromise.then((res) => {
      if (res.removedCount > 0) {
        this.patch({
          storageStatusNote: `Cleared ${res.removedCount} leftover temp file${res.removedCount === 1 ? '' : 's'}`,
        });
      }
      void this.refreshStorageEstimate();
    });
    if (!this.pageHideBound) {
      window.addEventListener('pagehide', this.onPageHide);
      this.pageHideBound = true;
    }
  }

  private async refreshStorageEstimate(): Promise<void> {
    if (typeof navigator === 'undefined' || typeof navigator.storage?.estimate !== 'function') return;
    try {
      const est = await navigator.storage.estimate();
      const usage = typeof est.usage === 'number' && Number.isFinite(est.usage) ? est.usage : 0;
      const hasOpfsItems = this.state.transfers.some((t) => Boolean(t.opfsTempName));
      this.patch({
        tempStorageBytes: hasOpfsItems ? usage : 0,
      });
    } catch {
      // Non-fatal.
    }
  }

  private hardTerminateWorkers(): void {
    if (this.senderWorker) {
      try {
        this.senderWorker.onmessage = null;
        this.senderWorker.onerror = null;
        this.senderWorker.terminate();
      } catch {
        // Ignore.
      }
      this.senderWorker = null;
      this.senderWorkerTerminated = true;
    }
    if (this.receiverWorker) {
      try {
        this.receiverWorker.onmessage = null;
        this.receiverWorker.onerror = null;
        this.receiverWorker.terminate();
      } catch {
        // Ignore.
      }
      this.receiverWorker = null;
      this.receiverWorkerTerminated = true;
    }
  }

  private getWorkerStates(): {
    senderWorkerState: WorkerLifecycleState;
    receiverWorkerState: WorkerLifecycleState;
  } {
    return this.getWorkerStatesFor(this.state.transferState);
  }

  private isPrimaryTransportOpen(): boolean {
    if (this.isLanTcpActive()) {
      const lane0 = this.lanTcpLaneStates.get(0);
      return lane0?.state === 'open';
    }
    const lane0 = this.lanes.get(0);
    return (
      lane0?.controlChannel?.readyState === 'open' &&
      lane0.dataChannel?.readyState === 'open'
    );
  }

  private abortActiveBatch(reason: 'user-cancel' | 'peer-cancel' | 'error'): void {
    this.activeBatchAbortReason = reason;
    this.activeBatchAbort?.abort();
  }

  getSnapshot(): SessionSnapshot {
    return this.state;
  }

  private getEffectiveProfile(mode: NetworkMode = this.state.mode): DeviceProfile {
    return getEffectiveTransferProfile(mode, this.deviceProfile);
  }

  private reconfigureWorkers(): void {
    const profile = this.getEffectiveProfile();
    if (this.senderWorker) {
      this.postSender({
        type: 'configure',
        readSlabBytes: profile.readSlabBytes,
        prefetchWindowBytes: profile.prefetchWindowBytes,
        maxBatchBytes: profile.maxBatchBytes,
        maxActiveMerkleBlocks: profile.maxActiveMerkleBlocks,
      });
    }
    if (this.receiverWorker) {
      this.postReceiver({
        type: 'configure',
        sessionId: this.opfsSessionId,
        readSlabBytes: profile.readSlabBytes,
        smallFileRamLimitBytes: profile.smallFileRamLimitBytes,
        ramPoolBudgetBytes: profile.ramPoolBudgetBytes,
        earlyArrivalMaxBytes: profile.earlyArrivalMaxBytes,
        maxActiveMerkleBlocks: profile.maxActiveMerkleBlocks,
      });
    }
  }

  setMode(mode: NetworkMode): void {
    if (
      this.state.phase !== 'idle' &&
      this.state.phase !== 'error' &&
      this.state.phase !== 'disconnected'
    ) {
      return;
    }
    const profile = this.getEffectiveProfile(mode);
    const maxLanesForMode =
      mode === 'wan' && this.state.preferredWanEngine !== 'cloud-pipe'
        ? WEBRTC_WAN_MAX_LANES
        : MAX_TURBO_LANES;
    const rawLanes = this.userCustomizedLanes ? this.state.turboLanes : profile.defaultLanes;
    const nextLanes = Math.max(1, Math.min(maxLanesForMode, rawLanes));
    const nextPreferredChunkSize =
      this.state.chunkSizePreference === 'auto'
        ? resolveAutoChunkSizeForMode(mode)
        : mode === 'wan' && this.state.preferredWanEngine !== 'cloud-pipe'
          ? clampWebRtcWanChunkSize(this.state.preferredChunkSize)
          : this.state.preferredChunkSize;
    const nextOrderedChannels = this.userCustomizedOrderedChannels
      ? this.state.orderedChannels
      : true;
    const nextAutoSpeedBoost = this.userCustomizedAutoSpeedBoost
      ? this.state.autoSpeedBoost
      : mode === 'wan';
    this.adaptiveChunk.reset(
      this.state.chunkSizePreference === 'auto',
      resolveAutoChunkSizeForMode(mode),
    );
    const lane0 = this.lanes.get(0);
    const localMax = sanitizeSctpMaxMessageSize(lane0?.pc.sctp?.maxMessageSize);
    const targetLanes = this.getActiveTargetLanes(nextLanes);
    this.patch({
      mode,
      turboLanes: nextLanes,
      preferredChunkSize: nextPreferredChunkSize,
      orderedChannels: nextOrderedChannels,
      autoSpeedBoost: nextAutoSpeedBoost,
      telemetry: {
        ...this.state.telemetry,
        targetLanes,
        orderedChannels: nextOrderedChannels,
        channelMode: channelModeLabel(nextOrderedChannels, this.state.transportEngine),
        chunkSizeBytes: resolveFramedChunkSize(localMax, undefined, nextPreferredChunkSize),
        lanes: this.buildLanesTelemetry(targetLanes),
      },
    });
    this.reconfigureWorkers();
  }

  setPreferredWanEngine(engine: 'webrtc' | 'cloud-pipe'): void {
    if (
      this.state.phase !== 'idle' &&
      this.state.phase !== 'error' &&
      this.state.phase !== 'disconnected'
    ) {
      return;
    }
    const next: 'webrtc' | 'cloud-pipe' =
      engine === 'cloud-pipe' && this.cloudPipeAvailable ? 'cloud-pipe' : 'webrtc';
    const isWebRtcWan = this.state.mode === 'wan' && next === 'webrtc';
    const maxLanes = isWebRtcWan ? WEBRTC_WAN_MAX_LANES : MAX_TURBO_LANES;
    const nextLanes = Math.max(1, Math.min(maxLanes, this.state.turboLanes));
    const nextChunkSize =
      isWebRtcWan && this.state.preferredChunkSize > WEBRTC_WAN_MAX_CHUNK_SIZE
        ? WEBRTC_WAN_MAX_CHUNK_SIZE
        : this.state.preferredChunkSize;
    this.patch({
      preferredWanEngine: next,
      turboLanes: nextLanes,
      preferredChunkSize: nextChunkSize,
      telemetry: {
        ...this.state.telemetry,
        targetLanes: this.getActiveTargetLanes(nextLanes),
        lanes: this.buildLanesTelemetry(this.getActiveTargetLanes(nextLanes)),
      },
    });
  }

  setTurboLanes(lanes: number): void {
    // In Anywhere mode, four is the button marked Auto: a start that grows by itself.
    this.userCustomizedLanes =
      this.state.mode !== 'wan' || this.isLanTcpEligible() || lanes !== BASE_WEBRTC_LANES;
    const maxAllowed =
      this.state.mode === 'wan' &&
      this.state.preferredWanEngine !== 'cloud-pipe' &&
      this.state.transportEngine !== 'cloud-pipe'
        ? WEBRTC_WAN_MAX_LANES
        : MAX_TURBO_LANES;
    const clamped = Math.max(1, Math.min(maxAllowed, Math.floor(lanes)));
    const targetLanes = this.getActiveTargetLanes(clamped);
    this.patch({
      turboLanes: clamped,
      telemetry: {
        ...this.state.telemetry,
        targetLanes,
        lanes: this.buildLanesTelemetry(targetLanes),
      },
    });
  }

  private getBackpressureThresholds(lane: LanePeer) {
    return resolveBackpressureThresholds(lane.pc.sctp?.maxMessageSize, {
      lowWater: Math.floor(lane.windowBytes / 3),
      highWater: lane.windowBytes,
    });
  }

  private laneWindowLimits() {
    const limits = this.deviceProfile.isMobile ? MOBILE_LANE_WINDOW : DESKTOP_LANE_WINDOW;
    return shareLaneWindow(limits, this.getActiveTargetLanes());
  }

  /**
   * Releases completed download/preview object URLs and cached blob references
   * when idle (called on mobile before opening the native file picker to keep
   * tab RAM as small as possible).
   */
  releaseIdleMemory(): void {
    if (this.state.batchActive || this.benchmark) return;
    let revokedAny = false;
    for (const item of this.state.transfers) {
      if (item.downloadUrl) {
        URL.revokeObjectURL(item.downloadUrl);
        revokedAny = true;
      }
      if (item.previewUrl && item.previewUrl !== item.downloadUrl) {
        URL.revokeObjectURL(item.previewUrl);
        revokedAny = true;
      }
      if (item.blob) {
        revokedAny = true;
      }
      if (item.opfsTempName) {
        this.postReceiver({ type: 'delete-opfs', tempName: item.opfsTempName });
      }
    }
    if (revokedAny) {
      this.patch({
        transfers: this.state.transfers.map((item) => ({
          ...item,
          downloadUrl: undefined,
          previewUrl: undefined,
          blob: undefined,
          opfsTempName: undefined,
        })),
      });
    }
  }

  setPreferredChunkSize(pref: ChunkSizePreference): void {
    if (this.state.batchActive || this.state.benchmark.status === 'running') return;
    const isAuto = pref === 'auto';
    const isWebRtcWan =
      this.state.mode === 'wan' &&
      this.state.preferredWanEngine !== 'cloud-pipe' &&
      this.state.transportEngine !== 'cloud-pipe';
    const rawResolvedPref: ChunkSizeOption = isAuto
      ? resolveAutoChunkSizeForMode(this.state.mode)
      : isChunkSizeOption(pref)
        ? pref
        : resolveAutoChunkSizeForMode(this.state.mode);
    const clampedWanPref: ChunkSizeOption = isWebRtcWan
      ? clampWebRtcWanChunkSize(rawResolvedPref)
      : rawResolvedPref;
    const resolvedPref: ChunkSizeOption =
      isAuto && isFirefoxBrowser() && clampedWanPref > DEFAULT_CHUNK_SIZE
        ? (DEFAULT_CHUNK_SIZE as ChunkSizeOption)
        : clampedWanPref;
    this.adaptiveChunk.reset(isAuto, resolveAutoChunkSizeForMode(this.state.mode));
    const lane0 = this.lanes.get(0);
    const localMax = sanitizeSctpMaxMessageSize(lane0?.pc.sctp?.maxMessageSize);
    this.patch({
      chunkSizePreference: isAuto ? 'auto' : resolvedPref,
      preferredChunkSize: resolvedPref,
      adaptiveChunkNotice: null,
      telemetry: {
        ...this.state.telemetry,
        chunkSizeBytes: resolveFramedChunkSize(localMax, undefined, resolvedPref),
      },
    });
  }

  setVerifyIntegrity(enabled: boolean): void {
    if (this.state.batchActive) return;
    this.patch({ verifyIntegrity: Boolean(enabled) });
  }

  setCompressionEnabled(enabled: boolean): void {
    if (this.state.batchActive) return;
    this.patch({ compressionEnabled: Boolean(enabled) });
  }

  setAutoSpeedBoost(enabled: boolean): void {
    this.userCustomizedAutoSpeedBoost = true;
    this.patch({ autoSpeedBoost: Boolean(enabled) });
  }

  setOrderedChannels(ordered: boolean): void {
    if (this.state.batchActive || this.state.benchmark.status === 'running') return;
    this.userCustomizedOrderedChannels = true;
    const next = Boolean(ordered);
    this.patch({
      orderedChannels: next,
      telemetry: {
        ...this.state.telemetry,
        orderedChannels: next,
        channelMode: channelModeLabel(next, this.state.transportEngine),
      },
    });
  }

  setLanTcpEnabled(enabled: boolean): void {
    if (
      this.state.phase !== 'idle' &&
      this.state.phase !== 'error' &&
      this.state.phase !== 'disconnected'
    ) {
      return;
    }
    this.patch({ lanTcpEnabled: Boolean(enabled) });
  }

  private isLanTcpActive(): boolean {
    return (
      this.lanWorkerReady &&
      (this.state.transportEngine === 'lan-tcp' || this.state.transportEngine === 'cloud-pipe')
    );
  }

  private isLanTcpEligible(): boolean {
    return (
      this.state.mode === 'lan' &&
      this.state.lanTcpEnabled &&
      this.lanStreamSupported &&
      typeof window !== 'undefined' &&
      isLocalServerHost(window.location.hostname)
    );
  }

  private canUseRelay(): boolean {
    return this.cloudPipeAvailable && this.pipeEndpoint('cloud-pipe') !== null;
  }

  /** Where a stream pipe connects, or null while this session holds no ticket for it. */
  private pipeEndpoint(engine: PipeEngine): PipeEndpoint | null {
    const origin = resolveSignalingUrl().replace(/\/ws\/?$/, '');
    const relay = this.relay;
    if (engine === 'cloud-pipe' && relay) {
      return {
        base: `${relay.url}/stream`,
        token: relay.ticket,
        ...(relay.webTransport ? { webTransport: relay.webTransport } : {}),
      };
    }
    if (!this.lanStreamToken) return null;
    const isLocalRelay = relay !== null && isLocalServerHost(new URL(relay.url).hostname);
    const quic = isLocalRelay ? relay.webTransport : null;
    return {
      base: `${origin}/${engine === 'lan-tcp' ? 'lan-stream' : 'stream'}`,
      token: this.lanStreamToken,
      ...(engine === 'lan-tcp' && quic ? { webTransport: quic } : {}),
    };
  }

  /** Stores the relay ticket and asks the relay whether it also offers QUIC. */
  private async adoptRelayGrant(grant: { url: string; ticket: string }, epoch: number): Promise<void> {
    const url = (import.meta.env?.VITE_RELAY_URL?.trim() || grant.url)
      .replace(/^http/, 'ws')
      .replace(/\/+$/, '');
    this.relay = { url, ticket: grant.ticket, webTransport: null };
    try {
      const res = await fetch(`${url.replace(/^ws/, 'http')}/health`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(3000),
      });
      const health = (await res.json()) as {
        webTransportUrl?: string;
        webTransportCertHash?: string;
      };
      if (epoch !== this.sessionEpoch || this.relay?.url !== url) return;
      this.relay.webTransport =
        typeof health.webTransportUrl === 'string'
          ? {
              url: health.webTransportUrl,
              token: grant.ticket,
              ...(health.webTransportCertHash ? { certHash: health.webTransportCertHash } : {}),
            }
          : null;
    } catch {
      if (epoch !== this.sessionEpoch) return;
      // An unreachable relay must not be offered, nor chosen automatically.
      this.relay = null;
      this.cloudPipeAvailable = false;
      this.patch({ cloudPipeAvailable: false });
    }
  }

  /**
   * Moves a session from WebRTC to the encrypted relay, mid-transfer if needed.
   * The receiver's BitSet decides what is still missing, so nothing restarts from 0%.
   */
  async boostToCloudPipe(): Promise<void> {
    const batch = this.batch;
    if (
      this.cloudPipeSwitching ||
      this.state.role !== 'sender' ||
      this.isLanTcpActive() ||
      !this.canUseRelay() ||
      this.state.phase !== 'connected' ||
      (batch !== null && this.state.transferState !== 'transferring')
    ) {
      return;
    }
    const epoch = this.sessionEpoch;
    const switchId = batch?.batchId ?? 'idle';
    this.cloudPipeSwitching = true;
    this.patch({
      cloudPipeSuggested: false,
      notice: 'Switching to the encrypted turbo relay…',
    });
    try {
      // Queued frames are kept: if the relay cannot open, WebRTC carries on from them.
      this.postSender({ type: 'pause' });
      const receiverReady = this.waitForStreamSwitchReady(switchId, RELAY_SWITCH_TIMEOUT_MS);
      if (this.signaling?.isOpen) {
        // The control channel shares the congested link this is trying to escape.
        this.sendTransportSignal({ action: 'use-relay' });
      } else {
        this.sendControl({
          type: 'stream-switch',
          batchId: switchId,
          target: 'cloud-pipe',
          resumeFrom: [],
          laneCount: CLOUD_PIPE_DEFAULT_LANES,
          slabBytes: CLOUD_PIPE_SLAB_BYTES,
        });
      }
      const opened = await this.openStreamPipeTransport(epoch, 'cloud-pipe');
      // The receiver answers over the relay itself, which proves the whole path works.
      const ready = opened > 0 && (await receiverReady);
      if (epoch !== this.sessionEpoch) return;
      if (!ready) {
        this.leavePipe();
        this.cloudPipeSwitching = false;
        this.slowWanSinceMs = null;
        this.relayRetryAfterMs = performance.now() + RELAY_RETRY_COOLDOWN_MS;
        if (this.state.transferState === 'transferring') {
          this.patch({ notice: 'Relay unavailable. Continuing over the direct connection.' });
          this.postSender({ type: 'resume' });
          this.dispatchQueuedFrames();
          this.maybePullFromWorker(true);
        }
        return;
      }
      // Closing the lanes discards whatever was still stuck in their send buffers.
      this.closeWebRtcLanes();
      this.resetDispatchPipeline();
      this.postSender({ type: 'cancel' });
      if (!batch || this.batch !== batch) return;
      if (!(await this.resumeBatchOverPipe(batch))) {
        if (this.batch === batch) this.triggerAutoResume(epoch);
        return;
      }
      this.patch({ notice: 'Continuing over the encrypted turbo relay.' });
    } catch (err) {
      console.warn('[Starlink][Relay] Switch failed:', err);
      if (epoch === this.sessionEpoch && this.batch === batch && batch) {
        this.triggerAutoResume(epoch);
      }
    } finally {
      this.cloudPipeSwitching = false;
    }
  }

  /** Sends exactly what the receiver reports missing over the open pipe. */
  private async resumeBatchOverPipe(batch: ActiveBatchContext): Promise<boolean> {
    const files = batch.sourceFiles;
    if (!files) return false;
    const pending = batch.files.map((_, i) => i).filter((i) => !batch.ackedFiles.has(i));
    const reports = await Promise.all(pending.map((i) => this.queryRemoteSyncStatus(batch, i)));
    if (this.batch !== batch) return false;
    if (reports.some((report) => report === null)) return false;

    let delivered = 0;
    for (const i of batch.ackedFiles) delivered += batch.files[i]?.size ?? 0;
    const items = pending.map((fileIndex, n) => {
      const report = reports[n]!;
      const meta = batch.files[fileIndex]!;
      const unit = report.isLanSlab ? (report.slabSize ?? CLOUD_PIPE_SLAB_BYTES) : meta.chunkSize;
      const plan = planPipeResume(meta.size, unit, report);
      delivered += plan.deliveredBytes;
      batch.sentFiles.delete(fileIndex);
      return {
        fileIndex,
        file: files[fileIndex]!,
        verifyIntegrity: batch.verifyIntegrity,
        compressionEnabled: this.state.compressionEnabled,
        ...plan,
        ...(batch.sequentialStream
          ? { sequentialStream: true, initialStreamWindowBytes: SW_STREAM_WINDOW_BYTES }
          : {}),
      };
    });
    console.info('[Starlink][Relay] Resuming from receiver BitSet', {
      deliveredBytes: delivered,
      totalBytes: batch.totalBytes,
    });
    // Progress restarts from what truly arrived, which can be less than what was buffered.
    batch.discardedBytes = 0;
    batch.drainedBytes = delivered;
    batch.totalEnqueuedBytes = delivered;
    this.workerAllFilesSent = false;
    this.resetLaneTransferCounters();
    this.batchSpeedTracker.reset();
    this.batchSpeedTracker.record(delivered, performance.now());
    this.lastPayloadActivityMs = performance.now();
    this.postSender({
      type: 'lan-enqueue-files',
      batchTag: batch.lanBatchTag,
      paused: this.state.transferState === 'paused',
      files: items,
    });
    return true;
  }

  /** Abandons the stream pipe locally without touching the WebRTC lanes. */
  private leavePipe(): void {
    this.lanWorkerReady = false;
    this.pipeEngine = null;
    this.lanTcpLaneStates.clear();
    this.postSender({ type: 'lan-close' });
    this.postReceiver({ type: 'lan-close' });
    this.patch({ transportEngine: 'webrtc' });
  }

  private closeWebRtcLanes(): void {
    for (const laneId of [...this.lanes.keys()]) this.closeLane(laneId);
    this.laneErrors.clear();
  }

  private waitForStreamSwitchReady(batchId: string, timeoutMs: number): Promise<boolean> {
    this.resolveStreamSwitchReady(batchId);
    return new Promise((resolve) => {
      let settled = false;
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        if (this.streamSwitchReadyWaiters.get(batchId) === done) {
          this.streamSwitchReadyWaiters.delete(batchId);
        }
        resolve(false);
      }, timeoutMs);
      const done = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        if (this.streamSwitchReadyWaiters.get(batchId) === done) {
          this.streamSwitchReadyWaiters.delete(batchId);
        }
        resolve(true);
      };
      this.streamSwitchReadyWaiters.set(batchId, done);
    });
  }

  private resolveStreamSwitchReady(batchId: string): void {
    const done = this.streamSwitchReadyWaiters.get(batchId);
    if (done) {
      this.streamSwitchReadyWaiters.delete(batchId);
      done();
    }
  }

  private queryRemoteSyncStatus(
    activeBatch: ActiveBatchContext,
    fileIndex: number,
  ): Promise<Extract<ControlMessage, { type: 'sync-status' }> | null> {
    if (!this.isPrimaryTransportOpen()) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        const list = activeBatch.syncStatusWaiters.get(fileIndex);
        if (list) {
          const next = list.filter((fn) => fn !== waiter);
          if (next.length > 0) activeBatch.syncStatusWaiters.set(fileIndex, next);
          else activeBatch.syncStatusWaiters.delete(fileIndex);
        }
        resolve(null);
      }, WAN_SYNC_STATUS_TIMEOUT_MS);
      const waiter = (status: Extract<ControlMessage, { type: 'sync-status' }>) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve(status);
      };
      const existing = activeBatch.syncStatusWaiters.get(fileIndex) ?? [];
      existing.push(waiter);
      activeBatch.syncStatusWaiters.set(fileIndex, existing);
      try {
        this.sendControl({
          type: 'sync-request',
          batchId: activeBatch.batchId,
          fileIndex,
        });
      } catch {
        waiter({
          type: 'sync-status',
          batchId: activeBatch.batchId,
          fileIndex,
          nextChunkIndex: activeBatch.lastContiguousByFile.get(fileIndex) ?? 0,
          missingRanges: [],
          completed: false,
        });
      }
    });
  }

  private createBatchQueues(batchId: string): {
    hashBatchQueue: ActiveBatchContext['hashBatchQueue'];
    receivedBatchQueue: ActiveBatchContext['receivedBatchQueue'];
  } {
    const hashBatchQueue = new ControlBatchQueue<{
      fileId: string;
      fileIndex: number;
      sha256: string;
      hashScheme?: 'merkle-4m' | 'transport-only' | 'sha256';
    }>(CONTROL_BATCH_SIZE, CONTROL_BATCH_FLUSH_MS, (items) => {
      if (!this.batch || this.batch.batchId !== batchId) return;
      this.sendRepeatableControl({ type: 'file-hash-batch', batchId, items });
    });

    const receivedBatchQueue = new ControlBatchQueue<{
      fileId: string;
      fileIndex: number;
      sha256: string;
      verified: boolean;
      skipped?: boolean;
      hashScheme?: 'merkle-4m' | 'transport-only' | 'sha256';
    }>(CONTROL_BATCH_SIZE, CONTROL_BATCH_FLUSH_MS, (items) => {
      if (!this.batch || this.batch.batchId !== batchId) return;
      try {
        this.sendControl({ type: 'file-received-batch', batchId, items });
      } catch {
        // Control channel will recover on reconnect.
      }
    });

    return { hashBatchQueue, receivedBatchQueue };
  }

  private shouldKeepSignalingAlive(): boolean {
    if (this.manualSignalingClose) return false;
    return (
      this.state.role === 'sender' &&
      Boolean(this.state.roomId && this.senderReconnectToken) &&
      (this.state.phase === 'waiting-for-peer' ||
        this.state.phase === 'authenticating' ||
        this.state.phase === 'connecting-webrtc' ||
        this.state.phase === 'connected' ||
        this.state.phase === 'reconnecting')
    );
  }

  private bindVisibilityListener(): void {
    if (this.visibilityBound) return;
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('offline', this.onOffline);
      window.addEventListener('online', this.onOnline);
    }
    this.visibilityBound = true;
  }

  private unbindVisibilityListener(): void {
    if (!this.visibilityBound) return;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('offline', this.onOffline);
      window.removeEventListener('online', this.onOnline);
    }
    this.visibilityBound = false;
  }

  private clearSignalingReconnectTimer(): void {
    if (this.signalingReconnectTimer !== null) {
      window.clearTimeout(this.signalingReconnectTimer);
      this.signalingReconnectTimer = null;
    }
  }

  private scheduleSignalingReconnect(epoch: number, overrideDelayMs?: number): void {
    if (epoch !== this.sessionEpoch || !this.shouldKeepSignalingAlive()) return;
    if (this.signalingReconnecting) return;
    this.clearSignalingReconnectTimer();

    const delay =
      overrideDelayMs ??
      SIGNALING_RECONNECT_DELAYS_MS[
        Math.min(this.signalingReconnectAttempt, SIGNALING_RECONNECT_DELAYS_MS.length - 1)
      ]!;
    this.signalingReconnectAttempt += 1;

    this.signalingReconnectTimer = window.setTimeout(() => {
      this.signalingReconnectTimer = null;
      void this.attemptSenderRoomResume(epoch);
    }, delay);
  }

  private async attemptSenderRoomResume(epoch: number): Promise<void> {
    if (
      epoch !== this.sessionEpoch ||
      this.signalingReconnecting ||
      !this.shouldKeepSignalingAlive() ||
      !this.state.roomId ||
      !this.senderReconnectToken
    ) {
      return;
    }
    this.signalingReconnecting = true;
    try {
      const signaling = this.createSignalingClient(epoch);
      await signaling.connect();
      if (epoch !== this.sessionEpoch || this.manualSignalingClose) {
        signaling.close();
        return;
      }
      this.signalingReconnectAttempt = 0;
      signaling.send({
        type: 'resume-room',
        roomId: this.state.roomId,
        reconnectToken: this.senderReconnectToken,
      });
    } catch {
      if (epoch === this.sessionEpoch && this.shouldKeepSignalingAlive()) {
        this.scheduleSignalingReconnect(epoch);
      }
    } finally {
      this.signalingReconnecting = false;
    }
  }

  private async attemptReceiverRoomReconnect(epoch: number): Promise<void> {
    if (
      epoch !== this.sessionEpoch ||
      this.signalingReconnecting ||
      this.manualSignalingClose ||
      this.state.role !== 'receiver' ||
      !this.state.roomId
    ) {
      return;
    }
    this.signalingReconnecting = true;
    try {
      const signaling = this.createSignalingClient(epoch);
      await signaling.connect();
      if (epoch !== this.sessionEpoch || this.manualSignalingClose) {
        signaling.close();
        return;
      }
      this.signalingReconnectAttempt = 0;
      signaling.send({
        type: 'join-room',
        roomId: this.state.roomId,
        // Both sides already hold the session secret, so no new code approval is needed.
        authMode: this.state.sessionSecret ? 'secret' : this.state.authMode,
      });
    } catch {
      // Receiver retry button remains active if still reconnecting.
    } finally {
      this.signalingReconnecting = false;
    }
  }

  private scheduleReceiverSignalingReconnect(epoch: number): void {
    this.clearSignalingReconnectTimer();
    const step = Math.min(this.signalingReconnectAttempt, SIGNALING_RECONNECT_DELAYS_MS.length - 1);
    this.signalingReconnectAttempt += 1;
    this.signalingReconnectTimer = window.setTimeout(() => {
      this.signalingReconnectTimer = null;
      if (epoch !== this.sessionEpoch || this.signaling?.isOpen) return;
      void this.attemptReceiverRoomReconnect(epoch).then(() => {
        if (epoch === this.sessionEpoch && !this.signaling?.isOpen && !this.manualSignalingClose) {
          this.scheduleReceiverSignalingReconnect(epoch);
        }
      });
    }, SIGNALING_RECONNECT_DELAYS_MS[step]!);
  }

  /**
   * A browser cannot stop reading a data channel, so whatever the disk cannot keep up with
   * piles up in this tab's memory until the tab crashes. Ask the sender to wait instead.
   */
  private updateIntakeHold(): void {
    const limits = this.deviceProfile.isMobile ? MOBILE_INTAKE_LIMITS : DESKTOP_INTAKE_LIMITS;
    const waitingBytes = this.intakePostedBytes - this.intakeSettledBytes;
    const hold = this.intakeHold ? waitingBytes > limits.lowBytes : waitingBytes >= limits.highBytes;
    if (hold === this.intakeHold) return;
    this.intakeHold = hold;
    if (this.batch && !this.state.paused) this.sendReceiverStats(this.batch);
  }

  private sendReceiverStats(activeBatch: ActiveBatchContext): void {
    const speed = this.state.paused
      ? { bytesPerSec: 0, mbps: 0 }
      : this.batchSpeedTracker.getSnapshot(performance.now());
    const ackedFiles: Array<{ fileIndex: number; nextChunk: number }> = [];
    if (!this.isLanTcpActive()) {
      for (const [fileIndex, nextChunk] of activeBatch.lastContiguousByFile) {
        if (nextChunk > 0 && !activeBatch.finalizedFiles.has(fileIndex)) {
          ackedFiles.push({ fileIndex, nextChunk });
          if (ackedFiles.length >= 64) break;
        }
      }
    }
    this.trySendControl({
      type: 'rx-stats',
      batchId: activeBatch.batchId,
      bytesPerSec: speed.bytesPerSec,
      mbps: speed.mbps,
      ...(ackedFiles.length > 0 ? { ackedFiles } : {}),
      hold: this.intakeHold,
    });
  }

  /** The receiver repeats its hold with every report, so a lost release cannot stop a transfer. */
  private setReceiverHold(hold: boolean): void {
    const wasHeld = this.receiverHoldAtMs > 0;
    this.receiverHoldAtMs = hold ? performance.now() : 0;
    if (wasHeld && !hold) {
      this.lastPayloadActivityMs = performance.now();
      this.dispatchQueuedFrames();
      this.maybePullFromWorker();
    }
  }

  private enqueueReceiverFrame(frame: ArrayBuffer): void {
    if (!this.benchmark) {
      if (!this.batch) return;
      if (!stripAndCheckChunkFrameBatchTag(frame, this.batch.lanBatchTag ?? null)) {
        return;
      }
    }
    this.intakePostedBytes += frame.byteLength;
    this.updateIntakeHold();
    this.pendingReceiverFrames.push(frame);
    if (this.pendingReceiverFrames.length >= RECEIVER_IPC_BATCH_SIZE) {
      this.flushReceiverFrames();
      return;
    }
    if (!this.receiverBatchScheduled) {
      this.receiverBatchScheduled = true;
      queueMicrotask(() => this.flushReceiverFrames());
    }
  }

  private flushReceiverFrames(): void {
    this.receiverBatchScheduled = false;
    if (this.pendingReceiverFrames.length === 0) return;
    const frames = this.pendingReceiverFrames.splice(0);
    if (frames.length === 1) {
      this.postReceiver({ type: 'chunk', frame: frames[0]! }, frames);
      return;
    }
    this.postReceiver({ type: 'chunk-batch', frames }, frames);
  }

  private updateWakeLock(): void {
    const ts = this.state.transferState;
    const active =
      ts === 'pairing' ||
      ts === 'connecting' ||
      ts === 'ready' ||
      this.state.isBatchInFlight;
    this.wakeLock.setActive(active);
  }

  async startSender(mode: NetworkMode = this.state.mode): Promise<void> {
    this.teardown({ revokeDownloads: true, resetState: true });
    this.manualSignalingClose = false;
    this.bindVisibilityListener();
    const epoch = ++this.sessionEpoch;

    let sessionSecret: string;
    try {
      sessionSecret = generateSessionSecret();
    } catch (err) {
      this.patch({
        role: 'sender',
        mode,
        authMode: 'secret',
        phase: 'error',
        error: err instanceof Error ? err.message : 'Unable to create a secure key on this browser.',
        errorKind: 'generic',
      });
      return;
    }

    this.patch({
      role: 'sender',
      mode,
      authMode: 'secret',
      phase: 'connecting-signaling',
      sessionSecret,
      pendingApproval: null,
      localSasCode: null,
      senderAway: false,
      adaptiveChunkNotice: null,
      lastCompletedSummary: null,
      error: null,
      errorKind: null,
      notice: null,
    });

    if (mode === 'wan') {
      void fetchServerIceConfig()
        .then((cfg) => {
          if (cfg && epoch === this.sessionEpoch) {
            this.serverIceServers = cfg.iceServers;
            this.cloudPipeAvailable = cfg.cloudPipeEnabled;
            this.patch({ cloudPipeAvailable: cfg.cloudPipeEnabled });
          }
        })
        .catch(() => {});
    }

    try {
      const signaling = this.createSignalingClient(epoch);
      await signaling.connect();
      if (epoch !== this.sessionEpoch) return;
      signaling.send({ type: 'create-room' });
    } catch (err) {
      if (epoch !== this.sessionEpoch) return;
      this.patch({
        phase: 'error',
        error: 'Could not reach signaling server. Check your internet connection and try again.',
        errorKind: 'generic',
      });
      console.warn('[Starlink][Signaling] Failed to connect as sender:', err);
    }
  }

  /**
   * Unified pairing entry point for QR links, Copy Link deep-links,
   * pasted links, and standalone 6-character codes (ECDH + 4-digit SAS).
   */
  async connectWithPairingTarget(target: PairingTarget): Promise<void> {
    const mode = target.mode ?? this.state.mode;
    const trimmedSecret = target.secret?.trim() || null;
    await this.startReceiver(target.roomId, trimmedSecret, mode);
  }

  async startReceiver(
    rawRoomId: string,
    rawSecret: string | null = null,
    mode: NetworkMode = this.state.mode,
  ): Promise<void> {
    this.teardown({ revokeDownloads: true, resetState: true });
    this.manualSignalingClose = false;
    this.bindVisibilityListener();
    const epoch = ++this.sessionEpoch;

    const roomId = normalizeRoomId(rawRoomId);
    const cleanedSecret = rawSecret ? rawSecret.trim() : '';

    if (!isValidRoomId(roomId)) {
      this.patch({
        role: 'receiver',
        mode,
        phase: 'error',
        error: 'Enter a valid 6-character room code (no 0/O or 1/I/l).',
        errorKind: 'room-invalid',
      });
      return;
    }

    const useEcdh = cleanedSecret.length === 0;
    if (!useEcdh && !isValidSessionSecret(cleanedSecret)) {
      this.patch({
        role: 'receiver',
        mode,
        phase: 'error',
        error: 'This link passcode looks incomplete. Paste the full link or enter only the 6-character code.',
        errorKind: 'room-invalid',
      });
      return;
    }

    this.ensureReceiverWorker();
    this.postReceiver({ type: 'cleanup-stale-opfs' });

    this.patch({
      role: 'receiver',
      mode,
      authMode: useEcdh ? 'ecdh' : 'secret',
      phase: 'connecting-signaling',
      roomId,
      sessionSecret: useEcdh ? null : cleanedSecret,
      pendingApproval: null,
      localSasCode: null,
      senderAway: false,
      adaptiveChunkNotice: null,
      storageBackend: detectStorageBackend(),
      lastCompletedSummary: null,
      error: null,
      errorKind: null,
      notice: null,
    });

    if (mode === 'wan') {
      void fetchServerIceConfig()
        .then((cfg) => {
          if (cfg && epoch === this.sessionEpoch) {
            this.serverIceServers = cfg.iceServers;
            this.cloudPipeAvailable = cfg.cloudPipeEnabled;
            this.patch({ cloudPipeAvailable: cfg.cloudPipeEnabled });
          }
        })
        .catch(() => {});
    }

    try {
      const signaling = this.createSignalingClient(epoch);
      await signaling.connect();
      if (epoch !== this.sessionEpoch) return;
      signaling.send({
        type: 'join-room',
        roomId,
        ...(useEcdh ? { authMode: 'ecdh' } : {}),
      });
    } catch (err) {
      if (epoch !== this.sessionEpoch) return;
      this.patch({
        phase: 'error',
        error: 'Could not reach signaling server. Check your internet connection and try again.',
        errorKind: 'generic',
      });
      console.warn('[Starlink][Signaling] Failed to connect as receiver:', err);
    }
  }

  approvePendingConnection(): void {
    const { role, roomId, pendingApproval, sessionSecret } = this.state;
    if (role !== 'sender' || !roomId || !pendingApproval || !sessionSecret || !this.signaling?.isOpen) {
      return;
    }
    this.sasApprovedBySender = true;
    this.patch({
      pendingApproval: null,
      notice: 'Connection approved. Verifying device...',
    });
    this.signaling.send({ type: 'sas-approve', roomId });
    this.beginMutualAuth();
  }

  rejectPendingConnection(): void {
    const { role, roomId } = this.state;
    if (role !== 'sender' || !roomId) return;
    if (this.signaling?.isOpen) {
      try {
        this.signaling.send({
          type: 'error',
          roomId,
          code: 'AUTH_FAILED',
          message: 'Sender declined the connection code.',
        });
      } catch {
        // Ignore.
      }
    }
    this.resetEcdhState();
    this.earlySignals.length = 0;
    this.auth = emptyAuthState();
    this.patch({
      phase: 'waiting-for-peer',
      authMode: 'secret',
      pendingApproval: null,
      localSasCode: null,
      security: emptySecurity(),
      notice: 'Connection request rejected.',
    });
  }

  async sendFiles(
    input: Array<File | { file: File; kind?: TransferItemKind; textContent?: string }>,
  ): Promise<BatchOutcome | void> {
    if (input.length === 0) return;
    const normalized = input.map((entry) =>
      entry instanceof File
        ? { file: entry, kind: inferItemKind(entry.type, entry.name) as TransferItemKind, textContent: undefined }
        : {
            file: entry.file,
            kind: inferItemKind(entry.file.type, entry.file.name, entry.kind),
            textContent: entry.textContent,
          },
    );
    const files = normalized.map((n) => n.file);
    if (this.state.role !== 'sender') {
      throw new Error('Only the sender can send files.');
    }
    if (this.benchmark) {
      throw new Error('Wait for the speed test to finish before sending files.');
    }
    const lanTcp = this.isLanTcpActive();
    const lane0 = this.lanes.get(0);
    if (
      this.state.phase !== 'connected' ||
      (!lanTcp &&
        (!lane0?.controlChannel ||
          lane0.controlChannel.readyState !== 'open' ||
          !lane0.dataChannel ||
          lane0.dataChannel.readyState !== 'open'))
    ) {
      throw new Error('Wait until the encrypted peer connection is open.');
    }
    if (this.state.isBatchInFlight) {
      throw new Error('A file transfer batch is already in progress.');
    }

    const epoch = this.sessionEpoch;
    const localSctpMax = lanTcp ? undefined : sanitizeSctpMaxMessageSize(lane0?.pc.sctp?.maxMessageSize);
    const isWebRtcWan = !lanTcp && this.state.mode === 'wan';
    const rawPreferredChunkSize: ChunkSizeOption =
      this.state.chunkSizePreference === 'auto'
        ? resolveAutoChunkSizeForMode(this.state.mode)
        : isFirefoxBrowser() && this.state.preferredChunkSize > DEFAULT_CHUNK_SIZE
          ? (DEFAULT_CHUNK_SIZE as ChunkSizeOption)
          : this.state.preferredChunkSize;
    const preferredChunkSize: ChunkSizeOption = isWebRtcWan
      ? clampWebRtcWanChunkSize(rawPreferredChunkSize)
      : rawPreferredChunkSize;
    const initialChunkSize = lanTcp
      ? Math.max(1024, preferredChunkSize - CHUNK_HEADER_BYTES)
      : resolveFramedChunkSize(localSctpMax, undefined, preferredChunkSize);
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    const maxLanesForBatch = isWebRtcWan ? WEBRTC_WAN_MAX_LANES : MAX_TURBO_LANES;
    const autoLanes = isWebRtcWan && !this.userCustomizedLanes;
    const farLanes = this.deviceProfile.isMobile ? MOBILE_FAR_LANES : DESKTOP_FAR_LANES;
    const requestedLanes = autoLanes
      ? startingWebRtcLanes(lane0?.rttMs ?? null, farLanes)
      : Math.max(1, Math.min(maxLanesForBatch, this.state.turboLanes));
    const useParallel = shouldOpenParallelLanes(totalBytes, requestedLanes);
    // Keep targetLanes >= active open lanes on Cloud Pipe / LAN TCP so UI never shows "4 / 1".
    const openCount = this.countOpenDataLanes();
    const turboLanes = useParallel ? requestedLanes : 1;
    const effectiveDisplayTargetLanes = lanTcp ? Math.max(turboLanes, openCount) : turboLanes;
    const orderedChannels = this.state.orderedChannels;
    const verifyIntegrity = this.state.verifyIntegrity;

    const batchId = randomId();
    const lanBatchTag = this.nextLanBatchTag;
    this.nextLanBatchTag = (this.nextLanBatchTag % 7) + 1;
    const manifest: FileManifestItem[] = normalized.map(({ file, kind }) => ({
      id: randomId(),
      name: sanitizeFilename(file.name),
      size: file.size,
      type: file.type || 'application/octet-stream',
      totalChunks: computeTotalChunks(file.size, initialChunkSize),
      chunkSize: initialChunkSize,
      ...(kind !== 'file' ? { kind } : {}),
    }));

    const abortController = new AbortController();
    this.activeBatchAbort = abortController;
    this.activeBatchAbortReason = null;
    this.preReconnectPausedBy = null;
    this.lastErrorReason = null;
    this.resetDispatchPipeline();
    this.resetLaneTransferCounters();
    this.laneErrors.clear();
    this.batchSpeedTracker.reset();
    this.peakSpeedTracker.reset();
    this.fileSpeedTrackers.clear();
    const initNow = performance.now();
    this.lastPayloadActivityMs = initNow;
    this.lastUiEmitMs = 0;
    this.slowLaneRecycler.reset();
    this.sctpDeadlockBreaker.reset();
    this.senderReadTracker.reset();
    this.senderReadTracker.record(0, initNow);
    this.senderReadBytes = 0;
    this.compressedRawBytes = 0;
    this.compressedWireBytes = 0;
    this.slowWanSinceMs = null;
    this.turnRelaySinceMs = null;

    const { hashBatchQueue, receivedBatchQueue } = this.createBatchQueues(batchId);
    const batch: ActiveBatchContext = {
      batchId,
      lanBatchTag,
      files: manifest,
      sourceFiles: files,
      turboLanes,
      orderedChannels,
      verifyIntegrity,
      negotiatedChunkSize: initialChunkSize,
      startedAtMs: initNow,
      totalBytes,
      totalEnqueuedBytes: 0,
      enqueuedByFile: new Float64Array(manifest.length),
      discardedBytes: 0,
      drainedBytes: 0,
      ledger: new BatchTransferLedger<TransferItem>(manifest.length),
      lastContiguousByFile: new Map(),
      sentTrackers: new Map(),
      sentFiles: new Set(),
      ackedFiles: new Set(),
      senderHashes: new Map(),
      senderHashSchemes: new Map(),
      receiverCompletions: new Map(),
      finalizedFiles: new Set(),
      statusResolvers: new Map(),
      syncStatusWaiters: new Map(),
      allAckedResolver: null,
      fileOpenedSeen: new Set(),
      receivedBytesFiles: new Set(),
      deferredHashesFlushed: false,
      hashBatchQueue,
      receivedBatchQueue,
    };
    this.batch = batch;
    this.ensureSenderWorker();

    const transferItems: TransferItem[] = manifest.map((item, idx) => ({
      id: item.id,
      fileIndex: idx,
      name: item.name,
      size: item.size,
      type: item.type,
      kind: item.kind ?? 'file',
      ...(normalized[idx]?.textContent !== undefined
        ? { textContent: normalized[idx]!.textContent }
        : {}),
      totalChunks: item.totalChunks,
      bytesTransferred: 0,
      speedBytesPerSec: 0,
      speedMbps: 0,
      etaSec: null,
      status: 'awaiting-acceptance',
    }));

    this.patch({
      transferState: 'offering',
      lastBatchOutcome: null,
      batchActive: true,
      paused: false,
      pausedBy: null,
      receivedClearedAll: false,
      lastCompletedSummary: null,
      transfers: transferItems,
      telemetry: {
        ...emptyTelemetry(turboLanes, orderedChannels, this.state.transportEngine),
        totalBytes,
        activeLanes: this.countOpenDataLanes(),
        targetLanes: effectiveDisplayTargetLanes,
        chunkSizeBytes: initialChunkSize,
        lanes: this.buildLanesTelemetry(effectiveDisplayTargetLanes),
      },
      error: null,
      errorKind: null,
      notice:
        turboLanes > 1
          ? `Waiting for receiver to accept (${turboLanes} parallel lanes ready)...`
          : 'Waiting for receiver to accept files...',
    });

    try {
      batch.offer = {
        type: 'manifest',
        batchId,
        files: manifest,
        ...(turboLanes > 1 ? { turboLanes: Math.min(turboLanes, MAX_TURBO_LANES) } : {}),
        ...(!lanTcp && turboLanes > MAX_TURBO_LANES ? { webrtcLanes: turboLanes } : {}),
        verifyIntegrity,
        preferredChunkSize,
        orderedChannels,
        lanBatchTag,
        ...(localSctpMax !== undefined ? { sctpMaxMessageSize: localSctpMax } : {}),
      };
      this.sendControl(batch.offer);

      const decision = await this.waitForControl(
        (
          msg,
        ): msg is Extract<ControlMessage, { type: 'accept' | 'decline' | 'cancel' }> =>
          (msg.type === 'accept' || msg.type === 'decline' || msg.type === 'cancel') &&
          msg.batchId === batchId,
        abortController.signal,
      );
      batch.offer = undefined;

      if (decision.type === 'decline') {
        this.patch({
          transferState: 'ready',
          lastBatchOutcome: 'declined',
          batchActive: false,
          paused: false,
          pausedBy: null,
          notice: 'Receiver declined the transfer.',
          transfers: [],
        });
        return 'declined';
      }

      if (decision.type === 'cancel') {
        this.patch({
          transferState: 'ready',
          lastBatchOutcome: 'cancelled',
          batchActive: false,
          paused: false,
          pausedBy: null,
          notice: 'Transfer cancelled by receiver.',
          transfers: [],
        });
        return 'cancelled';
      }

      // Negotiate safe framed chunk size honoring preferredChunkSize and both peer limits.
      const localMax = lanTcp ? undefined : sanitizeSctpMaxMessageSize(lane0?.pc.sctp?.maxMessageSize);
      const remoteMax = lanTcp ? undefined : sanitizeSctpMaxMessageSize(decision.sctpMaxMessageSize);
      const computedSafe = lanTcp
        ? Math.max(1024, preferredChunkSize - CHUNK_HEADER_BYTES)
        : resolveFramedChunkSize(localMax, remoteMax, preferredChunkSize);
      const negotiatedChunkSize =
        typeof decision.negotiatedChunkSize === 'number' &&
        decision.negotiatedChunkSize >= 1024
          ? Math.min(computedSafe, decision.negotiatedChunkSize)
          : computedSafe;

      const isSequentialStream = decision.sequentialStream === true;
      const effectiveOrderedChannels = isSequentialStream ? true : orderedChannels;
      const effectiveTurboLanes = isSequentialStream
        ? Math.max(1, Math.min(turboLanes, decision.maxLanes ?? (isFirefoxBrowser() ? 2 : 4)))
        : lanTcp
          ? Math.max(turboLanes, this.countOpenDataLanes())
          : turboLanes;

      batch.sequentialStream = isSequentialStream;
      batch.orderedChannels = effectiveOrderedChannels;
      batch.turboLanes = effectiveTurboLanes;
      this.laneScaler =
        autoLanes && useParallel && !isSequentialStream
          ? new LaneScaler(this.deviceProfile.isMobile ? MOBILE_FAR_LANES : WEBRTC_MAX_LANES)
          : null;
      batch.negotiatedChunkSize = negotiatedChunkSize;
      batch.files = files.map((file, idx) => ({
        ...manifest[idx],
        chunkSize: negotiatedChunkSize,
        totalChunks: computeTotalChunks(file.size, negotiatedChunkSize),
      }));

      const nowStart = performance.now();
      batch.startedAtMs = nowStart;
      this.resetLaneTransferCounters(nowStart);
      for (let i = 0; i < batch.files.length; i++) {
        const meta = batch.files[i];
        batch.sentTrackers.set(i, new ChunkTracker(meta.totalChunks));
        batch.ledger.setBytes(i, 0);
        const tracker = createSpeedTracker();
        tracker.record(0, nowStart);
        this.fileSpeedTrackers.set(i, tracker);
      }

      this.batchSpeedTracker.reset();
      this.batchSpeedTracker.record(0, nowStart);
      this.lastPayloadActivityMs = nowStart;

      this.patch({
        transferState: 'transferring',
        notice: null,
        telemetry: {
          ...this.state.telemetry,
          chunkSizeBytes: negotiatedChunkSize,
          targetLanes: effectiveTurboLanes,
          orderedChannels: effectiveOrderedChannels,
          channelMode: channelModeLabel(
            effectiveOrderedChannels,
            this.state.transportEngine,
          ),
          activeLanes: this.countOpenDataLanes(),
          drainedBytes: 0,
          lanes: this.buildLanesTelemetry(effectiveTurboLanes),
        },
        transfers: this.state.transfers.map((item, idx) => ({
          ...item,
          totalChunks: batch.files[idx]?.totalChunks ?? item.totalChunks,
          status: 'transferring',
          bytesTransferred: 0,
          speedBytesPerSec: 0,
          speedMbps: 0,
          etaSec: null,
        })),
      });

      this.startStallWatchdog(epoch);

      for (let offset = 0; offset < batch.files.length; offset += CONTROL_BATCH_SIZE) {
        const slice = batch.files.slice(offset, offset + CONTROL_BATCH_SIZE);
        this.sendControl({
          type: 'file-start-batch',
          batchId,
          items: slice.map((meta, idx) => ({
            fileId: meta.id,
            fileIndex: offset + idx,
            chunkSize: meta.chunkSize,
            totalChunks: meta.totalChunks,
          })),
        });
      }

      if (lanTcp) {
        // Direct worker-to-worker 512 KB AES-256-GCM TCP streaming (zero main-thread hops).
        this.postSender({
          type: 'lan-enqueue-files',
          batchTag: lanBatchTag,
          files: files.map((file, fileIndex) => ({
            fileIndex,
            file,
            verifyIntegrity,
            compressionEnabled: this.state.compressionEnabled,
            ...(isSequentialStream
              ? {
                  sequentialStream: true,
                  initialStreamWindowBytes: SW_STREAM_WINDOW_BYTES,
                }
              : {}),
          })),
        });
      } else {
        // Enqueue ALL files upfront in worker for WebRTC chunk pipeline.
        for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
          this.postSender({
            type: 'enqueue-file',
            fileIndex,
            file: files[fileIndex],
            chunkSize: negotiatedChunkSize,
            verifyIntegrity,
            compressionEnabled: this.state.compressionEnabled,
            ...(isSequentialStream
              ? {
                  sequentialStream: true,
                  initialStreamWindowBytes: SW_STREAM_WINDOW_BYTES,
                }
              : {}),
          });
        }

        // On WebRTC, stagger-open auxiliary pre-negotiated lanes BEFORE saturating Lane 0.
        if (effectiveTurboLanes > 1) {
          const openPromise = this.openAuxiliaryTurboLanes(effectiveTurboLanes, epoch);
          await Promise.race([
            openPromise,
            new Promise<void>((resolve) => {
              window.setTimeout(resolve, AUX_LANE_PREWARM_WAIT_MS);
            }),
          ]);
        }

        if (this.state.transferState === 'transferring' && !abortController.signal.aborted) {
          this.maybePullFromWorker(true);
        }
      }

      await new Promise<void>((resolve, reject) => {
        if (batch.ackedFiles.size >= batch.files.length) {
          resolve();
          return;
        }
        const onAbort = () => {
          batch.allAckedResolver = null;
          reject(new Error('Transfer cancelled.'));
        };
        if (abortController.signal.aborted) {
          onAbort();
          return;
        }
        abortController.signal.addEventListener('abort', onAbort, { once: true });
        batch.allAckedResolver = () => {
          abortController.signal.removeEventListener('abort', onAbort);
          resolve();
        };
      });

      this.stopStallWatchdog();
      batch.hashBatchQueue.flush();
      const flushed = batch.ledger.flush(this.state.transfers, performance.now(), UI_UPDATE_INTERVAL_MS, true);
      const completeMsg: ControlMessage = { type: 'transfer-complete', batchId };
      if (this.state.transportEngine === 'cloud-pipe') {
        try {
          this.sendControl(completeMsg);
        } catch {
          // Ignore if pipe socket already closed; dc0 fallback below delivers it.
        }
        const dc0 = this.lanes.get(0)?.controlChannel;
        if (dc0?.readyState === 'open') {
          try {
            dc0.send(JSON.stringify(completeMsg));
          } catch {
            // Ignore; receiver safety timer also completes once all files verify.
          }
        }
      } else {
        this.sendControl(completeMsg);
      }
      if (!lanTcp) {
        this.closeAuxiliaryLanes();
      }

      const elapsedSec = Math.max((performance.now() - batch.startedAtMs) / 1000, 0.01);
      const avgSpeedBytesPerSec = totalBytes / elapsedSec;
      const peakSnap = this.peakSpeedTracker.getSnapshot();
      const finalTransfers = flushed.items;
      const allVerified = finalTransfers.every((t) => t.sha256Verified === true);
      const transportVerifiedOnly =
        !allVerified &&
        finalTransfers.every((t) => t.sha256Verified === true || t.hashScheme === 'transport-only');
      const summary: BatchSummary = {
        totalFiles: files.length,
        totalBytes,
        elapsedSec,
        avgSpeedBytesPerSec,
        avgSpeedMbps: (avgSpeedBytesPerSec * 8) / 1_000_000,
        allVerified: allVerified || transportVerifiedOnly,
        ...(transportVerifiedOnly ? { transportVerifiedOnly: true } : {}),
        savedDirectly: false,
        routeKind: this.state.security.routeKind,
        transportEngine: this.state.transportEngine,
      };
      this.patch({
        transferState: 'completed',
        lastBatchOutcome: 'completed',
        batchActive: false,
        paused: false,
        pausedBy: null,
        lastCompletedSummary: summary,
        transfers: finalTransfers,
        telemetry: {
          ...this.state.telemetry,
          speedBytesPerSec: 0,
          speedMbps: 0,
          peakSpeedBytesPerSec: Math.max(peakSnap.bytesPerSec, avgSpeedBytesPerSec),
          peakSpeedMbps: Math.max(peakSnap.mbps, summary.avgSpeedMbps),
          avgSpeedBytesPerSec,
          avgSpeedMbps: summary.avgSpeedMbps,
          bytesTransferred: totalBytes,
          drainedBytes: totalBytes,
          totalBytes,
          etaSec: 0,
          activeLanes: this.countOpenDataLanes(),
          lanes: this.buildLanesTelemetry(turboLanes),
        },
        notice: null,
      });
      // Release WebRTC sender worker slab pools immediately after batch completes.
      if (!lanTcp && this.senderWorker) {
        try {
          this.senderWorker.postMessage({ type: 'dispose' } satisfies SenderWorkerCommand);
          this.senderWorker.terminate();
        } catch {
          // Ignore.
        }
        this.senderWorker = null;
        this.senderWorkerTerminated = true;
      }
      return 'completed';
    } catch (err) {
      // If cancelTransfer() or disconnect() already tore down this batch, do not overwrite UI state.
      if (this.batch !== batch) {
        return this.activeBatchAbortReason === 'peer-cancel' ? 'cancelled' : this.state.lastBatchOutcome ?? undefined;
      }
      const abortReason = this.activeBatchAbortReason;
      const isUserOrPeerCancel = abortReason === 'user-cancel' || abortReason === 'peer-cancel';
      const fallbackError =
        this.lastErrorReason ??
        this.state.error ??
        (err instanceof Error ? err.message : 'Transfer failed.');
      const message = fallbackError;
      if (lanTcp) {
        this.postSender({ type: 'lan-cancel' });
      } else {
        this.postSender({ type: 'cancel' });
      }
      this.closeAuxiliaryLanes();
      const stayConnected = this.isPrimaryTransportOpen();
      if (isUserOrPeerCancel) {
        this.patch({
          transferState: stayConnected ? 'ready' : 'idle',
          lastBatchOutcome: 'cancelled',
          batchActive: false,
          paused: false,
          pausedBy: null,
          error: null,
          errorKind: null,
          notice: abortReason === 'peer-cancel' ? 'Transfer cancelled by peer.' : 'Transfer cancelled.',
          telemetry: {
            ...this.state.telemetry,
            speedBytesPerSec: 0,
            speedMbps: 0,
            activeLanes: this.countOpenDataLanes(),
            lanes: this.buildLanesTelemetry(turboLanes),
          },
          transfers: this.state.transfers.filter((item) => item.status === 'completed'),
        });
        return 'cancelled';
      }
      this.lastErrorReason = message;
      this.patch({
        transferState: 'error',
        lastBatchOutcome: 'error',
        batchActive: false,
        paused: false,
        pausedBy: null,
        error: message,
        notice: null,
        telemetry: {
          ...this.state.telemetry,
          speedBytesPerSec: 0,
          speedMbps: 0,
          activeLanes: this.countOpenDataLanes(),
          lastErrorReason: message,
          lanes: this.buildLanesTelemetry(turboLanes),
        },
        transfers: this.state.transfers.map((item) =>
          item.status === 'completed'
            ? item
            : {
                ...item,
                status: 'failed',
                speedBytesPerSec: 0,
                speedMbps: 0,
                etaSec: null,
                error: message,
              },
        ),
      });
      return 'error';
    } finally {
      batch.hashBatchQueue.clear();
      batch.receivedBatchQueue.clear();
      batch.ledger.clear();
      this.stopStallWatchdog();
      this.resetDispatchPipeline();
      this.activeBatchAbortReason = null;
      if (this.activeBatchAbort === abortController) {
        this.activeBatchAbort = null;
      }
      if (this.batch === batch) {
        this.batch = null;
      }
    }
  }

  async runSpeedBenchmark(requestedEngine?: 'webrtc' | 'cloud-pipe'): Promise<void> {
    if (this.state.role !== 'sender') {
      throw new Error('Only the sender can start the speed test.');
    }
    if (requestedEngine === 'cloud-pipe' && !this.isLanTcpActive()) {
      await this.boostToCloudPipe();
    }
    const lanTcp = this.isLanTcpActive();
    const lane0 = this.lanes.get(0);
    if (
      this.state.phase !== 'connected' ||
      (!lanTcp &&
        (!lane0?.controlChannel ||
          lane0.controlChannel.readyState !== 'open' ||
          !lane0.dataChannel ||
          lane0.dataChannel.readyState !== 'open'))
    ) {
      throw new Error('Connect to a peer before running the speed test.');
    }
    if (this.state.batchActive || this.benchmark) return;

    const epoch = this.sessionEpoch;
    const localSctpMax = lanTcp ? undefined : sanitizeSctpMaxMessageSize(lane0?.pc.sctp?.maxMessageSize);
    const isWebRtcWanBench = !lanTcp && this.state.mode === 'wan';
    const benchPreferredChunk = isWebRtcWanBench
      ? clampWebRtcWanChunkSize(this.state.preferredChunkSize)
      : this.state.preferredChunkSize;
    const chunkSize = lanTcp
      ? Math.max(1024, this.state.preferredChunkSize - CHUNK_HEADER_BYTES)
      : resolveFramedChunkSize(localSctpMax, undefined, benchPreferredChunk);
    const targetLanes = isWebRtcWanBench
      ? Math.min(WEBRTC_WAN_MAX_LANES, this.state.turboLanes)
      : this.state.turboLanes;
    const batchId = randomId();
    const totalBytes = BENCHMARK_TOTAL_BYTES;

    const pattern = new Uint8Array(chunkSize);
    for (let i = 0; i < pattern.length; i++) {
      pattern[i] = i & 0xff;
    }
    const frames: ArrayBuffer[] = [];
    for (let i = 0; i < BENCHMARK_POOL_SIZE; i++) {
      frames.push(encodeChunkFrame(BENCHMARK_FILE_INDEX, i, pattern));
    }
    const remainder = totalBytes % chunkSize;
    const tailFrame =
      remainder > 0
        ? encodeChunkFrame(BENCHMARK_FILE_INDEX, BENCHMARK_POOL_SIZE, pattern.subarray(0, remainder))
        : null;

    const abortController = new AbortController();
    const startMs = performance.now();
    this.laneErrors.clear();
    this.resetLaneTransferCounters(startMs);
    this.batchSpeedTracker.reset();
    this.batchSpeedTracker.record(0, startMs);
    this.lastUiEmitMs = 0;

    const bench: ActiveBenchmarkContext = {
      batchId,
      role: 'sender',
      targetLanes,
      chunkSize,
      totalBytes,
      enqueuedBytes: 0,
      drainedBytes: 0,
      bytesReceived: 0,
      startedAtMs: startMs,
      doneSent: false,
      frames,
      tailFrame,
      tailPayloadLength: remainder,
      rrCursor: 0,
      abortController,
    };
    this.benchmark = bench;

    this.patch({
      benchmark: {
        status: 'running',
        totalBytes,
        bytesTransferred: 0,
        speedBytesPerSec: 0,
        speedMbps: 0,
        elapsedMs: 0,
        laneBreakdown: [],
      },
      telemetry: {
        ...this.state.telemetry,
        targetLanes,
        chunkSizeBytes: chunkSize,
        activeLanes: this.countOpenDataLanes(),
        lanes: this.buildLanesTelemetry(targetLanes),
      },
    });

    try {
      this.sendControl({
        type: 'benchmark-start',
        batchId,
        totalBytes,
        chunkSize,
      });

      const readyOrCancel = await this.waitForControl(
        (
          msg,
        ): msg is Extract<ControlMessage, { type: 'benchmark-ready' | 'benchmark-cancel' }> =>
          (msg.type === 'benchmark-ready' || msg.type === 'benchmark-cancel') &&
          msg.batchId === batchId,
        abortController.signal,
      );
      if (readyOrCancel.type === 'benchmark-cancel') {
        this.patch({ benchmark: emptyBenchmark() });
        return;
      }

      bench.startedAtMs = performance.now();
      this.resetLaneTransferCounters(bench.startedAtMs);
      this.batchSpeedTracker.reset();
      this.batchSpeedTracker.record(0, bench.startedAtMs);

      // Spin up any missing auxiliary WebRTC lanes before pumping benchmark frames.
      if (!lanTcp && targetLanes > 1) {
        const openPromise = this.openAuxiliaryTurboLanes(targetLanes, epoch);
        await Promise.race([
          openPromise,
          new Promise<void>((resolve) => {
            window.setTimeout(resolve, AUX_LANE_PREWARM_WAIT_MS);
          }),
        ]);
      }

      if (lanTcp) {
        this.postSender({ type: 'lan-benchmark-start', totalBytes });
      } else {
        this.pumpBenchmark();
      }

      const doneOrCancel = await this.waitForControl(
        (
          msg,
        ): msg is Extract<ControlMessage, { type: 'benchmark-done' | 'benchmark-cancel' }> =>
          (msg.type === 'benchmark-done' || msg.type === 'benchmark-cancel') &&
          msg.batchId === batchId,
        abortController.signal,
      );

      if (doneOrCancel.type === 'benchmark-cancel') {
        this.patch({ benchmark: emptyBenchmark() });
        return;
      }

      const elapsedMs = Math.max(1, doneOrCancel.elapsedMs);
      const sustainedBytesPerSec = doneOrCancel.bytesReceived / (elapsedMs / 1000);
      const sustainedMbps = (sustainedBytesPerSec * 8) / 1_000_000;
      const laneBreakdown = this.buildBenchmarkLaneBreakdown(performance.now());

      this.patch({
        benchmark: {
          status: 'completed',
          totalBytes,
          bytesTransferred: doneOrCancel.bytesReceived,
          speedBytesPerSec: sustainedBytesPerSec,
          speedMbps: sustainedMbps,
          elapsedMs,
          laneBreakdown,
        },
        telemetry: {
          ...this.state.telemetry,
          speedBytesPerSec: 0,
          speedMbps: 0,
          activeLanes: this.countOpenDataLanes(),
          lanes: this.buildLanesTelemetry(targetLanes),
        },
      });
    } catch (err) {
      if (abortController.signal.aborted) {
        this.patch({ benchmark: emptyBenchmark() });
      } else {
        this.patch({
          benchmark: {
            ...this.state.benchmark,
            status: 'error',
            error: err instanceof Error ? err.message : 'Speed test failed.',
          },
        });
      }
    } finally {
      for (const lane of this.lanes.values()) {
        this.cancelLaneDrain(lane);
      }
      if (this.benchmark === bench) {
        this.benchmark = null;
      }
      this.closeAuxiliaryLanes();
    }
  }

  stopSpeedBenchmark(): void {
    const active = this.benchmark;
    if (!active) return;
    try {
      this.sendControl({ type: 'benchmark-cancel', batchId: active.batchId });
    } catch {
      // Ignore if control channel closed.
    }
    active.abortController.abort();
    if (this.isLanTcpActive() && this.state.role === 'sender') {
      this.postSender({ type: 'lan-benchmark-stop' });
    }
    if (this.state.role === 'receiver') {
      this.stopBenchmarkQueryTimer();
      this.postReceiver({ type: 'reset-benchmark' });
    }
    this.benchmark = null;
    this.closeAuxiliaryLanes();
    this.patch({
      benchmark: emptyBenchmark(),
      telemetry: {
        ...this.state.telemetry,
        speedBytesPerSec: 0,
        speedMbps: 0,
        activeLanes: this.countOpenDataLanes(),
        lanes: this.buildLanesTelemetry(this.state.turboLanes),
      },
    });
  }

  async acceptOffer(): Promise<void> {
    if (this.acceptInFlight) return;
    const offer = this.state.pendingOffer;
    if (!offer || this.state.role !== 'receiver') return;
    this.acceptInFlight = true;

    try {
    // Invoke File System Access API picker synchronously within the Accept user gesture.
    let fsaHandles: FileSystemFileHandle[] | undefined;
    const picked = await pickFsaHandlesForOffer(offer.files);
    if (picked.status === 'cancelled') {
      return;
    }
    this.swStreamFallbackActive = false;
    // Browser storage can be far smaller than the disk, and in a private window it is memory.
    const quota =
      picked.status !== 'picked' && isBrowserSecureContext()
        ? await estimateStorageQuota(offer.totalSize)
        : null;
    const canReserve = (bytes: number): Promise<boolean> =>
      quota === null || bytes < STORAGE_PROBE_MIN_BYTES
        ? Promise.resolve(true)
        : canReserveBrowserStorage(bytes);
    const refusedByBrowserStorage = !(await canReserve(offer.totalSize * STORAGE_PROBE_MARGIN));
    // The sender may cancel while this waits.
    if (this.state.pendingOffer?.batchId !== offer.batchId) return;
    const tooBigForBrowserStorage =
      refusedByBrowserStorage ||
      (quota !== null &&
        quota.availableBytes !== null &&
        offer.totalSize > quota.availableBytes * MAX_BROWSER_STORAGE_SHARE);
    if (picked.status === 'picked') {
      fsaHandles = picked.handles;
    } else if (offer.totalSize > SAFE_MEMORY_LIMIT_BYTES || tooBigForBrowserStorage) {
      const secure = isBrowserSecureContext();
      const host = typeof window !== 'undefined' ? window.location?.host : undefined;
      if (!secure) {
        const message = buildStorageUnavailableMessage({
          isSecureContext: false,
          host,
        });
        console.error('[Starlink][Storage] Refused >500 MB accept over insecure HTTP:', {
          totalSize: offer.totalSize,
          host,
        });
        // Set storageBlockedReason ONLY on pendingOffer (do NOT duplicate into `error`).
        this.patch({
          storageBackend: 'memory',
          error: null,
          pendingOffer: {
            ...offer,
            storageBlockedReason: message,
          },
          telemetry: {
            ...this.state.telemetry,
            storageFallbackReason: message,
          },
        });
        return;
      }

      // Tier 2: Check OPFS inside the secure context.
      const tempCheck = await getFluxDropTempDirWithReason(undefined, true);
      if (!tempCheck.dir || tooBigForBrowserStorage) {
        const diagnostic =
          (tempCheck.dir &&
            (quota?.warning ?? 'This browser window cannot store files this large. Try a normal window.')) ||
          buildStorageUnavailableMessage({
            isSecureContext: true,
            host,
            opfsReason: tempCheck.reason,
          });
        // Tier 3: Try Service Worker Direct-to-Downloads stream (Firefox Private / Incognito).
        const swReady = await isSwStreamReady();
        if (this.state.pendingOffer?.batchId !== offer.batchId) return;
        if (swReady) {
          this.swStreamFallbackActive = true;
          this.patch({
            storageBackend: 'sw-stream',
            error: null,
            storageStatusNote: 'Saving straight to your Downloads folder.',
            telemetry: {
              ...this.state.telemetry,
              storageFallbackReason: diagnostic,
            },
          });
        } else if (
          tempCheck.dir
            ? quota?.sufficient === false || !(await canReserve(offer.totalSize))
            : offer.totalSize > SAFE_MEMORY_LIMIT_BYTES
        ) {
          const message = `${diagnostic} Stream-to-Downloads fallback is also unavailable in this window.`;
          console.error('[Starlink][Storage] Refused >500 MB accept (OPFS & SW unavailable):', {
            totalSize: offer.totalSize,
            opfsReason: tempCheck.reason,
          });
          this.patch({
            storageBackend: 'memory',
            error: null,
            pendingOffer: {
              ...offer,
              storageBlockedReason: message,
            },
            telemetry: {
              ...this.state.telemetry,
              storageFallbackReason: tempCheck.reason ?? diagnostic,
            },
          });
          return;
        }
      }
    }

    const lanTcp = this.isLanTcpActive();
    const lane0 = this.lanes.get(0);
    const localSctpMax = lanTcp ? undefined : sanitizeSctpMaxMessageSize(lane0?.pc.sctp?.maxMessageSize);
    const remoteSctpMax = lanTcp ? undefined : sanitizeSctpMaxMessageSize(offer.sctpMaxMessageSize);
    const isWebRtcWan = !lanTcp && this.state.mode === 'wan';
    const rawOfferPref =
      isFirefoxBrowser() &&
      (offer.preferredChunkSize === undefined || offer.preferredChunkSize > DEFAULT_CHUNK_SIZE)
        ? DEFAULT_CHUNK_SIZE
        : offer.preferredChunkSize;
    const cappedOfferPref = isWebRtcWan
      ? clampWebRtcWanChunkSize(rawOfferPref)
      : rawOfferPref;
    const negotiatedChunkSize = lanTcp
      ? Math.max(1024, (offer.preferredChunkSize ?? this.state.preferredChunkSize) - CHUNK_HEADER_BYTES)
      : resolveFramedChunkSize(localSctpMax, remoteSctpMax, cappedOfferPref);
    const verifyIntegrity = offer.verifyIntegrity;
    const sequentialStream = !fsaHandles && this.swStreamFallbackActive;
    const rawEffectiveLanes = isWebRtcWan
      ? Math.min(offer.turboLanes, WEBRTC_WAN_MAX_LANES)
      : offer.turboLanes;
    const effectiveMaxLanes = sequentialStream
      ? isFirefoxBrowser()
        ? Math.min(rawEffectiveLanes, 2)
        : Math.min(rawEffectiveLanes, 4)
      : rawEffectiveLanes;
    const orderedChannels = sequentialStream
      ? true
      : (offer.orderedChannels ?? this.state.orderedChannels);

    const negotiatedFiles: FileManifestItem[] = offer.files.map((f) => ({
      ...f,
      chunkSize: negotiatedChunkSize,
      totalChunks: computeTotalChunks(f.size, negotiatedChunkSize),
    }));

    this.ensureReceiverWorker();
    this.revokeDownloadUrlsAndDeleteOpfs();
    this.postReceiver({
      type: 'set-lan-batch-tag',
      batchTag: offer.lanBatchTag ?? null,
    });
    this.laneErrors.clear();
    this.batchSpeedTracker.reset();
    this.peakSpeedTracker.reset();
    this.fileSpeedTrackers.clear();
    const startMs = performance.now();
    this.resetLaneTransferCounters(startMs);
    this.batchSpeedTracker.record(0, startMs);
    this.lastPayloadActivityMs = startMs;
    this.lastUiEmitMs = 0;

    const ledger = new BatchTransferLedger<TransferItem>(negotiatedFiles.length);
    for (let i = 0; i < negotiatedFiles.length; i++) {
      ledger.setBytes(i, 0);
      const tracker = createSpeedTracker();
      tracker.record(0, startMs);
      this.fileSpeedTrackers.set(i, tracker);
    }

    const { hashBatchQueue, receivedBatchQueue } = this.createBatchQueues(offer.batchId);
    this.batch = {
      batchId: offer.batchId,
      lanBatchTag: offer.lanBatchTag,
      files: negotiatedFiles,
      fsaHandles,
      turboLanes: effectiveMaxLanes,
      orderedChannels,
      sequentialStream,
      verifyIntegrity,
      negotiatedChunkSize,
      startedAtMs: startMs,
      totalBytes: offer.totalSize,
      totalEnqueuedBytes: 0,
      enqueuedByFile: new Float64Array(negotiatedFiles.length),
      discardedBytes: 0,
      drainedBytes: 0,
      ledger,
      lastContiguousByFile: new Map(),
      sentTrackers: new Map(),
      sentFiles: new Set(),
      ackedFiles: new Set(),
      senderHashes: new Map(),
      senderHashSchemes: new Map(),
      receiverCompletions: new Map(),
      finalizedFiles: new Set(),
      statusResolvers: new Map(),
      syncStatusWaiters: new Map(),
      allAckedResolver: null,
      fileOpenedSeen: new Set(),
      receivedBytesFiles: new Set(),
      deferredHashesFlushed: false,
      hashBatchQueue,
      receivedBatchQueue,
    };
    this.startStallWatchdog(this.sessionEpoch);

    const transfers: TransferItem[] = negotiatedFiles.map((file, idx) => ({
      id: file.id,
      fileIndex: idx,
      name: file.name,
      size: file.size,
      type: file.type,
      kind: inferItemKind(file.type, file.name, file.kind),
      totalChunks: file.totalChunks,
      bytesTransferred: 0,
      speedBytesPerSec: 0,
      speedMbps: 0,
      etaSec: null,
      status: 'queued',
    }));

    this.patch({
      transferState: 'offering',
      pendingOffer: null,
      batchActive: true,
      paused: false,
      pausedBy: null,
      receivedClearedAll: false,
      orderedChannels,
      lastCompletedSummary: null,
      storageBackend: fsaHandles
        ? 'fsa'
        : this.swStreamFallbackActive
          ? 'sw-stream'
          : detectStorageBackend(),
      transfers,
      telemetry: {
        ...emptyTelemetry(effectiveMaxLanes, orderedChannels, this.state.transportEngine),
        totalBytes: offer.totalSize,
        activeLanes: this.countOpenDataLanes(),
        targetLanes: effectiveMaxLanes,
        chunkSizeBytes: negotiatedChunkSize,
        storageFallbackReason: this.swStreamFallbackActive
          ? this.state.telemetry.storageFallbackReason ?? null
          : null,
        lanes: this.buildLanesTelemetry(effectiveMaxLanes),
      },
      error: null,
      errorKind: null,
      notice: null,
    });

    try {
      const acceptance: Extract<ControlMessage, { type: 'accept' }> = {
        type: 'accept',
        batchId: offer.batchId,
        ...(localSctpMax !== undefined ? { sctpMaxMessageSize: localSctpMax } : {}),
        negotiatedChunkSize,
        ...(sequentialStream ? { sequentialStream: true, maxLanes: effectiveMaxLanes } : {}),
      };
      this.batch.acceptance = acceptance;
      this.sendControl(acceptance);
      this.patch({ transferState: 'transferring' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to accept transfer.';
      this.lastErrorReason = msg;
      this.batch = null;
      this.stopStallWatchdog();
      this.patch({
        transferState: 'error',
        lastBatchOutcome: 'error',
        batchActive: false,
        error: msg,
      });
    }
    } finally {
      this.acceptInFlight = false;
    }
  }

  declineOffer(): void {
    const offer = this.state.pendingOffer;
    if (!offer || this.state.role !== 'receiver') return;
    this.patch({
      transferState: this.isPrimaryTransportOpen() ? 'ready' : 'idle',
      lastBatchOutcome: 'declined',
      pendingOffer: null,
      notice: 'Declined incoming file transfer.',
    });
    try {
      this.sendControl({ type: 'decline', batchId: offer.batchId });
    } catch {
      // Ignore if channel already closed.
    }
  }

  pauseTransfer(): void {
    if (!this.batch || this.state.transferState !== 'transferring') return;
    const activeBatch = this.batch;
    this.setPausedState('local');
    if (this.state.role === 'sender') {
      if (this.isLanTcpActive()) {
        this.postSender({ type: 'lan-pause' });
      } else {
        this.postSender({ type: 'pause' });
      }
    }
    const seq = ++this.pauseSeq;
    // A busy data link can hold a control message for seconds, so signaling carries it too.
    this.sendTransportSignal({ action: 'pause', batchId: activeBatch.batchId, seq });
    try {
      this.sendControl({
        type: 'pause',
        batchId: activeBatch.batchId,
        seq,
        reason: 'Paused by user',
      });
    } catch {
      // Ignore if temporarily disconnected.
    }
  }

  async resumeTransfer(): Promise<void> {
    if (!this.batch || this.state.transferState !== 'paused') return;
    const activeBatch = this.batch;
    const epoch = this.sessionEpoch;
    if (!this.isPrimaryTransportOpen()) {
      this.preReconnectPausedBy = null;
      this.triggerAutoResume(epoch);
      return;
    }
    try {
      this.preReconnectPausedBy = null;
      this.clearPausedState();
      this.lastPayloadActivityMs = performance.now();
      this.batchSpeedTracker.reset();
      this.batchSpeedTracker.record(
        this.state.role === 'sender'
          ? activeBatch.drainedBytes
          : this.computeTotalTransferred(activeBatch),
        this.lastPayloadActivityMs,
      );
      const seq = ++this.pauseSeq;
      this.sendTransportSignal({ action: 'resume', batchId: activeBatch.batchId, seq });
      this.sendControl({ type: 'resume', batchId: activeBatch.batchId, seq });
      if (this.state.role === 'receiver') {
        await this.sendResumeForUnfinishedFiles(activeBatch);
      } else if (this.isLanTcpActive()) {
        this.postSender({ type: 'lan-resume' });
      } else {
        this.postSender({ type: 'resume' });
        this.dispatchQueuedFrames();
        this.maybePullFromWorker(true);
      }
    } catch (err) {
      this.lastErrorReason = err instanceof Error ? err.message : 'Unable to resume transfer.';
      this.triggerAutoResume(epoch);
    }
  }

  cancelTransfer(): void {
    const batchId = this.batch?.batchId ?? this.state.pendingOffer?.batchId;
    const cancel: ControlMessage | null = batchId
      ? { type: 'cancel', batchId, reason: 'Cancelled by user' }
      : null;
    // A busy data link can hold a control message for seconds, so signaling carries it too.
    // Whichever copy arrives second names a batch that is already gone.
    if (batchId) this.sendTransportSignal({ action: 'cancel', batchId });

    const stayConnected =
      this.isPrimaryTransportOpen() &&
      this.state.role !== null &&
      this.state.transferState !== 'idle';
    if (stayConnected) {
      // The page resets first: sending on a congested channel can block for a while.
      this.instantCancelBatchInSession('Transfer cancelled.', 'cancelled');
      if (cancel) this.trySendControl(cancel);
      return;
    }

    if (cancel) this.trySendControl(cancel);
    this.instantAbortAndReset('Transfer cancelled.');
  }

  private instantCancelBatchInSession(
    notice: string,
    outcome: 'cancelled' | 'declined' = 'cancelled',
  ): void {
    const opfsSessionId = this.opfsSessionId;
    const abortCtrl = this.activeBatchAbort;
    this.activeBatchAbort = null;
    this.activeBatchAbortReason = 'user-cancel';
    if (this.batch) {
      this.batch.hashBatchQueue.clear();
      this.batch.receivedBatchQueue.clear();
      this.batch.ledger.clear();
      this.batch = null;
    }
    this.benchmark?.abortController.abort();
    this.benchmark = null;
    this.stopStallWatchdog();
    this.stopBenchmarkQueryTimer();
    this.clearReconnectTimers();
    this.preReconnectPausedBy = null;
    this.reconnectAttempt = 0;
    this.pendingReceiverFrames.length = 0;
    this.receiverBatchScheduled = false;
    this.resetDispatchPipeline();
    this.lanLastObservedTxBytes = 0;
    this.lanLastObservedRxBytes = 0;
    this.lastFinalizingStartMs = null;
    this.slowLaneRecycler.reset();
    this.sctpDeadlockBreaker.reset();
    this.batchSpeedTracker.reset();
    this.peakSpeedTracker.reset();
    this.fileSpeedTrackers.clear();

    abortCtrl?.abort();

    const wasCloudPipe = this.state.transportEngine === 'cloud-pipe';
    const webrtcLane0 = this.lanes.get(0);
    const hasOpenWebRtcLane0 =
      webrtcLane0?.controlChannel?.readyState === 'open' &&
      webrtcLane0?.dataChannel?.readyState === 'open';
    const canRevertToWebRtc = wasCloudPipe && hasOpenWebRtcLane0;
    if (canRevertToWebRtc) {
      // Tear down Port-443 Cloud Pipe relay sockets completely on cancel when WebRTC lane 0
      // is healthy so zero stale TCP slabs can contaminate a subsequent transfer.
      if (this.state.role === 'sender') {
        this.postSender({ type: 'lan-cancel' });
        this.postSender({ type: 'lan-close' });
      } else {
        this.postReceiver({ type: 'abort-all' });
        this.postReceiver({ type: 'lan-close' });
      }
      this.lanWorkerReady = false;
      this.lanTcpLaneStates.clear();
      this.closeAuxiliaryLanes();
    } else if (this.state.role === 'sender' && this.lanTcpLaneStates.size > 0 && this.isLanTcpActive()) {
      // Keep active LAN TCP / Cloud Pipe sockets open when WebRTC lane 0 is unavailable;
      // lanBatchEpoch + 3-bit batchTag isolation drops any stale in-flight slabs.
      this.postSender({ type: 'lan-cancel' });
    } else if (this.isLanTcpActive()) {
      this.postReceiver({ type: 'abort-all' });
    } else {
      this.hardTerminateWorkers();
      this.closeAuxiliaryLanes();
    }

    for (const done of this.streamSwitchReadyWaiters.values()) done();
    this.streamSwitchReadyWaiters.clear();

    this.abortAllSwStreams('Transfer cancelled.');
    this.openedSwFiles.clear();
    this.failedSwFiles.clear();
    for (const timer of this.opfsDeleteTimers.values()) {
      window.clearTimeout(timer);
    }
    this.opfsDeleteTimers.clear();

    const retainedTransfers: TransferItem[] = [];
    for (const item of this.state.transfers) {
      if (item.status === 'completed') {
        retainedTransfers.push(item);
      } else {
        if (item.downloadUrl) URL.revokeObjectURL(item.downloadUrl);
        if (item.previewUrl && item.previewUrl !== item.downloadUrl) {
          URL.revokeObjectURL(item.previewUrl);
        }
      }
    }

    const activeTargetLanes = this.state.turboLanes;
    const isPipe = this.isLanTcpActive();
    if (isPipe) {
      this.resetLaneTransferCounters();
    }
    const nextEngine = canRevertToWebRtc ? 'webrtc' : this.state.transportEngine;
    this.patch({
      transferState: 'ready',
      lastBatchOutcome: outcome,
      phase: 'connected',
      transportEngine: nextEngine,
      batchActive: false,
      paused: false,
      pausedBy: null,
      reconnectAttempt: 0,
      reconnectCountdownSec: null,
      pendingOffer: null,
      transfers: retainedTransfers,
      lastCompletedSummary: null,
      error: null,
      errorKind: null,
      notice,
      telemetry: {
        ...emptyTelemetry(
          activeTargetLanes,
          this.state.orderedChannels,
          nextEngine,
        ),
        activeLanes: this.countOpenDataLanes(),
        targetLanes: Math.max(activeTargetLanes, this.countOpenDataLanes()),
        chunkSizeBytes: this.state.telemetry.chunkSizeBytes,
        iceConnectionState: this.state.telemetry.iceConnectionState,
        connectionState: this.state.telemetry.connectionState,
        candidatePairSummary: this.state.telemetry.candidatePairSummary,
        ...this.getWorkerStates(),
        lanes: this.buildLanesTelemetry(Math.max(activeTargetLanes, this.countOpenDataLanes())),
      },
    });

    if (!this.isLanTcpActive()) {
      // Files that already arrived are still offered for saving.
      const keep = new Set(retainedTransfers.flatMap((t) => (t.opfsTempName ? [t.opfsTempName] : [])));
      void deleteOpfsSessionFiles(opfsSessionId, undefined, keep).catch(() => {});
    }
  }

  private instantAbortAndReset(notice: string): void {
    // 1. Disarm batch & async loops synchronously so nothing overwrites our reset.
    const opfsSessionId = this.opfsSessionId;
    const abortCtrl = this.activeBatchAbort;
    this.activeBatchAbort = null;
    if (this.batch) {
      this.batch.hashBatchQueue.clear();
      this.batch.receivedBatchQueue.clear();
      this.batch.ledger.clear();
      this.batch = null;
    }
    this.benchmark?.abortController.abort();
    this.benchmark = null;
    this.stopStallWatchdog();
    this.stopStatsPolling();
    this.stopBenchmarkQueryTimer();
    this.clearReconnectTimers();
    this.clearLanTimeout();
    this.clearLanTcpFallbackTimer();
    this.pendingReceiverFrames.length = 0;
    this.receiverBatchScheduled = false;
    this.resetDispatchPipeline();
    this.lanLastObservedTxBytes = 0;
    this.lanLastObservedRxBytes = 0;
    this.lastFinalizingStartMs = null;

    abortCtrl?.abort();

    // 2. Immediately terminate both workers at the OS thread level (< 5 ms, kills any hash/encryption/I/O loop).
    this.hardTerminateWorkers();

    // 3. Immediately close all RTCPeerConnections and clear LAN state without awaiting handshakes.
    this.resetAllLanes();

    // 4. Immediately revoke all Object URLs, abort SW streams, and clear RAM/blob refs.
    this.abortAllSwStreams('Transfer cancelled.');
    this.openedSwFiles.clear();
    this.failedSwFiles.clear();
    for (const timer of this.opfsDeleteTimers.values()) {
      window.clearTimeout(timer);
    }
    this.opfsDeleteTimers.clear();
    for (const item of this.state.transfers) {
      if (item.downloadUrl) {
        URL.revokeObjectURL(item.downloadUrl);
      }
      if (item.previewUrl && item.previewUrl !== item.downloadUrl) {
        URL.revokeObjectURL(item.previewUrl);
      }
    }

    // 5. Reset Zustand UI state to ready/idle synchronously (< 50 ms).
    this.sessionEpoch += 1;
    this.unbindVisibilityListener();
    this.adaptiveChunk.reset(this.state.chunkSizePreference === 'auto');
    if (this.signaling) {
      this.manualSignalingClose = true;
      this.clearSignalingReconnectTimer();
      this.signaling.close();
      this.signaling = null;
    }
    this.earlySignals.length = 0;
    this.auth = emptyAuthState();
    this.resetEcdhState();
    this.senderReconnectToken = null;
    this.signalingReconnectAttempt = 0;
    this.reconnectAttempt = 0;

    this.state = {
      role: null,
      mode: this.state.mode,
      authMode: 'secret',
      phase: 'idle',
      lastBatchOutcome: null,
      ...deriveTransferFlags('idle'),
      roomId: null,
      sessionSecret: null,
      shareUrl: null,
      expiresAt: null,
      pendingApproval: null,
      localSasCode: null,
      senderAway: false,
      turboLanes: this.state.turboLanes,
      chunkSizePreference: this.state.chunkSizePreference,
      preferredChunkSize:
        this.state.chunkSizePreference === 'auto'
          ? resolveAutoChunkSizeForMode(this.state.mode)
          : this.state.preferredChunkSize,
      adaptiveChunkNotice: null,
      orderedChannels: this.state.orderedChannels,
      lanTcpEnabled: this.state.lanTcpEnabled,
      compressionEnabled: this.state.compressionEnabled,
      autoSpeedBoost: this.state.autoSpeedBoost,
      cloudPipeAvailable: this.cloudPipeAvailable,
      cloudPipeSuggested: false,
      preferredWanEngine: this.state.preferredWanEngine,
      transportEngine: 'webrtc',
      verifyIntegrity: this.state.verifyIntegrity,
      storageBackend: detectStorageBackend(),
      tempStorageBytes: 0,
      storageStatusNote: 'Browser temp storage cleared',
      security: emptySecurity(),
      telemetry: emptyTelemetry(this.state.turboLanes, this.state.orderedChannels, 'webrtc'),
      benchmark: emptyBenchmark(),
      pendingOffer: null,
      transfers: [],
      receivedClearedAll: false,
      batchActive: false,
      paused: false,
      pausedBy: null,
      reconnectAttempt: 0,
      reconnectMaxAttempts: MAX_AUTO_RESUME_ATTEMPTS,
      reconnectCountdownSec: null,
      lastCompletedSummary: null,
      error: null,
      errorKind: null,
      notice,
    };
    this.updateWakeLock();
    this.onUpdate(this.state);

    // 6. Clean up /fluxdrop-temp/ OPFS asynchronously in background (never blocks UI reset).
    void deleteOpfsSessionFiles(opfsSessionId).catch(() => {});
  }

  markFileSaved(fileId: string): void {
    const item = this.state.transfers.find((t) => t.id === fileId);
    if (!item) return;
    if (!item.opfsTempName) {
      this.updateTransferItem(fileId, { savedToDevice: true });
      return;
    }

    const tempName = item.opfsTempName;
    this.updateTransferItem(fileId, { savedToDevice: true });

    // Auto-delete backing OPFS temp file after browser download stream has safe time to copy.
    if (!this.opfsDeleteTimers.has(fileId) && typeof window !== 'undefined') {
      const graceMs = Math.max(
        4000,
        Math.min(30_000, Math.ceil(item.size / (50 * 1024 * 1024)) * 1000),
      );
      const timer = window.setTimeout(() => {
        this.opfsDeleteTimers.delete(fileId);
        const latest = this.state.transfers.find((t) => t.id === fileId);
        if (!latest || latest.tempFreed) return;
        if (latest.downloadUrl) {
          URL.revokeObjectURL(latest.downloadUrl);
        }
        if (latest.previewUrl && latest.previewUrl !== latest.downloadUrl) {
          URL.revokeObjectURL(latest.previewUrl);
        }
        this.postReceiver({ type: 'delete-opfs', tempName });
        this.updateTransferItem(fileId, {
          tempFreed: true,
          opfsTempName: undefined,
          downloadUrl: undefined,
          previewUrl: undefined,
          blob: undefined,
        });
        const remainingOpfs = this.state.transfers.some(
          (t) => t.id !== fileId && Boolean(t.opfsTempName),
        );
        this.patch({
          storageStatusNote: remainingOpfs
            ? 'Saved & temp space freed'
            : 'Browser temp storage cleared',
          ...(!remainingOpfs ? { tempStorageBytes: 0 } : {}),
        });
        void this.refreshStorageEstimate();
      }, graceMs);
      this.opfsDeleteTimers.set(fileId, timer);
    }
  }

  saveAllFiles(): void {
    const savable = this.state.transfers.filter(
      (item) =>
        item.status === 'completed' &&
        Boolean(item.downloadUrl) &&
        markDownloadTriggered(`save:${item.id}`),
    );
    if (savable.length === 0) return;

    savable.forEach((item, idx) => {
      window.setTimeout(() => {
        if (!item.downloadUrl) {
          clearTriggeredDownload(`save:${item.id}`);
          return;
        }
        const link = document.createElement('a');
        link.href = item.downloadUrl;
        link.download = item.name;
        link.rel = 'noopener';
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        link.remove();
        this.markFileSaved(item.id);
      }, idx * SAVE_ALL_SPACING_MS);
    });
  }

  async saveAllAsZip(): Promise<void> {
    const savable = this.state.transfers.filter(
      (item) => item.status === 'completed' && Boolean(item.blob),
    );
    if (savable.length === 0) return;

    const entries = savable.map((item) => ({
      name: item.name,
      blob: item.blob!,
    }));

    const zipBlob = await createStoreZipBlob(entries);
    triggerZipDownload(zipBlob, `starlink-${savable.length}-files.zip`);
    for (const item of savable) {
      this.markFileSaved(item.id);
    }
  }

  deleteReceivedItem(fileId: string): void {
    clearTriggeredDownload(`save:${fileId}`);
    const item = this.state.transfers.find((t) => t.id === fileId);
    if (!item) return;
    if (item.downloadUrl) {
      URL.revokeObjectURL(item.downloadUrl);
    }
    if (item.previewUrl && item.previewUrl !== item.downloadUrl) {
      URL.revokeObjectURL(item.previewUrl);
    }
    if (item.opfsTempName) {
      this.postReceiver({ type: 'delete-opfs', tempName: item.opfsTempName });
    }
    const nextTransfers = this.state.transfers.filter((t) => t.id !== fileId);
    const clearedAll = this.state.role === 'receiver' && nextTransfers.length === 0;
    this.patch({
      transfers: nextTransfers,
      receivedClearedAll: clearedAll,
      ...(clearedAll ? { lastCompletedSummary: null } : {}),
    });
  }

  deleteOpfsTemp(fileId: string): void {
    this.deleteReceivedItem(fileId);
  }

  /** Retry Now: skip the countdown and recover immediately. */
  retryReconnect(): void {
    if (this.state.transferState !== 'reconnecting') return;
    this.clearReconnectTimers();
    this.reconnectAttempt = Math.max(1, this.reconnectAttempt);
    this.patch({
      reconnectCountdownSec: null,
      notice: 'Trying to restore connection now...',
    });
    this.attemptRecovery(this.sessionEpoch);
  }

  disconnect(): void {
    this.manualSignalingClose = true;
    this.clearSignalingReconnectTimer();
    const batchId = this.batch?.batchId;
    if (batchId) {
      try {
        this.sendControl({ type: 'cancel', batchId, reason: 'Peer disconnected' });
      } catch {
        // Ignore errors while closing.
      }
    }
    if (this.signaling?.isOpen && this.state.roomId) {
      try {
        this.signaling.send({ type: 'peer-left', roomId: this.state.roomId });
      } catch {
        // Ignore errors while closing.
      }
    }
    this.instantAbortAndReset('Disconnected.');
  }

  reset(): void {
    this.manualSignalingClose = true;
    this.clearSignalingReconnectTimer();
    if (this.signaling?.isOpen && this.state.roomId) {
      try {
        this.signaling.send({ type: 'peer-left', roomId: this.state.roomId });
      } catch {
        // Ignore errors while closing.
      }
    }
    this.teardown({ revokeDownloads: true, resetState: true });
  }

  // ---------- Workers ----------

  private ensureSenderWorker(): Worker {
    if (!this.senderWorker) {
      const worker = new Worker(
        new URL('../workers/sender.worker.ts', import.meta.url),
        { type: 'module' },
      );
      worker.onmessage = (event: MessageEvent<SenderWorkerEvent>) => {
        this.handleSenderWorkerEvent(event.data);
      };
      worker.onerror = (event) => {
        const msg = event.message || 'Sender worker crashed unexpectedly.';
        this.lastErrorReason = msg;
        this.patch({
          error: msg,
        });
        this.abortActiveBatch('error');
      };
      this.senderWorker = worker;
      this.senderWorkerTerminated = false;
      const profile = this.getEffectiveProfile();
      this.postSender({
        type: 'configure',
        readSlabBytes: profile.readSlabBytes,
        prefetchWindowBytes: profile.prefetchWindowBytes,
        maxBatchBytes: profile.maxBatchBytes,
        maxActiveMerkleBlocks: profile.maxActiveMerkleBlocks,
      });
    }
    return this.senderWorker;
  }

  private ensureReceiverWorker(): Worker {
    if (!this.receiverWorker) {
      const worker = new Worker(
        new URL('../workers/receiver.worker.ts', import.meta.url),
        { type: 'module' },
      );
      worker.onmessage = (event: MessageEvent<ReceiverWorkerEvent>) => {
        this.handleReceiverWorkerEvent(event.data);
      };
      worker.onerror = (event) => {
        const msg = event.message || 'Receiver worker crashed unexpectedly.';
        this.lastErrorReason = msg;
        this.patch({
          error: msg,
        });
      };
      this.receiverWorker = worker;
      this.receiverWorkerTerminated = false;
      this.intakePostedBytes = 0;
      this.intakeSettledBytes = 0;
      this.intakeHold = false;
      const profile = this.getEffectiveProfile();
      this.postReceiver({
        type: 'configure',
        sessionId: this.opfsSessionId,
        readSlabBytes: profile.readSlabBytes,
        smallFileRamLimitBytes: profile.smallFileRamLimitBytes,
        ramPoolBudgetBytes: profile.ramPoolBudgetBytes,
        earlyArrivalMaxBytes: profile.earlyArrivalMaxBytes,
        maxActiveMerkleBlocks: profile.maxActiveMerkleBlocks,
      });
    }
    return this.receiverWorker;
  }

  private postSender(cmd: SenderWorkerCommand): void {
    this.senderWorker?.postMessage(cmd);
  }

  private postReceiver(cmd: ReceiverWorkerCommand, transfer?: Transferable[]): void {
    if (transfer) {
      this.receiverWorker?.postMessage(cmd, transfer);
    } else {
      this.receiverWorker?.postMessage(cmd);
    }
  }

  private handleSenderWorkerEvent(event: SenderWorkerEvent): void {
    try {
      this.handleSenderWorkerEventInner(event);
    } catch (err) {
      console.error('[Starlink][SenderWorker] Event handler error:', err);
    }
  }

  private handleSenderWorkerEventInner(event: SenderWorkerEvent): void {
    switch (event.type) {
      case 'lan-ready': {
        this.lanTcpLaneStates.clear();
        for (const lane of event.lanes) {
          const tracker = createSpeedTracker();
          tracker.record(0, performance.now());
          this.lanTcpLaneStates.set(lane.laneId, {
            state: lane.state,
            bufferedAmount: lane.bufferedAmount,
            enqueuedBytes: lane.enqueuedBytes,
            bytesReceived: 0,
            error: lane.error,
            speedTracker: tracker,
            drainedBytes: 0,
          });
          if (lane.error) this.laneErrors.set(lane.laneId, lane.error);
          else this.laneErrors.delete(lane.laneId);
        }
        if (this.lanReadyResolver) {
          const resolve = this.lanReadyResolver;
          this.lanReadyResolver = null;
          resolve(event.openLanes);
        }
        return;
      }

      case 'lan-lane-state': {
        const prev = this.lanTcpLaneStates.get(event.laneId);
        const tracker = prev?.speedTracker ?? createSpeedTracker();
        this.lanTcpLaneStates.set(event.laneId, {
          state: event.state,
          bufferedAmount: event.state === 'open' ? (prev?.bufferedAmount ?? 0) : 0,
          enqueuedBytes: prev?.enqueuedBytes ?? 0,
          bytesReceived: prev?.bytesReceived ?? 0,
          error: event.error,
          speedTracker: tracker,
          drainedBytes: prev?.drainedBytes ?? 0,
        });
        if (event.error) this.laneErrors.set(event.laneId, event.error);
        else this.laneErrors.delete(event.laneId);
        if (event.state === 'closed') this.handlePipeLaneClosed(event.laneId);
        return;
      }

      case 'lan-control': {
        const parsed = parseControlMessage(event.json);
        if (parsed) {
          this.handleControlMessage(parsed);
        }
        return;
      }

      case 'lan-telemetry': {
        const now = performance.now();
        const prevTx = this.lanLastObservedTxBytes;
        if (event.totalEnqueuedBytes > prevTx) {
          this.lanLastObservedTxBytes = event.totalEnqueuedBytes;
          this.lastPayloadActivityMs = now;
        }
        if (event.totalReadBytes > this.senderReadBytes) {
          this.senderReadBytes = event.totalReadBytes;
          this.senderReadTracker.record(this.senderReadBytes, now);
        }
        this.compressedRawBytes = event.compressedRawBytes;
        this.compressedWireBytes = event.compressedWireBytes;
        this.activePipeKind = event.pipe;
        for (const lane of event.lanes) {
          let st = this.lanTcpLaneStates.get(lane.laneId);
          if (!st) {
            const tracker = createSpeedTracker();
            tracker.record(0, now);
            st = {
              state: lane.state,
              bufferedAmount: lane.bufferedAmount,
              enqueuedBytes: lane.enqueuedBytes,
              bytesReceived: 0,
              error: lane.error,
              speedTracker: tracker,
              drainedBytes: 0,
            };
            this.lanTcpLaneStates.set(lane.laneId, st);
          } else {
            st.state = lane.state;
            st.bufferedAmount = lane.bufferedAmount;
            st.enqueuedBytes = lane.enqueuedBytes;
            st.error = lane.error;
          }
          st.drainedBytes = computeDrainedBytes(lane.enqueuedBytes, lane.bufferedAmount, st.drainedBytes);
          st.speedTracker.record(st.drainedBytes, now);
        }
        const activeBatch = this.batch;
        if (activeBatch) {
          activeBatch.totalEnqueuedBytes = event.totalEnqueuedBytes;
          activeBatch.drainedBytes = Math.min(
            activeBatch.totalBytes,
            computeDrainedBytes(event.totalEnqueuedBytes, event.totalBufferedBytes, activeBatch.drainedBytes),
          );
          for (const fb of event.fileBytes) {
            const meta = activeBatch.files[fb.fileIndex];
            const clamped = meta ? Math.min(meta.size, fb.bytes) : fb.bytes;
            if (fb.fileIndex < activeBatch.enqueuedByFile.length) {
              activeBatch.enqueuedByFile[fb.fileIndex] = clamped;
            }
          }
          this.syncSenderLedgerWithDrainedBytes(activeBatch, activeBatch.drainedBytes, now);
          this.emitSenderTelemetry(activeBatch, activeBatch.drainedBytes, now, false);
          this.maybeEnterSenderVerifying(activeBatch, event.totalBufferedBytes);
        }
        return;
      }

      case 'lan-benchmark-progress': {
        const now = performance.now();
        this.lastPayloadActivityMs = now;
        for (const lane of event.lanes) {
          let st = this.lanTcpLaneStates.get(lane.laneId);
          if (!st) {
            const tracker = createSpeedTracker();
            tracker.record(0, now);
            st = {
              state: lane.state,
              bufferedAmount: lane.bufferedAmount,
              enqueuedBytes: lane.enqueuedBytes,
              bytesReceived: 0,
              error: lane.error,
              speedTracker: tracker,
              drainedBytes: 0,
            };
            this.lanTcpLaneStates.set(lane.laneId, st);
          } else {
            st.state = lane.state;
            st.bufferedAmount = lane.bufferedAmount;
            st.enqueuedBytes = lane.enqueuedBytes;
            st.error = lane.error;
          }
          st.drainedBytes = computeDrainedBytes(lane.enqueuedBytes, lane.bufferedAmount, st.drainedBytes);
          st.speedTracker.record(st.drainedBytes, now);
        }
        if (this.benchmark?.role === 'sender') {
          this.benchmark.enqueuedBytes = event.enqueuedBytes;
          this.benchmark.drainedBytes = Math.min(
            this.benchmark.totalBytes,
            computeDrainedBytes(event.enqueuedBytes, event.totalBufferedBytes, this.benchmark.drainedBytes),
          );
          this.emitSenderBenchmarkTelemetry(now, false);
        }
        return;
      }
    }

    const activeBatch = this.batch;
    if (!activeBatch) return;

    switch (event.type) {
      case 'file-initialized': {
        return;
      }

      case 'chunk-batch': {
        if (typeof event.readBytes === 'number' && event.readBytes > 0) {
          this.senderReadBytes += event.readBytes;
          this.senderReadTracker.record(this.senderReadBytes, performance.now());
        }
        if (typeof event.compressedRawBytes === 'number') {
          this.compressedRawBytes += event.compressedRawBytes;
        }
        if (typeof event.compressedWireBytes === 'number') {
          this.compressedWireBytes += event.compressedWireBytes;
        }
        let forwardBatchBytes = 0;
        let forwardBatchChunks = 0;
        for (const chunk of event.chunks) {
          const requeueKey = `${chunk.fileIndex}:${chunk.chunkIndex}`;
          const isRequeue = this.pendingRequeueKeys.delete(requeueKey);
          if (!isRequeue) {
            forwardBatchBytes += chunk.payloadLength;
            forwardBatchChunks += 1;
          }
          if (!activeBatch.ackedFiles.has(chunk.fileIndex)) {
            this.pendingDispatchQueue.push({
              fileIndex: chunk.fileIndex,
              chunkIndex: chunk.chunkIndex,
              payloadLength: chunk.payloadLength,
              frame: chunk.frame,
            });
            this.pendingDispatchKeys.add(requeueKey);
            this.pendingDispatchBytes += chunk.payloadLength;
          }
        }

        if (forwardBatchChunks > 0) {
          this.workerPullInFlightBytes = Math.max(0, this.workerPullInFlightBytes - forwardBatchBytes);
          this.workerPullInFlightChunks = Math.max(0, this.workerPullInFlightChunks - forwardBatchChunks);
        }
        if (
          event.chunks.length === 0 ||
          this.workerPullInFlightChunks === 0 ||
          this.workerPullInFlightBytes < activeBatch.negotiatedChunkSize
        ) {
          this.workerPullInFlightBytes = 0;
          this.workerPullInFlightChunks = 0;
        }

        if (!this.state.paused && this.state.phase === 'connected') {
          this.dispatchQueuedFrames();
          this.maybePullFromWorker();
        }
        return;
      }

      case 'file-sent': {
        activeBatch.sentFiles.add(event.fileIndex);
        if (
          activeBatch.sentFiles.size >= activeBatch.files.length &&
          this.pendingRequeueKeys.size === 0
        ) {
          this.workerAllFilesSent = true;
          this.workerPullInFlightBytes = 0;
          this.workerPullInFlightChunks = 0;
          activeBatch.hashBatchQueue.flush();
          this.maybeEnterSenderVerifying(activeBatch);
        }
        return;
      }

      case 'file-hash': {
        const meta = activeBatch.files[event.fileIndex];
        if (!meta) return;
        activeBatch.senderHashes.set(event.fileIndex, event.sha256);
        activeBatch.senderHashSchemes.set(event.fileIndex, event.hashScheme);
        activeBatch.ledger.markDirty(event.fileIndex, {
          sha256: event.sha256,
          hashScheme: event.hashScheme,
        });
        try {
          this.sendRepeatableControl({
            type: 'file-hash',
            batchId: activeBatch.batchId,
            fileId: meta.id,
            fileIndex: event.fileIndex,
            sha256: event.sha256,
            hashScheme: event.hashScheme,
          });
        } catch {
          activeBatch.hashBatchQueue.push({
            fileId: meta.id,
            fileIndex: event.fileIndex,
            sha256: event.sha256,
            hashScheme: event.hashScheme,
          });
        }
        return;
      }

      case 'error':
        this.lastErrorReason = event.message;
        this.patch({ error: event.message });
        this.abortActiveBatch('error');
    }
  }

  private handleReceiverWorkerEvent(event: ReceiverWorkerEvent): void {
    try {
      this.handleReceiverWorkerEventInner(event);
    } catch (err) {
      console.error('[Starlink][ReceiverWorker] Event handler error:', err);
    }
  }

  private handleReceiverWorkerEventInner(event: ReceiverWorkerEvent): void {
    const activeBatch = this.batch;

    switch (event.type) {
      case 'opfs-swept': {
        if (event.removedCount > 0) {
          this.patch({
            storageStatusNote: 'Browser temp storage cleared',
          });
        }
        void this.refreshStorageEstimate();
        return;
      }

      case 'lan-ready': {
        this.lanTcpLaneStates.clear();
        for (const lane of event.lanes) {
          const tracker = createSpeedTracker();
          tracker.record(0, performance.now());
          this.lanTcpLaneStates.set(lane.laneId, {
            state: lane.state,
            bufferedAmount: 0,
            enqueuedBytes: 0,
            bytesReceived: lane.bytesReceived,
            error: lane.error,
            speedTracker: tracker,
            drainedBytes: 0,
          });
          if (lane.error) this.laneErrors.set(lane.laneId, lane.error);
          else this.laneErrors.delete(lane.laneId);
        }
        if (this.lanReadyResolver) {
          const resolve = this.lanReadyResolver;
          this.lanReadyResolver = null;
          resolve(event.openLanes);
        }
        return;
      }

      case 'lan-lane-state': {
        const prev = this.lanTcpLaneStates.get(event.laneId);
        const tracker = prev?.speedTracker ?? createSpeedTracker();
        this.lanTcpLaneStates.set(event.laneId, {
          state: event.state,
          bufferedAmount: 0,
          enqueuedBytes: 0,
          bytesReceived: prev?.bytesReceived ?? 0,
          error: event.error,
          speedTracker: tracker,
          drainedBytes: prev?.drainedBytes ?? 0,
        });
        if (event.error) this.laneErrors.set(event.laneId, event.error);
        else this.laneErrors.delete(event.laneId);
        if (event.state === 'closed') this.handlePipeLaneClosed(event.laneId);
        return;
      }

      case 'lan-control': {
        const parsed = parseControlMessage(event.json);
        if (parsed) {
          this.handleControlMessage(parsed);
        }
        return;
      }

      case 'lan-telemetry': {
        const now = performance.now();
        let totalRx = 0;
        for (const lane of event.lanes) {
          totalRx += lane.bytesReceived;
        }
        if (totalRx > this.lanLastObservedRxBytes) {
          this.lanLastObservedRxBytes = totalRx;
          this.lastPayloadActivityMs = now;
        }
        for (const lane of event.lanes) {
          let st = this.lanTcpLaneStates.get(lane.laneId);
          if (!st) {
            const tracker = createSpeedTracker();
            tracker.record(0, now);
            st = {
              state: lane.state,
              bufferedAmount: 0,
              enqueuedBytes: 0,
              bytesReceived: lane.bytesReceived,
              error: lane.error,
              speedTracker: tracker,
              drainedBytes: lane.bytesReceived,
            };
            this.lanTcpLaneStates.set(lane.laneId, st);
          } else {
            st.state = lane.state;
            st.bytesReceived = lane.bytesReceived;
            st.drainedBytes = lane.bytesReceived;
            st.error = lane.error;
          }
          st.speedTracker.record(lane.bytesReceived, now);
        }
        return;
      }

      case 'benchmark-progress': {
        const bench = this.benchmark;
        if (!bench || bench.role !== 'receiver') return;
        const now = performance.now();
        bench.bytesReceived = event.bytesReceived;
        this.batchSpeedTracker.record(event.bytesReceived, now);
        const elapsedMs = Math.max(1, now - bench.startedAtMs);
        const speedSnap = this.batchSpeedTracker.getSnapshot(now);
        const done = event.bytesReceived >= bench.totalBytes;

        if (done && !bench.doneSent) {
          bench.doneSent = true;
          this.stopBenchmarkQueryTimer();
          const sustainedBytesPerSec = event.bytesReceived / (elapsedMs / 1000);
          const sustainedMbps = (sustainedBytesPerSec * 8) / 1_000_000;
          try {
            this.sendControl({
              type: 'benchmark-done',
              batchId: bench.batchId,
              bytesReceived: event.bytesReceived,
              elapsedMs,
            });
          } catch {
            // Ignore if closed.
          }
          this.patch({
            benchmark: {
              status: 'completed',
              totalBytes: bench.totalBytes,
              bytesTransferred: event.bytesReceived,
              speedBytesPerSec: sustainedBytesPerSec,
              speedMbps: sustainedMbps,
              elapsedMs,
              laneBreakdown: this.buildBenchmarkLaneBreakdown(now),
            },
            telemetry: {
              ...this.state.telemetry,
              activeLanes: this.countOpenDataLanes(),
              lanes: this.buildLanesTelemetry(bench.targetLanes),
            },
          });
          this.benchmark = null;
          this.closeAuxiliaryLanes();
          return;
        }

        this.patch({
          benchmark: {
            status: 'running',
            totalBytes: bench.totalBytes,
            bytesTransferred: event.bytesReceived,
            speedBytesPerSec: speedSnap.bytesPerSec,
            speedMbps: speedSnap.mbps,
            elapsedMs,
            laneBreakdown: this.buildBenchmarkLaneBreakdown(now),
          },
          telemetry: {
            ...this.state.telemetry,
            speedBytesPerSec: speedSnap.bytesPerSec,
            speedMbps: speedSnap.mbps,
            activeLanes: this.countOpenDataLanes(),
            lanes: this.buildLanesTelemetry(bench.targetLanes),
          },
        });
        return;
      }

      case 'file-opened': {
        if (event.storageFallbackReason) {
          console.warn('[Starlink][Storage] Fallback reason:', event.storageFallbackReason);
        }
        this.patch({
          storageBackend: event.storageBackend,
          ...(event.storageFallbackReason !== undefined
            ? {
                telemetry: {
                  ...this.state.telemetry,
                  storageFallbackReason: event.storageFallbackReason,
                },
              }
            : {}),
        });
        if (event.storageBackend === 'sw-stream' && activeBatch) {
          this.ensureSwDownloadStream(activeBatch, event.fileIndex);
        }
        if (activeBatch) {
          activeBatch.fileOpenedSeen.add(event.fileIndex);
          try {
            this.sendControl({
              type: 'file-ready',
              batchId: activeBatch.batchId,
              fileId: event.fileId,
              fileIndex: event.fileIndex,
              nextChunkIndex: event.nextChunkIndex,
            });
          } catch {
            // Reconnect flow will resend resume-from.
          }
        }
        return;
      }

      case 'sw-stream-chunk': {
        if (!activeBatch) return;
        const fileKey = `${activeBatch.batchId}:${event.fileIndex}`;
        if (this.failedSwFiles.has(fileKey)) return;
        const data = new Uint8Array(event.bytes);
        const existing = this.swStreams.get(event.fileIndex);
        if (existing) {
          existing.writer.push(event.offsetBytes, data);
          return;
        }
        // Never re-open a download stream for a file that already opened/finished.
        if (this.openedSwFiles.has(fileKey)) return;
        let queued = this.pendingSwChunks.get(event.fileIndex);
        if (!queued) {
          queued = [];
          this.pendingSwChunks.set(event.fileIndex, queued);
        }
        queued.push({ offsetBytes: event.offsetBytes, bytes: data });
        this.ensureSwDownloadStream(activeBatch, event.fileIndex);
        return;
      }

      case 'progress': {
        if (!activeBatch) return;
        activeBatch.lastContiguousByFile.set(event.fileIndex, event.nextContiguousChunk);
        activeBatch.ledger.setBytes(event.fileIndex, event.bytesWritten);
        this.lastPayloadActivityMs = performance.now();
        this.recordReceiverProgressSample(activeBatch, event.fileIndex, event.bytesWritten, false);
        return;
      }

      case 'file-status': {
        if (!activeBatch) return;
        activeBatch.lastContiguousByFile.set(event.fileIndex, event.nextChunkIndex);
        const resolvers = activeBatch.statusResolvers.get(event.fileIndex);
        if (resolvers && resolvers.length > 0) {
          activeBatch.statusResolvers.delete(event.fileIndex);
          for (const resolve of resolvers) {
            resolve(event);
          }
        }
        return;
      }

      case 'file-received-bytes': {
        if (!activeBatch) return;
        activeBatch.receivedBytesFiles.add(event.fileIndex);
        activeBatch.ledger.setBytes(event.fileIndex, event.bytesWritten);
        this.lastPayloadActivityMs = performance.now();
        activeBatch.ledger.markDirty(event.fileIndex, {
          status: 'verifying',
          bytesTransferred: event.bytesWritten,
          speedBytesPerSec: 0,
          speedMbps: 0,
          etaSec: 0,
        });
        this.recordReceiverProgressSample(activeBatch, event.fileIndex, event.bytesWritten, false);

        if (
          !activeBatch.deferredHashesFlushed &&
          activeBatch.receivedBytesFiles.size >= activeBatch.files.length
        ) {
          activeBatch.deferredHashesFlushed = true;
          this.postReceiver({ type: 'flush-deferred-hashes' });
        }
        return;
      }

      case 'finalizing': {
        this.lastFinalizingStartMs = performance.now();
        this.patch({
          telemetry: {
            ...this.state.telemetry,
            finalizing: true,
          },
        });
        return;
      }

      case 'file-complete': {
        if (!activeBatch) return;
        const elapsedMs =
          event.finalizeElapsedMs ??
          (this.lastFinalizingStartMs !== null
            ? Math.max(0, Math.round(performance.now() - this.lastFinalizingStartMs))
            : null);
        this.lastFinalizingStartMs = null;
        this.patch({
          telemetry: {
            ...this.state.telemetry,
            finalizing: false,
            finalizeElapsedMs: elapsedMs,
          },
        });
        activeBatch.receiverCompletions.set(event.fileIndex, event);
        if (event.storageBackend === 'sw-stream') {
          this.finishSwDownloadStream(event.fileIndex);
        }
        this.tryFinalizeReceiverFile(activeBatch, event.fileIndex);
        return;
      }

      case 'intake': {
        this.intakeSettledBytes = event.settledBytes;
        // A disk that is still catching up is progress, not a stall.
        if (this.intakeHold) this.lastPayloadActivityMs = performance.now();
        this.updateIntakeHold();
        return;
      }

      case 'error': {
        console.error('[Starlink][Receiver] Worker reported error:', event);
        const message = describeSaveFailure(event.message);
        if (!activeBatch) {
          this.patch({ error: message, errorKind: 'save-failed' });
          return;
        }
        this.stopReceivingAfterSaveFailure(activeBatch, message, describeSaveFailureForSender(event.message));
        return;
      }
    }
  }

  /** Leaves the transfer completely, so neither side sits on a progress bar that never moves. */
  private stopReceivingAfterSaveFailure(
    activeBatch: ActiveBatchContext,
    message: string,
    senderReason: string,
  ): void {
    this.trySendControl({ type: 'cancel', batchId: activeBatch.batchId, reason: senderReason });
    if (!this.isPrimaryTransportOpen()) {
      this.sendTransportSignal({ action: 'cancel', batchId: activeBatch.batchId });
    }
    const flushed = activeBatch.ledger.flush(
      this.state.transfers,
      performance.now(),
      UI_UPDATE_INTERVAL_MS,
      true,
    );
    this.patch({ transfers: flushed.items });
    this.instantCancelBatchInSession('The transfer stopped.', 'cancelled');
    this.patch({ error: message, errorKind: 'save-failed', notice: null });
  }

  private tryFinalizeReceiverFile(activeBatch: ActiveBatchContext, fileIndex: number): void {
    const completion = activeBatch.receiverCompletions.get(fileIndex);
    const meta = activeBatch.files[fileIndex];
    if (!completion || !meta) return;

    const isTransportOnly = completion.hashScheme === 'transport-only';
    const skipVerification =
      !activeBatch.verifyIntegrity ||
      (completion.verificationSkipped === true && !isTransportOnly);
    const senderSha256 = activeBatch.senderHashes.get(fileIndex);

    if (!skipVerification && !isTransportOnly && !senderSha256) {
      activeBatch.ledger.markDirty(fileIndex, {
        status: 'verifying',
        bytesTransferred: completion.bytesWritten,
        speedBytesPerSec: 0,
        speedMbps: 0,
        etaSec: 0,
      });
      return;
    }

    const verified =
      skipVerification || isTransportOnly ? true : completion.sha256 === senderSha256;
    const ackSha = skipVerification || isTransportOnly ? '' : completion.sha256;

    if (activeBatch.finalizedFiles.has(fileIndex)) {
      activeBatch.receivedBatchQueue.push({
        fileId: meta.id,
        fileIndex,
        sha256: ackSha,
        verified,
        ...(skipVerification ? { skipped: true } : {}),
        ...(completion.hashScheme ? { hashScheme: completion.hashScheme } : {}),
      });
      return;
    }

    activeBatch.finalizedFiles.add(fileIndex);
    if (!verified && completion.opfsTempName) {
      this.postReceiver({ type: 'delete-opfs', tempName: completion.opfsTempName });
    }

    const itemKind = inferItemKind(meta.type, meta.name, meta.kind);
    const downloadUrl =
      verified && completion.file ? URL.createObjectURL(completion.file) : undefined;
    const previewUrl =
      verified &&
      downloadUrl &&
      itemKind === 'image' &&
      meta.size <= MAX_IMAGE_PREVIEW_BYTES
        ? downloadUrl
        : undefined;

    if (verified) {
      activeBatch.ledger.setBytes(fileIndex, meta.size);
    }

    activeBatch.ledger.markDirty(fileIndex, {
      status: verified ? 'completed' : 'failed',
      kind: itemKind,
      storageBackend: completion.storageBackend,
      bytesTransferred: completion.bytesWritten,
      speedBytesPerSec: 0,
      speedMbps: 0,
      etaSec: 0,
      ...(skipVerification || isTransportOnly ? {} : { sha256: completion.sha256 }),
      hashScheme: completion.hashScheme,
      sha256Verified: skipVerification || isTransportOnly ? false : verified,
      verificationSkipped: skipVerification,
      savedDirectly: verified && completion.savedDirectly,
      ...(verified && completion.opfsTempName ? { opfsTempName: completion.opfsTempName } : {}),
      ...(downloadUrl ? { downloadUrl } : {}),
      ...(previewUrl ? { previewUrl } : {}),
      ...(verified && completion.file ? { blob: completion.file } : {}),
      ...(!verified && senderSha256
        ? {
            error: `SHA-256 mismatch (expected ${senderSha256.slice(0, 12)}…, got ${completion.sha256.slice(0, 12)}…)`,
          }
        : {}),
    });

    if (
      verified &&
      completion.file &&
      itemKind === 'text' &&
      meta.size <= MAX_TEXT_PREVIEW_BYTES
    ) {
      const blobRef = completion.file;
      void blobRef
        .text()
        .then((textContent) => {
          if (this.state.transfers.some((t) => t.id === meta.id)) {
            this.updateTransferItem(meta.id, { textContent });
          } else if (this.batch === activeBatch) {
            activeBatch.ledger.markDirty(fileIndex, { textContent });
          }
        })
        .catch(() => {
          // Non-fatal: raw .txt download remains available.
        });
    }

    if (verified) {
      activeBatch.receivedBatchQueue.push({
        fileId: meta.id,
        fileIndex,
        sha256: ackSha,
        verified: true,
        ...(skipVerification ? { skipped: true } : {}),
        ...(completion.hashScheme ? { hashScheme: completion.hashScheme } : {}),
      });
      if (activeBatch.finalizedFiles.size >= activeBatch.files.length) {
        activeBatch.receivedBatchQueue.flush();
        const doneBatchId = activeBatch.batchId;
        window.setTimeout(() => {
          if (this.batch && this.batch.batchId === doneBatchId) {
            this.completeReceiverBatch(this.batch);
          }
        }, RECEIVER_COMPLETE_WAIT_MS);
      } else if (
        this.state.transferState === 'transferring' &&
        activeBatch.receiverCompletions.size >= activeBatch.files.length
      ) {
        this.patch({ transferState: 'verifying' });
      }
    } else {
      activeBatch.receivedBatchQueue.flush();
      try {
        this.sendControl({
          type: 'file-received',
          batchId: activeBatch.batchId,
          fileId: meta.id,
          fileIndex,
          sha256: ackSha,
          verified: false,
          ...(skipVerification ? { skipped: true } : {}),
        });
      } catch {
        // Will re-sync if reconnecting.
      }
      this.stopStallWatchdog();
      this.postReceiver({ type: 'abort-all' });
      const flushed = activeBatch.ledger.flush(this.state.transfers, performance.now(), UI_UPDATE_INTERVAL_MS, true);
      const errMsg = `Integrity check failed for ${meta.name}. The file was discarded.`;
      this.lastErrorReason = errMsg;
      this.patch({
        transferState: 'error',
        lastBatchOutcome: 'error',
        batchActive: false,
        transfers: flushed.items,
        error: errMsg,
      });
      this.batch = null;
    }
  }

  private queryReceiverStatus(fileIndex: number): Promise<ReceiverFileStatus> {
    const activeBatch = this.batch;
    if (!activeBatch) {
      return Promise.resolve({
        type: 'file-status',
        fileIndex,
        nextChunkIndex: 0,
        missingRanges: [],
        completed: false,
      });
    }
    return new Promise<ReceiverFileStatus>((resolve) => {
      const timer = window.setTimeout(() => {
        const list = activeBatch.statusResolvers.get(fileIndex);
        if (list) {
          const next = list.filter((fn) => fn !== onResolved);
          if (next.length > 0) {
            activeBatch.statusResolvers.set(fileIndex, next);
          } else {
            activeBatch.statusResolvers.delete(fileIndex);
          }
        }
        resolve({
          type: 'file-status',
          fileIndex,
          nextChunkIndex: activeBatch.lastContiguousByFile.get(fileIndex) ?? 0,
          missingRanges: [],
          completed: activeBatch.finalizedFiles.has(fileIndex),
        });
      }, 1500);

      const onResolved = (status: ReceiverFileStatus) => {
        window.clearTimeout(timer);
        activeBatch.lastContiguousByFile.set(fileIndex, status.nextChunkIndex);
        resolve(status);
      };

      const existing = activeBatch.statusResolvers.get(fileIndex) ?? [];
      existing.push(onResolved);
      activeBatch.statusResolvers.set(fileIndex, existing);
      this.postReceiver({
        type: 'query-status',
        fileIndex,
        useLanSlabs: this.isLanTcpActive(),
      });
    });
  }

  // ---------- Parallel Lane Dispatcher & Zero-Timer Hot Path ----------

  private getOpenDataLanes(): LanePeer[] {
    const result: LanePeer[] = [];
    for (const lane of this.lanes.values()) {
      if (lane.dataChannel?.readyState === 'open') {
        result.push(lane);
      }
    }
    result.sort((a, b) => a.laneId - b.laneId);
    return result;
  }

  private countOpenDataLanes(): number {
    if (this.isLanTcpActive()) {
      let count = 0;
      // A receiver opens every lane but only the sender's share of them carries data.
      const used = this.state.role === 'receiver' ? this.getActiveTargetLanes() : MAX_TURBO_LANES;
      for (const [laneId, st] of this.lanTcpLaneStates) {
        if (st.state === 'open' && laneId < used) count += 1;
      }
      return count;
    }
    return this.getOpenDataLanes().length;
  }

  private getActiveTargetLanes(fallback: number = this.state.turboLanes): number {
    if (this.batch) return this.batch.turboLanes;
    if (this.benchmark) return this.benchmark.targetLanes;
    return fallback;
  }

  private resetLaneTransferCounters(nowMs: number = performance.now()): void {
    this.lanLastObservedTxBytes = 0;
    this.lanLastObservedRxBytes = 0;
    for (const st of this.lanTcpLaneStates.values()) {
      st.drainedBytes = 0;
      st.enqueuedBytes = 0;
      st.bytesReceived = 0;
      st.bufferedAmount = 0;
      st.speedTracker.reset();
      st.speedTracker.record(0, nowMs);
    }
    for (const lane of this.lanes.values()) {
      lane.enqueuedBytes = 0;
      lane.drainedBytes = 0;
      lane.bytesReceived = 0;
      lane.statsBytesBaseline = lane.statsBytesSent;
      lane.speedTracker.reset();
      lane.speedTracker.record(0, nowMs);
      lane.error = undefined;
    }
  }

  private buildLanesTelemetry(targetLanes: number = this.getActiveTargetLanes()): LaneTelemetry[] {
    const now = performance.now();
    if (this.isLanTcpActive()) {
      const list: LaneTelemetry[] = [];
      const activeTransfer =
        (this.batch !== null && !this.state.paused && this.state.phase === 'connected') ||
        this.benchmark !== null ||
        this.state.benchmark.status === 'running';
      for (let laneId = 0; laneId < targetLanes; laneId++) {
        const st = this.lanTcpLaneStates.get(laneId);
        const snap =
          activeTransfer && st
            ? st.speedTracker.getSnapshot(now)
            : { bytesPerSec: 0, mbps: 0, isStalled: false };
        const bytesTransferred =
          this.state.role === 'sender'
            ? (st?.drainedBytes ?? 0)
            : (st?.bytesReceived ?? 0);
        const error = st?.error ?? this.laneErrors.get(laneId);
        list.push({
          laneId,
          state: st?.state ?? 'closed',
          bufferedAmount: st && st.state === 'open' ? st.bufferedAmount : 0,
          speedBytesPerSec: snap.bytesPerSec,
          speedMbps: snap.mbps,
          bytesTransferred,
          ...(error ? { error } : {}),
        });
      }
      return list;
    }

    let maxLaneId = Math.max(0, targetLanes - 1);
    for (const id of this.lanes.keys()) {
      if (id > maxLaneId) maxLaneId = id;
    }
    for (const id of this.laneErrors.keys()) {
      if (id > maxLaneId) maxLaneId = id;
    }

    const activeTransfer =
      (this.batch !== null && !this.state.paused && this.state.phase === 'connected') ||
      this.benchmark !== null ||
      this.state.benchmark.status === 'running';

    const list: LaneTelemetry[] = [];
    for (let laneId = 0; laneId <= maxLaneId; laneId++) {
      const lane = this.lanes.get(laneId);
      if (lane) {
        const snap = activeTransfer
          ? lane.speedTracker.getSnapshot(now)
          : { bytesPerSec: 0, mbps: 0, isStalled: false };
        const bytesTransferred =
          this.state.role === 'sender' ? lane.drainedBytes : lane.bytesReceived;
        list.push({
          laneId,
          state: lane.dataChannel ? lane.dataChannel.readyState : 'connecting',
          bufferedAmount: lane.dataChannel?.bufferedAmount ?? 0,
          speedBytesPerSec: snap.bytesPerSec,
          speedMbps: snap.mbps,
          bytesTransferred,
          ...(lane.error ? { error: lane.error } : {}),
        });
        continue;
      }

      const error = this.laneErrors.get(laneId);
      if (error) {
        list.push({
          laneId,
          state: 'closed',
          bufferedAmount: 0,
          speedBytesPerSec: 0,
          speedMbps: 0,
          bytesTransferred: 0,
          error,
        });
        continue;
      }

      list.push({
        laneId,
        state:
          this.state.batchActive || this.state.benchmark.status === 'running'
            ? 'connecting'
            : 'closed',
        bufferedAmount: 0,
        speedBytesPerSec: 0,
        speedMbps: 0,
        bytesTransferred: 0,
      });
    }
    return list;
  }

  private buildBenchmarkLaneBreakdown(
    nowMs: number,
  ): Array<{ laneId: number; bytes: number; mbps: number }> {
    const out: Array<{ laneId: number; bytes: number; mbps: number }> = [];
    if (this.isLanTcpActive()) {
      for (const [laneId, st] of [...this.lanTcpLaneStates.entries()].sort((a, b) => a[0] - b[0])) {
        const bytes = this.state.role === 'sender' ? st.drainedBytes : st.bytesReceived;
        const mbps = st.speedTracker.getSnapshot(nowMs).mbps;
        out.push({ laneId, bytes, mbps });
      }
      return out;
    }
    const sorted = [...this.lanes.values()].sort((a, b) => a.laneId - b.laneId);
    for (const lane of sorted) {
      const bytes = this.state.role === 'sender' ? lane.drainedBytes : lane.bytesReceived;
      const snap = lane.speedTracker.getSnapshot(nowMs);
      out.push({ laneId: lane.laneId, bytes, mbps: snap.mbps });
    }
    return out;
  }

  private cancelLaneDrain(lane: LanePeer): void {
    lane.waitingForDrain = false;
    if (lane.cancelDrain) {
      const cancel = lane.cancelDrain;
      lane.cancelDrain = null;
      cancel();
    }
  }

  private resetDispatchPipeline(): void {
    this.auxRetriesByLane.clear();
    this.laneScaler = null;
    if (this.stragglerTimer !== null) window.clearTimeout(this.stragglerTimer);
    this.stragglerTimer = null;
    this.receiverHoldAtMs = 0;
    this.pendingDispatchQueue = [];
    this.pendingDispatchHead = 0;
    this.pendingDispatchBytes = 0;
    this.workerPullInFlightBytes = 0;
    this.workerPullInFlightChunks = 0;
    this.workerAllFilesSent = false;
    this.pendingRequeueKeys.clear();
    this.pendingDispatchKeys.clear();
    this.lastSyncRequestByFile.clear();
    this.laneScheduler.clear();
    for (const lane of this.lanes.values()) {
      this.cancelLaneDrain(lane);
    }
  }

  private maybePullFromWorker(force = false): void {
    const activeBatch = this.batch;
    if (
      !activeBatch ||
      this.state.role !== 'sender' ||
      this.state.transferState !== 'transferring'
    ) {
      return;
    }
    if (this.workerAllFilesSent || this.isLanTcpActive() || this.cloudPipeSwitching) return;

    const totalQueuedAndInFlight = this.pendingDispatchBytes + this.workerPullInFlightBytes;
    const headroom = this.getEffectiveProfile().prefetchWindowBytes - totalQueuedAndInFlight;
    const chunkSize = Math.max(1, activeBatch.negotiatedChunkSize);
    const minRefill = Math.min(MIN_REFILL_HEADROOM_BYTES, chunkSize * MIN_PULL_CHUNKS);
    if (!force && headroom < minRefill) return;
    if (headroom <= 0) return;

    const rawMaxBytes = Math.max(chunkSize, headroom);
    const count = Math.max(
      MIN_PULL_CHUNKS,
      Math.min(MAX_PULL_CHUNKS, Math.ceil(rawMaxBytes / chunkSize)),
    );
    const maxBytes = Math.min(rawMaxBytes, count * chunkSize);

    this.workerPullInFlightBytes += maxBytes;
    this.workerPullInFlightChunks += count;
    this.postSender({ type: 'pull', count, maxBytes });
  }

  private refreshSenderDrainedBytes(nowMs: number): {
    totalDrained: number;
    totalBuffered: number;
  } {
    if (this.isLanTcpActive()) {
      let totalBuffered = 0;
      let totalEnqueued = 0;
      for (const st of this.lanTcpLaneStates.values()) {
        const buf = st.state === 'open' ? st.bufferedAmount : 0;
        totalBuffered += buf;
        totalEnqueued += st.enqueuedBytes;
        st.drainedBytes = computeDrainedBytes(st.enqueuedBytes, buf, st.drainedBytes);
        st.speedTracker.record(st.drainedBytes, nowMs);
      }

      const activeBatch = this.batch;
      if (activeBatch) {
        // The worker reports per-file totals, which also cover bytes sent before a resume.
        return { totalDrained: activeBatch.drainedBytes, totalBuffered };
      }

      const activeBench = this.benchmark;
      if (activeBench && activeBench.role === 'sender') {
        activeBench.drainedBytes = Math.min(
          activeBench.totalBytes,
          computeDrainedBytes(totalEnqueued, totalBuffered, activeBench.drainedBytes),
        );
        return { totalDrained: activeBench.drainedBytes, totalBuffered };
      }

      return { totalDrained: 0, totalBuffered };
    }

    let totalBuffered = 0;

    for (const lane of this.lanes.values()) {
      const buf = lane.dataChannel?.readyState === 'open' ? lane.dataChannel.bufferedAmount : 0;
      totalBuffered += buf;

      // Never let RTCDataChannelStats.bytesSent or duplicate retransmits inflate
      // drainedBytes past (enqueuedBytes - bufferedAmount).
      const laneDrained = computeDrainedBytes(lane.enqueuedBytes, buf, lane.drainedBytes);
      if (laneDrained !== lane.drainedBytes) {
        lane.drainedBytes = laneDrained;
      }
      lane.speedTracker.record(lane.drainedBytes, nowMs);
      if (this.laneScheduler.noteDrained(lane.laneId, lane.drainedBytes, nowMs)) {
        // Emptying a full send buffer over a slow link is progress, not a stall.
        this.lastPayloadActivityMs = nowMs;
      }
    }

    const activeBatch = this.batch;
    if (activeBatch) {
      // Strictly use deduplicated unique bytes enqueued (activeBatch.totalEnqueuedBytes)
      // so retransmits on lost/recycled lanes never fabricate fake batch progress.
      const uniqueEnqueued = Math.max(
        0,
        activeBatch.totalEnqueuedBytes - activeBatch.discardedBytes,
      );
      const clampedBuffered = Math.min(uniqueEnqueued, totalBuffered);
      activeBatch.drainedBytes = Math.min(
        activeBatch.totalBytes,
        computeDrainedBytes(uniqueEnqueued, clampedBuffered, activeBatch.drainedBytes),
      );
      this.maybeEnterSenderVerifying(activeBatch, totalBuffered);
      return { totalDrained: activeBatch.drainedBytes, totalBuffered };
    }

    const activeBench = this.benchmark;
    if (activeBench && activeBench.role === 'sender') {
      activeBench.drainedBytes = Math.min(
        activeBench.totalBytes,
        computeDrainedBytes(
          activeBench.enqueuedBytes,
          Math.min(activeBench.enqueuedBytes, totalBuffered),
          activeBench.drainedBytes,
        ),
      );
      return { totalDrained: activeBench.drainedBytes, totalBuffered };
    }

    return { totalDrained: 0, totalBuffered };
  }

  private pendingDispatchCount(): number {
    return this.pendingDispatchQueue.length - this.pendingDispatchHead;
  }

  private popPendingDispatchHead(): void {
    const popped = this.pendingDispatchQueue[this.pendingDispatchHead];
    if (popped) {
      this.pendingDispatchKeys.delete(`${popped.fileIndex}:${popped.chunkIndex}`);
    }
    this.pendingDispatchHead += 1;
    if (this.pendingDispatchHead >= this.pendingDispatchQueue.length) {
      this.pendingDispatchQueue = [];
      this.pendingDispatchHead = 0;
    } else if (
      this.pendingDispatchHead > 64 &&
      this.pendingDispatchHead * 2 >= this.pendingDispatchQueue.length
    ) {
      this.pendingDispatchQueue = this.pendingDispatchQueue.slice(this.pendingDispatchHead);
      this.pendingDispatchHead = 0;
    }
  }

  private dispatchQueuedFrames(): void {
    const activeBatch = this.batch;
    // While verifying, the receiver can still ask for chunks a dropped connection lost.
    if (
      !activeBatch ||
      this.state.role !== 'sender' ||
      (this.state.transferState !== 'transferring' && this.state.transferState !== 'verifying')
    ) {
      return;
    }

    // Pipes stream inside sender.worker.ts; during a switch, frames wait in case it fails.
    if (this.isLanTcpActive() || this.cloudPipeSwitching) return;
    if (this.receiverHoldAtMs > 0) return;

    const openLanes = this.getOpenDataLanes();
    if (openLanes.length === 0) {
      return;
    }

    const laneMap = new Map<number, LanePeer>();
    const bufferedAmounts = new Map<number, number>();
    const thresholdsByLane = new Map<number, { lowWater: number; highWater: number }>();
    const eligibleIds: number[] = [];
    let maxHighWater = 0;

    for (const lane of openLanes) {
      const dc = lane.dataChannel;
      if (!dc || dc.readyState !== 'open') continue;
      const thresholds = this.getBackpressureThresholds(lane);
      dc.bufferedAmountLowThreshold = thresholds.lowWater;
      const currentBuffered = dc.bufferedAmount;
      laneMap.set(lane.laneId, lane);
      bufferedAmounts.set(lane.laneId, currentBuffered);
      thresholdsByLane.set(lane.laneId, thresholds);
      if (currentBuffered < thresholds.highWater) {
        eligibleIds.push(lane.laneId);
        if (thresholds.highWater > maxHighWater) maxHighWater = thresholds.highWater;
      }
    }

    const dispatchNowMs = performance.now();
    let sentAny = false;

    while (this.pendingDispatchHead < this.pendingDispatchQueue.length) {
      if (sentAny && performance.now() - dispatchNowMs > DISPATCH_BUDGET_MS) {
        // Each send blocks on the network thread. Let clicks and messages in between bursts.
        this.continueDispatchSoon();
        break;
      }
      const head = this.pendingDispatchQueue[this.pendingDispatchHead];
      if (!head || activeBatch.ackedFiles.has(head.fileIndex)) {
        if (head) {
          this.pendingDispatchBytes = Math.max(0, this.pendingDispatchBytes - head.payloadLength);
        }
        this.popPendingDispatchHead();
        continue;
      }

      if (eligibleIds.length === 0) {
        this.attachDrainWatchersOnOpenLanes();
        break;
      }

      const meta = activeBatch.files[head.fileIndex];
      const allowStripe = meta
        ? shouldStripeAcrossTurboLanes(meta.size, openLanes.length, meta.chunkSize)
        : openLanes.length > 1;

      let chosenLaneId: number | null;
      if (!allowStripe && eligibleIds.includes(0)) {
        chosenLaneId = 0;
      } else {
        chosenLaneId = this.laneScheduler.pickLane(eligibleIds, bufferedAmounts, maxHighWater);
      }

      if (chosenLaneId === null) {
        this.attachDrainWatchersOnOpenLanes();
        break;
      }

      const lane = laneMap.get(chosenLaneId);
      const dc = lane?.dataChannel;
      const thresholds = thresholdsByLane.get(chosenLaneId);
      if (!lane || !dc || dc.readyState !== 'open' || !thresholds) {
        const idx = eligibleIds.indexOf(chosenLaneId);
        if (idx >= 0) eligibleIds.splice(idx, 1);
        continue;
      }
      if ((bufferedAmounts.get(chosenLaneId) ?? 0) >= thresholds.highWater) {
        const idx = eligibleIds.indexOf(chosenLaneId);
        if (idx >= 0) eligibleIds.splice(idx, 1);
        this.ensureDrainWatcher(lane);
        continue;
      }

      try {
        stampChunkFrameBatchTag(head.frame, activeBatch.lanBatchTag ?? 0);
        dc.send(head.frame);
      } catch (err) {
        const actualBuffered = dc.bufferedAmount;
        bufferedAmounts.set(chosenLaneId, actualBuffered);
        if (actualBuffered > thresholds.lowWater) {
          const idx = eligibleIds.indexOf(chosenLaneId);
          if (idx >= 0) eligibleIds.splice(idx, 1);
          this.ensureDrainWatcher(lane);
          continue;
        }
        lane.error = err instanceof Error ? err.message : 'DataChannel send failed.';
        console.warn('[Starlink][Lane] dc.send failed while buffer low:', {
          laneId: lane.laneId,
          bufferedAmount: actualBuffered,
          error: lane.error,
        });
        const idx = eligibleIds.indexOf(chosenLaneId);
        if (idx >= 0) eligibleIds.splice(idx, 1);
        if (chosenLaneId > 0) {
          this.handleAuxiliaryLaneLost(chosenLaneId, lane.error);
          continue;
        }
        if (eligibleIds.length === 0) {
          break;
        }
        continue;
      }

      const nextBuffered = dc.bufferedAmount;
      bufferedAmounts.set(chosenLaneId, nextBuffered);
      if (nextBuffered >= thresholds.highWater) {
        const idx = eligibleIds.indexOf(chosenLaneId);
        if (idx >= 0) eligibleIds.splice(idx, 1);
        this.ensureDrainWatcher(lane);
      }

      this.popPendingDispatchHead();
      this.pendingDispatchBytes = Math.max(0, this.pendingDispatchBytes - head.payloadLength);

      this.laneScheduler.recordDispatched(
        lane.laneId,
        {
          fileIndex: head.fileIndex,
          chunkIndex: head.chunkIndex,
          payloadLength: head.payloadLength,
          laneEndBytes: lane.enqueuedBytes + head.payloadLength,
        },
        dispatchNowMs,
      );
      this.recordEnqueuedFrame(lane, head.fileIndex, head.chunkIndex, head.payloadLength);
      sentAny = true;
    }

    // Batch telemetry/ledger refresh ONCE per dispatch burst instead of per chunk
    // (eliminates 50,000–200,000 redundant bufferedAmount reads & allocations on 3 GB files).
    if (sentAny) {
      const now = performance.now();
      this.lastPayloadActivityMs = now;
      const { totalDrained } = this.refreshSenderDrainedBytes(now);
      this.syncSenderLedgerWithDrainedBytes(activeBatch, totalDrained, now);
      this.emitSenderTelemetry(activeBatch, totalDrained, now, false);
    }

    // Keep the worker prefetch window filled continuously even while lanes drain.
    this.maybePullFromWorker();
    this.maybeEnterSenderVerifying(activeBatch);
  }

  private continueDispatchSoon(): void {
    if (this.dispatchContinuation) return;
    // A message rather than a timer: background tabs throttle timers to one per second.
    const channel = new MessageChannel();
    this.dispatchContinuation = channel;
    channel.port1.onmessage = () => {
      channel.port1.close();
      this.dispatchContinuation = null;
      this.dispatchQueuedFrames();
    };
    channel.port2.postMessage(null);
  }

  private pumpBenchmark(): void {
    const bench = this.benchmark;
    if (
      !bench ||
      bench.role !== 'sender' ||
      this.state.phase !== 'connected'
    ) {
      return;
    }

    while (bench.enqueuedBytes < bench.totalBytes) {
      if (this.isLanTcpActive()) {
        return;
      }

      const openLanes = this.getOpenDataLanes();
      if (openLanes.length === 0) return;

      let chosenLane: LanePeer | null = null;
      let bestBuffered = Infinity;
      const start = bench.rrCursor % openLanes.length;
      for (let i = 0; i < openLanes.length; i++) {
        const idx = (start + i) % openLanes.length;
        const candidate = openLanes[idx];
        const dc = candidate.dataChannel;
        if (!dc || dc.readyState !== 'open') continue;
        const { lowWater, highWater } = this.getBackpressureThresholds(candidate);
        dc.bufferedAmountLowThreshold = lowWater;
        if (dc.bufferedAmount < highWater && dc.bufferedAmount < bestBuffered) {
          bestBuffered = dc.bufferedAmount;
          chosenLane = candidate;
          bench.rrCursor = (idx + 1) % openLanes.length;
        }
      }

      if (!chosenLane || !chosenLane.dataChannel) {
        this.attachDrainWatchersOnOpenLanes();
        break;
      }

      const remaining = bench.totalBytes - bench.enqueuedBytes;
      const isTail = remaining < bench.chunkSize && bench.tailFrame !== null;
      const frame = isTail
        ? bench.tailFrame!
        : bench.frames[bench.rrCursor % bench.frames.length];
      const payloadLength = isTail ? bench.tailPayloadLength : bench.chunkSize;

      try {
        chosenLane.dataChannel.send(frame);
      } catch (err) {
        const { lowWater } = this.getBackpressureThresholds(chosenLane);
        if (chosenLane.dataChannel.bufferedAmount > lowWater) {
          this.ensureDrainWatcher(chosenLane);
          continue;
        }
        chosenLane.error = err instanceof Error ? err.message : 'Benchmark send failed.';
        console.warn('[Starlink][Benchmark] dc.send failed:', {
          laneId: chosenLane.laneId,
          error: chosenLane.error,
        });
        break;
      }

      chosenLane.enqueuedBytes += payloadLength;
      bench.enqueuedBytes += payloadLength;
      this.lastPayloadActivityMs = performance.now();
    }

    const now = performance.now();
    this.emitSenderBenchmarkTelemetry(now, false);
  }

  private emitSenderBenchmarkTelemetry(nowMs: number, force: boolean): void {
    const bench = this.benchmark;
    if (!bench || bench.role !== 'sender') return;
    const { totalDrained } = this.refreshSenderDrainedBytes(nowMs);
    this.batchSpeedTracker.record(totalDrained, nowMs);

    if (!force && nowMs - this.lastUiEmitMs < UI_UPDATE_INTERVAL_MS) return;
    this.lastUiEmitMs = nowMs;

    const speedSnap = this.batchSpeedTracker.getSnapshot(nowMs);
    const elapsedMs = Math.max(1, nowMs - bench.startedAtMs);
    this.patch({
      benchmark: {
        status: 'running',
        totalBytes: bench.totalBytes,
        bytesTransferred: totalDrained,
        speedBytesPerSec: speedSnap.bytesPerSec,
        speedMbps: speedSnap.mbps,
        elapsedMs,
        laneBreakdown: this.buildBenchmarkLaneBreakdown(nowMs),
      },
      telemetry: {
        ...this.state.telemetry,
        speedBytesPerSec: speedSnap.bytesPerSec,
        speedMbps: speedSnap.mbps,
        drainedBytes: totalDrained,
        bytesTransferred: totalDrained,
        totalBytes: bench.totalBytes,
        activeLanes: this.countOpenDataLanes(),
        targetLanes: bench.targetLanes,
        lanes: this.buildLanesTelemetry(bench.targetLanes),
      },
    });
  }

  private attachDrainWatchersOnOpenLanes(): void {
    for (const lane of this.getOpenDataLanes()) {
      this.ensureDrainWatcher(lane);
    }
  }

  private ensureDrainWatcher(lane: LanePeer): void {
    const dc = lane.dataChannel;
    if (!dc || dc.readyState !== 'open' || lane.waitingForDrain) return;

    const { lowWater } = this.getBackpressureThresholds(lane);
    lane.waitingForDrain = true;

    lane.cancelDrain = attachDrainWatcher(
      dc,
      lowWater,
      () => {
        lane.waitingForDrain = false;
        lane.cancelDrain = null;
        if (this.state.phase !== 'connected') return;

        const now = performance.now();
        if (this.benchmark && this.benchmark.role === 'sender') {
          this.pumpBenchmark();
          this.emitSenderBenchmarkTelemetry(now, false);
          return;
        }

        if (this.batch && !this.state.paused) {
          const { totalDrained } = this.refreshSenderDrainedBytes(now);
          this.emitSenderTelemetry(this.batch, totalDrained, now, false);
          this.dispatchQueuedFrames();
          this.fetchStragglers(this.batch);
        }
      },
      DRAIN_SAFETY_POLL_MS,
    );
  }

  private recordEnqueuedFrame(
    lane: LanePeer,
    fileIndex: number,
    chunkIndex: number,
    payloadLength: number,
  ): void {
    const activeBatch = this.batch;
    if (!activeBatch) return;

    lane.enqueuedBytes += payloadLength;

    let tracker = activeBatch.sentTrackers.get(fileIndex);
    const meta = activeBatch.files[fileIndex];
    if (!tracker && meta) {
      tracker = new ChunkTracker(meta.totalChunks);
      activeBatch.sentTrackers.set(fileIndex, tracker);
    }

    let enqueuedForFile = activeBatch.enqueuedByFile[fileIndex] ?? 0;
    if (!tracker || tracker.markReceived(chunkIndex)) {
      enqueuedForFile = meta
        ? Math.min(meta.size, enqueuedForFile + payloadLength)
        : enqueuedForFile + payloadLength;
      if (fileIndex < activeBatch.enqueuedByFile.length) {
        activeBatch.enqueuedByFile[fileIndex] = enqueuedForFile;
      }
      activeBatch.totalEnqueuedBytes += payloadLength;
    } else {
      activeBatch.discardedBytes = Math.max(0, activeBatch.discardedBytes - payloadLength);
    }
  }

  private syncSenderLedgerWithDrainedBytes(
    activeBatch: ActiveBatchContext,
    totalDrained: number,
    now: number,
  ): void {
    const drainedByFile = computePerFileDrainedBytes(activeBatch.enqueuedByFile, totalDrained);
    for (let i = 0; i < drainedByFile.length; i++) {
      if (activeBatch.ackedFiles.has(i)) continue;
      const meta = activeBatch.files[i];
      if (!meta) continue;
      const drained = Math.min(meta.size, drainedByFile[i] ?? 0);
      const prev = activeBatch.ledger.getBytes(i);
      const enqueued = activeBatch.enqueuedByFile[i] ?? 0;
      if (enqueued === 0 && prev === 0 && drained === 0) continue;

      activeBatch.ledger.setBytes(i, drained);
      let fileTracker = this.fileSpeedTrackers.get(i);
      if (!fileTracker) {
        fileTracker = createSpeedTracker();
        this.fileSpeedTrackers.set(i, fileTracker);
      }
      fileTracker.record(drained, now);
      const fileSnap = fileTracker.getSnapshot(now);
      activeBatch.ledger.markDirty(i, {
        bytesTransferred: drained,
        speedBytesPerSec: fileSnap.bytesPerSec,
        speedMbps: fileSnap.mbps,
        etaSec: computeEtaSeconds(meta.size, drained, fileSnap.bytesPerSec),
      });
    }
  }

  private emitSenderTelemetry(
    activeBatch: ActiveBatchContext,
    totalDrained: number,
    now: number,
    forceEmit: boolean,
  ): void {
    this.batchSpeedTracker.record(totalDrained, now);
    const batchSnap = this.batchSpeedTracker.getSnapshot(now);
    const peakSnap = this.peakSpeedTracker.record(batchSnap.bytesPerSec);

    if (!forceEmit && now - this.lastUiEmitMs < UI_UPDATE_INTERVAL_MS) {
      return;
    }
    this.lastUiEmitMs = now;

    const elapsedSec = Math.max((now - activeBatch.startedAtMs) / 1000, 0.01);
    const avgSpeedBytesPerSec = totalDrained / elapsedSec;
    const avgSpeedMbps = (avgSpeedBytesPerSec * 8) / 1_000_000;

    const flushed = activeBatch.ledger.flush(this.state.transfers, now, UI_UPDATE_INTERVAL_MS, forceEmit);

    this.patch({
      telemetry: {
        ...this.state.telemetry,
        speedBytesPerSec: batchSnap.bytesPerSec,
        speedMbps: batchSnap.mbps,
        peakSpeedBytesPerSec: peakSnap.bytesPerSec,
        peakSpeedMbps: peakSnap.mbps,
        avgSpeedBytesPerSec,
        avgSpeedMbps,
        bytesTransferred: totalDrained,
        drainedBytes: totalDrained,
        totalBytes: activeBatch.totalBytes,
        etaSec: computeEtaSeconds(
          activeBatch.totalBytes,
          totalDrained,
          batchSnap.bytesPerSec,
        ),
        activeLanes: this.countOpenDataLanes(),
        targetLanes: activeBatch.turboLanes,
        chunkSizeBytes: activeBatch.negotiatedChunkSize,
        channelMode: channelModeLabel(activeBatch.orderedChannels, this.state.transportEngine),
        transportEngine: this.state.transportEngine,
        orderedChannels: activeBatch.orderedChannels,
        lanes: this.buildLanesTelemetry(activeBatch.turboLanes),
      },
      transfers: flushed.items,
    });
  }

  private getTotalOpenLaneBufferedBytes(): number {
    let total = 0;
    if (this.isLanTcpActive()) {
      for (const st of this.lanTcpLaneStates.values()) {
        if (st.state === 'open') total += st.bufferedAmount;
      }
      return total;
    }
    for (const lane of this.lanes.values()) {
      if (lane.dataChannel?.readyState === 'open') {
        total += lane.dataChannel.bufferedAmount;
      }
    }
    return total;
  }

  private maybeEnterSenderVerifying(
    activeBatch: ActiveBatchContext,
    knownBufferedBytes?: number,
  ): void {
    if (
      this.state.role !== 'sender' ||
      this.state.transferState !== 'transferring' ||
      !this.workerAllFilesSent ||
      this.pendingRequeueKeys.size > 0
    ) {
      return;
    }
    if (!this.isLanTcpActive() && this.pendingDispatchCount() > 0) {
      return;
    }
    const totalBuffered = knownBufferedBytes ?? this.getTotalOpenLaneBufferedBytes();
    if (totalBuffered > 0 || activeBatch.drainedBytes < activeBatch.totalBytes) {
      return;
    }
    for (let i = 0; i < activeBatch.files.length; i += 1) {
      const meta = activeBatch.files[i];
      if (!meta || activeBatch.ackedFiles.has(i)) continue;
      activeBatch.ledger.setBytes(i, meta.size);
      activeBatch.ledger.markDirty(i, {
        status: 'verifying',
        bytesTransferred: meta.size,
        speedBytesPerSec: 0,
        speedMbps: 0,
        etaSec: 0,
      });
    }
    const flushed = activeBatch.ledger.flush(
      this.state.transfers,
      performance.now(),
      UI_UPDATE_INTERVAL_MS,
      true,
    );
    this.patch({
      transferState: 'verifying',
      transfers: flushed.items,
    });
  }

  private computeTotalTransferred(activeBatch: ActiveBatchContext): number {
    return Math.min(activeBatch.totalBytes, activeBatch.ledger.totalBytesTransferred);
  }

  private recordReceiverProgressSample(
    activeBatch: ActiveBatchContext,
    fileIndex: number,
    fileBytes: number,
    forceEmit = false,
  ): void {
    const now = performance.now();
    const totalTransferred = this.computeTotalTransferred(activeBatch);
    this.batchSpeedTracker.record(totalTransferred, now);

    let fileTracker = this.fileSpeedTrackers.get(fileIndex);
    if (!fileTracker) {
      fileTracker = createSpeedTracker();
      this.fileSpeedTrackers.set(fileIndex, fileTracker);
    }
    fileTracker.record(fileBytes, now);

    const meta = activeBatch.files[fileIndex];
    if (!meta) return;

    const batchSnap = this.batchSpeedTracker.getSnapshot(now);
    const peakSnap = this.peakSpeedTracker.record(batchSnap.bytesPerSec);
    const fileSnap = fileTracker.getSnapshot(now);
    const etaSec = computeEtaSeconds(meta.size, fileBytes, fileSnap.bytesPerSec);

    if (!activeBatch.finalizedFiles.has(fileIndex) && !activeBatch.receivedBytesFiles.has(fileIndex)) {
      activeBatch.ledger.markDirty(fileIndex, {
        bytesTransferred: fileBytes,
        speedBytesPerSec: fileSnap.bytesPerSec,
        speedMbps: fileSnap.mbps,
        etaSec,
      });
    }

    if (!forceEmit && now - this.lastUiEmitMs < UI_UPDATE_INTERVAL_MS) {
      return;
    }
    this.lastUiEmitMs = now;

    const elapsedSec = Math.max((now - activeBatch.startedAtMs) / 1000, 0.01);
    const avgSpeedBytesPerSec = totalTransferred / elapsedSec;
    const avgSpeedMbps = (avgSpeedBytesPerSec * 8) / 1_000_000;

    const flushed = activeBatch.ledger.flush(this.state.transfers, now, UI_UPDATE_INTERVAL_MS, forceEmit);

    this.patch({
      telemetry: {
        ...this.state.telemetry,
        speedBytesPerSec: batchSnap.bytesPerSec,
        speedMbps: batchSnap.mbps,
        peakSpeedBytesPerSec: peakSnap.bytesPerSec,
        peakSpeedMbps: peakSnap.mbps,
        avgSpeedBytesPerSec,
        avgSpeedMbps,
        bytesTransferred: totalTransferred,
        drainedBytes: totalTransferred,
        totalBytes: activeBatch.totalBytes,
        etaSec: computeEtaSeconds(
          activeBatch.totalBytes,
          totalTransferred,
          batchSnap.bytesPerSec,
        ),
        activeLanes: this.countOpenDataLanes(),
        targetLanes: activeBatch.turboLanes,
        chunkSizeBytes: activeBatch.negotiatedChunkSize,
        channelMode: channelModeLabel(activeBatch.orderedChannels, this.state.transportEngine),
        transportEngine: this.state.transportEngine,
        orderedChannels: activeBatch.orderedChannels,
        lanes: this.buildLanesTelemetry(activeBatch.turboLanes),
      },
      transfers: flushed.items,
    });
  }

  // ---------- Signaling & Mutual HMAC Auth ----------

  private createSignalingClient(epoch: number): SignalingClient {
    const signaling = new SignalingClient();
    this.signaling = signaling;

    signaling.onMessage((msg) => {
      if (epoch !== this.sessionEpoch) return;
      void this.handleSignalingMessage(msg, epoch);
    });

    signaling.onError(() => {
      if (epoch !== this.sessionEpoch) return;
      if (this.shouldKeepSignalingAlive()) {
        console.warn('[Starlink][Signaling] Transient error; will attempt resume-room.');
        return;
      }
      if (this.state.phase === 'connected' || this.state.phase === 'reconnecting') {
        console.warn('[Starlink][Signaling] Error during active session.');
        return;
      }
      this.patch({
        phase: 'error',
        error: 'Could not reach signaling server. Check your internet connection and try again.',
      });
    });

    signaling.onClose((event) => {
      if (epoch !== this.sessionEpoch) return;
      if (this.shouldKeepSignalingAlive() && event.code !== 4001 && event.code !== 4003) {
        console.info('[Starlink][Signaling] Connection dropped — scheduling room resume...', {
          code: event.code,
          reason: event.reason,
        });
        // File data does not travel over signaling, so a healthy transfer carries on.
        if (this.batch && !this.isPrimaryTransportOpen()) this.triggerAutoResume(epoch);
        this.scheduleSignalingReconnect(epoch);
        return;
      }
      if (this.state.phase === 'connected' || this.state.phase === 'reconnecting') {
        console.warn('[Starlink][Signaling] WebSocket closed while connected (aux lanes unavailable until reconnected):', {
          code: event.code,
          reason: event.reason,
        });
        if (this.state.role === 'receiver' && event.code !== 4001 && event.code !== 4003) {
          if (this.batch && !this.isPrimaryTransportOpen()) this.triggerAutoResume(epoch);
          else this.scheduleReceiverSignalingReconnect(epoch);
        }
        return;
      }
      if (this.state.phase === 'error' || this.state.phase === 'disconnected') return;
      this.patch({
        phase: 'disconnected',
        error:
          event.code === 4001
            ? 'This room has expired. Start a new session to share again.'
            : null,
        errorKind: event.code === 4001 ? 'room-invalid' : null,
        notice: event.code === 4001 ? null : 'Connection closed.',
      });
    });

    return signaling;
  }

  private resetEcdhState(): void {
    this.ecdhKeyPair = null;
    this.ecdhPublicKeySent = false;
    this.sasApprovedBySender = false;
  }

  private async beginEcdhAuth(epoch: number): Promise<void> {
    const roomId = this.state.roomId;
    if (!roomId || !this.signaling?.isOpen) return;
    this.earlySignals.length = 0;
    this.auth = emptyAuthState();
    this.resetEcdhState();
    try {
      const keyPair = await generateEcdhKeyPair();
      if (epoch !== this.sessionEpoch || !this.signaling?.isOpen) return;
      this.ecdhKeyPair = keyPair;
      const publicKey = await exportEcdhPublicKey(keyPair.publicKey);
      if (epoch !== this.sessionEpoch || !this.signaling?.isOpen) return;
      this.ecdhPublicKeySent = true;
      this.signaling.send({ type: 'ecdh-public-key', roomId, publicKey });
    } catch (err) {
      if (epoch !== this.sessionEpoch) return;
      console.warn('[Starlink][ECDH] Failed to initialize key exchange:', err);
      this.patch({
        phase: 'error',
        error: 'Secure code pairing requires HTTPS or localhost.',
        errorKind: 'generic',
      });
    }
  }

  private async handleEcdhPublicKey(peerPublicKey: string, epoch: number): Promise<void> {
    const roomId = this.state.roomId;
    const role = this.state.role;
    if (!roomId || !role || !this.signaling?.isOpen) return;

    if (!this.ecdhKeyPair) {
      await this.beginEcdhAuth(epoch);
    }
    if (epoch !== this.sessionEpoch || !this.ecdhKeyPair) return;

    try {
      const derivedSecret = await deriveEcdhSharedSecret(
        this.ecdhKeyPair.privateKey,
        peerPublicKey,
        roomId,
      );
      const sasCode = await deriveSasCode(derivedSecret, roomId);
      if (epoch !== this.sessionEpoch) return;

      if (role === 'sender') {
        this.patch({
          sessionSecret: derivedSecret,
          pendingApproval: { roomId, sasCode },
          localSasCode: sasCode,
          notice: `Verify code ${sasCode} matches the receiver, then approve.`,
        });
      } else {
        this.patch({
          sessionSecret: derivedSecret,
          localSasCode: sasCode,
          notice: `Waiting for sender to approve code ${sasCode}…`,
        });
      }
    } catch (err) {
      if (epoch !== this.sessionEpoch) return;
      console.warn('[Starlink][ECDH] Key derivation failed:', err);
      this.patch({
        phase: 'error',
        error: 'Secure key exchange failed. Please try pairing again.',
        errorKind: 'auth-failed',
      });
    }
  }

  private async handleSignalingMessage(
    msg: ServerSignalingMessage,
    epoch: number,
  ): Promise<void> {
    switch (msg.type) {
      case 'create-room': {
        this.senderReconnectToken = msg.reconnectToken;
        const secret = this.state.sessionSecret;
        if (!secret) return;
        let shareOrigin = window.location.origin;
        const host = window.location.hostname.toLowerCase();
        const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
        if (window.location.protocol === 'https:' && isLoopback && typeof fetch === 'function') {
          try {
            const ctrl = new AbortController();
            const timer = window.setTimeout(() => ctrl.abort(), 600);
            const res = await fetch('/api/lan-ip', { signal: ctrl.signal, cache: 'no-store' });
            window.clearTimeout(timer);
            if (res.ok) {
              const payload = (await res.json()) as { ip?: string | null };
              shareOrigin = resolveShareOrigin(window.location.origin, payload.ip ?? null);
            }
          } catch {
            shareOrigin = window.location.origin;
          }
        }
        if (epoch !== this.sessionEpoch) return;
        const shareUrl = buildShareUrl(
          shareOrigin,
          msg.roomId,
          this.state.mode,
          secret,
        );
        this.patch({
          roomId: msg.roomId,
          shareUrl,
          expiresAt: msg.expiresAt,
          phase: 'waiting-for-peer',
          senderAway: false,
          error: null,
        });
        return;
      }

      case 'resume-room': {
        this.signalingReconnectAttempt = 0;
        this.patch({
          expiresAt: msg.expiresAt,
          senderAway: false,
          notice: msg.peerConnected
            ? this.state.transferState === 'reconnecting'
              ? 'Signaling restored — reconnecting peer...'
              : this.state.notice
            : 'Room restored. Waiting for receiver…',
        });
        if (
          msg.peerConnected &&
          this.state.authMode === 'ecdh' &&
          !this.ecdhPublicKeySent &&
          !this.auth.remoteMacVerified
        ) {
          void this.beginEcdhAuth(epoch);
          return;
        }
        if (msg.peerConnected && this.isRejoiningSession()) this.beginMutualAuth();
        if (msg.peerConnected && this.batch) {
          if (
            !this.pipeEngine &&
            this.state.transferState === 'transferring' &&
            this.batch.turboLanes > 1 &&
            this.countOpenDataLanes() < this.batch.turboLanes
          ) {
            void this.openAuxiliaryTurboLanes(this.batch.turboLanes, epoch);
          }
        }
        return;
      }

      case 'join-room': {
        const authMode = msg.authMode ?? 'secret';
        if (this.state.role === 'receiver' && !msg.peerJoined) {
          const senderOnline = msg.senderOnline !== false;
          if (this.isRejoiningSession()) {
            // If the sender is away too, its return starts the verification instead.
            this.patch({ authMode, senderAway: !senderOnline });
            if (senderOnline) this.beginMutualAuth();
            return;
          }
          this.patch({
            roomId: msg.roomId,
            authMode,
            expiresAt: msg.expiresAt ?? null,
            senderAway: !senderOnline,
            phase: 'authenticating',
            error: null,
            notice: senderOnline ? null : 'Waiting for sender to return…',
          });
          if (senderOnline) {
            if (this.batch && this.state.transferState === 'reconnecting') {
              this.beginMutualAuth();
            } else if (authMode === 'ecdh') {
              void this.beginEcdhAuth(epoch);
            } else {
              this.beginMutualAuth();
            }
          }
          return;
        }
        if (this.state.role === 'sender' && msg.peerJoined) {
          if (this.isRejoiningSession() && authMode === 'secret') {
            // Only the same receiver can pass verification, so its transfer is kept.
            this.patch({ authMode });
            this.beginMutualAuth();
            return;
          }
          this.resetAllLanes();
          this.resetEcdhState();
          this.patch({
            phase: 'authenticating',
            authMode,
            pendingApproval: null,
            localSasCode: null,
            senderAway: false,
            error: null,
            errorKind: null,
            notice:
              authMode === 'ecdh'
                ? 'Device requested access via 6-character code. Preparing verification code…'
                : 'Device connected. Verifying link…',
            security: emptySecurity(),
          });
          if (authMode === 'ecdh') {
            void this.beginEcdhAuth(epoch);
          } else {
            this.beginMutualAuth();
          }
        }
        return;
      }

      case 'ecdh-public-key': {
        await this.handleEcdhPublicKey(msg.publicKey, epoch);
        return;
      }

      case 'sas-approve': {
        if (this.state.role !== 'receiver') return;
        this.sasApprovedBySender = true;
        this.patch({
          notice: 'Sender approved! Finishing secure handshake…',
        });
        this.beginMutualAuth();
        return;
      }

      case 'sender-disconnected': {
        if (this.state.role !== 'receiver') return;
        this.patch({
          senderAway: true,
          notice: 'Waiting for sender to return…',
        });
        return;
      }

      case 'sender-reconnected': {
        if (this.state.role !== 'receiver') return;
        this.patch({
          senderAway: false,
          notice: 'Sender returned. Resuming connection…',
        });
        if (this.isRejoiningSession()) {
          this.beginMutualAuth();
          return;
        }
        if (
          !this.auth.remoteMacVerified &&
          !this.webrtcStarted &&
          !this.lanTcpAttempted
        ) {
          if (this.state.authMode === 'ecdh') {
            if (!this.state.sessionSecret) {
              void this.beginEcdhAuth(epoch);
            }
          } else if (!this.auth.localNonce) {
            this.beginMutualAuth();
          }
        }
        return;
      }

      case 'auth-challenge': {
        this.auth.remoteNonce = msg.nonce;
        await this.advanceAuth(epoch);
        return;
      }

      case 'auth-response': {
        if (msg.mac) this.auth.remoteMac = msg.mac;
        if (msg.verified === true) this.auth.remoteConfirmedUs = true;
        await this.advanceAuth(epoch);
        return;
      }

      case 'signal': {
        if (
          !this.auth.remoteMacVerified ||
          !this.auth.remoteConfirmedUs ||
          (this.state.authMode === 'ecdh' && !this.sasApprovedBySender)
        ) {
          if (this.earlySignals.length < MAX_EARLY_SIGNALS) {
            this.earlySignals.push({ lane: msg.lane ?? 0, signal: msg.signal });
          }
          return;
        }
        if (msg.signal.kind === 'transport') {
          if (msg.signal.action === 'use-relay' && this.state.role === 'receiver') {
            void this.joinRelay(epoch).then((opened) => {
              if (!opened) return;
              this.announceRelayReady(this.batch?.batchId ?? 'idle');
              // Lanes that never opened get no close event, so drop them here.
              if (this.lanes.get(0)?.controlChannel?.readyState !== 'open') this.closeWebRtcLanes();
            });
          } else if (msg.signal.action === 'cancel') {
            this.handleControlMessage({ type: 'cancel', batchId: msg.signal.batchId });
          } else if (msg.signal.action === 'pause' || msg.signal.action === 'resume') {
            const { action, batchId, seq } = msg.signal;
            this.handleControlMessage({ type: action, batchId, seq });
          } else if (msg.signal.action === 'restart-ice' && this.state.role === 'sender') {
            // Both sides notice the same outage: one fresh offer answers both.
            if (performance.now() - this.primaryOfferAtMs < DUPLICATE_OFFER_WINDOW_MS) return;
            if (this.state.transferState !== 'reconnecting') this.triggerAutoResume(epoch);
            this.retryReconnect();
          }
          return;
        }
        if (this.pipeEngine) return;
        this.enqueueLaneSignal(msg.lane ?? 0, msg.signal, epoch);
        return;
      }

      case 'lan-stream-token': {
        this.lanStreamToken = msg.token;
        if (msg.relay) void this.adoptRelayGrant(msg.relay, epoch);
        // A pipe can only reopen with the ticket issued after re-verification.
        if (this.pipeEngine) this.attemptRecovery(epoch);
        if (
          this.auth.remoteMacVerified &&
          this.auth.remoteConfirmedUs &&
          this.isLanTcpEligible() &&
          !this.lanTcpAttempted &&
          !this.webrtcStarted
        ) {
          this.clearLanTcpFallbackTimer();
          void this.tryOpenLanTcpTransport(epoch);
        }
        return;
      }

      case 'peer-left': {
        // If WebRTC DataChannels are actively carrying a batch, don't kill a live direct P2P transfer
        // just because the signaling WS flickered (e.g. proxy ECONNRESET or mobile network blip).
        // The peer will still trigger real disconnect/reconnect if DataChannels actually drop.
        if (
          this.batch &&
          this.isPrimaryTransportOpen() &&
          (this.state.transferState === 'transferring' ||
            this.state.transferState === 'paused' ||
            this.state.transferState === 'verifying' ||
            this.state.transferState === 'offering')
        ) {
          console.info('[Starlink][Signaling] Peer signaling dropped; its data link is still open.');
          this.patch({
            notice:
              this.state.transferState === 'paused'
                ? this.state.notice
                : 'Signaling temporarily lost — the transfer continues.',
          });
          return;
        }
        this.abortActiveBatch('peer-cancel');
        this.benchmark?.abortController.abort();
        this.benchmark = null;
        this.clearReconnectTimers();
        this.stopStallWatchdog();
        if (this.batch && this.state.role === 'receiver') {
          this.postReceiver({ type: 'abort-all' });
        }
        this.batch = null;
        this.resetDispatchPipeline();
        this.resetAllLanes();
        this.earlySignals.length = 0;
        this.auth = emptyAuthState();

        if (this.state.role === 'sender') {
          this.resetEcdhState();
          this.patch({
            transferState: 'pairing',
            phase: 'waiting-for-peer',
            authMode: 'secret',
            pendingApproval: null,
            localSasCode: null,
            batchActive: false,
            paused: false,
            pausedBy: null,
            pendingOffer: null,
            transfers: this.state.transfers.filter((item) => item.status === 'completed'),
            benchmark: emptyBenchmark(),
            security: emptySecurity(),
            notice: 'Receiver disconnected. Share link remains active until expiry.',
          });
        } else {
          this.manualSignalingClose = true;
          this.patch({
            transferState: 'idle',
            phase: 'disconnected',
            pendingApproval: null,
            localSasCode: null,
            senderAway: false,
            batchActive: false,
            paused: false,
            pausedBy: null,
            pendingOffer: null,
            transfers: this.state.transfers.filter((item) => item.status === 'completed'),
            benchmark: emptyBenchmark(),
            security: emptySecurity(),
            notice: 'Sender disconnected.',
          });
          this.signaling?.close();
        }
        return;
      }

      case 'error': {
        if (this.batch && this.webrtcStarted) {
          // A signaling refusal cannot invalidate an encrypted link that already exists.
          console.warn('[Starlink][Signaling] Refused during a transfer:', msg.code);
          return;
        }
        this.abortActiveBatch('error');
        this.benchmark?.abortController.abort();
        this.benchmark = null;
        this.clearReconnectTimers();
        this.clearLanTimeout();
        this.clearSignalingReconnectTimer();
        this.resetDispatchPipeline();
        this.resetAllLanes();
        this.resetEcdhState();
        this.earlySignals.length = 0;
    this.auth = emptyAuthState();
        const errorKind: SessionErrorKind =
          msg.code === 'ROOM_NOT_FOUND' ||
          msg.code === 'INVALID_ROOM_ID' ||
          msg.code === 'ROOM_FULL' ||
          msg.code === 'RATE_LIMITED'
            ? 'room-invalid'
            : msg.code === 'AUTH_FAILED'
              ? 'auth-failed'
              : 'generic';
        const friendlyMessage =
          msg.code === 'ROOM_NOT_FOUND'
            ? 'Room expired or not found. Double-check the 6-character code or ask the sender for a fresh link.'
            : msg.code === 'INVALID_ROOM_ID'
              ? 'Enter a valid 6-character room code (no 0/O or 1/I/l).'
              : msg.code === 'RATE_LIMITED'
                ? 'Too many failed attempts. Please wait a minute and try again.'
                : msg.code === 'ROOM_FULL'
                  ? 'This room already has two devices connected. Start a new session instead.'
                  : msg.code === 'SENDER_AWAY'
                    ? 'Sender is temporarily offline. Waiting for them to return…'
                    : msg.code === 'AUTH_FAILED'
                      ? 'Connection was declined or the link could not be verified.'
                      : msg.message;
        this.patch({
          phase: 'error',
          pendingApproval: null,
          localSasCode: null,
          senderAway: false,
          batchActive: false,
          paused: false,
          pausedBy: null,
          pendingOffer: null,
          benchmark: emptyBenchmark(),
          error: friendlyMessage,
          errorKind,
        });
        if (
          msg.code === 'AUTH_FAILED' ||
          msg.code === 'ROOM_NOT_FOUND' ||
          msg.code === 'ROOM_FULL' ||
          msg.code === 'RATE_LIMITED'
        ) {
          this.manualSignalingClose = true;
          this.signaling?.close();
        }
      }
    }
  }

  /** Signaling returned to a session whose peer link is alive or being recovered. */
  private isRejoiningSession(): boolean {
    return (
      this.webrtcStarted &&
      this.state.sessionSecret !== null &&
      (this.batch !== null || this.isPrimaryTransportOpen())
    );
  }

  private beginMutualAuth(): void {
    const roomId = this.state.roomId;
    if (!roomId || !this.signaling?.isOpen) return;

    this.earlySignals.length = 0;
    this.auth = emptyAuthState();
    const localNonce = generateNonce();
    this.auth.localNonce = localNonce;
    this.signaling.send({ type: 'auth-challenge', roomId, nonce: localNonce });
  }

  private async advanceAuth(epoch: number): Promise<void> {
    const { roomId, sessionSecret, role } = this.state;
    if (!roomId || !sessionSecret || !role || !this.signaling?.isOpen) return;
    if (!this.auth.localNonce || !this.auth.remoteNonce) return;

    if (!this.auth.macSent) {
      this.auth.macSent = true;
      const mac = await computeAuthMac(sessionSecret, {
        roomId,
        role,
        challengerNonce: this.auth.remoteNonce,
        responderNonce: this.auth.localNonce,
      });
      if (epoch !== this.sessionEpoch || !this.signaling?.isOpen) return;
      this.signaling.send({ type: 'auth-response', roomId, mac });
    }

    if (this.auth.remoteMac && !this.auth.remoteMacVerified && !this.auth.verifying) {
      this.auth.verifying = true;
      const peerRole: PeerRole = role === 'sender' ? 'receiver' : 'sender';
      const valid = await verifyAuthMac(
        sessionSecret,
        {
          roomId,
          role: peerRole,
          challengerNonce: this.auth.localNonce,
          responderNonce: this.auth.remoteNonce,
        },
        this.auth.remoteMac,
      );
      this.auth.verifying = false;
      if (epoch !== this.sessionEpoch || !this.signaling?.isOpen) return;

      if (!valid) {
        this.signaling.send({
          type: 'error',
          roomId,
          code: 'AUTH_FAILED',
          message: 'Peer failed HMAC-SHA256 verification.',
        });
        this.earlySignals.length = 0;
    this.auth = emptyAuthState();

        if (role === 'sender') {
          this.patch({
            phase: 'waiting-for-peer',
            security: emptySecurity(),
            notice: 'Rejected an unauthorized peer with an invalid secret.',
          });
        } else {
          this.patch({
            phase: 'error',
            security: emptySecurity(),
            error: 'Could not verify this link passcode. Make sure the code and link match the sender.',
            errorKind: 'auth-failed',
          });
          this.signaling.close();
        }
        return;
      }

      this.auth.remoteMacVerified = true;
      this.signaling.send({ type: 'auth-response', roomId, verified: true });
      this.patch({
        security: { ...this.state.security, hmacVerified: true },
      });
    }

    const verified =
      this.auth.remoteMacVerified &&
      this.auth.remoteConfirmedUs &&
      (this.state.authMode !== 'ecdh' || this.sasApprovedBySender);
    if (verified && this.webrtcStarted) {
      // Both sides re-joined an existing session: signaling is trusted again.
      this.replayEarlySignals(epoch);
      if (!this.pipeEngine) this.attemptRecovery(epoch);
      return;
    }
    if (
      verified &&
      !this.webrtcStarted &&
      !this.lanTcpAttempted
    ) {
      if (this.isLanTcpEligible()) {
        if (this.lanStreamToken) {
          this.clearLanTcpFallbackTimer();
          void this.tryOpenLanTcpTransport(epoch);
          return;
        }
        if (this.lanTcpFallbackTimer === null) {
          this.patch({
            phase: 'connecting-webrtc',
            notice: 'Device verified. Connecting Direct LAN TCP Turbo...',
          });
          this.lanTcpFallbackTimer = window.setTimeout(() => {
            this.lanTcpFallbackTimer = null;
            if (epoch !== this.sessionEpoch || this.lanTcpAttempted || this.webrtcStarted) return;
            if (this.lanStreamToken) {
              void this.tryOpenLanTcpTransport(epoch);
            } else {
              console.warn('[Starlink][LanTCP] No LAN stream token received; falling back to WebRTC.');
              void this.startWebRtcConnection(epoch);
            }
          }, LAN_TCP_TOKEN_WAIT_MS);
        }
        return;
      }

      if (
        this.state.mode === 'wan' &&
        this.state.role === 'sender' &&
        this.state.preferredWanEngine === 'cloud-pipe'
      ) {
        this.patch({ phase: 'connecting-webrtc' });
        // The ticket is sent right after verification, so give it a moment to arrive.
        void this.waitForRelayTicket().then(() => {
          if (epoch !== this.sessionEpoch || this.webrtcStarted) return;
          void (this.canUseRelay() ? this.startOnRelay(epoch) : this.startWebRtcConnection(epoch));
        });
        return;
      }

      void this.startWebRtcConnection(epoch);
    }
  }

  private async waitForRelayTicket(): Promise<void> {
    for (let waited = 0; waited < LAN_TCP_TOKEN_WAIT_MS && !this.pipeEndpoint('cloud-pipe'); waited += 50) {
      await new Promise((resolve) => window.setTimeout(resolve, 50));
    }
  }

  private clearLanTcpFallbackTimer(): void {
    if (this.lanTcpFallbackTimer !== null) {
      window.clearTimeout(this.lanTcpFallbackTimer);
      this.lanTcpFallbackTimer = null;
    }
  }

  private replayEarlySignals(epoch: number): void {
    if (this.earlySignals.length === 0 || epoch !== this.sessionEpoch || this.isLanTcpActive()) {
      return;
    }
    const queued = this.earlySignals.splice(0);
    for (const entry of queued) {
      this.enqueueLaneSignal(entry.lane, entry.signal, epoch);
    }
  }

  private async startWebRtcConnection(epoch: number): Promise<void> {
    if (epoch !== this.sessionEpoch || this.webrtcStarted || !this.state.role) return;
    this.webrtcStarted = true;
    const serverIce =
      this.state.mode === 'wan' && !this.serverIceServers
        ? await fetchServerIceConfig().catch(() => null)
        : null;
    if (epoch !== this.sessionEpoch) return;
    if (serverIce) {
      this.serverIceServers = serverIce.iceServers;
      this.cloudPipeAvailable = serverIce.cloudPipeEnabled;
      this.patch({ cloudPipeAvailable: serverIce.cloudPipeEnabled });
    }
    this.patch({
      transportEngine: 'webrtc',
      phase: 'connecting-webrtc',
      notice:
        this.state.mode === 'lan'
          ? 'Device verified. Connecting directly over Wi-Fi (WebRTC)...'
          : 'Device verified. Establishing private direct connection...',
      telemetry: {
        ...this.state.telemetry,
        transportEngine: 'webrtc',
        channelMode: channelModeLabel(this.state.orderedChannels, 'webrtc'),
      },
    });
    this.startLanTimeout(epoch);
    try {
      // CRITICAL: Never overwrite an already-created lane 0 (e.g., if the sender's SDP offer
      // arrived on the receiver while /api/ice-config was still in flight).
      if (!this.lanes.has(0)) {
        this.createLanePeer(0, epoch, this.state.role === 'sender');
      }
      this.replayEarlySignals(epoch);
      if (this.state.role === 'sender') {
        const lane0 = this.lanes.get(0);
        if (lane0 && !lane0.pc.localDescription) {
          await this.createAndSendOffer(0, epoch, false);
        }
      }
    } catch (err) {
      if (epoch !== this.sessionEpoch) return;
      console.error('[Starlink][WebRTC] Failed to initialize peer connection:', err);
      this.clearLanTimeout();
      this.resetAllLanes();
      this.patch({
        phase: 'error',
        errorKind: 'connection-lost',
        error:
          err instanceof Error
            ? `Could not start peer-to-peer connection (${err.message}).`
            : 'Could not start peer-to-peer connection. Please retry.',
      });
    }
  }

  /**
   * Opens the encrypted stream pipe in this device's worker. The receiver always
   * opens every lane the protocol allows, so a phone and a laptop with different
   * lane settings can never leave the sender feeding a lane nobody reads.
   */
  private async openStreamPipeTransport(epoch: number, engine: PipeEngine): Promise<number> {
    const { role, roomId, sessionSecret } = this.state;
    const endpoint = this.pipeEndpoint(engine);
    if (
      epoch !== this.sessionEpoch ||
      !endpoint ||
      !sessionSecret ||
      !roomId ||
      !role ||
      typeof window === 'undefined'
    ) {
      return 0;
    }
    const isRelay = engine === 'cloud-pipe';
    const preferred = isRelay ? CLOUD_PIPE_DEFAULT_LANES : this.state.turboLanes;
    const laneCount =
      role === 'receiver' && !isRelay
        ? MAX_TURBO_LANES
        : Math.max(1, Math.min(MAX_TURBO_LANES, preferred));
    this.lanReadyResolver?.(0);
    this.lanTcpLaneStates.clear();
    this.laneErrors.clear();

    const profile = this.getEffectiveProfile();
    const readyPromise = new Promise<number>((resolve) => {
      const finish = (openLanes: number) => {
        window.clearTimeout(timer);
        if (this.lanReadyResolver === finish) this.lanReadyResolver = null;
        resolve(openLanes);
      };
      const timer = window.setTimeout(() => finish(0), PIPE_CONNECT_TIMEOUT_MS);
      this.lanReadyResolver = finish;
    });

    const pipeSlabBytes = isRelay ? CLOUD_PIPE_SLAB_BYTES : profile.lanSlabBytes;
    if (role === 'sender') {
      this.ensureSenderWorker();
      this.reconfigureWorkers();
      this.postSender({
        type: 'lan-connect',
        roomId,
        sessionSecret,
        laneCount,
        highWaterBytes: isRelay ? CLOUD_PIPE_HIGH_WATER_BYTES : profile.highWaterBytes,
        lowWaterBytes: isRelay ? CLOUD_PIPE_LOW_WATER_BYTES : profile.lowWaterBytes,
        maxInFlightEncryptsPerLane: profile.maxInFlightEncryptsPerLane,
        slabBytes: pipeSlabBytes,
        endpoint,
      });
    } else {
      this.ensureReceiverWorker();
      this.reconfigureWorkers();
      this.postReceiver({
        type: 'lan-connect',
        roomId,
        sessionSecret,
        laneCount,
        slabBytes: pipeSlabBytes,
        endpoint,
      });
      if (this.batch?.lanBatchTag !== undefined) {
        this.postReceiver({ type: 'set-lan-batch-tag', batchTag: this.batch.lanBatchTag });
      }
    }

    const openLanes = await readyPromise;
    if (epoch !== this.sessionEpoch) return 0;

    if (openLanes > 0) {
      this.lanWorkerReady = true;
      this.pipeEngine = engine;
      this.webrtcStarted = true;
      this.clearLanTimeout();
      const chunkSizeBytes = pipeSlabBytes;
      const routeKind = engine === 'cloud-pipe' ? 'cloud-pipe' : 'lan-direct';
      const recovering = this.state.transferState === 'reconnecting';
      this.patch({
        // While recovering, only restoreConnectionAfterReconnect() may leave that state:
        // it is what makes the sender ask for the BitSet and refill the emptied queue.
        ...(recovering ? {} : { phase: 'connected' as const }),
        transportEngine: engine,
        cloudPipeSuggested: false,
        notice:
          engine === 'cloud-pipe'
            ? `Encrypted turbo relay ready (${openLanes} lanes, AES-256-GCM).`
            : `Direct LAN TCP Turbo ready (${openLanes} encrypted lanes).`,
        error: null,
        errorKind: null,
        security: {
          ...this.state.security,
          hmacVerified: true,
          dtlsState: 'connected',
          tlsVersion: 'AES-256-GCM',
          routeKind,
          localCandidateType: engine === 'cloud-pipe' ? 'relay' : 'host',
          remoteCandidateType: engine === 'cloud-pipe' ? 'relay' : 'host',
        },
        telemetry: {
          ...this.state.telemetry,
          activeLanes: openLanes,
          targetLanes: laneCount,
          chunkSizeBytes,
          transportEngine: engine,
          orderedChannels: true,
          channelMode: channelModeLabel(true, engine),
          lanes: this.buildLanesTelemetry(laneCount),
        },
      });
      this.startStatsPolling(epoch);
    } else {
      this.lanWorkerReady = false;
      this.lanTcpLaneStates.clear();
      this.postSender({ type: 'lan-close' });
      this.postReceiver({ type: 'lan-close' });
    }
    return openLanes;
  }

  private async tryOpenLanTcpTransport(epoch: number): Promise<void> {
    if (
      epoch !== this.sessionEpoch ||
      this.lanTcpAttempted ||
      !this.isLanTcpEligible()
    ) {
      return;
    }
    this.lanTcpAttempted = true;
    const openLanes = await this.openStreamPipeTransport(epoch, 'lan-tcp');
    if (epoch !== this.sessionEpoch) return;
    if (openLanes === 0) {
      console.warn('[Starlink][LanTCP] Worker LAN TCP unavailable; falling back to WebRTC.');
      await this.startWebRtcConnection(epoch);
    }
  }

  // ---------- WebRTC Parallel Lanes (Serialized per-lane signaling) ----------

  private createLanePeer(laneId: number, epoch: number, isSenderOfferer: boolean): LanePeer {
    const existing = this.lanes.get(laneId);
    if (existing) {
      this.closeLane(laneId);
    }
    // The new channel counts from zero, and what the old one still held is lost.
    this.laneScheduler.dropLane(laneId);

    const answererCertificate = isSenderOfferer ? null : getAnswererCertificate();
    const pc = new RTCPeerConnection({
      ...buildRtcConfiguration(
        this.state.mode,
        undefined,
        this.serverIceServers,
        laneId > 0,
      ),
      ...(answererCertificate ? { certificates: [answererCertificate] } : {}),
    });
    const speedTracker = createSpeedTracker();
    speedTracker.record(0, performance.now());

    const lane: LanePeer = {
      laneId,
      pc,
      controlChannel: null,
      dataChannel: null,
      pendingIce: [],
      signalChain: Promise.resolve(),
      windowBytes: this.laneWindowLimits().startBytes,
      windowDrainedMark: 0,
      windowSampledAtMs: performance.now(),
      createdAtMs: performance.now(),
      waitingForDrain: false,
      cancelDrain: null,
      connectTimer: null,
      disconnectTimer: null,
      enqueuedBytes: 0,
      drainedBytes: 0,
      bytesReceived: 0,
      statsBytesSent: 0,
      statsBytesBaseline: 0,
      localHostCandidates: 0,
      remoteCandidates: 0,
      receivedRemoteSdp: false,
      rttMs: null,
      speedTracker,
      answerWaiters: [],
    };
    this.lanes.set(laneId, lane);
    this.laneErrors.delete(laneId);
    if (!isSenderOfferer && this.batch && !this.isLanTcpActive()) {
      // The sender may add lanes beyond the number in its offer.
      this.batch.turboLanes = Math.max(this.batch.turboLanes, laneId + 1);
    }

    pc.onicecandidate = (event) => {
      if (epoch !== this.sessionEpoch || !event.candidate) return;
      const roomId = this.state.roomId;
      if (!roomId || !this.signaling?.isOpen) {
        if (laneId > 0) {
          console.warn('[Starlink][Lane] Dropped ICE candidate because signaling is closed:', { laneId });
        }
        return;
      }

      const candInit = event.candidate.toJSON();
      if (event.candidate.type === 'host') {
        lane.localHostCandidates += 1;
      }
      if (
        !isAllowedCandidate(this.state.mode, {
          candidate: candInit.candidate ?? '',
          type: event.candidate.type,
        })
      ) {
        return;
      }

      try {
        this.signaling.send({
          type: 'signal',
          roomId,
          ...(laneId > 0 ? { lane: laneId } : {}),
          signal: {
            kind: 'ice',
            candidate: {
              candidate: candInit.candidate ?? '',
              sdpMid: candInit.sdpMid ?? null,
              sdpMLineIndex: candInit.sdpMLineIndex ?? null,
              usernameFragment: candInit.usernameFragment ?? null,
            },
          },
        });
      } catch (err) {
        console.warn('[Starlink][Lane] Failed to relay ICE candidate:', { laneId, err });
      }
    };

    if (laneId === 0) {
      pc.oniceconnectionstatechange = () => {
        if (epoch !== this.sessionEpoch) return;
        this.handlePrimaryIceStateChange(pc.iceConnectionState, epoch);
      };
      pc.onconnectionstatechange = () => {
        if (epoch !== this.sessionEpoch) return;
        if (pc.connectionState === 'failed' && this.state.batchActive && !this.pipeEngine) {
          this.triggerAutoResume(epoch);
        }
      };
    } else {
      const handleAuxState = (kind: 'conn' | 'ice', state: string) => {
        if (epoch !== this.sessionEpoch) return;
        if (state === 'connected' || state === 'completed') {
          if (lane.disconnectTimer !== null) {
            window.clearTimeout(lane.disconnectTimer);
            lane.disconnectTimer = null;
          }
          return;
        }
        if (state === 'disconnected') {
          if (lane.disconnectTimer !== null) return;
          lane.disconnectTimer = window.setTimeout(() => {
            lane.disconnectTimer = null;
            if (epoch !== this.sessionEpoch) return;
            const current = this.lanes.get(laneId);
            if (!current) return;
            if (
              current.pc.iceConnectionState === 'disconnected' ||
              current.pc.iceConnectionState === 'failed' ||
              current.pc.connectionState === 'disconnected' ||
              current.pc.connectionState === 'failed'
            ) {
              console.warn('[Starlink][Lane] Auxiliary lane stayed disconnected past grace window:', {
                laneId,
                kind,
                iceState: current.pc.iceConnectionState,
                connState: current.pc.connectionState,
              });
              this.handleAuxiliaryLaneLost(laneId, 'Connection interrupted');
            }
          }, AUX_LANE_DISCONNECT_GRACE_MS);
          return;
        }
        if (state === 'failed' || state === 'closed') {
          console.warn('[Starlink][Lane] Auxiliary lane closed/failed:', { laneId, kind, state });
          this.handleAuxiliaryLaneLost(laneId, `Lane ${state}`);
        }
      };

      pc.onconnectionstatechange = () => handleAuxState('conn', pc.connectionState);
      pc.oniceconnectionstatechange = () => handleAuxState('ice', pc.iceConnectionState);
    }

    // Auxiliary lanes (1..5) use out-of-band pre-negotiated DataChannels so both sides
    // start transferring immediately upon ICE connect (zero DCEP round-trip).
    // When streaming sequentially into a Service Worker download, keep lanes ordered.
    if (laneId > 0) {
      const ordered =
        this.batch?.sequentialStream === true ||
        (this.batch?.orderedChannels ??
          this.state.pendingOffer?.orderedChannels ??
          this.state.orderedChannels);
      const data = pc.createDataChannel(`data-${laneId}`, {
        negotiated: true,
        id: 1,
        ordered,
      });
      console.info('[Starlink][Lane] Created pre-negotiated DataChannel:', {
        laneId,
        id: 1,
        ordered,
      });
      this.attachDataChannel(lane, data, epoch);
    } else if (isSenderOfferer) {
      const control = pc.createDataChannel('control', { ordered: true });
      this.attachControlChannel(lane, control, epoch);
      const ordered = this.batch?.orderedChannels ?? this.state.orderedChannels;
      const data = pc.createDataChannel('data-0', { ordered });
      console.info('[Starlink][Lane] Created primary DataChannel:', { laneId, ordered });
      this.attachDataChannel(lane, data, epoch);
    } else {
      pc.ondatachannel = (event) => {
        if (epoch !== this.sessionEpoch) return;
        if (event.channel.label === 'control') {
          this.attachControlChannel(lane, event.channel, epoch);
        } else {
          this.attachDataChannel(lane, event.channel, epoch);
        }
      };
    }

    return lane;
  }

  private diagnoseAuxLaneFailure(lane: LanePeer): string {
    if (!this.signaling?.isOpen) return 'WS closed';
    if (!lane.receivedRemoteSdp) return 'No answer from peer';
    if (this.state.mode === 'lan' && lane.localHostCandidates === 0) {
      return 'ICE failed (0 host candidates)';
    }
    if (lane.remoteCandidates === 0) {
      return 'ICE failed (no remote candidates)';
    }
    if (lane.pc.iceConnectionState === 'failed') {
      return 'ICE failed';
    }
    return 'DC open timeout';
  }

  private async openAuxiliaryTurboLanes(turboLanes: number, epoch: number): Promise<void> {
    if (epoch !== this.sessionEpoch || this.state.role !== 'sender') return;
    if (!this.batch && !this.benchmark) return;

    if (!this.signaling?.isOpen || !this.state.roomId) {
      console.warn('[Starlink][Lane] Cannot open auxiliary lanes — WS signaling closed.', {
        targetLanes: turboLanes,
        signalingOpen: Boolean(this.signaling?.isOpen),
      });
      for (let laneId = 1; laneId < turboLanes; laneId++) {
        this.laneErrors.set(laneId, 'WS closed');
      }
      this.patch({
        telemetry: {
          ...this.state.telemetry,
          activeLanes: this.countOpenDataLanes(),
          lanes: this.buildLanesTelemetry(turboLanes),
        },
      });
      return;
    }

    const openPromises: Promise<void>[] = [];
    const unanswered: Promise<void>[] = [];

    // Stagger handshakes (Lane 1 -> Lane 2 -> ...) to avoid simultaneous offer/ICE storms on Wi-Fi routers.
    for (let laneId = 1; laneId < turboLanes; laneId++) {
      if (epoch !== this.sessionEpoch || (!this.batch && !this.benchmark)) break;
      if (this.lanes.has(laneId)) continue;

      const lane = this.createLanePeer(laneId, epoch, true);
      const laneOpenPromise = new Promise<void>((resolve) => {
        const dc = lane.dataChannel;
        const finish = () => resolve();
        if (dc?.readyState === 'open') {
          finish();
          return;
        }
        const onOpen = () => {
          dc?.removeEventListener('open', onOpen);
          dc?.removeEventListener('close', onClose);
          finish();
        };
        const onClose = () => {
          dc?.removeEventListener('open', onOpen);
          dc?.removeEventListener('close', onClose);
          finish();
        };
        dc?.addEventListener('open', onOpen);
        dc?.addEventListener('close', onClose);
      });
      openPromises.push(laneOpenPromise);

      lane.connectTimer = window.setTimeout(() => {
        if (epoch !== this.sessionEpoch) return;
        if (lane.dataChannel?.readyState !== 'open') {
          const reason = this.diagnoseAuxLaneFailure(lane);
          console.warn('[Starlink][Lane] Auxiliary lane handshake timed out:', {
            laneId,
            reason,
            iceState: lane.pc.iceConnectionState,
            connState: lane.pc.connectionState,
            signalingState: lane.pc.signalingState,
            dcState: lane.dataChannel?.readyState ?? 'missing',
            localHostCandidates: lane.localHostCandidates,
            remoteCandidates: lane.remoteCandidates,
            receivedRemoteSdp: lane.receivedRemoteSdp,
            wsOpen: Boolean(this.signaling?.isOpen),
          });
          this.handleAuxiliaryLaneLost(laneId, reason);
        }
      }, AUX_LANE_CONNECT_TIMEOUT_MS);

      console.info('[Starlink][Lane] Opening auxiliary lane:', { laneId, targetLanes: turboLanes });
      try {
        await this.createAndSendOffer(laneId, epoch, false);
      } catch (err) {
        const reason = !this.signaling?.isOpen ? 'WS closed' : 'Offer failed';
        console.warn('[Starlink][Lane] Failed to create/send offer for auxiliary lane:', {
          laneId,
          reason,
          err,
        });
        this.handleAuxiliaryLaneLost(laneId, reason);
      }

      // In Anywhere mode a few handshakes run at once: enough that many lanes open quickly,
      // few enough that NAT tables and STUN limits never flood.
      if (laneId + 1 < turboLanes && epoch === this.sessionEpoch) {
        if (this.state.mode === 'wan') {
          if (!lane.receivedRemoteSdp) {
            unanswered.push(
              Promise.race([
                new Promise<void>((resolve) => {
                  lane.answerWaiters.push(resolve);
                }),
                new Promise<void>((resolve) => {
                  window.setTimeout(resolve, WAN_AUX_LANE_ANSWER_WAIT_MS);
                }),
              ]),
            );
          }
          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, WAN_AUX_LANE_STAGGER_MS);
          });
          if (unanswered.length >= WAN_AUX_LANE_PARALLEL) await unanswered.shift();
        } else {
          await Promise.race([
            laneOpenPromise,
            new Promise<void>((resolve) => {
              window.setTimeout(resolve, AUX_LANE_STAGGER_MS);
            }),
          ]);
        }
      }
    }

    this.patch({
      telemetry: {
        ...this.state.telemetry,
        activeLanes: this.countOpenDataLanes(),
        targetLanes: turboLanes,
        lanes: this.buildLanesTelemetry(turboLanes),
      },
    });

    await Promise.allSettled(openPromises);
  }

  private handleAuxiliaryLaneLost(laneId: number, reason: string): void {
    if (laneId <= 0) return;
    if (!this.lanes.has(laneId)) return;

    const activeBatch = this.batch;
    if (activeBatch) {
      // Emptying a buffer by closing it is not the same as sending it.
      activeBatch.discardedBytes += this.lanes.get(laneId)?.dataChannel?.bufferedAmount ?? 0;
    }
    this.laneErrors.set(laneId, reason);
    this.closeLane(laneId);

    if (activeBatch && this.state.role === 'sender') {
      const controlOpen = this.lanes.get(0)?.controlChannel?.readyState === 'open';
      if (controlOpen && this.state.phase === 'connected') {
        // Drop dead lane's in-flight tracking and ask the receiver's BitSet for
        // the exact few chunks actually missing — never blindly re-sending tens
        // or hundreds of MB of already-received data on a 3 GB file.
        this.laneScheduler.dropLane(laneId);
        this.sendDebouncedSyncRequests(activeBatch, SYNC_REQUEST_DEBOUNCE_MS);
      } else {
        const lost = this.laneScheduler.requeueLane(laneId);
        const pendingCount = this.laneScheduler.getPendingRetransmitCount();
        if (pendingCount > 0) {
          this.laneScheduler.drainRetransmitQueue(pendingCount);
        }

        const unique = new Map<string, { fileIndex: number; chunkIndex: number }>();
        for (const ref of lost) {
          if (activeBatch.ackedFiles.has(ref.fileIndex)) continue;
          const key = `${ref.fileIndex}:${ref.chunkIndex}`;
          if (this.pendingDispatchKeys.has(key) || this.pendingRequeueKeys.has(key)) continue;
          unique.set(key, {
            fileIndex: ref.fileIndex,
            chunkIndex: ref.chunkIndex,
          });
          if (unique.size >= MAX_REQUEUE_EXPAND_CHUNKS) break;
        }

        if (unique.size > 0) {
          const chunks = [...unique.values()];
          for (const ref of chunks) {
            this.pendingRequeueKeys.add(`${ref.fileIndex}:${ref.chunkIndex}`);
          }
          this.postSender({ type: 'requeue-chunks', chunks });
        }
      }
    }

    this.patch({
      telemetry: {
        ...this.state.telemetry,
        activeLanes: this.countOpenDataLanes(),
        lanes: this.buildLanesTelemetry(this.getActiveTargetLanes()),
      },
    });
  }

  private async createAndSendOffer(
    laneId: number,
    epoch: number,
    iceRestart: boolean,
  ): Promise<void> {
    const lane = this.lanes.get(laneId);
    if (!lane) return;
    if (!this.signaling?.isOpen || !this.state.roomId) {
      throw new Error(`Signaling closed while offering lane ${laneId}.`);
    }

    const offer = await lane.pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
    await lane.pc.setLocalDescription(offer);
    if (epoch !== this.sessionEpoch || !lane.pc.localDescription) return;

    const filteredSdp = filterSdpCandidates(this.state.mode, lane.pc.localDescription.sdp);
    this.signaling.send({
      type: 'signal',
      roomId: this.state.roomId,
      ...(laneId > 0 ? { lane: laneId } : {}),
      signal: {
        kind: 'sdp',
        description: {
          type: 'offer',
          sdp: filteredSdp,
        },
      },
    });
  }

  private enqueueLaneSignal(laneId: number, signal: SignalPayload, epoch: number): void {
    if (laneId < 0 || laneId >= WEBRTC_MAX_LANES) return;

    let lane = this.lanes.get(laneId);
    if (lane && signal.kind === 'sdp' && isOfferFromNewPeer(lane.pc, signal.description)) {
      // The sender rebuilt this lane; the old connection can never complete its handshake.
      this.closeLane(laneId);
      lane = undefined;
    }
    if (!lane) {
      if (
        laneId > 0 &&
        (this.state.role !== 'receiver' ||
          (this.state.phase !== 'connecting-webrtc' &&
            this.state.phase !== 'connected' &&
            this.state.phase !== 'reconnecting'))
      ) {
        console.warn('[Starlink][Lane] Ignored auxiliary lane signal outside active receiver session:', {
          laneId,
          role: this.state.role,
          phase: this.state.phase,
        });
        return;
      }
      lane = this.createLanePeer(laneId, epoch, false);
    }

    const targetLane = lane;
    // Serialize ALL SDP/ICE calls per lane so concurrent WebSocket frames never race.
    targetLane.signalChain = targetLane.signalChain
      .then(() => this.processLaneSignal(targetLane, signal, epoch))
      .catch((err) => {
        // A lane closed halfway through its handshake fails here; its replacement is unaffected.
        if (epoch !== this.sessionEpoch || this.lanes.get(laneId) !== targetLane) return;
        console.warn('[Starlink][Lane] Signal handling failed:', {
          laneId,
          kind: signal.kind,
          reason: err instanceof Error ? err.message : String(err),
        });
        if (laneId > 0 && signal.kind === 'sdp') {
          this.handleAuxiliaryLaneLost(laneId, 'Signaling failed');
        }
      });
  }

  private async processLaneSignal(
    lane: LanePeer,
    signal: SignalPayload,
    epoch: number,
  ): Promise<void> {
    if (epoch !== this.sessionEpoch || this.lanes.get(lane.laneId) !== lane) return;
    if (signal.kind === 'transport') return;

    if (signal.kind === 'sdp') {
      if (signal.description.type === 'answer' && lane.pc.signalingState !== 'have-local-offer') {
        return; // Answers an offer that a newer one has already replaced.
      }
      const filteredSdp = filterSdpCandidates(this.state.mode, signal.description.sdp);
      await lane.pc.setRemoteDescription({
        type: signal.description.type,
        sdp: filteredSdp,
      });
      lane.receivedRemoteSdp = true;
      if (lane.answerWaiters && lane.answerWaiters.length > 0) {
        const waiters = lane.answerWaiters.splice(0);
        for (const resolve of waiters) resolve();
      }
      console.info('[Starlink][Lane] Applied remote SDP:', {
        laneId: lane.laneId,
        type: signal.description.type,
        queuedIce: lane.pendingIce.length,
      });
      await this.flushPendingIce(lane);

      if (signal.description.type === 'offer' && this.state.role === 'receiver') {
        await lane.pc.setLocalDescription(await lane.pc.createAnswer());
        if (
          epoch !== this.sessionEpoch ||
          this.lanes.get(lane.laneId) !== lane ||
          !lane.pc.localDescription ||
          !this.state.roomId ||
          !this.signaling?.isOpen
        ) {
          return;
        }
        const answerSdp = filterSdpCandidates(this.state.mode, lane.pc.localDescription.sdp);
        this.signaling.send({
          type: 'signal',
          roomId: this.state.roomId,
          ...(lane.laneId > 0 ? { lane: lane.laneId } : {}),
          signal: {
            kind: 'sdp',
            description: {
              type: 'answer',
              sdp: answerSdp,
            },
          },
        });
      }
      return;
    }

    if (!isAllowedCandidate(this.state.mode, { candidate: signal.candidate.candidate })) {
      return;
    }

    const candidateInit: RTCIceCandidateInit = {
      candidate: signal.candidate.candidate,
      sdpMid: signal.candidate.sdpMid ?? undefined,
      sdpMLineIndex: signal.candidate.sdpMLineIndex ?? undefined,
      usernameFragment: signal.candidate.usernameFragment ?? undefined,
    };

    if (lane.pc.remoteDescription) {
      lane.remoteCandidates += 1;
      try {
        await lane.pc.addIceCandidate(candidateInit);
      } catch {
        // Ignore stale candidates from prior ICE generation during restart.
      }
    } else {
      lane.remoteCandidates += 1;
      lane.pendingIce.push(candidateInit);
    }
  }

  private async flushPendingIce(lane: LanePeer): Promise<void> {
    const queued = lane.pendingIce.splice(0);
    for (const candidate of queued) {
      try {
        await lane.pc.addIceCandidate(candidate);
      } catch {
        // Ignore stale candidates during ICE restart.
      }
    }
  }

  private restoreConnectionAfterReconnect(epoch: number): void {
    this.clearReconnectTimers();
    const batch = this.batch;
    const pausedBy = this.preReconnectPausedBy;
    const pipeReopened = this.pipeReopened;
    this.preReconnectPausedBy = null;
    this.pipeReopened = false;

    if (!batch) {
      this.reconnectAttempt = 0;
      this.patch({ transferState: 'ready', phase: 'connected', notice: 'Connection restored.' });
      return;
    }

    // Interrupted before the receiver accepted: offer again rather than wait for a lost answer.
    if (this.state.role === 'sender' && batch.offer) {
      this.reconnectAttempt = 0;
      this.patch({ transferState: 'offering', phase: 'connected', notice: 'Connection restored.' });
      this.trySendControl(batch.offer);
      return;
    }

    this.lastPayloadActivityMs = performance.now();
    this.lastPeerMessageMs = performance.now();
    this.receiverHoldAtMs = 0;
    this.batchSpeedTracker.reset();
    this.patch({
      transferState: pausedBy ? 'paused' : 'transferring',
      phase: 'connected',
      paused: pausedBy !== null,
      pausedBy,
      notice: pausedBy
        ? pausedBy === 'remote'
          ? 'Transfer paused by peer.'
          : 'Transfer paused.'
        : 'Connection restored. Resuming transfer...',
    });

    if (this.state.role === 'receiver') {
      this.reconnectAttempt = 0;
      // Over a pipe the sender asks for the BitSet itself before sending anything.
      if (!pausedBy && !this.isLanTcpActive()) void this.sendResumeForUnfinishedFiles(batch);
      return;
    }

    if (this.isLanTcpActive()) {
      if (!pipeReopened) {
        this.reconnectAttempt = 0;
        if (!pausedBy) this.postSender({ type: 'lan-resume' });
        return;
      }
      void this.resumeBatchOverPipe(batch).then((synced) => {
        if (epoch !== this.sessionEpoch || this.batch !== batch) return;
        if (synced) {
          this.reconnectAttempt = 0;
        } else {
          this.pipeReopened = true;
          this.triggerAutoResume(epoch);
        }
      });
      return;
    }

    this.reconnectAttempt = 0;
    if (pausedBy) return;
    this.postSender({ type: 'resume' });
    this.dispatchQueuedFrames();
    this.maybePullFromWorker(true);
    if (batch.turboLanes > 1 && this.signaling?.isOpen) {
      void this.openAuxiliaryTurboLanes(batch.turboLanes, epoch);
    }
    this.repeatPossiblyLostControl(batch);
    this.sendDebouncedSyncRequests(batch, 0);
  }

  /** A channel accepts messages it never delivers when the link dies, so say them again. */
  private repeatPossiblyLostControl(batch: ActiveBatchContext): void {
    for (let offset = 0; offset < batch.files.length; offset += CONTROL_BATCH_SIZE) {
      this.trySendControl({
        type: 'file-start-batch',
        batchId: batch.batchId,
        items: batch.files.slice(offset, offset + CONTROL_BATCH_SIZE).map((meta, i) => ({
          fileId: meta.id,
          fileIndex: offset + i,
          chunkSize: meta.chunkSize,
          totalChunks: meta.totalChunks,
        })),
      });
    }
    for (const fileIndex of batch.senderHashes.keys()) this.resendFileHash(batch, fileIndex);
  }

  private resendFileHash(batch: ActiveBatchContext, fileIndex: number): void {
    const meta = batch.files[fileIndex];
    const sha256 = batch.senderHashes.get(fileIndex);
    if (!meta || sha256 === undefined || batch.ackedFiles.has(fileIndex)) return;
    this.sendRepeatableControl({
      type: 'file-hash',
      batchId: batch.batchId,
      fileId: meta.id,
      fileIndex,
      sha256,
      hashScheme: batch.senderHashSchemes.get(fileIndex),
    });
  }

  private completeReceiverBatch(completedBatch: ActiveBatchContext): void {
    completedBatch.receivedBatchQueue.flush();
    this.lastReceipts = {
      type: 'file-received-batch',
      batchId: completedBatch.batchId,
      items: completedBatch.files.map((meta, fileIndex) => {
        const completion = completedBatch.receiverCompletions.get(fileIndex);
        const compared =
          completedBatch.verifyIntegrity &&
          completion?.verificationSkipped !== true &&
          completion?.hashScheme !== 'transport-only';
        return {
          fileId: meta.id,
          fileIndex,
          sha256: compared ? (completion?.sha256 ?? '') : '',
          verified: true,
          ...(completedBatch.verifyIntegrity ? {} : { skipped: true }),
          ...(completion?.hashScheme ? { hashScheme: completion.hashScheme } : {}),
        };
      }),
    };
    const flushed = completedBatch.ledger.flush(
      this.state.transfers,
      performance.now(),
      UI_UPDATE_INTERVAL_MS,
      true,
    );
    const finalTransfers = flushed.items;
    const allDirect = finalTransfers.every((t) => t.savedDirectly);
    const allVerified = finalTransfers.every((t) => t.sha256Verified === true);
    const transportVerifiedOnly =
      !allVerified &&
      finalTransfers.every((t) => t.sha256Verified === true || t.hashScheme === 'transport-only');
    const elapsedSec = Math.max((performance.now() - completedBatch.startedAtMs) / 1000, 0.01);
    const avgSpeedBytesPerSec = completedBatch.totalBytes / elapsedSec;
    const peakSnap = this.peakSpeedTracker.getSnapshot();
    const summary: BatchSummary = {
      totalFiles: completedBatch.files.length,
      totalBytes: completedBatch.totalBytes,
      elapsedSec,
      avgSpeedBytesPerSec,
      avgSpeedMbps: (avgSpeedBytesPerSec * 8) / 1_000_000,
      allVerified: allVerified || transportVerifiedOnly,
      ...(transportVerifiedOnly ? { transportVerifiedOnly: true } : {}),
      ...(this.state.telemetry.finalizeElapsedMs != null
        ? { verifyMs: this.state.telemetry.finalizeElapsedMs }
        : {}),
      savedDirectly: allDirect,
      routeKind: this.state.security.routeKind,
      transportEngine: this.state.transportEngine,
    };
    completedBatch.hashBatchQueue.clear();
    completedBatch.receivedBatchQueue.clear();
    completedBatch.ledger.clear();
    this.batch = null;
    this.stopStallWatchdog();
    this.clearReconnectTimers();
    this.reconnectAttempt = 0;
    if (!this.isLanTcpActive()) {
      this.closeAuxiliaryLanes();
    }
    this.patch({
      transferState: 'completed',
      lastBatchOutcome: 'completed',
      batchActive: false,
      paused: false,
      pausedBy: null,
      reconnectAttempt: 0,
      reconnectCountdownSec: null,
      lastCompletedSummary: summary,
      transfers: finalTransfers,
      telemetry: {
        ...this.state.telemetry,
        speedBytesPerSec: 0,
        speedMbps: 0,
        peakSpeedBytesPerSec: Math.max(peakSnap.bytesPerSec, avgSpeedBytesPerSec),
        peakSpeedMbps: Math.max(peakSnap.mbps, summary.avgSpeedMbps),
        avgSpeedBytesPerSec,
        avgSpeedMbps: summary.avgSpeedMbps,
        bytesTransferred: completedBatch.totalBytes,
        drainedBytes: completedBatch.totalBytes,
        totalBytes: completedBatch.totalBytes,
        etaSec: 0,
        activeLanes: this.countOpenDataLanes(),
        lanes: this.buildLanesTelemetry(completedBatch.turboLanes),
      },
      notice: null,
    });
  }

  private handlePrimaryIceStateChange(
    iceState: RTCIceConnectionState,
    epoch: number,
  ): void {
    // Active LAN TCP Turbo / E2EE Cloud Pipe transfers do not depend on WebRTC ICE.
    if (this.pipeEngine) {
      return;
    }
    if (iceState === 'connected' || iceState === 'completed') {
      this.clearReconnectTimers();
      if (this.state.transferState === 'reconnecting' && this.isPrimaryTransportOpen()) {
        this.restoreConnectionAfterReconnect(epoch);
      }
      return;
    }

    if (iceState === 'disconnected') {
      if (
        this.state.transferState === 'paused' ||
        this.state.transferState === 'idle' ||
        this.state.transferState === 'cancelled' ||
        this.state.transferState === 'completed' ||
        this.state.transferState === 'error'
      ) {
        return;
      }
      if (this.state.phase !== 'connected' && this.state.phase !== 'reconnecting') return;
      if (this.disconnectGraceTimer !== null) return;
      this.disconnectGraceTimer = window.setTimeout(() => {
        this.disconnectGraceTimer = null;
        if (epoch !== this.sessionEpoch) return;
        if (
          this.state.transferState === 'paused' ||
          this.state.transferState === 'idle' ||
          this.state.transferState === 'cancelled' ||
          this.state.transferState === 'completed' ||
          this.state.transferState === 'error'
        ) {
          return;
        }
        const lane0 = this.lanes.get(0);
        if (
          lane0 &&
          (lane0.pc.iceConnectionState === 'disconnected' ||
            lane0.pc.iceConnectionState === 'failed')
        ) {
          this.triggerAutoResume(epoch);
        }
      }, ICE_DISCONNECT_GRACE_MS);
      return;
    }

    if (iceState === 'failed') {
      if (
        this.state.transferState === 'paused' ||
        this.state.transferState === 'idle' ||
        this.state.transferState === 'cancelled' ||
        this.state.transferState === 'completed' ||
        this.state.transferState === 'error'
      ) {
        return;
      }
      this.triggerAutoResume(epoch);
    }
  }

  private triggerAutoResume(epoch: number): void {
    if (epoch !== this.sessionEpoch) return;
    const from = this.state.transferState;
    // Only a batch in flight can be interrupted: nothing resurrects a cancelled,
    // completed, idle or failed session.
    if (!this.batch && !this.state.isBatchInFlight) return;
    if (from === 'idle' || from === 'cancelled' || from === 'completed' || from === 'error') return;
    if (this.reconnectRetryTimer !== null) return;
    if (this.recoveryTimer !== null) {
      window.clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }

    if (from === 'paused' && !this.preReconnectPausedBy) {
      this.preReconnectPausedBy = this.state.pausedBy === 'remote' ? 'remote' : 'local';
    }
    if (this.state.role === 'sender') {
      this.postSender({ type: this.isLanTcpActive() ? 'lan-pause' : 'pause' });
    }
    for (const laneId of [...this.lanes.keys()]) {
      if (laneId > 0) this.handleAuxiliaryLaneLost(laneId, 'Primary reconnect');
    }
    for (const lane of this.lanes.values()) this.cancelLaneDrain(lane);
    this.workerPullInFlightBytes = 0;
    this.workerPullInFlightChunks = 0;

    if (this.reconnectAttempt >= MAX_AUTO_RESUME_ATTEMPTS) {
      this.clearReconnectTimers();
      const hint =
        this.state.mode === 'lan'
          ? 'Your Wi-Fi router may be blocking direct discovery between devices. Switch to Internet / Auto mode to connect.'
          : 'The connection dropped and could not be restored automatically. Please try starting a fresh session.';
      this.lastErrorReason = hint;
      this.patch({
        transferState: 'error',
        lastBatchOutcome: 'error',
        phase: 'error',
        reconnectCountdownSec: null,
        error: hint,
        errorKind: this.state.mode === 'lan' ? 'lan-timeout' : 'connection-lost',
      });
      this.abortActiveBatch('error');
      return;
    }

    this.reconnectAttempt += 1;
    const delayMs = Math.min(8000, this.reconnectAttempt * 1000);
    let remainingSec = Math.ceil(delayMs / 1000);
    this.patch({
      transferState: 'reconnecting',
      phase: 'reconnecting',
      paused: false,
      pausedBy: null,
      reconnectAttempt: this.reconnectAttempt,
      reconnectCountdownSec: remainingSec,
      notice: 'Connection interrupted — attempting to resume automatically...',
    });

    this.reconnectCountdownTimer = window.setInterval(() => {
      remainingSec = Math.max(0, remainingSec - 1);
      this.patch({ reconnectCountdownSec: remainingSec });
    }, 1000);
    this.reconnectRetryTimer = window.setTimeout(() => {
      this.clearReconnectTimers();
      if (epoch !== this.sessionEpoch || this.state.transferState !== 'reconnecting') return;
      this.patch({ reconnectCountdownSec: null });
      this.attemptRecovery(epoch);
    }, delayMs);
  }

  /** One recovery attempt, shared by the countdown, Retry Now and signaling reconnects. */
  private attemptRecovery(epoch: number): void {
    if (epoch !== this.sessionEpoch || this.state.transferState !== 'reconnecting') return;
    if (this.reconnectRetryTimer !== null) this.clearReconnectTimers();
    console.info('[Starlink][Recovery] Attempt', {
      attempt: this.reconnectAttempt,
      signalingOpen: Boolean(this.signaling?.isOpen),
      transportOpen: this.isPrimaryTransportOpen(),
      pipe: this.pipeEngine,
    });
    if (this.recoveryTimer !== null) window.clearTimeout(this.recoveryTimer);
    this.recoveryTimer = window.setTimeout(() => {
      this.recoveryTimer = null;
      if (this.state.transferState === 'reconnecting') this.triggerAutoResume(epoch);
    }, RECOVERY_ATTEMPT_TIMEOUT_MS);

    if (!this.signaling?.isOpen) {
      if (this.state.role === 'sender') this.scheduleSignalingReconnect(epoch, 0);
      else void this.attemptReceiverRoomReconnect(epoch);
    }
    if (this.isPrimaryTransportOpen()) {
      this.restoreConnectionAfterReconnect(epoch);
    } else if (this.pipeEngine) {
      void this.reopenPipe(epoch, this.pipeEngine);
    } else if (this.signaling?.isOpen) {
      this.restartPrimaryLane(epoch);
    }
    // Otherwise the signaling reconnect started above calls back here once it is up.
  }

  private restartPrimaryLane(epoch: number): void {
    if (this.state.role !== 'sender') {
      this.sendTransportSignal({ action: 'restart-ice' });
      return;
    }
    // An ICE restart keeps the SCTP association; once a channel has closed only a new peer helps.
    const lane0 = this.lanes.get(0);
    const reusable =
      lane0 !== undefined &&
      lane0.pc.connectionState !== 'closed' &&
      lane0.dataChannel?.readyState !== 'closed' &&
      lane0.controlChannel?.readyState !== 'closed';
    if (!reusable) this.createLanePeer(0, epoch, true);
    this.primaryOfferAtMs = performance.now();
    void this.createAndSendOffer(0, epoch, reusable).catch((err) => {
      console.warn('[Starlink][Recovery] Could not offer lane 0:', err);
    });
  }

  private async reopenPipe(epoch: number, engine: PipeEngine): Promise<void> {
    // Reconnecting empties the worker's queue at once, so nothing may treat the old pipe as usable.
    this.lanWorkerReady = false;
    this.pipeReopened = true;
    const opened = await this.openStreamPipeTransport(epoch, engine);
    console.info('[Starlink][Recovery] Pipe reopened', { engine, lanes: opened });
    if (epoch !== this.sessionEpoch || opened === 0) return;
    if (this.state.transferState === 'reconnecting') this.restoreConnectionAfterReconnect(epoch);
  }

  private sendTransportSignal(signal: DistributiveOmit<TransportSignal, 'kind'>): void {
    if (!this.signaling?.isOpen || !this.state.roomId) return;
    this.signaling.send({
      type: 'signal',
      roomId: this.state.roomId,
      signal: { kind: 'transport', ...signal },
    });
  }

  private handlePipeLaneClosed(laneId: number): void {
    if (!this.isLanTcpActive()) return;
    if (laneId > 0) {
      // Whatever sat in that lane is gone; the receiver's BitSet names the exact bytes.
      if (this.batch && this.state.role === 'sender' && this.state.transferState === 'transferring') {
        this.sendDebouncedSyncRequests(this.batch, SYNC_REQUEST_DEBOUNCE_MS);
      }
      return;
    }
    const epoch = this.sessionEpoch;
    if (this.state.isBatchInFlight) {
      if (this.state.transferState !== 'reconnecting') this.triggerAutoResume(epoch);
      return;
    }
    const engine = this.pipeEngine;
    if (!engine) return;
    void this.openStreamPipeTransport(epoch, engine).then((opened) => {
      if (opened > 0 || epoch !== this.sessionEpoch || this.batch) return;
      this.patch({ transferState: 'idle', phase: 'disconnected', notice: 'Connection lost.' });
    });
  }

  private sendResumeForUnfinishedFiles(activeBatch: ActiveBatchContext): Promise<void> {
    if (this.state.transferState === 'paused' && this.state.pausedBy === 'local') {
      return Promise.resolve();
    }
    this.clearPausedState();
    return (async () => {
      for (let fileIndex = 0; fileIndex < activeBatch.files.length; fileIndex++) {
        if (activeBatch.finalizedFiles.has(fileIndex)) continue;
        const status = await this.queryReceiverStatus(fileIndex);
        if (status.completed) continue;
        if (!this.batch || this.batch.batchId !== activeBatch.batchId) return;
        try {
          this.sendControl({
            type: 'resume-from',
            batchId: activeBatch.batchId,
            fileIndex,
            nextChunkIndex: status.nextChunkIndex,
            ...(status.missingRanges.length > 0 ? { missingRanges: status.missingRanges } : {}),
          });
        } catch {
          break;
        }
      }
    })();
  }

  private startLanTimeout(epoch: number): void {
    this.clearLanTimeout();
    if (this.state.mode === 'wan') {
      const stillConnecting = () =>
        epoch === this.sessionEpoch && this.state.transferState === 'connecting';
      // Checked when it fires: the relay ticket arrives after this timer starts.
      this.lanTimeoutTimer = window.setTimeout(() => {
        this.lanTimeoutTimer = null;
        if (!stillConnecting()) return;
        if (this.state.role === 'sender') {
          if (this.state.autoSpeedBoost && this.canUseRelay()) {
            void this.startOnRelay(epoch);
            return;
          }
          this.restartPrimaryLane(epoch);
        }
        this.failDirectConnectionLater(epoch);
      }, WAN_RELAY_FAILOVER_MS);
      return;
    }
    this.lanTimeoutTimer = window.setTimeout(() => {
      this.lanTimeoutTimer = null;
      if (epoch !== this.sessionEpoch) return;
      if (this.state.phase === 'connecting-webrtc') {
        this.resetAllLanes();
        this.signaling?.close();
        this.patch({
          phase: 'error',
          errorKind: 'lan-timeout',
          error:
            'Your router may be blocking direct Wi-Fi discovery between devices. Switch to Internet / Auto mode to connect anyway.',
        });
      }
    }, LAN_CONNECT_TIMEOUT_MS);
  }

  private failDirectConnection(): void {
    this.resetAllLanes();
    this.manualSignalingClose = true;
    this.signaling?.close();
    const message =
      'Could not establish a direct peer-to-peer connection. One network or firewall may be blocking direct P2P — try connecting both devices to the same Wi-Fi, switching mobile data/Wi-Fi, or retrying.';
    this.lastErrorReason = message;
    this.patch({
      transferState: 'error',
      phase: 'error',
      errorKind: 'connection-lost',
      error: message,
    });
  }

  /** Sender: connects through the relay instead of WebRTC, and tells the receiver to follow. */
  private async startOnRelay(epoch: number): Promise<void> {
    this.patch({ notice: 'Connecting through the encrypted turbo relay...' });
    this.sendTransportSignal({ action: 'use-relay' });
    if (await this.joinRelay(epoch)) {
      this.closeWebRtcLanes();
      return;
    }
    if (epoch !== this.sessionEpoch || this.state.transferState !== 'connecting') return;
    if (this.webrtcStarted) this.failDirectConnectionLater(epoch);
    else void this.startWebRtcConnection(epoch);
  }

  private failDirectConnectionLater(epoch: number): void {
    this.clearLanTimeout();
    this.lanTimeoutTimer = window.setTimeout(() => {
      this.lanTimeoutTimer = null;
      if (epoch === this.sessionEpoch && this.state.transferState === 'connecting') {
        this.failDirectConnection();
      }
    }, WAN_DIRECT_CONNECT_TIMEOUT_MS);
  }

  /** Travels over the relay, so its arrival proves the new path end to end. */
  private announceRelayReady(batchId: string): void {
    this.trySendControl({ type: 'stream-switch-ready', batchId, target: 'cloud-pipe' });
  }

  private async joinRelay(epoch: number): Promise<boolean> {
    if (this.state.transportEngine === 'cloud-pipe' && this.isPrimaryTransportOpen()) return true;
    return (await this.openStreamPipeTransport(epoch, 'cloud-pipe')) > 0;
  }

  private clearLanTimeout(): void {
    if (this.lanTimeoutTimer !== null) {
      window.clearTimeout(this.lanTimeoutTimer);
      this.lanTimeoutTimer = null;
    }
  }

  private clearReconnectTimers(): void {
    if (this.disconnectGraceTimer !== null) {
      window.clearTimeout(this.disconnectGraceTimer);
      this.disconnectGraceTimer = null;
    }
    if (this.reconnectRetryTimer !== null) {
      window.clearTimeout(this.reconnectRetryTimer);
      this.reconnectRetryTimer = null;
    }
    if (this.reconnectCountdownTimer !== null) {
      window.clearInterval(this.reconnectCountdownTimer);
      this.reconnectCountdownTimer = null;
    }
    if (this.recoveryTimer !== null) {
      window.clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
  }

  // ---------- DataChannels & Control Dispatch ----------

  private attachControlChannel(
    lane: LanePeer,
    channel: RTCDataChannel,
    epoch: number,
  ): void {
    lane.controlChannel = channel;

    channel.onopen = () => {
      if (epoch !== this.sessionEpoch) return;
      this.checkPrimaryChannelsOpen(epoch);
    };

    channel.onmessage = (event) => {
      if (epoch !== this.sessionEpoch || typeof event.data !== 'string') return;
      try {
        const msg = parseControlMessage(event.data);
        if (!msg) return;
        this.handleControlMessage(msg);
      } catch (err) {
        console.error('[Starlink][Control] Failed to process message:', err);
      }
    };

    channel.onclose = () => {
      if (epoch !== this.sessionEpoch) return;
      if (this.cloudPipeSwitching) return;
      if (this.pipeEngine) {
        // The sender finished moving to the relay and closed its side.
        this.closeWebRtcLanes();
        return;
      }
      if (this.state.transferState === 'reconnecting') return;
      if (this.batch) {
        // Signaling often drops in the same outage; recovery reconnects both.
        this.triggerAutoResume(epoch);
        return;
      }
      this.rejectAllControlWaiters(new Error('Control channel closed.'));
      this.abortActiveBatch('error');
      this.benchmark?.abortController.abort();
      if (this.state.phase === 'connected') {
        this.patch({
          transferState: 'idle',
          phase: 'disconnected',
          batchActive: false,
          benchmark: emptyBenchmark(),
          notice: 'Peer disconnected.',
        });
      }
    };
  }

  private attachDataChannel(
    lane: LanePeer,
    channel: RTCDataChannel,
    epoch: number,
  ): void {
    lane.dataChannel = channel;
    channel.binaryType = 'arraybuffer';

    channel.onopen = () => {
      if (epoch !== this.sessionEpoch) return;
      if (lane.connectTimer !== null) {
        window.clearTimeout(lane.connectTimer);
        lane.connectTimer = null;
      }
      if (lane.disconnectTimer !== null) {
        window.clearTimeout(lane.disconnectTimer);
        lane.disconnectTimer = null;
      }
      lane.error = undefined;
      this.laneErrors.delete(lane.laneId);

      const { lowWater } = this.getBackpressureThresholds(lane);
      channel.bufferedAmountLowThreshold = lowWater;

      if (lane.laneId === 0) {
        this.checkPrimaryChannelsOpen(epoch);
      } else {
        this.patch({
          telemetry: {
            ...this.state.telemetry,
            activeLanes: this.countOpenDataLanes(),
            lanes: this.buildLanesTelemetry(this.getActiveTargetLanes()),
          },
        });
        if (this.state.role === 'sender') {
          if (this.benchmark?.role === 'sender') {
            this.pumpBenchmark();
          } else if (this.batch && !this.state.paused) {
            this.dispatchQueuedFrames();
            this.maybePullFromWorker();
          }
        }
      }
    };

    channel.onmessage = (event) => {
      if (epoch !== this.sessionEpoch) return;
      try {
        const now = performance.now();
        if (event.data instanceof ArrayBuffer) {
          const payloadBytes = Math.max(0, event.data.byteLength - CHUNK_HEADER_BYTES);
          lane.bytesReceived += payloadBytes;
          lane.speedTracker.record(lane.bytesReceived, now);
          this.lastPayloadActivityMs = now;
          this.enqueueReceiverFrame(event.data);
        } else if (typeof event.data === 'string') {
          const msg = parseControlMessage(event.data);
          if (msg && REPEATABLE_CONTROL_TYPES.has(msg.type)) this.handleControlMessage(msg);
        } else if (event.data instanceof Blob) {
          this.lastPayloadActivityMs = now;
          void event.data.arrayBuffer().then(
            (buf) => {
              if (epoch === this.sessionEpoch) {
                const innerNow = performance.now();
                const payloadBytes = Math.max(0, buf.byteLength - CHUNK_HEADER_BYTES);
                lane.bytesReceived += payloadBytes;
                lane.speedTracker.record(lane.bytesReceived, innerNow);
                this.lastPayloadActivityMs = innerNow;
                this.enqueueReceiverFrame(buf);
              }
            },
            (err) => {
              console.warn('[Starlink][Lane] Failed to read Blob frame:', {
                laneId: lane.laneId,
                err,
              });
            },
          );
        }
      } catch (err) {
        console.warn('[Starlink][Lane] Error processing incoming frame:', {
          laneId: lane.laneId,
          err,
        });
        if (lane.laneId > 0) {
          this.handleAuxiliaryLaneLost(lane.laneId, 'Frame error');
        }
      }
    };

    channel.onerror = () => {
      if (epoch !== this.sessionEpoch) return;
      if (lane.laneId > 0) {
        console.warn('[Starlink][Lane] Auxiliary DataChannel error:', { laneId: lane.laneId });
        this.handleAuxiliaryLaneLost(lane.laneId, 'Channel error');
      }
    };

    channel.onclose = () => {
      if (epoch !== this.sessionEpoch) return;
      if (lane.answerWaiters && lane.answerWaiters.length > 0) {
      const waiters = lane.answerWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
    this.cancelLaneDrain(lane);
      if (lane.laneId > 0) {
        this.handleAuxiliaryLaneLost(lane.laneId, 'Closed');
        return;
      }
      this.patch({
        telemetry: {
          ...this.state.telemetry,
          activeLanes: this.countOpenDataLanes(),
          lanes: this.buildLanesTelemetry(this.getActiveTargetLanes()),
        },
      });
    };
  }

  private checkPrimaryChannelsOpen(epoch: number): void {
    const lane0 = this.lanes.get(0);
    if (
      lane0?.controlChannel?.readyState === 'open' &&
      lane0.dataChannel?.readyState === 'open'
    ) {
      this.clearLanTimeout();
      if (this.batch && this.state.transferState === 'reconnecting') {
        this.startStatsPolling(epoch);
        this.restoreConnectionAfterReconnect(epoch);
        return;
      }
      const chunkSizeBytes = resolveFramedChunkSize(
        lane0.pc.sctp?.maxMessageSize,
        undefined,
        this.state.preferredChunkSize,
      );
      this.patch({
        phase: 'connected',
        transportEngine: 'webrtc',
        notice: 'Private direct connection ready.',
        error: null,
        errorKind: null,
        telemetry: {
          ...this.state.telemetry,
          activeLanes: this.countOpenDataLanes(),
          targetLanes: this.state.turboLanes,
          chunkSizeBytes,
          transportEngine: 'webrtc',
          orderedChannels: this.state.orderedChannels,
          channelMode: channelModeLabel(this.state.orderedChannels, 'webrtc'),
          lanes: this.buildLanesTelemetry(this.state.turboLanes),
        },
      });
      this.startStatsPolling(epoch);
    }
  }

  private sendDebouncedSyncRequests(
    activeBatch: ActiveBatchContext,
    minIntervalMs: number,
    maxFiles = Number.POSITIVE_INFINITY,
  ): void {
    const now = performance.now();
    let asked = 0;
    for (let i = 0; i < activeBatch.files.length; i += 1) {
      if (activeBatch.ackedFiles.has(i)) continue;
      if (asked >= maxFiles) break;
      asked += 1;
      const last = this.lastSyncRequestByFile.get(i) ?? 0;
      if (last > 0 && now - last < minIntervalMs) continue;
      this.lastSyncRequestByFile.set(i, now);
      this.sendRepeatableControl({
        type: 'sync-request',
        batchId: activeBatch.batchId,
        fileIndex: i,
      });
    }
  }

  private requeueMissingRanges(
    activeBatch: ActiveBatchContext,
    fileIndex: number,
    missingRanges: Array<[number, number]>,
  ): void {
    if (activeBatch.ackedFiles.has(fileIndex)) return;
    const meta = activeBatch.files[fileIndex];
    if (!meta || missingRanges.length === 0) return;

    const expanded = expandMissingRanges(fileIndex, missingRanges, meta.totalChunks, MAX_REQUEUE_EXPAND_CHUNKS * 4);
    if (expanded.length === 0) return;

    const now = performance.now();
    const rttMs = this.state.telemetry.rttMs ?? 80;
    this.refreshSenderDrainedBytes(now);
    // With idle lanes and nothing else to send, a repeated chunk costs nothing but waiting does.
    const idleLanes = this.countIdleLanesAtEnd();
    const atEnd = idleLanes > 0;
    const graceMs = atEnd
      ? Math.min(4000, Math.round(STRAGGLER_MIN_GRACE_MS + rttMs * 4))
      : Math.max(4000, Math.round(rttMs * 10));
    const maxChunks = atEnd ? idleLanes * STRAGGLER_CHUNKS_PER_IDLE_LANE : MAX_REQUEUE_EXPAND_CHUNKS;
    const highestEnqueuedChunks =
      meta.chunkSize > 0
        ? Math.ceil((activeBatch.enqueuedByFile[fileIndex] ?? 0) / meta.chunkSize)
        : 0;

    const chunks: Array<{ fileIndex: number; chunkIndex: number }> = [];
    for (let i = 0; i < expanded.length; i += 1) {
      const ref = expanded[i]!;
      // Never requeue chunks that haven't even been dispatched yet (beyond current read frontier).
      if (ref.chunkIndex >= highestEnqueuedChunks) continue;
      const key = `${ref.fileIndex}:${ref.chunkIndex}`;
      if (this.pendingRequeueKeys.has(key) || this.pendingDispatchKeys.has(key)) continue;
      // The receiver also lists chunks that are simply still on their way.
      if (this.laneScheduler.isAwaitingDelivery(ref.fileIndex, ref.chunkIndex, now, graceMs, atEnd)) {
        continue;
      }
      this.pendingRequeueKeys.add(key);
      chunks.push(ref);
      if (chunks.length >= maxChunks) break;
    }

    if (chunks.length > 0) {
      this.postSender({ type: 'requeue-chunks', chunks });
    }
  }

  /** Each Pause and Resume arrives twice; the slower copy must not undo a newer step. */
  private isStalePauseStep(msg: { batchId: string; seq?: number }): boolean {
    return (
      msg.seq !== undefined &&
      msg.batchId === this.peerPauseSeq.batchId &&
      msg.seq <= this.peerPauseSeq.seq
    );
  }

  private notePauseStep(msg: { batchId: string; seq?: number }): void {
    if (msg.seq !== undefined) this.peerPauseSeq = { batchId: msg.batchId, seq: msg.seq };
  }

  private handleControlMessage(msg: ControlMessage): void {
    this.lastPeerMessageMs = performance.now();
    if (this.controlWaiters.length > 0) {
      const remaining: Array<{
        onMessage: (m: ControlMessage) => boolean;
        onReject: (err: Error) => void;
      }> = [];
      for (const waiter of this.controlWaiters) {
        if (!waiter.onMessage(msg)) {
          remaining.push(waiter);
        }
      }
      this.controlWaiters = remaining;
    }

    if (msg.type === 'pause' && this.batch && msg.batchId === this.batch.batchId) {
      if (this.isStalePauseStep(msg)) return;
      if (this.state.transferState === 'transferring' || this.state.transferState === 'verifying') {
        this.notePauseStep(msg);
        this.setPausedState('remote');
        if (this.state.role === 'sender') {
          if (this.isLanTcpActive()) {
            this.postSender({ type: 'lan-pause' });
          } else {
            this.postSender({ type: 'pause' });
          }
        }
      }
      return;
    }

    if (msg.type === 'resume' && this.batch && msg.batchId === this.batch.batchId) {
      if (this.isStalePauseStep(msg)) return;
      this.notePauseStep(msg);
      if (this.state.transferState !== 'paused') {
        return;
      }
      this.preReconnectPausedBy = null;
      this.clearPausedState();
      this.lastPayloadActivityMs = performance.now();
      if (this.state.role === 'receiver') {
        void this.sendResumeForUnfinishedFiles(this.batch);
      } else if (this.isLanTcpActive()) {
        this.postSender({ type: 'lan-resume' });
      } else {
        this.postSender({ type: 'resume' });
        this.dispatchQueuedFrames();
        this.maybePullFromWorker(true);
      }
      return;
    }

    if (msg.type === 'rx-stats' && this.state.role === 'sender' && this.batch) {
      if (msg.batchId !== this.batch.batchId) return;
      this.setReceiverHold(msg.hold === true);
      if (!this.isLanTcpActive() && msg.ackedFiles && msg.ackedFiles.length > 0) {
        for (let i = 0; i < msg.ackedFiles.length; i += 1) {
          const ack = msg.ackedFiles[i]!;
          if (ack.nextChunk <= 0) continue;
          this.laneScheduler.pruneAckedUpTo(ack.fileIndex, ack.nextChunk);
          const prefix = `${ack.fileIndex}:`;
          for (const key of this.pendingRequeueKeys) {
            if (!key.startsWith(prefix)) continue;
            const idx = Number.parseInt(key.slice(prefix.length), 10);
            if (Number.isFinite(idx) && idx < ack.nextChunk) {
              this.pendingRequeueKeys.delete(key);
            }
          }
        }
      }
      this.patch({
        telemetry: {
          ...this.state.telemetry,
          receiverSpeedBytesPerSec: msg.bytesPerSec,
          receiverSpeedMbps: msg.mbps,
        },
      });
      return;
    }

    if (msg.type === 'file-received-batch' && this.state.role === 'sender' && this.batch) {
      const activeBatch = this.batch;
      if (msg.batchId !== activeBatch.batchId) return;
      for (const entry of msg.items) {
        const meta = activeBatch.files[entry.fileIndex];
        if (!meta) continue;
        if (!entry.verified) {
          const msgText = `SHA-256 verification failed for ${meta.name}.`;
          this.lastErrorReason = msgText;
          this.patch({ error: msgText });
          this.abortActiveBatch('error');
          return;
        }
        if (!activeBatch.ackedFiles.has(entry.fileIndex)) {
          activeBatch.ackedFiles.add(entry.fileIndex);
          this.laneScheduler.acknowledgeFile(entry.fileIndex);
          const prefix = `${entry.fileIndex}:`;
          for (const key of this.pendingRequeueKeys) {
            if (key.startsWith(prefix)) this.pendingRequeueKeys.delete(key);
          }
          activeBatch.ledger.setBytes(entry.fileIndex, meta.size);
          const skipped = entry.skipped === true;
          activeBatch.ledger.markDirty(entry.fileIndex, {
            status: 'completed',
            bytesTransferred: meta.size,
            speedBytesPerSec: 0,
            speedMbps: 0,
            etaSec: 0,
            ...(!skipped && entry.sha256 ? { sha256: entry.sha256 } : {}),
            ...(entry.hashScheme ? { hashScheme: entry.hashScheme } : {}),
            sha256Verified: !skipped && entry.hashScheme !== 'transport-only' && entry.verified,
            verificationSkipped: skipped,
          });
        }
      }
      if (activeBatch.ackedFiles.size >= activeBatch.files.length) {
        activeBatch.allAckedResolver?.();
        activeBatch.allAckedResolver = null;
      }
      return;
    }

    if (msg.type === 'file-received' && this.state.role === 'sender' && this.batch) {
      const activeBatch = this.batch;
      if (msg.batchId !== activeBatch.batchId) return;
      const meta = activeBatch.files[msg.fileIndex];
      if (!meta) return;

      if (!msg.verified) {
        const msgText = `SHA-256 verification failed for ${meta.name}.`;
        this.lastErrorReason = msgText;
        this.patch({ error: msgText });
        this.abortActiveBatch('error');
        return;
      }

      if (!activeBatch.ackedFiles.has(msg.fileIndex)) {
        activeBatch.ackedFiles.add(msg.fileIndex);
        this.laneScheduler.acknowledgeFile(msg.fileIndex);
        const prefix = `${msg.fileIndex}:`;
        for (const key of this.pendingRequeueKeys) {
          if (key.startsWith(prefix)) this.pendingRequeueKeys.delete(key);
        }
        activeBatch.ledger.setBytes(msg.fileIndex, meta.size);

        const skipped = msg.skipped === true;
        activeBatch.ledger.markDirty(msg.fileIndex, {
          status: 'completed',
          bytesTransferred: meta.size,
          speedBytesPerSec: 0,
          speedMbps: 0,
          etaSec: 0,
          ...(!skipped && msg.sha256 ? { sha256: msg.sha256 } : {}),
          ...(msg.hashScheme ? { hashScheme: msg.hashScheme } : {}),
          sha256Verified: !skipped && msg.hashScheme !== 'transport-only' && msg.verified,
          verificationSkipped: skipped,
        });

        if (activeBatch.ackedFiles.size >= activeBatch.files.length) {
          activeBatch.allAckedResolver?.();
          activeBatch.allAckedResolver = null;
        }
      }
      return;
    }

    if (
      msg.type === 'cancel' &&
      this.state.role === 'sender' &&
      this.batch?.batchId === msg.batchId &&
      this.state.transferState !== 'offering'
    ) {
      this.instantCancelBatchInSession(
        msg.reason && msg.reason !== 'Cancelled by user'
          ? `Receiver stopped the transfer: ${msg.reason}`
          : 'Transfer cancelled by receiver.',
        'cancelled',
      );
      return;
    }

    if (msg.type === 'stream-switch-ready' && this.state.role === 'sender') {
      this.resolveStreamSwitchReady(msg.batchId);
      return;
    }

    if (msg.type === 'stream-switch' && this.state.role === 'receiver') {
      void this.joinRelay(this.sessionEpoch).then((opened) => {
        if (opened) this.announceRelayReady(msg.batchId);
      });
      return;
    }

    if (msg.type === 'stream-credit' && this.state.role === 'sender' && this.batch) {
      if (msg.batchId !== this.batch.batchId) return;
      this.postSender({
        type: 'stream-credit',
        fileIndex: msg.fileIndex,
        maxByteOffset: msg.maxByteOffset,
      });
      if (!this.state.paused && this.state.phase === 'connected') {
        if (this.isLanTcpActive()) {
          this.postSender({ type: 'lan-drain-tick' });
        } else {
          this.maybePullFromWorker(true);
        }
      }
      return;
    }

    if (msg.type === 'sync-status' && this.state.role === 'sender' && this.batch) {
      const activeBatch = this.batch;
      if (msg.batchId !== activeBatch.batchId) return;
      const waiters = activeBatch.syncStatusWaiters?.get(msg.fileIndex);
      if (waiters && waiters.length > 0) {
        activeBatch.syncStatusWaiters!.delete(msg.fileIndex);
        for (const fn of waiters) fn(msg);
      }
      if (msg.completed) {
        // It has every byte but has not confirmed: the checksum may never have arrived.
        this.resendFileHash(activeBatch, msg.fileIndex);
        return;
      }
      if (activeBatch.ackedFiles.has(msg.fileIndex)) return;
      if (msg.missingRanges.length > 0) {
        if (msg.isLanSlab || this.isLanTcpActive()) {
          this.postSender({
            type: 'lan-requeue-ranges',
            fileIndex: msg.fileIndex,
            ranges: msg.missingRanges,
            slabBytes: msg.slabSize ?? this.deviceProfile.lanSlabBytes,
          });
        } else {
          this.requeueMissingRanges(activeBatch, msg.fileIndex, msg.missingRanges);
        }
      } else if (!this.state.paused && this.state.phase === 'connected') {
        if (this.isLanTcpActive()) {
          this.postSender({ type: 'lan-drain-tick' });
        } else {
          this.dispatchQueuedFrames();
          this.maybePullFromWorker(true);
        }
      }
      return;
    }

    if (msg.type === 'resume-from' && this.state.role === 'sender' && this.batch) {
      const activeBatch = this.batch;
      if (msg.batchId && msg.batchId !== activeBatch.batchId) return;
      // Respect a local pause unless the transfer is actively transferring/verifying/reconnecting.
      if (this.state.transferState === 'paused' && this.state.pausedBy === 'local') {
        return;
      }
      if (this.state.phase !== 'connected') {
        return;
      }
      if (this.state.transferState === 'paused') {
        this.clearPausedState();
      }
      this.lastPayloadActivityMs = performance.now();
      if (this.isLanTcpActive()) {
        // The worker still holds its exact position in every file.
        this.postSender({ type: 'lan-resume' });
        return;
      }

      if (msg.missingRanges && msg.missingRanges.length > 0) {
        this.requeueMissingRanges(activeBatch, msg.fileIndex, msg.missingRanges);
      } else {
        const meta = activeBatch.files[msg.fileIndex];
        if (meta && !activeBatch.ackedFiles.has(msg.fileIndex) && msg.nextChunkIndex < meta.totalChunks) {
          this.requeueMissingRanges(activeBatch, msg.fileIndex, [
            [msg.nextChunkIndex, meta.totalChunks - 1],
          ]);
        }
      }

      if (this.state.transferState === 'transferring') {
        this.postSender({ type: 'resume' });
        this.dispatchQueuedFrames();
        this.maybePullFromWorker(true);
      }
      return;
    }

    if (this.state.role !== 'receiver') return;

    switch (msg.type) {
      case 'benchmark-start': {
        if (this.state.batchActive || this.benchmark) {
          try {
            this.sendControl({ type: 'benchmark-cancel', batchId: msg.batchId });
          } catch {
            // Ignore if control channel closed.
          }
          return;
        }
        this.ensureReceiverWorker();
        this.postReceiver({ type: 'reset-benchmark' });
        const startMs = performance.now();
        this.laneErrors.clear();
        this.resetLaneTransferCounters(startMs);
        this.batchSpeedTracker.reset();
        this.batchSpeedTracker.record(0, startMs);
        const bench: ActiveBenchmarkContext = {
          batchId: msg.batchId,
          role: 'receiver',
          targetLanes: Math.max(this.state.turboLanes, this.countOpenDataLanes()),
          chunkSize: msg.chunkSize,
          totalBytes: msg.totalBytes,
          enqueuedBytes: 0,
          drainedBytes: 0,
          bytesReceived: 0,
          startedAtMs: startMs,
          doneSent: false,
          frames: [],
          tailFrame: null,
          tailPayloadLength: 0,
          rrCursor: 0,
          abortController: new AbortController(),
        };
        this.benchmark = bench;
        this.patch({
          benchmark: {
            status: 'running',
            totalBytes: msg.totalBytes,
            bytesTransferred: 0,
            speedBytesPerSec: 0,
            speedMbps: 0,
            elapsedMs: 0,
            laneBreakdown: [],
          },
        });
        try {
          this.sendControl({ type: 'benchmark-ready', batchId: msg.batchId });
          this.startBenchmarkQueryTimer(this.sessionEpoch);
        } catch {
          this.stopBenchmarkQueryTimer();
          this.benchmark = null;
        }
        return;
      }

      case 'benchmark-cancel': {
        if (this.benchmark?.batchId === msg.batchId) {
          this.stopBenchmarkQueryTimer();
          this.postReceiver({ type: 'reset-benchmark' });
          this.benchmark = null;
          this.closeAuxiliaryLanes();
          this.patch({ benchmark: emptyBenchmark() });
        }
        return;
      }

      case 'manifest': {
        if (this.batch?.batchId === msg.batchId && this.batch.acceptance) {
          // The sender never saw our answer (the link dropped in between).
          this.trySendControl(this.batch.acceptance);
          return;
        }
        const totalSize = msg.files.reduce((sum, f) => sum + f.size, 0);
        const pendingOffer: PendingOffer = {
          batchId: msg.batchId,
          files: msg.files,
          totalSize,
          turboLanes: msg.webrtcLanes ?? msg.turboLanes ?? 1,
          verifyIntegrity: msg.verifyIntegrity ?? true,
          ...(msg.preferredChunkSize !== undefined
            ? { preferredChunkSize: msg.preferredChunkSize }
            : {}),
          ...(msg.orderedChannels !== undefined
            ? { orderedChannels: msg.orderedChannels }
            : {}),
          ...(msg.lanBatchTag !== undefined
            ? { lanBatchTag: msg.lanBatchTag }
            : {}),
          ...(msg.sctpMaxMessageSize !== undefined
            ? { sctpMaxMessageSize: msg.sctpMaxMessageSize }
            : {}),
        };
        this.patch({
          transferState: 'offering',
          pendingOffer,
          error: null,
          notice: null,
        });
        if (totalSize > 0) {
          const offerBatchId = msg.batchId;
          // Only pre-block on true insecure HTTP (never block desktop Chromium with showSaveFilePicker or secure SW fallback).
          if (
            totalSize > SAFE_MEMORY_LIMIT_BYTES &&
            !isBrowserSecureContext() &&
            !hasFileSystemAccessApi()
          ) {
            const host = typeof window !== 'undefined' ? window.location?.host : undefined;
            const msgText = buildStorageUnavailableMessage({
              isSecureContext: false,
              host,
            });
            this.patch({
              pendingOffer: {
                ...pendingOffer,
                storageBlockedReason: msgText,
              },
            });
          }
          void estimateStorageQuota(totalSize).then((check) => {
            if (
              !check.sufficient &&
              check.warning &&
              this.state.pendingOffer?.batchId === offerBatchId
            ) {
              this.patch({
                pendingOffer: {
                  ...this.state.pendingOffer,
                  storageWarning: check.warning,
                },
              });
            }
          });
        }
        return;
      }

      case 'file-start-batch': {
        const activeBatch = this.batch;
        if (!activeBatch || msg.batchId !== activeBatch.batchId) return;
        const now = performance.now();
        this.lastPayloadActivityMs = now;
        for (const entry of msg.items) {
          const meta = activeBatch.files[entry.fileIndex];
          if (!meta) continue;
          if (activeBatch.finalizedFiles.has(entry.fileIndex)) {
            this.tryFinalizeReceiverFile(activeBatch, entry.fileIndex);
            continue;
          }
          // Repeated after a reconnect: reopening would discard what has already arrived.
          if (activeBatch.fileOpenedSeen.has(entry.fileIndex)) continue;
          if (
            typeof entry.chunkSize === 'number' &&
            entry.chunkSize >= 1024 &&
            entry.chunkSize !== meta.chunkSize
          ) {
            const updatedTotal =
              typeof entry.totalChunks === 'number'
                ? entry.totalChunks
                : computeTotalChunks(meta.size, entry.chunkSize);
            activeBatch.files[entry.fileIndex] = {
              ...meta,
              chunkSize: entry.chunkSize,
              totalChunks: updatedTotal,
            };
            activeBatch.negotiatedChunkSize = entry.chunkSize;
          }
          const effectiveMeta = activeBatch.files[entry.fileIndex];
          const existingBytes = activeBatch.ledger.getBytes(entry.fileIndex);
          if (existingBytes === 0 && !this.fileSpeedTrackers.has(entry.fileIndex)) {
            const tracker = createSpeedTracker();
            tracker.record(0, now);
            this.fileSpeedTrackers.set(entry.fileIndex, tracker);
          }
          activeBatch.ledger.markDirty(entry.fileIndex, {
            status: 'transferring',
            totalChunks: effectiveMeta.totalChunks,
            bytesTransferred: existingBytes,
            speedBytesPerSec: 0,
            speedMbps: 0,
            etaSec: null,
          });
          this.postReceiver({
            type: 'open-file',
            fileIndex: entry.fileIndex,
            fileId: effectiveMeta.id,
            name: effectiveMeta.name,
            size: effectiveMeta.size,
            mimeType: effectiveMeta.type,
            totalChunks: effectiveMeta.totalChunks,
            chunkSize: effectiveMeta.chunkSize,
            verifyIntegrity: activeBatch.verifyIntegrity,
            fsaHandle: activeBatch.fsaHandles?.[entry.fileIndex],
            swStreamAvailable: this.swStreamFallbackActive || isSwStreamApiSupported(),
            preferSwStream: this.swStreamFallbackActive,
            ...(activeBatch.lanBatchTag !== undefined
              ? { lanBatchTag: activeBatch.lanBatchTag }
              : {}),
          });
        }
        return;
      }

      case 'file-start': {
        const activeBatch = this.batch;
        if (!activeBatch || msg.batchId !== activeBatch.batchId) return;
        const meta = activeBatch.files[msg.fileIndex];
        if (!meta) return;

        if (activeBatch.finalizedFiles.has(msg.fileIndex)) {
          this.tryFinalizeReceiverFile(activeBatch, msg.fileIndex);
          return;
        }

        if (
          typeof msg.chunkSize === 'number' &&
          msg.chunkSize >= 1024 &&
          msg.chunkSize !== meta.chunkSize
        ) {
          const updatedTotal =
            typeof msg.totalChunks === 'number'
              ? msg.totalChunks
              : computeTotalChunks(meta.size, msg.chunkSize);
          activeBatch.files[msg.fileIndex] = {
            ...meta,
            chunkSize: msg.chunkSize,
            totalChunks: updatedTotal,
          };
          activeBatch.negotiatedChunkSize = msg.chunkSize;
        }

        const effectiveMeta = activeBatch.files[msg.fileIndex];
        const existingBytes = activeBatch.ledger.getBytes(msg.fileIndex);
        if (existingBytes === 0) {
          const tracker = createSpeedTracker();
          tracker.record(0, performance.now());
          this.fileSpeedTrackers.set(msg.fileIndex, tracker);
        }
        this.lastPayloadActivityMs = performance.now();

        activeBatch.ledger.markDirty(msg.fileIndex, {
          status: 'transferring',
          totalChunks: effectiveMeta.totalChunks,
          bytesTransferred: existingBytes,
          speedBytesPerSec: 0,
          speedMbps: 0,
          etaSec: null,
        });

        this.postReceiver({
          type: 'open-file',
          fileIndex: msg.fileIndex,
          fileId: effectiveMeta.id,
          name: effectiveMeta.name,
          size: effectiveMeta.size,
          mimeType: effectiveMeta.type,
          totalChunks: effectiveMeta.totalChunks,
          chunkSize: effectiveMeta.chunkSize,
          verifyIntegrity: activeBatch.verifyIntegrity,
          fsaHandle: activeBatch.fsaHandles?.[msg.fileIndex],
          swStreamAvailable: this.swStreamFallbackActive || isSwStreamApiSupported(),
          preferSwStream: this.swStreamFallbackActive,
          ...(activeBatch.lanBatchTag !== undefined
            ? { lanBatchTag: activeBatch.lanBatchTag }
            : {}),
        });
        return;
      }

      case 'file-hash-batch': {
        const activeBatch = this.batch;
        if (!activeBatch || msg.batchId !== activeBatch.batchId) return;
        for (const entry of msg.items) {
          activeBatch.senderHashes.set(entry.fileIndex, entry.sha256);
          this.tryFinalizeReceiverFile(activeBatch, entry.fileIndex);
        }
        return;
      }

      case 'file-hash': {
        const activeBatch = this.batch;
        if (!activeBatch || msg.batchId !== activeBatch.batchId) return;
        activeBatch.senderHashes.set(msg.fileIndex, msg.sha256);
        this.tryFinalizeReceiverFile(activeBatch, msg.fileIndex);
        return;
      }

      case 'sync-request': {
        const activeBatch = this.batch;
        if (!activeBatch && this.lastReceipts?.batchId === msg.batchId) {
          const item = this.lastReceipts.items.find((i) => i.fileIndex === msg.fileIndex);
          if (item) this.trySendControl({ ...this.lastReceipts, items: [item] });
          return;
        }
        if (!activeBatch || msg.batchId !== activeBatch.batchId) return;
        if (activeBatch.finalizedFiles.has(msg.fileIndex)) {
          this.tryFinalizeReceiverFile(activeBatch, msg.fileIndex);
          try {
            this.sendControl({
              type: 'sync-status',
              batchId: activeBatch.batchId,
              fileIndex: msg.fileIndex,
              nextChunkIndex: activeBatch.files[msg.fileIndex]?.totalChunks ?? 0,
              missingRanges: [],
              completed: true,
            });
          } catch {
            // Ignore.
          }
          return;
        }

        void this.queryReceiverStatus(msg.fileIndex).then((status) => {
          if (!this.batch || this.batch.batchId !== activeBatch.batchId) return;
          try {
            this.sendControl({
              type: 'sync-status',
              batchId: activeBatch.batchId,
              fileIndex: msg.fileIndex,
              nextChunkIndex: status.nextChunkIndex,
              missingRanges: status.missingRanges,
              completed: status.completed,
              ...(status.isLanSlab !== undefined ? { isLanSlab: status.isLanSlab } : {}),
              ...(status.slabSize !== undefined ? { slabSize: status.slabSize } : {}),
            });
          } catch {
            // Ignore if reconnecting.
          }
        });
        return;
      }

      case 'transfer-complete': {
        if (!this.batch || msg.batchId !== this.batch.batchId) return;
        this.completeReceiverBatch(this.batch);
        return;
      }

      case 'cancel': {
        if (this.state.pendingOffer?.batchId === msg.batchId) {
          this.patch({
            transferState: this.isPrimaryTransportOpen() ? 'ready' : 'idle',
            lastBatchOutcome: 'cancelled',
            pendingOffer: null,
            notice: 'Sender cancelled the offer.',
          });
          return;
        }
        if (this.batch && msg.batchId === this.batch.batchId) {
          this.instantCancelBatchInSession('Transfer cancelled by sender.', 'cancelled');
        }
      }
    }
  }

  private setPausedState(by: PauseOrigin): void {
    for (const lane of this.lanes.values()) {
      this.cancelLaneDrain(lane);
    }
    this.workerPullInFlightBytes = 0;
    this.workerPullInFlightChunks = 0;
    this.batchSpeedTracker.reset();

    if (by === 'reconnect') {
      this.patch({
        transferState: 'reconnecting',
        paused: false,
        pausedBy: null,
        notice: 'Connection interrupted — attempting to resume automatically...',
      });
      return;
    }

    const activeBatch = this.batch;
    let transfersSnapshot = this.state.transfers;
    if (activeBatch && this.state.role === 'sender') {
      const now = performance.now();
      const { totalDrained } = this.refreshSenderDrainedBytes(now);
      this.syncSenderLedgerWithDrainedBytes(activeBatch, totalDrained, now);
      const flushed = activeBatch.ledger.flush(this.state.transfers, now, UI_UPDATE_INTERVAL_MS, true);
      transfersSnapshot = flushed.items;
    }

    this.patch({
      transferState: 'paused',
      paused: true,
      pausedBy: by,
      transfers: transfersSnapshot.map((item) =>
        item.status === 'transferring'
          ? { ...item, status: 'paused', speedBytesPerSec: 0, speedMbps: 0, etaSec: null }
          : item,
      ),
      telemetry: {
        ...this.state.telemetry,
        speedBytesPerSec: 0,
        speedMbps: 0,
        etaSec: null,
      },
      notice:
        by === 'local'
          ? 'Transfer paused.'
          : 'Transfer paused by peer.',
    });
  }

  private clearPausedState(): void {
    this.patch({
      transferState: this.batch ? 'transferring' : 'ready',
      paused: false,
      pausedBy: null,
      notice: null,
      transfers: this.state.transfers.map((item) =>
        item.status === 'paused' ? { ...item, status: 'transferring' } : item,
      ),
    });
  }

  private trySendControl(message: ControlMessage): void {
    try {
      this.sendControl(message);
    } catch {
      // The link dropped again; recovery repeats whatever still matters.
    }
  }

  private sendControl(message: ControlMessage): void {
    const serialized = JSON.stringify(message);
    if (this.isLanTcpActive()) {
      if (this.state.role === 'sender') {
        this.postSender({ type: 'lan-send-control', json: serialized });
      } else {
        this.postReceiver({ type: 'lan-send-control', json: serialized });
      }
      return;
    }
    const channel = this.lanes.get(0)?.controlChannel;
    if (!channel || channel.readyState !== 'open') {
      throw new Error('Control channel is not open.');
    }
    channel.send(serialized);
  }

  /**
   * The control channel shares lane 0's connection, so while that lane waits out a loss, so does
   * every message on it. Messages that are safe to receive twice also go over an idle lane.
   */
  private sendRepeatableControl(message: ControlMessage): void {
    this.trySendControl(message);
    if (this.isLanTcpActive()) return;
    const idle = this.getOpenDataLanes().find(
      (lane) => lane.laneId > 0 && lane.dataChannel?.bufferedAmount === 0,
    );
    try {
      idle?.dataChannel?.send(JSON.stringify(message));
    } catch {
      // The control channel still carries it.
    }
  }

  private waitForControl<T extends ControlMessage = ControlMessage>(
    predicate: (msg: ControlMessage) => msg is T,
    signal: AbortSignal,
  ): Promise<T>;
  private waitForControl(
    predicate: (msg: ControlMessage) => boolean,
    signal: AbortSignal,
  ): Promise<ControlMessage>;
  private waitForControl(
    predicate: (msg: ControlMessage) => boolean,
    signal: AbortSignal,
  ): Promise<ControlMessage> {
    return new Promise<ControlMessage>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('Transfer aborted.'));
        return;
      }

      const waiter = {
        onMessage: (msg: ControlMessage): boolean => {
          if (!predicate(msg)) return false;
          signal.removeEventListener('abort', onAbort);
          resolve(msg);
          return true;
        },
        onReject: (err: Error): void => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      };

      const onAbort = () => {
        this.controlWaiters = this.controlWaiters.filter((w) => w !== waiter);
        reject(new Error('Transfer aborted.'));
      };

      signal.addEventListener('abort', onAbort, { once: true });
      this.controlWaiters.push(waiter);
    });
  }

  private rejectAllControlWaiters(error: Error): void {
    const waiters = this.controlWaiters.splice(0);
    for (const waiter of waiters) {
      waiter.onReject(error);
    }
  }

  // ---------- 5s Stall Watchdog (BitSet sync-request / sync-status) ----------

  private startStallWatchdog(epoch: number): void {
    this.stopStallWatchdog();
    this.stallWatchdogTimer = window.setInterval(() => {
      if (epoch !== this.sessionEpoch) return;
      this.checkForStall();
    }, STALL_WATCHDOG_POLL_MS);
  }

  private startBenchmarkQueryTimer(epoch: number): void {
    this.stopBenchmarkQueryTimer();
    this.benchmarkQueryTimer = window.setInterval(() => {
      if (epoch !== this.sessionEpoch || !this.benchmark || this.benchmark.role !== 'receiver') {
        this.stopBenchmarkQueryTimer();
        return;
      }
      this.postReceiver({ type: 'query-benchmark' });
    }, UI_UPDATE_INTERVAL_MS);
  }

  private stopBenchmarkQueryTimer(): void {
    if (this.benchmarkQueryTimer !== null) {
      window.clearInterval(this.benchmarkQueryTimer);
      this.benchmarkQueryTimer = null;
    }
  }

  private stopStallWatchdog(): void {
    if (this.stallWatchdogTimer !== null) {
      window.clearInterval(this.stallWatchdogTimer);
      this.stallWatchdogTimer = null;
    }
  }

  private checkForStall(): void {
    const activeBatch = this.batch;
    if (!activeBatch) return;
    if (this.receiverHoldAtMs > 0) {
      if (performance.now() - this.receiverHoldAtMs > RECEIVER_HOLD_EXPIRY_MS) {
        this.setReceiverHold(false);
      } else {
        this.lastPayloadActivityMs = performance.now();
        return;
      }
    }
    const awaitingAck = this.state.role === 'sender' && this.state.transferState === 'verifying';
    if (this.state.transferState !== 'transferring' && !awaitingAck) return;
    if (this.state.phase !== 'connected' || this.state.paused) return;

    const openLaneCount = this.countOpenDataLanes();
    if (openLaneCount === 0) return;

    const unfinishedIndices: number[] = [];
    for (let i = 0; i < activeBatch.files.length; i++) {
      if (this.state.role === 'sender') {
        if (!activeBatch.ackedFiles.has(i)) unfinishedIndices.push(i);
      } else {
        if (
          !activeBatch.finalizedFiles.has(i) &&
          !activeBatch.receiverCompletions.has(i)
        ) {
          unfinishedIndices.push(i);
        }
      }
    }
    if (unfinishedIndices.length === 0) return;

    const progressRatio =
      activeBatch.totalBytes > 0
        ? this.computeTotalTransferred(activeBatch) / activeBatch.totalBytes
        : 0;
    const isTailPhase = progressRatio >= 0.9 || this.workerAllFilesSent;
    const watchdogThresholdMs = isTailPhase ? TAIL_WATCHDOG_MS : STALL_WATCHDOG_MS;
    const now = performance.now();
    if (now - this.lastPayloadActivityMs < watchdogThresholdMs) return;

    this.lastPayloadActivityMs = now;
    if (this.state.role === 'sender') {
      activeBatch.hashBatchQueue.flush();
    } else {
      activeBatch.receivedBatchQueue.flush();
    }
    console.warn(
      isTailPhase
        ? '[Starlink][TailWatchdog] Tail stall detected (>=90% or sent) — requesting BitSet sync'
        : '[Starlink][Watchdog] Transfer stall detected — requesting BitSet sync',
      {
        role: this.state.role,
        transportEngine: this.state.transportEngine,
        progressPct: Math.round(progressRatio * 100),
        unfinishedCount: unfinishedIndices.length,
        openLanes: openLaneCount,
        queuedFrames: this.pendingDispatchCount(),
        workerPullInFlightBytes: this.workerPullInFlightBytes,
        workerAllFilesSent: this.workerAllFilesSent,
      },
    );

    if (this.state.role === 'receiver') {
      const targetIndex = unfinishedIndices[0];
      if (targetIndex === undefined || !activeBatch.fileOpenedSeen.has(targetIndex)) return;
      void this.queryReceiverStatus(targetIndex).then((status) => {
        if (!this.batch || this.batch.batchId !== activeBatch.batchId) return;
        try {
          this.sendControl({
            type: 'sync-status',
            batchId: activeBatch.batchId,
            fileIndex: targetIndex,
            nextChunkIndex: status.nextChunkIndex,
            missingRanges: status.missingRanges,
            completed: status.completed,
            ...(status.isLanSlab !== undefined ? { isLanSlab: status.isLanSlab } : {}),
            ...(status.slabSize !== undefined ? { slabSize: status.slabSize } : {}),
          });
        } catch {
          // Ignore if reconnecting.
        }
      });
      return;
    }

    if (this.isLanTcpActive()) {
      this.postSender({ type: 'lan-drain-tick' });
    } else if (this.pendingDispatchCount() > 0) {
      for (const lane of this.getOpenDataLanes()) {
        this.cancelLaneDrain(lane);
      }
      this.dispatchQueuedFrames();
    } else if (!this.workerAllFilesSent) {
      this.workerPullInFlightBytes = 0;
      this.workerPullInFlightChunks = 0;
      this.maybePullFromWorker(true);
    }

    for (const fileIndex of unfinishedIndices) {
      const last = this.lastSyncRequestByFile.get(fileIndex) ?? 0;
      if (last > 0 && now - last < SYNC_REQUEST_DEBOUNCE_MS) continue;
      this.lastSyncRequestByFile.set(fileIndex, now);
      try {
        this.sendControl({
          type: 'sync-request',
          batchId: activeBatch.batchId,
          fileIndex,
        });
      } catch {
        // Ignore if control channel momentarily unavailable.
      }
    }
  }

  // ---------- 500ms Multi-Lane Stats, Honest Speed & Route Engine ----------

  private startStatsPolling(epoch: number): void {
    this.stopStatsPolling();
    this.lastStatsExpectedMs = performance.now() + STATS_POLL_INTERVAL_MS;
    const poll = () => {
      if (epoch !== this.sessionEpoch) return;
      void this.pollLiveStats(epoch);
    };
    poll();
    this.statsTimer = window.setInterval(poll, STATS_POLL_INTERVAL_MS);
  }

  private stopStatsPolling(): void {
    if (this.statsTimer !== null) {
      window.clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }

  private async pollLiveStats(epoch: number): Promise<void> {
    const nowStart = performance.now();
    const mainThreadLagMs =
      this.lastStatsExpectedMs > 0
        ? Math.max(0, Math.round(nowStart - this.lastStatsExpectedMs))
        : 0;
    this.lastStatsExpectedMs = nowStart + STATS_POLL_INTERVAL_MS;

    if (this.isLanTcpActive()) {
      const engine = this.state.transportEngine === 'cloud-pipe' ? 'cloud-pipe' : 'lan-tcp';
      const isQuickTunnel =
        typeof window !== 'undefined' && isCloudflareQuickTunnelHost(window.location.hostname);
      const now = performance.now();
      if (this.benchmark?.role === 'sender' && this.state.phase === 'connected') {
        this.emitSenderBenchmarkTelemetry(now, false);
      }

      const activeBatch = this.batch;
      if (
        activeBatch &&
        this.state.role === 'sender' &&
        this.state.transferState === 'transferring' &&
        now - this.lastPeerMessageMs > PEER_SILENCE_LIMIT_MS
      ) {
        this.triggerAutoResume(epoch);
        return;
      }
      let totalTransferred = this.state.telemetry.bytesTransferred;
      let drainedBytes = this.state.telemetry.drainedBytes;
      let totalBytes = this.state.telemetry.totalBytes;
      let avgSpeedBytesPerSec = this.state.telemetry.avgSpeedBytesPerSec;
      let avgSpeedMbps = this.state.telemetry.avgSpeedMbps;
      let nextTransfers = this.state.transfers;

      if (activeBatch) {
        totalTransferred = this.computeTotalTransferred(activeBatch);
        totalBytes = activeBatch.totalBytes;
        if (this.state.role === 'sender') {
          if (!this.state.paused && this.state.phase === 'connected') {
            drainedBytes = this.refreshSenderDrainedBytes(now).totalDrained;
            this.batchSpeedTracker.record(drainedBytes, now);
          } else {
            drainedBytes = activeBatch.drainedBytes;
          }
        } else {
          drainedBytes = totalTransferred;
          if (!this.state.paused && this.state.phase === 'connected') {
            this.batchSpeedTracker.record(totalTransferred, now);
          }
        }
        const elapsedSec = Math.max((now - activeBatch.startedAtMs) / 1000, 0.01);
        avgSpeedBytesPerSec = drainedBytes / elapsedSec;
        avgSpeedMbps = (avgSpeedBytesPerSec * 8) / 1_000_000;
        const flushed = activeBatch.ledger.flush(
          this.state.transfers,
          now,
          UI_UPDATE_INTERVAL_MS,
          false,
        );
        nextTransfers = flushed.items;
      }

      const speedSnap =
        (activeBatch || this.benchmark) && !this.state.paused && this.state.phase === 'connected'
          ? this.batchSpeedTracker.getSnapshot(now)
          : { bytesPerSec: 0, mbps: 0, isStalled: false };
      const peakSnap = this.peakSpeedTracker.record(speedSnap.bytesPerSec);

      if (this.state.role === 'receiver' && activeBatch && !this.state.paused) {
        this.sendReceiverStats(activeBatch);
      }

      const targetLanes = this.getActiveTargetLanes();
      const readRate = this.senderReadTracker.getSnapshot(now).bytesPerSec;
      const compressionRatio =
        this.compressedRawBytes > 0 ? this.compressedWireBytes / this.compressedRawBytes : null;
      const compressionSavingsBytes = Math.max(
        0,
        this.compressedRawBytes - this.compressedWireBytes,
      );
      const diag = computeBottleneckStatus({
        routeKind: engine === 'cloud-pipe' ? 'cloud-pipe' : 'lan-direct',
        transportEngine: engine,
        isQuickTunnel,
        speedMbps: speedSnap.mbps,
        packetLossPct: null,
        rttMs: null,
        cloudPipeAvailable: this.cloudPipeAvailable,
      });
      this.patch({
        telemetry: {
          ...this.state.telemetry,
          speedBytesPerSec: speedSnap.bytesPerSec,
          speedMbps: speedSnap.mbps,
          peakSpeedBytesPerSec: peakSnap.bytesPerSec,
          peakSpeedMbps: peakSnap.mbps,
          avgSpeedBytesPerSec,
          avgSpeedMbps,
          bytesTransferred: totalTransferred,
          drainedBytes,
          totalBytes,
          etaSec: computeEtaSeconds(totalBytes, drainedBytes, speedSnap.bytesPerSec),
          activeLanes: this.countOpenDataLanes(),
          targetLanes,
          chunkSizeBytes: activeBatch
            ? activeBatch.negotiatedChunkSize
            : Math.max(1024, this.state.preferredChunkSize - CHUNK_HEADER_BYTES),
          channelMode:
            this.activePipeKind === 'webtransport'
              ? 'WebTransport QUIC (AES-256-GCM)'
              : channelModeLabel(true, engine),
          transportEngine: engine,
          orderedChannels: true,
          rttMs: null,
          packetsLost: null,
          packetLossPct: null,
          retransmits: null,
          senderReadRateBytesPerSec: this.state.role === 'sender' ? readRate : null,
          compressionRatio,
          compressionSavingsBytes,
          bottleneckStatus: diag.status,
          bottleneckLevel: diag.level,
          recycledLanesCount: this.recycledLanesCount,
          mainThreadLagMs,
          lanes: this.buildLanesTelemetry(targetLanes),
        },
        transfers: nextTransfers,
      });
      return;
    }

    const lane0 = this.lanes.get(0);
    if (!lane0) return;
    if (
      this.batch &&
      this.state.transferState === 'transferring' &&
      !this.cloudPipeSwitching &&
      !this.isPrimaryTransportOpen()
    ) {
      // Closing a connection locally fires no event, so check instead of waiting for one.
      this.triggerAutoResume(epoch);
      return;
    }

    // Nudge draining on the existing 500 ms stats tick so a missed bufferedamountlow event can never starve a lane.
    if (
      this.state.role === 'sender' &&
      this.batch &&
      !this.state.paused &&
      this.state.phase === 'connected' &&
      this.pendingDispatchCount() > 0
    ) {
      this.dispatchQueuedFrames();
    }

    const allLanes = [...this.lanes.values()];
    const results = await Promise.allSettled(allLanes.map((lane) => lane.pc.getStats()));
    if (epoch !== this.sessionEpoch) return;

    let dtlsState = this.state.security.dtlsState;
    let tlsVersion = this.state.security.tlsVersion;
    let dtlsCipher = this.state.security.dtlsCipher;
    let localType: string | null = this.state.security.localCandidateType;
    let remoteType: string | null = this.state.security.remoteCandidateType;
    let localAddress: string | null = null;
    let remoteAddress: string | null = null;
    let rttMs: number | null = this.state.telemetry.rttMs;
    let totalPacketsLost = 0;
    let totalPacketsSentOrRecv = 0;
    let totalRetransmits = 0;
    let sawPacketStats = false;

    for (let i = 0; i < allLanes.length; i++) {
      const lane = allLanes[i];
      const settled = results[i];
      if (!lane || !settled || settled.status !== 'fulfilled') continue;
      const stats = settled.value;

      const candidateTypes = new Map<string, string>();
      const candidateAddrs = new Map<string, string>();
      let localCandidateId: string | null = null;
      let remoteCandidateId: string | null = null;
      let laneDataBytesSent = 0;
      let laneRttMs: number | null = null;

      stats.forEach((report) => {
        const record = report as Record<string, unknown>;
        if (report.type === 'data-channel') {
          const label = typeof record.label === 'string' ? record.label : '';
          if (label === `data-${lane.laneId}` && typeof record.bytesSent === 'number') {
            laneDataBytesSent = Math.max(laneDataBytesSent, record.bytesSent);
          }
        } else if (report.type === 'inbound-rtp' || report.type === 'outbound-rtp') {
          if (typeof record.packetsLost === 'number' && Number.isFinite(record.packetsLost)) {
            totalPacketsLost += Math.max(0, record.packetsLost);
            sawPacketStats = true;
          }
          if (typeof record.packetsReceived === 'number' && Number.isFinite(record.packetsReceived)) {
            totalPacketsSentOrRecv += Math.max(0, record.packetsReceived);
            sawPacketStats = true;
          }
          if (typeof record.packetsSent === 'number' && Number.isFinite(record.packetsSent)) {
            totalPacketsSentOrRecv += Math.max(0, record.packetsSent);
            sawPacketStats = true;
          }
          if (typeof record.retransmittedPacketsSent === 'number' && Number.isFinite(record.retransmittedPacketsSent)) {
            totalRetransmits += Math.max(0, record.retransmittedPacketsSent);
          }
        } else if (lane.laneId === 0) {
          if (report.type === 'transport') {
            if (typeof record.dtlsState === 'string') dtlsState = record.dtlsState;
            if (typeof record.tlsVersion === 'string') {
              tlsVersion = decodeTlsVersion(record.tlsVersion);
            }
            if (typeof record.dtlsCipher === 'string') dtlsCipher = record.dtlsCipher;
            if (typeof record.selectedCandidatePairId === 'string') {
              const selected = stats.get(record.selectedCandidatePairId) as
                | Record<string, unknown>
                | undefined;
              if (selected) {
                localCandidateId =
                  typeof selected.localCandidateId === 'string' ? selected.localCandidateId : null;
                remoteCandidateId =
                  typeof selected.remoteCandidateId === 'string' ? selected.remoteCandidateId : null;
                if (typeof selected.currentRoundTripTime === 'number' && Number.isFinite(selected.currentRoundTripTime)) {
                  laneRttMs = Math.max(0, Math.round(selected.currentRoundTripTime * 1000 * 10) / 10);
                }
              }
            }
          } else if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
            if (typeof record.candidateType === 'string') {
              candidateTypes.set(report.id, record.candidateType);
            }
            const addr =
              typeof record.address === 'string' && record.address
                ? record.address
                : typeof record.ip === 'string' && record.ip
                  ? record.ip
                  : null;
            if (addr) {
              candidateAddrs.set(report.id, addr);
            }
          } else if (
            report.type === 'candidate-pair' &&
            record.state === 'succeeded' &&
            record.nominated === true
          ) {
            if (!localCandidateId) {
              localCandidateId =
                typeof record.localCandidateId === 'string' ? record.localCandidateId : null;
              remoteCandidateId =
                typeof record.remoteCandidateId === 'string' ? record.remoteCandidateId : null;
            }
            if (
              laneRttMs === null &&
              typeof record.currentRoundTripTime === 'number' &&
              Number.isFinite(record.currentRoundTripTime)
            ) {
              laneRttMs = Math.max(0, Math.round(record.currentRoundTripTime * 1000 * 10) / 10);
            }
          }
        }
      });

      if (laneDataBytesSent > lane.statsBytesSent) {
        lane.statsBytesSent = laneDataBytesSent;
      }
      if (laneRttMs !== null) {
        lane.rttMs = laneRttMs;
      }

      if (lane.laneId === 0) {
        localType = localCandidateId ? candidateTypes.get(localCandidateId) ?? null : localType;
        remoteType = remoteCandidateId ? candidateTypes.get(remoteCandidateId) ?? null : remoteType;
        localAddress = localCandidateId ? candidateAddrs.get(localCandidateId) ?? null : null;
        remoteAddress = remoteCandidateId ? candidateAddrs.get(remoteCandidateId) ?? null : null;
        if (laneRttMs !== null) {
          rttMs = laneRttMs;
        }
      }
    }

    const routeKind = classifyRouteKind(localType, remoteType, localAddress, remoteAddress);
    const now = performance.now();

    if (this.benchmark?.role === 'sender' && this.state.phase === 'connected') {
      this.emitSenderBenchmarkTelemetry(now, false);
    }

    const activeBatch = this.batch;
    let totalTransferred = this.state.telemetry.bytesTransferred;
    let drainedBytes = this.state.telemetry.drainedBytes;
    let totalBytes = this.state.telemetry.totalBytes;
    let avgSpeedBytesPerSec = this.state.telemetry.avgSpeedBytesPerSec;
    let avgSpeedMbps = this.state.telemetry.avgSpeedMbps;

    if (activeBatch) {
      totalTransferred = this.computeTotalTransferred(activeBatch);
      totalBytes = activeBatch.totalBytes;
      if (this.state.role === 'sender') {
        if (!this.state.paused && this.state.phase === 'connected') {
          drainedBytes = this.refreshSenderDrainedBytes(now).totalDrained;
          this.batchSpeedTracker.record(drainedBytes, now);
          this.syncSenderLedgerWithDrainedBytes(activeBatch, drainedBytes, now);
        } else {
          drainedBytes = activeBatch.drainedBytes;
        }
        totalTransferred = drainedBytes;
      } else {
        drainedBytes = totalTransferred;
        if (!this.state.paused && this.state.phase === 'connected') {
          this.batchSpeedTracker.record(totalTransferred, now);
        }
      }
      const elapsedSec = Math.max((now - activeBatch.startedAtMs) / 1000, 0.01);
      avgSpeedBytesPerSec = drainedBytes / elapsedSec;
      avgSpeedMbps = (avgSpeedBytesPerSec * 8) / 1_000_000;
    }

    const speedSnap =
      (activeBatch || this.benchmark) && !this.state.paused && this.state.phase === 'connected'
        ? this.batchSpeedTracker.getSnapshot(now)
        : { bytesPerSec: 0, mbps: 0, isStalled: false };
    const peakSnap = this.peakSpeedTracker.record(speedSnap.bytesPerSec);

    if (this.state.role === 'sender' && (activeBatch || this.benchmark) && !this.state.paused) {
      for (const lane of allLanes) {
        lane.windowBytes = nextLaneWindow(
          lane.windowBytes,
          {
            drainedDeltaBytes: lane.drainedBytes - lane.windowDrainedMark,
            elapsedMs: now - lane.windowSampledAtMs,
            bufferedBytes: lane.dataChannel?.bufferedAmount ?? 0,
          },
          this.laneWindowLimits(),
        );
        lane.windowDrainedMark = lane.drainedBytes;
        lane.windowSampledAtMs = now;
      }
    }
    if (this.state.role === 'sender' && activeBatch && !this.state.paused) {
      this.scaleLanes(activeBatch, speedSnap.bytesPerSec, now, epoch);
      this.fetchStragglers(activeBatch);
    }

    if (this.state.role === 'sender' && activeBatch && !this.state.paused && this.state.chunkSizePreference === 'auto') {
      let maxBuffered = 0;
      for (const lane of allLanes) {
        maxBuffered = Math.max(maxBuffered, lane.dataChannel?.bufferedAmount ?? 0);
      }
      const { lowWater } = this.getBackpressureThresholds(lane0);
      const adapted = this.adaptiveChunk.record({
        nowMs: now,
        rttMs,
        bytesPerSec: speedSnap.bytesPerSec,
        bufferedAmount: maxBuffered,
        lowWaterBytes: lowWater,
      });
      if (adapted.changed) {
        const noticeText = `Auto-tuned chunk size to ${Math.round(adapted.nextTargetBytes / 1024)} KB (${adapted.reason ?? 'high latency'})`;
        console.info('[Starlink][Adaptive]', noticeText);
        this.patch({
          preferredChunkSize: adapted.nextTargetBytes,
          adaptiveChunkNotice: noticeText,
        });
      }
    }

    if (this.state.role === 'receiver' && activeBatch && !this.state.paused) {
      this.sendReceiverStats(activeBatch);
    }

    let nextTransfers = this.state.transfers;
    if (activeBatch && !this.state.paused && this.state.phase === 'connected') {
      const flushed = activeBatch.ledger.flush(
        this.state.transfers,
        now,
        UI_UPDATE_INTERVAL_MS,
        false,
      );
      nextTransfers = flushed.items;
    }

    const targetLanes = this.getActiveTargetLanes();
    const chunkSizeBytes = activeBatch
      ? activeBatch.negotiatedChunkSize
      : resolveFramedChunkSize(
          lane0.pc.sctp?.maxMessageSize,
          undefined,
          this.state.preferredChunkSize,
        );
    const ordered = activeBatch?.orderedChannels ?? this.state.orderedChannels;
    const isQuickTunnel =
      typeof window !== 'undefined' && isCloudflareQuickTunnelHost(window.location.hostname);
    const packetLossPct =
      sawPacketStats && totalPacketsSentOrRecv + totalPacketsLost > 0
        ? Math.round((totalPacketsLost / (totalPacketsSentOrRecv + totalPacketsLost)) * 1000) / 10
        : null;

    if (this.receiverHoldAtMs > 0) {
      // Lanes that wait on purpose look dead.
      this.slowLaneRecycler.reset();
      this.sctpDeadlockBreaker.reset();
    } else if (
      this.state.role === 'sender' &&
      activeBatch &&
      this.state.transferState === 'transferring' &&
      this.state.phase === 'connected'
    ) {
      const laneSamples = allLanes.map((l) => ({
        laneId: l.laneId,
        speedBytesPerSec: l.speedTracker.getSnapshot(now).bytesPerSec,
        bufferedAmount: l.dataChannel?.bufferedAmount ?? 0,
        drainedBytes: l.drainedBytes,
        isOpen: l.dataChannel?.readyState === 'open',
      }));
      const degradedIds = this.slowLaneRecycler.evaluate(now, laneSamples);
      for (const laneId of degradedIds) {
        this.recycledLanesCount += 1;
        console.warn('[Starlink][SlowLaneRecycler] Recycling collapsed lane:', { laneId });
        this.handleAuxiliaryLaneLost(laneId, 'Recycling slow lane');
        void this.reopenSingleAuxiliaryLane(laneId, epoch);
      }

      this.restoreLostLanes(activeBatch, now, epoch);

      const deadlock = this.sctpDeadlockBreaker.evaluate(now, laneSamples);
      for (const laneId of deadlock.deadlockedAuxLanes) {
        this.recycledLanesCount += 1;
        console.warn('[Starlink][DeadlockBreaker] Recycling deadlocked auxiliary lane:', { laneId });
        this.handleAuxiliaryLaneLost(laneId, 'SCTP deadlock — recycling');
        void this.reopenSingleAuxiliaryLane(laneId, epoch);
      }
      if (deadlock.allStalled || deadlock.primaryDeadlocked) {
        // One stuck lane is no reason to leave a direct route that is still fast.
        const flowingMbps =
          (laneSamples.reduce((sum, l) => sum + l.speedBytesPerSec, 0) * 8) / 1_000_000;
        if (
          (deadlock.allStalled || flowingMbps < WAN_AUTO_BOOST_MIN_MBPS) &&
          this.state.mode === 'wan' &&
          this.cloudPipeAvailable &&
          this.state.autoSpeedBoost &&
          !this.cloudPipeSwitching &&
          now >= this.relayRetryAfterMs
        ) {
          console.warn('[Starlink][DeadlockBreaker] All WebRTC lanes stalled; triggering Cloud Pipe boost.');
          void this.boostToCloudPipe();
        } else {
          // Recover on WebRTC itself: clear drain watchers, drain queued
          // frames, send debounced BitSet sync-requests, and reopen missing auxiliary lanes.
          console.warn('[Starlink][DeadlockBreaker] Recovering on WebRTC.');
          for (const lane of this.getOpenDataLanes()) {
            this.cancelLaneDrain(lane);
          }
          if (this.pendingDispatchCount() > 0) {
            this.dispatchQueuedFrames();
          } else if (!this.workerAllFilesSent) {
            this.maybePullFromWorker(true);
          }
          this.sendDebouncedSyncRequests(activeBatch, DEADLOCK_SYNC_DEBOUNCE_MS);
          if (
            activeBatch.turboLanes > 1 &&
            this.countOpenDataLanes() < activeBatch.turboLanes &&
            this.signaling?.isOpen &&
            now - this.lastAuxRetryMs >= 12_000
          ) {
            this.lastAuxRetryMs = now;
            for (let laneId = 1; laneId < activeBatch.turboLanes; laneId += 1) {
              if (!this.lanes.has(laneId)) {
                void this.reopenSingleAuxiliaryLane(laneId, epoch);
              }
            }
          }
        }
      }
    }

    let cloudPipeSuggested = this.state.cloudPipeSuggested;
    if (
      this.state.role === 'sender' &&
      this.state.mode === 'wan' &&
      this.cloudPipeAvailable &&
      activeBatch &&
      activeBatch.totalBytes > WAN_AUTO_BOOST_MIN_BYTES &&
      !this.state.paused &&
      this.state.phase === 'connected'
    ) {
      let totalBuffered = 0;
      for (const lane of allLanes) {
        totalBuffered += lane.dataChannel?.bufferedAmount ?? 0;
      }
      const autoPromote =
        this.state.autoSpeedBoost &&
        now >= this.relayRetryAfterMs &&
        activeBatch.totalBytes - totalTransferred > WAN_AUTO_BOOST_MIN_REMAINING_BYTES;

      if (routeKind === 'turn-relay') {
        if (this.turnRelaySinceMs === null) {
          this.turnRelaySinceMs = now;
        } else if (now - this.turnRelaySinceMs >= WAN_TURN_BOOST_WAIT_MS) {
          cloudPipeSuggested = true;
          if (autoPromote) void this.boostToCloudPipe();
        }
      } else {
        this.turnRelaySinceMs = null;
      }

      // What the receiver reports is the truth; send buffers can look faster than the link.
      const linkMbps = Math.min(
        speedSnap.mbps,
        this.state.telemetry.receiverSpeedMbps ?? Number.POSITIVE_INFINITY,
      );
      if (this.state.transferState === 'transferring' && linkMbps < WAN_AUTO_BOOST_MIN_MBPS && totalBuffered >= 512 * 1024) {
        if (this.slowWanSinceMs === null) {
          this.slowWanSinceMs = now;
        } else if (now - this.slowWanSinceMs >= WAN_AUTO_BOOST_WAIT_MS) {
          cloudPipeSuggested = true;
          if (autoPromote) void this.boostToCloudPipe();
        }
      } else if (linkMbps >= WAN_AUTO_BOOST_MIN_MBPS && routeKind !== 'turn-relay') {
        this.slowWanSinceMs = null;
        cloudPipeSuggested = false;
      }
    }

    const readRate = this.senderReadTracker.getSnapshot(now).bytesPerSec;
    const compressionRatio =
      this.compressedRawBytes > 0 ? this.compressedWireBytes / this.compressedRawBytes : null;
    const compressionSavingsBytes = Math.max(
      0,
      this.compressedRawBytes - this.compressedWireBytes,
    );
    const diag = computeBottleneckStatus({
      routeKind,
      transportEngine: 'webrtc',
      isQuickTunnel,
      speedMbps: speedSnap.mbps,
      packetLossPct,
      rttMs,
      cloudPipeAvailable: this.cloudPipeAvailable,
    });

    this.patch({
      cloudPipeSuggested,
      security: {
        hmacVerified: this.state.security.hmacVerified,
        dtlsState,
        tlsVersion,
        dtlsCipher,
        routeKind,
        localCandidateType: localType,
        remoteCandidateType: remoteType,
      },
      telemetry: {
        ...this.state.telemetry,
        speedBytesPerSec: speedSnap.bytesPerSec,
        speedMbps: speedSnap.mbps,
        peakSpeedBytesPerSec: peakSnap.bytesPerSec,
        peakSpeedMbps: peakSnap.mbps,
        avgSpeedBytesPerSec,
        avgSpeedMbps,
        bytesTransferred: totalTransferred,
        drainedBytes,
        totalBytes,
        etaSec: computeEtaSeconds(totalBytes, drainedBytes, speedSnap.bytesPerSec),
        activeLanes: this.countOpenDataLanes(),
        targetLanes,
        chunkSizeBytes,
        channelMode: channelModeLabel(ordered, 'webrtc'),
        transportEngine: 'webrtc',
        orderedChannels: ordered,
        rttMs,
        packetsLost: sawPacketStats ? totalPacketsLost : null,
        packetLossPct,
        retransmits: sawPacketStats ? totalRetransmits : null,
        senderReadRateBytesPerSec: this.state.role === 'sender' ? readRate : null,
        compressionRatio,
        compressionSavingsBytes,
        bottleneckStatus: diag.status,
        bottleneckLevel: diag.level,
        recycledLanesCount: this.recycledLanesCount,
        mainThreadLagMs,
        iceConnectionState: lane0.pc.iceConnectionState,
        connectionState: lane0.pc.connectionState,
        candidatePairSummary:
          localType || remoteType ? `${localType ?? '?'} ↔ ${remoteType ?? '?'}` : null,
        ...this.getWorkerStates(),
        lastErrorReason: this.lastErrorReason,
        lanes: this.buildLanesTelemetry(targetLanes),
      },
      transfers: nextTransfers,
    });
  }

  private scaleLanes(
    activeBatch: ActiveBatchContext,
    bytesPerSec: number,
    now: number,
    epoch: number,
  ): void {
    if (!this.laneScaler || this.state.transferState !== 'transferring') return;
    const lanes = this.getOpenDataLanes();
    const waiting = lanes.filter((lane) => (lane.dataChannel?.bufferedAmount ?? 0) > 0).length;
    const target = this.laneScaler.next({
      nowMs: now,
      openLanes: lanes.length,
      targetLanes: activeBatch.turboLanes,
      bytesPerSec,
      remainingBytes: activeBatch.totalBytes - activeBatch.drainedBytes,
      linkLimited: this.receiverHoldAtMs === 0 && waiting * 2 > lanes.length,
    });
    if (target === null || !this.signaling?.isOpen) return;
    console.info('[Starlink][Lane] Adding lanes:', { from: activeBatch.turboLanes, to: target });
    activeBatch.turboLanes = target;
    void this.openAuxiliaryTurboLanes(target, epoch);
  }

  /** Lanes with nothing left to send while the last chunks are still on their way. */
  private countIdleLanesAtEnd(): number {
    if (!this.workerAllFilesSent || this.pendingDispatchCount() > 0) return 0;
    return this.getOpenDataLanes().filter((lane) => lane.dataChannel?.bufferedAmount === 0).length;
  }

  /**
   * The last chunks can sit in a lane that is slow or waiting out a loss while the others have
   * nothing left to do. Ask what is missing, so an idle lane can deliver it instead.
   */
  private fetchStragglers(activeBatch: ActiveBatchContext): void {
    if (this.batch !== activeBatch || this.isLanTcpActive() || this.state.paused) return;
    const { transferState, phase } = this.state;
    if (phase !== 'connected') return;
    if (transferState !== 'transferring' && transferState !== 'verifying') return;
    if (this.receiverHoldAtMs > 0 || this.countIdleLanesAtEnd() === 0) return;
    this.sendDebouncedSyncRequests(activeBatch, STRAGGLER_SYNC_MS, MAX_STRAGGLER_FILES);
    if (this.stragglerTimer !== null) return;
    this.stragglerTimer = window.setTimeout(() => {
      this.stragglerTimer = null;
      this.fetchStragglers(activeBatch);
    }, STRAGGLER_SYNC_MS);
  }

  /** Every lane adds speed, so one that failed to open or dropped is offered again. */
  private restoreLostLanes(activeBatch: ActiveBatchContext, now: number, epoch: number): void {
    for (const lane of [...this.lanes.values()]) {
      if (
        lane.laneId > 0 &&
        !lane.receivedRemoteSdp &&
        now - lane.createdAtMs > AUX_LANE_ANSWER_TIMEOUT_MS
      ) {
        this.handleAuxiliaryLaneLost(lane.laneId, 'No answer from peer');
      }
    }
    if (!this.signaling?.isOpen || now - this.lastAuxRetryMs < AUX_LANE_RETRY_INTERVAL_MS) return;
    let reopened = 0;
    if (activeBatch.totalBytes - activeBatch.drainedBytes < AUX_LANE_RETRY_MIN_BYTES) return;
    for (let laneId = 1; laneId < activeBatch.turboLanes; laneId += 1) {
      if (this.lanes.has(laneId) || !this.laneErrors.has(laneId)) continue;
      const attempts = this.auxRetriesByLane.get(laneId) ?? 0;
      if (attempts >= MAX_AUX_LANE_RETRIES) continue;
      this.auxRetriesByLane.set(laneId, attempts + 1);
      this.lastAuxRetryMs = now;
      void this.reopenSingleAuxiliaryLane(laneId, epoch);
      reopened += 1;
      if (reopened >= WAN_AUX_LANE_PARALLEL) break;
    }
  }

  private async reopenSingleAuxiliaryLane(laneId: number, epoch: number): Promise<void> {
    if (
      epoch !== this.sessionEpoch ||
      this.state.role !== 'sender' ||
      !this.batch ||
      this.state.transferState !== 'transferring' ||
      this.state.phase !== 'connected'
    ) {
      return;
    }
    if (!this.signaling?.isOpen || !this.state.roomId || this.lanes.has(laneId)) return;
    const lane = this.createLanePeer(laneId, epoch, true);
    lane.connectTimer = window.setTimeout(() => {
      if (epoch !== this.sessionEpoch) return;
      if (lane.dataChannel?.readyState !== 'open') {
        this.handleAuxiliaryLaneLost(laneId, this.diagnoseAuxLaneFailure(lane));
      }
    }, AUX_LANE_CONNECT_TIMEOUT_MS);
    try {
      await this.createAndSendOffer(laneId, epoch, false);
    } catch {
      this.handleAuxiliaryLaneLost(laneId, 'Recycle offer failed');
    }
  }

  // ---------- Teardown Helpers ----------

  private closeLane(laneId: number): void {
    const lane = this.lanes.get(laneId);
    if (!lane) return;
    this.lanes.delete(laneId);

    if (lane.connectTimer !== null) {
      window.clearTimeout(lane.connectTimer);
      lane.connectTimer = null;
    }
    if (lane.disconnectTimer !== null) {
      window.clearTimeout(lane.disconnectTimer);
      lane.disconnectTimer = null;
    }
    if (lane.answerWaiters && lane.answerWaiters.length > 0) {
      const waiters = lane.answerWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
    this.cancelLaneDrain(lane);
    const { pc } = lane;
    const channels = [lane.controlChannel, lane.dataChannel];
    for (const channel of channels) {
      if (!channel) continue;
      channel.onopen = null;
      channel.onmessage = null;
      channel.onerror = null;
      channel.onclose = null;
    }
    pc.onicecandidate = null;
    pc.onconnectionstatechange = null;
    pc.oniceconnectionstatechange = null;
    pc.ondatachannel = null;
    // Closing waits for the network thread, which can take hundreds of milliseconds under
    // load. The lane is already detached, so let the page show its new state first.
    setTimeout(() => {
      for (const closable of [...channels, pc]) {
        try {
          closable?.close();
        } catch {
          // Already closed.
        }
      }
    }, 0);
  }

  private closeAuxiliaryLanes(): void {
    for (const laneId of [...this.lanes.keys()]) {
      if (laneId > 0) {
        this.closeLane(laneId);
      }
    }
  }

  private resetAllLanes(): void {
    this.stopStatsPolling();
    this.stopStallWatchdog();
    this.stopBenchmarkQueryTimer();
    this.clearLanTcpFallbackTimer();
    if (this.lanReadyResolver) {
      const resolve = this.lanReadyResolver;
      this.lanReadyResolver = null;
      resolve(0);
    }
    this.lanWorkerReady = false;
    this.postSender({ type: 'lan-close' });
    this.postReceiver({ type: 'lan-close' });
    this.lanTcpAttempted = false;
    this.lanStreamToken = null;
    this.relay = null;
    this.pipeEngine = null;
    this.pipeReopened = false;
    this.relayRetryAfterMs = 0;
    this.slowLaneRecycler.reset();
    this.sctpDeadlockBreaker.reset();
    this.recycledLanesCount = 0;
    this.slowWanSinceMs = null;
    this.turnRelaySinceMs = null;
    this.cloudPipeSwitching = false;
    this.lanTcpLaneStates.clear();
    this.webrtcStarted = false;
    this.laneErrors.clear();
    this.rejectAllControlWaiters(new Error('Peer connection reset.'));
    for (const laneId of [...this.lanes.keys()]) {
      this.closeLane(laneId);
    }
  }

  private teardown(options: { revokeDownloads: boolean; resetState: boolean }): void {
    this.sessionEpoch += 1;
    this.clearReconnectTimers();
    this.clearLanTimeout();
    this.clearLanTcpFallbackTimer();
    this.clearSignalingReconnectTimer();
    this.signalingReconnectAttempt = 0;
    this.senderReconnectToken = null;
    this.pendingReceiverFrames.length = 0;
    this.receiverBatchScheduled = false;
    this.resetEcdhState();
    this.reconnectAttempt = 0;
    this.lastPeerMessageMs = 0;
    this.activeBatchAbort?.abort();
    this.activeBatchAbort = null;
    this.benchmark?.abortController.abort();
    this.benchmark = null;
    this.stopStallWatchdog();
    if (this.batch) {
      this.batch.hashBatchQueue.clear();
      this.batch.receivedBatchQueue.clear();
      this.batch.ledger.clear();
      if (this.state.role === 'receiver') {
        this.postReceiver({ type: 'abort-all' });
      }
    }
    this.batch = null;
    this.resetDispatchPipeline();
    this.abortAllSwStreams('Session closed.');
    this.postSender({ type: 'cancel' });
    this.earlySignals.length = 0;
    this.auth = emptyAuthState();
    this.resetAllLanes();

    if (this.signaling) {
      this.signaling.close();
      this.signaling = null;
    }

    if (options.revokeDownloads) {
      this.revokeDownloadUrlsAndDeleteOpfs();
    }

    if (options.resetState) {
      this.unbindVisibilityListener();
      this.hardTerminateWorkers();
      this.adaptiveChunk.reset(this.state.chunkSizePreference === 'auto');
      this.state = {
        role: null,
        mode: this.state.mode,
        authMode: 'secret',
        phase: 'idle',
        lastBatchOutcome: null,
        ...deriveTransferFlags('idle'),
        roomId: null,
        sessionSecret: null,
        shareUrl: null,
        expiresAt: null,
        pendingApproval: null,
        localSasCode: null,
        senderAway: false,
        turboLanes: this.state.turboLanes,
        chunkSizePreference: this.state.chunkSizePreference,
        preferredChunkSize: this.state.chunkSizePreference === 'auto'
          ? resolveAutoChunkSizeForMode(this.state.mode)
          : this.state.preferredChunkSize,
        adaptiveChunkNotice: null,
        orderedChannels: this.state.orderedChannels,
        lanTcpEnabled: this.state.lanTcpEnabled,
        compressionEnabled: this.state.compressionEnabled,
        autoSpeedBoost: this.state.autoSpeedBoost,
        cloudPipeAvailable: this.cloudPipeAvailable,
        cloudPipeSuggested: false,
        preferredWanEngine: this.state.preferredWanEngine,
        transportEngine: 'webrtc',
        verifyIntegrity: this.state.verifyIntegrity,
        storageBackend: detectStorageBackend(),
        tempStorageBytes: 0,
        storageStatusNote: this.state.storageStatusNote,
        security: emptySecurity(),
        telemetry: emptyTelemetry(this.state.turboLanes, this.state.orderedChannels, 'webrtc'),
        benchmark: emptyBenchmark(),
        pendingOffer: null,
        transfers: [],
        receivedClearedAll: false,
        batchActive: false,
        paused: false,
        pausedBy: null,
        reconnectAttempt: 0,
        reconnectMaxAttempts: MAX_AUTO_RESUME_ATTEMPTS,
        reconnectCountdownSec: null,
        lastCompletedSummary: null,
        error: null,
        errorKind: null,
        notice: null,
      };
      this.updateWakeLock();
      this.onUpdate(this.state);
    } else {
      this.updateWakeLock();
    }
  }

  private revokeDownloadUrlsAndDeleteOpfs(): void {
    for (const timer of this.opfsDeleteTimers.values()) {
      window.clearTimeout(timer);
    }
    this.opfsDeleteTimers.clear();
    let hadOpfs = false;
    for (const item of this.state.transfers) {
      if (item.downloadUrl) {
        URL.revokeObjectURL(item.downloadUrl);
      }
      if (item.previewUrl && item.previewUrl !== item.downloadUrl) {
        URL.revokeObjectURL(item.previewUrl);
      }
      if (item.opfsTempName) {
        hadOpfs = true;
        this.postReceiver({ type: 'delete-opfs', tempName: item.opfsTempName });
      }
    }
    this.postReceiver({ type: 'delete-session-opfs', sessionId: this.opfsSessionId });
    if (hadOpfs) {
      this.state = {
        ...this.state,
        tempStorageBytes: 0,
        storageStatusNote: 'Browser temp storage cleared',
      };
    }
  }

  private updateTransferItem(id: string, changes: Partial<TransferItem>): void {
    this.patch({
      transfers: this.state.transfers.map((item) =>
        item.id === id ? { ...item, ...changes } : item,
      ),
    });
  }

  private startSwKeepaliveTimer(): void {
    if (this.swKeepaliveTimer !== null || typeof window === 'undefined') return;
    this.swKeepaliveTimer = window.setInterval(() => {
      if (this.swStreams.size === 0 && this.swStreamPromises.size === 0) {
        this.stopSwKeepaliveTimer();
        return;
      }
      void sendSwKeepalive();
    }, SW_KEEPALIVE_INTERVAL_MS);
  }

  private stopSwKeepaliveTimer(): void {
    if (this.swKeepaliveTimer !== null && typeof window !== 'undefined') {
      window.clearInterval(this.swKeepaliveTimer);
    }
    this.swKeepaliveTimer = null;
  }

  private sendStreamCredit(
    activeBatch: ActiveBatchContext,
    fileIndex: number,
    maxByteOffset: number,
  ): void {
    if (!this.batch || this.batch.batchId !== activeBatch.batchId) return;
    try {
      this.sendControl({
        type: 'stream-credit',
        batchId: activeBatch.batchId,
        fileIndex,
        maxByteOffset: Math.max(0, Math.floor(maxByteOffset)),
      });
    } catch {
      // Ignore if channel closed/reconnecting.
    }
  }

  private requestSwGapSync(activeBatch: ActiveBatchContext, fileIndex: number): void {
    if (!this.batch || this.batch.batchId !== activeBatch.batchId) return;
    const now = performance.now();
    if (now - this.lastSwGapSyncAt < 500) return;
    this.lastSwGapSyncAt = now;
    void this.queryReceiverStatus(fileIndex).then((status) => {
      if (!this.batch || this.batch.batchId !== activeBatch.batchId) return;
      try {
        this.sendControl({
          type: 'sync-status',
          batchId: activeBatch.batchId,
          fileIndex,
          nextChunkIndex: status.nextChunkIndex,
          missingRanges: status.missingRanges,
          completed: status.completed,
          ...(status.isLanSlab !== undefined ? { isLanSlab: status.isLanSlab } : {}),
          ...(status.slabSize !== undefined ? { slabSize: status.slabSize } : {}),
        });
      } catch {
        // Ignore if reconnecting.
      }
    });
  }

  private ensureSwDownloadStream(activeBatch: ActiveBatchContext, fileIndex: number): void {
    const fileKey = `${activeBatch.batchId}:${fileIndex}`;
    if (
      this.swStreams.has(fileIndex) ||
      this.swStreamPromises.has(fileIndex) ||
      this.openedSwFiles.has(fileKey) ||
      this.failedSwFiles.has(fileKey)
    ) {
      return;
    }
    const meta = activeBatch.files[fileIndex];
    if (!meta) return;

    this.openedSwFiles.add(fileKey);
    this.startSwKeepaliveTimer();

    const promise = openSwDownloadStream({
      streamKey: fileKey,
      filename: meta.name,
      size: meta.size,
      mimeType: meta.type,
      onAdvance: (nextContiguousOffset) => {
        this.sendStreamCredit(
          activeBatch,
          fileIndex,
          nextContiguousOffset + SW_STREAM_WINDOW_BYTES,
        );
      },
      onMissingGap: () => {
        this.requestSwGapSync(activeBatch, fileIndex);
      },
    }).then(
      (stream) => {
        this.swStreamPromises.delete(fileIndex);
        if (!this.batch || this.batch.batchId !== activeBatch.batchId) {
          stream.writer.abort('Transfer ended before stream opened.');
          stream.close();
          if (this.swStreams.size === 0 && this.swStreamPromises.size === 0) {
            this.stopSwKeepaliveTimer();
          }
          return null;
        }
        this.swStreams.set(fileIndex, stream);
        this.sendStreamCredit(activeBatch, fileIndex, SW_STREAM_WINDOW_BYTES);
        const queued = this.pendingSwChunks.get(fileIndex);
        if (queued) {
          this.pendingSwChunks.delete(fileIndex);
          for (const chunk of queued) {
            stream.writer.push(chunk.offsetBytes, chunk.bytes);
          }
        }
        return stream;
      },
      (err) => {
        this.swStreamPromises.delete(fileIndex);
        this.pendingSwChunks.delete(fileIndex);
        this.failedSwFiles.add(fileKey);
        const message =
          err instanceof Error ? err.message : 'Unable to start direct download stream.';
        console.error('[Starlink][SW] Failed to open streaming download:', err);
        this.abortAllSwStreams(message);
        if (this.batch?.batchId === activeBatch.batchId) {
          this.stopReceivingAfterSaveFailure(
            activeBatch,
            describeSaveFailure(message),
            describeSaveFailureForSender(message),
          );
        }
        return null;
      },
    );
    this.swStreamPromises.set(fileIndex, promise);
  }

  private finishSwDownloadStream(fileIndex: number): void {
    const existing = this.swStreams.get(fileIndex);
    if (existing) {
      this.swStreams.delete(fileIndex);
      existing.writer.finish();
      if (this.swStreams.size === 0 && this.swStreamPromises.size === 0) {
        this.stopSwKeepaliveTimer();
      }
      if (typeof window !== 'undefined') {
        window.setTimeout(() => existing.close(), 15_000);
      } else {
        existing.close();
      }
      return;
    }
    const pending = this.swStreamPromises.get(fileIndex);
    if (pending) {
      void pending.then((stream) => {
        if (!stream) return;
        this.swStreams.delete(fileIndex);
        stream.writer.finish();
        if (this.swStreams.size === 0 && this.swStreamPromises.size === 0) {
          this.stopSwKeepaliveTimer();
        }
        if (typeof window !== 'undefined') {
          window.setTimeout(() => stream.close(), 15_000);
        } else {
          stream.close();
        }
      });
    }
  }

  private abortAllSwStreams(reason: string): void {
    this.swStreamFallbackActive = false;
    this.stopSwKeepaliveTimer();
    this.pendingSwChunks.clear();
    this.swStreamPromises.clear();
    for (const stream of this.swStreams.values()) {
      try {
        stream.writer.abort(reason);
        stream.close();
      } catch {
        // Ignore cleanup errors.
      }
    }
    this.swStreams.clear();
  }

  private patch(
    changes: Partial<SessionSnapshot> & { phase?: SessionPhase; transferState?: TransferState },
  ): void {
    const merged: SessionSnapshot = { ...this.state, ...changes };
    if (changes.transferState === undefined && changes.phase !== undefined) {
      merged.transferState = resolveTransferStateForPhase(
        this.state.transferState,
        changes.phase,
        this.batch !== null,
        merged.pendingOffer !== null,
      );
    }
    if (merged.telemetry.targetLanes < merged.telemetry.activeLanes) {
      merged.telemetry = {
        ...merged.telemetry,
        targetLanes: merged.telemetry.activeLanes,
      };
    }
    if (changes.error !== undefined && changes.error) {
      this.lastErrorReason = changes.error;
    }
    const sanitized = sanitizeSnapshotWithFsm(merged, this.batch !== null);
    const workerStates = this.getWorkerStatesFor(sanitized.transferState);
    if (
      sanitized.telemetry.senderWorkerState !== workerStates.senderWorkerState ||
      sanitized.telemetry.receiverWorkerState !== workerStates.receiverWorkerState ||
      sanitized.telemetry.lastErrorReason !== this.lastErrorReason
    ) {
      this.state = {
        ...sanitized,
        telemetry: {
          ...sanitized.telemetry,
          senderWorkerState: workerStates.senderWorkerState,
          receiverWorkerState: workerStates.receiverWorkerState,
          lastErrorReason: this.lastErrorReason,
        },
      };
    } else {
      this.state = sanitized;
    }
    this.updateWakeLock();
    this.onUpdate(this.state);
  }

  private getWorkerStatesFor(transferState: TransferState): {
    senderWorkerState: WorkerLifecycleState;
    receiverWorkerState: WorkerLifecycleState;
  } {
    const isPaused = transferState === 'paused';
    const isActive = this.batch !== null || this.benchmark !== null;
    const senderWorkerState: WorkerLifecycleState = this.senderWorker
      ? isPaused && this.state.role === 'sender'
        ? 'paused'
        : isActive && this.state.role === 'sender'
          ? 'active'
          : 'idle'
      : this.senderWorkerTerminated
        ? 'terminated'
        : 'idle';
    const receiverWorkerState: WorkerLifecycleState = this.receiverWorker
      ? isPaused && this.state.role === 'receiver'
        ? 'paused'
        : isActive && this.state.role === 'receiver'
          ? 'active'
          : 'idle'
      : this.receiverWorkerTerminated
        ? 'terminated'
        : 'idle';
    return { senderWorkerState, receiverWorkerState };
  }
}
