import { encodeChunkFrame, encodeCompressedChunkFrame } from '../lib/chunk-frame.js';
import { AdaptiveSlabCompressor } from '../lib/compression.js';
import {
  LAN_FRAME_CONTROL,
  LAN_FRAME_SLAB,
  LAN_FRAME_SLAB_COMPRESSED,
  LAN_SLAB_MAX_BYTES,
  LanFrameCipher,
  PIPE_HOLD_OFF,
  PIPE_HOLD_ON,
  encodeCompressedLanSlabFrame,
  encodeLanSlabFrame,
  parsePipeDelivery,
} from '../lib/lan-crypto.js';
import {
  PIPE_OPEN,
  PipeSelector,
  WEBTRANSPORT_LANES,
  WEBTRANSPORT_LANE_BASE,
  WebTransportLaneSocket,
  buildLaneUrl,
  openWebTransportSession,
  type PipeEndpoint,
  type PipeKind,
  type PipeLoad,
  type PipeSocket,
} from '../lib/transport/pipe-socket.js';
import {
  BlockMerkleAccumulator,
  EMPTY_SHA256_HEX,
  MERKLE_BLOCK_BYTES,
  isHardwareHashSupported,
  type HashScheme,
} from '../lib/merkle-hash.js';
import {
  SUBTLE_SHA256_MAX_BYTES,
  Sha256Hasher,
  computeFastSha256Hex,
} from '../lib/sha256.js';
import {
  PREFETCH_WINDOW_BYTES,
  SUPER_BLOCK_BYTES,
  packSuperBlockFrames,
} from '../lib/transfer-pipeline.js';
import {
  BENCHMARK_FILE_INDEX,
  computeTotalChunks,
} from '../lib/transfer-protocol.js';

interface WorkerScope {
  onmessage: ((event: MessageEvent<SenderWorkerCommand>) => void) | null;
  postMessage(message: SenderWorkerEvent, transfer?: Transferable[]): void;
}

const ctx = self as unknown as WorkerScope;

const DRAIN_POLL_MS = 4;
/** QUIC keeps its own in-flight window, so this queue only has to hide encryption latency. */
const QUIC_HIGH_WATER_BYTES = 1024 * 1024;
const READ_AHEAD_BLOCKS = 2;
const COMPRESSION_PROBE_BYTES = 256 * 1024;
const LAN_TELEMETRY_INTERVAL_MS = 250;
const BENCHMARK_SLAB_COUNT = 2;
const PURE_JS_SHA256_MAX_BYTES = 32 * 1024 * 1024;
const MAX_LAN_REQUEUE_SLABS = 4096;
const DEFAULT_SEQUENTIAL_STREAM_WINDOW_BYTES = 12 * 1024 * 1024;

let configuredReadSlabBytes = SUPER_BLOCK_BYTES;
let configuredPrefetchWindowBytes = PREFETCH_WINDOW_BYTES;
let configuredMaxBatchBytes = 2 * 1024 * 1024;
let configuredMaxActiveMerkleBlocks = 4;

function getMaxPrefetchBlocks(): number {
  return Math.max(1, Math.floor(configuredPrefetchWindowBytes / Math.max(1, configuredReadSlabBytes)));
}

export interface SenderBatchChunk {
  fileIndex: number;
  chunkIndex: number;
  payloadLength: number;
  frame: ArrayBuffer;
}

export interface LanWorkerLaneSnapshot {
  laneId: number;
  state: 'connecting' | 'open' | 'closed';
  bufferedAmount: number;
  enqueuedBytes: number;
  error?: string;
}

export type SenderWorkerCommand =
  | {
      type: 'configure';
      readSlabBytes: number;
      prefetchWindowBytes: number;
      maxBatchBytes: number;
      maxActiveMerkleBlocks?: number;
    }
  | {
      type: 'enqueue-file';
      fileIndex: number;
      file: File;
      chunkSize: number;
      verifyIntegrity: boolean;
      compressionEnabled?: boolean;
      startChunkIndex?: number;
      sequentialStream?: boolean;
      initialStreamWindowBytes?: number;
    }
  | {
      type: 'stream-credit';
      fileIndex: number;
      maxByteOffset: number;
    }
  | {
      type: 'pull';
      count: number;
      maxBytes?: number;
    }
  | {
      type: 'requeue-chunks';
      chunks: Array<{ fileIndex: number; chunkIndex: number }>;
    }
  | {
      type: 'lan-connect';
      roomId: string;
      sessionSecret: string;
      laneCount: number;
      highWaterBytes: number;
      lowWaterBytes: number;
      maxInFlightEncryptsPerLane: number;
      slabBytes?: number;
      endpoint: PipeEndpoint;
    }
  | {
      type: 'lan-send-control';
      json: string;
    }
  | {
      type: 'lan-enqueue-files';
      batchTag?: number;
      paused?: boolean;
      files: Array<{
        fileIndex: number;
        file: File;
        verifyIntegrity: boolean;
        compressionEnabled?: boolean;
        startOffset?: number;
        /** Earlier holes to fill, as `[start, end)` byte ranges. */
        gaps?: Array<[number, number]>;
        /** Bytes the receiver already has (resumed transfers). */
        deliveredBytes?: number;
        sequentialStream?: boolean;
        initialStreamWindowBytes?: number;
      }>;
    }
  | { type: 'lan-pause' }
  | { type: 'lan-resume' }
  | { type: 'lan-cancel' }
  | {
      type: 'lan-requeue-ranges';
      fileIndex: number;
      ranges: Array<[number, number]>;
      slabBytes?: number;
    }
  | { type: 'lan-drain-tick' }
  | { type: 'lan-benchmark-start'; totalBytes: number }
  | { type: 'lan-benchmark-stop' }
  | { type: 'lan-close' }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'cancel' }
  | { type: 'dispose' };

export type SenderWorkerEvent =
  | {
      type: 'file-initialized';
      fileIndex: number;
      totalChunks: number;
    }
  | {
      type: 'chunk-batch';
      chunks: SenderBatchChunk[];
      readBytes?: number;
      compressedRawBytes?: number;
      compressedWireBytes?: number;
    }
  | {
      type: 'file-sent';
      fileIndex: number;
      totalBytes: number;
    }
  | {
      type: 'file-hash';
      fileIndex: number;
      sha256: string;
      totalBytes: number;
      hashScheme: HashScheme;
    }
  | {
      type: 'lan-ready';
      openLanes: number;
      lanes: LanWorkerLaneSnapshot[];
    }
  | {
      type: 'lan-lane-state';
      laneId: number;
      state: 'connecting' | 'open' | 'closed';
      error?: string;
    }
  | {
      type: 'lan-control';
      json: string;
    }
  | {
      type: 'lan-telemetry';
      totalEnqueuedBytes: number;
      totalBufferedBytes: number;
      totalReadBytes: number;
      compressedRawBytes: number;
      compressedWireBytes: number;
      fileBytes: Array<{ fileIndex: number; bytes: number }>;
      lanes: LanWorkerLaneSnapshot[];
      pipe: PipeKind;
    }
  | {
      type: 'lan-benchmark-progress';
      enqueuedBytes: number;
      totalBufferedBytes: number;
      lanes: LanWorkerLaneSnapshot[];
    }
  | {
      type: 'error';
      fileIndex: number | null;
      message: string;
    };

interface SenderFileEntry {
  fileIndex: number;
  file: File;
  chunkSize: number;
  verifyIntegrity: boolean;
  totalChunks: number;
  nextChunkIndex: number;
  sentEmitted: boolean;
  hashQueued: boolean;
  hashEmitted: boolean;
  merkle: BlockMerkleAccumulator | null;
  merkleEligible: boolean;
  merkleHashedUpToByte: number;
  maxByteOffset: number;
  compressor: AdaptiveSlabCompressor;
}

interface CachedSuperBlock {
  fileIndex: number;
  file: File;
  startByte: number;
  endByte: number;
  bytes: Uint8Array;
}

interface PrefetchResult {
  block: CachedSuperBlock | null;
  error: unknown;
}

interface PendingPrefetch {
  fileIndex: number;
  file: File;
  startByte: number;
  endByte: number;
  promise: Promise<PrefetchResult>;
}

interface PullRequest {
  remainingCount: number;
  remainingBytes: number;
  sentAny: boolean;
}

interface RequeueChunkRef {
  fileIndex: number;
  chunkIndex: number;
}

interface DeferredHashJob {
  entry: SenderFileEntry;
  hasher: Sha256Hasher;
  offset: number;
}

// ---------- WebRTC Worker Pipeline State ----------
const fileEntries = new Map<number, SenderFileEntry>();
let streamQueue: SenderFileEntry[] = [];
let pullQueue: PullRequest[] = [];
let requeueQueue: RequeueChunkRef[] = [];
const requeueKeySet = new Set<string>();
let deferredHashQueue: SenderFileEntry[] = [];
let pausedDeferredJob: DeferredHashJob | null = null;

let cachedBlock: CachedSuperBlock | null = null;
let pendingPrefetch: PendingPrefetch | null = null;

let pumping = false;
let deferredHashing = false;
let webrtcPaused = false;
let pumpEpoch = 0;

// ---------- Direct Worker LAN TCP Turbo State (512 KB slabs, zero main-thread hop) ----------
interface WorkerLanLane {
  laneId: number;
  kind: PipeKind;
  ws: PipeSocket;
  state: 'connecting' | 'open' | 'closed';
  error?: string;
  enqueuedBytes: number;
  inFlightEncrypts: number;
  inFlightBytes: number;
  controlChain: Promise<void>;
}

interface LanFileJob {
  fileIndex: number;
  file: File;
  verifyIntegrity: boolean;
  nextOffset: number;
  enqueuedBytes: number;
  sentEmitted: boolean;
  hashEmitted: boolean;
  merkle: BlockMerkleAccumulator | null;
  merkleHashedUpToByte: number;
  merkleEligible: boolean;
  /** Runs alongside a resumed transfer so verification does not wait for it at the end. */
  wholeFileHash: Promise<string | null> | null;
  maxByteOffset: number;
  compressor: AdaptiveSlabCompressor;
}

interface LanBenchmarkState {
  active: boolean;
  totalBytes: number;
  enqueuedBytes: number;
  slabs: ArrayBuffer[];
  tailSlab: ArrayBuffer | null;
  tailPayloadLength: number;
  rrCursor: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

interface LanRequeueSlabRef {
  fileIndex: number;
  startOffset: number;
  endOffset: number;
}

let lanEpoch = 0;
let lanBatchEpoch = 0;
let lanActiveBatchTag = 0;
let lanCipher: LanFrameCipher | null = null;
let lanLanes = new Map<number, WorkerLanLane>();
let lanHighWaterBytes = 8 * 1024 * 1024;
let lanLowWaterBytes = 2 * 1024 * 1024;
let lanMaxInFlightEncrypts = 16;
let lanSlabBytes = LAN_SLAB_MAX_BYTES;
let lanJobs: LanFileJob[] = [];
let lanPaused = false;
let lanPumping = false;
let lanRepumpPending = false;
let lanWaitingForDrain = false;
let lanRequeueSlabs: LanRequeueSlabRef[] = [];
const lanRequeueKeys = new Set<string>();
let lanRrCursor = 0;
let lanLastTelemetryMs = 0;
let lanBenchmark: LanBenchmarkState | null = null;
let lanDrainTimer: ReturnType<typeof setInterval> | null = null;
let lanPeerHold = false;
let lanDelivered: Record<PipeKind, number> = { websocket: 0, webtransport: 0 };
let lanSelector = new PipeSelector();
let lanActivePipe: PipeKind = 'websocket';
let lanQuicSession: WebTransport | null = null;

interface LanReadBlock {
  fileIndex: number;
  startByte: number;
  endByte: number;
  bytes: Promise<Uint8Array<ArrayBuffer>>;
}
/** Head is the block being sent; the rest are already being read from disk. */
let lanReadQueue: LanReadBlock[] = [];

function enqueueLanRequeueSlab(fileIndex: number, startOffset: number, endOffset: number): boolean {
  if (endOffset <= startOffset || lanRequeueSlabs.length >= MAX_LAN_REQUEUE_SLABS) {
    return false;
  }
  const key = `${fileIndex}:${startOffset}:${endOffset}`;
  if (lanRequeueKeys.has(key)) return false;
  lanRequeueKeys.add(key);
  lanRequeueSlabs.push({ fileIndex, startOffset, endOffset });
  return true;
}

function makeRequeueKey(fileIndex: number, chunkIndex: number): string {
  return `${fileIndex}:${chunkIndex}`;
}

function getChunksPerBlock(chunkSize: number): number {
  return Math.max(1, Math.floor(configuredReadSlabBytes / Math.max(1, chunkSize)));
}

function getBlockSpanBytes(chunkSize: number): number {
  return getChunksPerBlock(chunkSize) * Math.max(1, chunkSize);
}

function blockCoversRange(
  block: { fileIndex: number; file: File; startByte: number; endByte: number } | null,
  entry: SenderFileEntry,
  startByte: number,
  endByte: number,
): boolean {
  return (
    block !== null &&
    block.fileIndex === entry.fileIndex &&
    block.file === entry.file &&
    startByte >= block.startByte &&
    endByte <= block.endByte
  );
}

function resetWebRtcState(): void {
  pumpEpoch += 1;
  for (const entry of fileEntries.values()) {
    entry.merkle?.clear();
    entry.merkle = null;
  }
  fileEntries.clear();
  streamQueue = [];
  pullQueue = [];
  requeueQueue = [];
  requeueKeySet.clear();
  deferredHashQueue = [];
  pausedDeferredJob = null;
  cachedBlock = null;
  pendingPrefetch = null;
  pumping = false;
  deferredHashing = false;
  webrtcPaused = false;
}

function setLanWaitingForDrain(waiting: boolean): void {
  if (lanWaitingForDrain === waiting) return;
  lanWaitingForDrain = waiting;
  // Polled here, not on the page, so a busy or backgrounded tab cannot slow it down.
  if (waiting) {
    lanDrainTimer ??= setInterval(wakeLanPump, DRAIN_POLL_MS);
  } else if (lanDrainTimer !== null) {
    clearInterval(lanDrainTimer);
    lanDrainTimer = null;
  }
}

function wakeLanPump(): void {
  if (lanWaitingForDrain) {
    const anyLow = getOpenLanLanes().some((l) => l.ws.bufferedAmount <= lanLowWaterBytes);
    if (!anyLow) return;
  }
  if (lanBenchmark?.active) {
    pumpLanBenchmark();
  } else if (lanJobs.length > 0 || lanRequeueSlabs.length > 0) {
    void pumpLanDirect();
  }
}

function snapshotLanLanes(): LanWorkerLaneSnapshot[] {
  return [...lanLanes.values()]
    .sort((a, b) => a.laneId - b.laneId)
    .map((lane) => ({
      laneId: lane.laneId,
      state: lane.state,
      bufferedAmount: lane.state === 'open' ? lane.ws.bufferedAmount : 0,
      enqueuedBytes: lane.enqueuedBytes,
      ...(lane.error ? { error: lane.error } : {}),
    }));
}

function emitLanTelemetry(force = false): void {
  const now = performance.now();
  if (!force && now - lanLastTelemetryMs < LAN_TELEMETRY_INTERVAL_MS) return;
  lanLastTelemetryMs = now;

  let totalBufferedBytes = 0;
  let totalEnqueuedBytes = 0;
  let totalReadBytes = 0;
  let compressedRawBytes = 0;
  let compressedWireBytes = 0;
  for (const lane of lanLanes.values()) {
    if (lane.state === 'open') {
      totalBufferedBytes += lane.ws.bufferedAmount + lane.inFlightBytes;
    }
  }
  for (const job of lanJobs) {
    totalEnqueuedBytes += Math.min(job.file.size, job.enqueuedBytes);
    totalReadBytes += job.nextOffset;
    compressedRawBytes += job.compressor.rawBytes;
    compressedWireBytes += job.compressor.wireBytes;
  }

  if (lanBenchmark?.active) {
    ctx.postMessage({
      type: 'lan-benchmark-progress',
      enqueuedBytes: lanBenchmark.enqueuedBytes,
      totalBufferedBytes,
      lanes: snapshotLanLanes(),
    });
    return;
  }

  ctx.postMessage({
    type: 'lan-telemetry',
    totalEnqueuedBytes,
    totalBufferedBytes,
    totalReadBytes,
    compressedRawBytes,
    compressedWireBytes,
    fileBytes: lanJobs.map((j) => ({
      fileIndex: j.fileIndex,
      bytes: Math.min(j.file.size, j.enqueuedBytes),
    })),
    lanes: snapshotLanLanes(),
    pipe: lanActivePipe,
  });
}

/** Nothing is left to pump, but progress must keep following the bytes still leaving. */
function reportUntilDrained(epoch: number, batchGen: number): void {
  if (epoch !== lanEpoch || batchGen !== lanBatchEpoch || lanPaused) return;
  emitLanTelemetry(true);
  for (const lane of lanLanes.values()) {
    if (isLaneOpen(lane) && lane.ws.bufferedAmount + lane.inFlightBytes > 0) {
      setTimeout(() => reportUntilDrained(epoch, batchGen), 100);
      return;
    }
  }
}

function closeLanSockets(): void {
  lanEpoch += 1;
  lanBatchEpoch += 1;
  lanActiveBatchTag = 0;
  setLanWaitingForDrain(false);
  lanBenchmark = null;
  lanReadQueue = [];
  for (const job of lanJobs) {
    job.merkle?.clear();
    job.merkle = null;
  }
  lanJobs = [];
  lanPaused = false;
  lanPeerHold = false;
  lanDelivered = { websocket: 0, webtransport: 0 };
  lanSelector = new PipeSelector();
  lanActivePipe = 'websocket';
  try {
    lanQuicSession?.close();
  } catch {
    // Already closed.
  }
  lanQuicSession = null;
  lanPumping = false;
  lanRepumpPending = false;
  lanRequeueSlabs = [];
  lanRequeueKeys.clear();
  for (const lane of lanLanes.values()) {
    lane.state = 'closed';
    lane.ws.onopen = null;
    lane.ws.onerror = null;
    lane.ws.onclose = null;
    try {
      lane.ws.close(1000, 'WORKER_CLOSED');
    } catch {
      // Ignore already-closed sockets.
    }
  }
  lanLanes.clear();
  lanCipher = null;
}

function isLaneOpen(lane: WorkerLanLane): boolean {
  return lane.state === 'open' && lane.ws.readyState === PIPE_OPEN;
}

/** Open lanes of whichever transport is currently carrying file data, by lane id. */
function getOpenLanLanes(): WorkerLanLane[] {
  const loads: Record<PipeKind, PipeLoad> = {
    websocket: { open: false, deliveredBytes: lanDelivered.websocket },
    webtransport: { open: false, deliveredBytes: lanDelivered.webtransport },
  };
  for (const lane of lanLanes.values()) {
    if (isLaneOpen(lane)) loads[lane.kind].open = true;
  }
  lanActivePipe = lanSelector.select(performance.now(), loads.webtransport, loads.websocket);
  const out: WorkerLanLane[] = [];
  for (const lane of lanLanes.values()) {
    if (lane.kind === lanActivePipe && isLaneOpen(lane)) out.push(lane);
  }
  return out.sort((a, b) => a.laneId - b.laneId);
}

function pickBestLanLane(openLanes: WorkerLanLane[], startCursor: number): { lane: WorkerLanLane; nextCursor: number } | null {
  if (openLanes.length === 0) return null;
  let bestLane: WorkerLanLane | null = null;
  let bestLoad = Infinity;
  let bestIdx = -1;

  for (let i = 0; i < openLanes.length; i++) {
    const idx = (startCursor + i) % openLanes.length;
    const candidate = openLanes[idx]!;
    if (candidate.inFlightEncrypts >= lanMaxInFlightEncrypts) continue;
    const highWater = candidate.kind === 'webtransport' ? QUIC_HIGH_WATER_BYTES : lanHighWaterBytes;
    if (candidate.ws.bufferedAmount + candidate.inFlightBytes >= highWater) continue;
    const load = candidate.ws.bufferedAmount + candidate.inFlightBytes;
    if (load < bestLoad) {
      bestLoad = load;
      bestLane = candidate;
      bestIdx = idx;
    }
  }

  if (!bestLane) return null;
  return { lane: bestLane, nextCursor: (bestIdx + 1) % openLanes.length };
}

function finalizeLanJobHash(job: LanFileJob, epoch: number, batchGen: number): void {
  if (!job.verifyIntegrity || job.hashEmitted) return;
  job.hashEmitted = true;

  if (job.file.size === 0) {
    if (epoch !== lanEpoch || batchGen !== lanBatchEpoch) return;
    ctx.postMessage({
      type: 'file-hash',
      fileIndex: job.fileIndex,
      sha256: EMPTY_SHA256_HEX,
      totalBytes: 0,
      hashScheme: 'merkle-4m',
    });
    return;
  }

  if (!isHardwareHashSupported()) {
    job.merkle?.clear();
    job.merkle = null;
    if (epoch !== lanEpoch || batchGen !== lanBatchEpoch) return;
    ctx.postMessage({
      type: 'file-hash',
      fileIndex: job.fileIndex,
      sha256: '',
      totalBytes: job.file.size,
      hashScheme: 'transport-only',
    });
    return;
  }

  if (job.merkleEligible && job.merkle) {
    const merkle = job.merkle;
    job.merkle = null;
    void merkle.finalizeRootHex().then(
      (sha256) => {
        if (epoch !== lanEpoch || batchGen !== lanBatchEpoch) return;
        ctx.postMessage({
          type: 'file-hash',
          fileIndex: job.fileIndex,
          sha256,
          totalBytes: job.file.size,
          hashScheme: 'merkle-4m',
        });
      },
      (err: unknown) => {
        if (epoch !== lanEpoch || batchGen !== lanBatchEpoch) return;
        ctx.postMessage({
          type: 'error',
          fileIndex: job.fileIndex,
          message: err instanceof Error ? err.message : 'Sender Merkle hash failed.',
        });
      },
    );
    return;
  }

  // A resumed job started mid-file, so its hash comes from a separate pass over the whole file.
  const file = job.file;
  const fileIndex = job.fileIndex;
  void (async () => {
    try {
      const sha256 = await (job.wholeFileHash ?? hashWholeFile(file, batchGen));
      if (sha256 === null) return;
      if (epoch !== lanEpoch || batchGen !== lanBatchEpoch) return;
      ctx.postMessage({
        type: 'file-hash',
        fileIndex,
        sha256,
        totalBytes: file.size,
        hashScheme: 'merkle-4m',
      });
    } catch (err) {
      if (epoch !== lanEpoch || batchGen !== lanBatchEpoch) return;
      ctx.postMessage({
        type: 'error',
        fileIndex,
        message: err instanceof Error ? err.message : 'Sender block hash failed.',
      });
    }
  })();
}

async function hashWholeFile(file: File, batchGen: number): Promise<string | null> {
  const merkle = new BlockMerkleAccumulator(file.size, 1, MERKLE_BLOCK_BYTES);
  for (let start = 0; start < file.size; start += MERKLE_BLOCK_BYTES) {
    const end = Math.min(start + MERKLE_BLOCK_BYTES, file.size);
    const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
    if (batchGen !== lanBatchEpoch) return null;
    merkle.pushSlice(start, bytes, true);
  }
  return merkle.finalizeRootHex();
}

function pumpLanBenchmark(): void {
  const bench = lanBenchmark;
  const cipher = lanCipher;
  if (!bench || !bench.active || !cipher) return;

  const epoch = lanEpoch;
  while (bench.enqueuedBytes < bench.totalBytes) {
    const openLanes = getOpenLanLanes();
    if (openLanes.length === 0) break;

    const picked = pickBestLanLane(openLanes, bench.rrCursor);
    if (!picked) {
      const anyEncrypting = openLanes.some((l) => l.inFlightEncrypts > 0);
      if (!anyEncrypting) {
        setLanWaitingForDrain(true);
      }
      break;
    }

    setLanWaitingForDrain(false);
    const { lane, nextCursor } = picked;
    bench.rrCursor = nextCursor;

    const remaining = bench.totalBytes - bench.enqueuedBytes;
    const isTail = remaining < lanSlabBytes && bench.tailSlab !== null;
    const frame = isTail ? bench.tailSlab! : bench.slabs[bench.rrCursor % bench.slabs.length]!;
    const payloadLength = isTail ? bench.tailPayloadLength : Math.min(lanSlabBytes, remaining);

    lane.inFlightEncrypts += 1;
    lane.inFlightBytes += payloadLength;
    lane.enqueuedBytes += payloadLength;
    bench.enqueuedBytes += payloadLength;

    void cipher.encrypt(LAN_FRAME_SLAB, lane.laneId, frame).then(
      (packet) => {
        if (epoch === lanEpoch && lane.state === 'open' && lane.ws.readyState === PIPE_OPEN) {
          lane.ws.send(packet);
        }
      },
      () => {},
    ).finally(() => {
      lane.inFlightEncrypts = Math.max(0, lane.inFlightEncrypts - 1);
      lane.inFlightBytes = Math.max(0, lane.inFlightBytes - payloadLength);
      if (epoch === lanEpoch && lanBenchmark?.active) {
        pumpLanBenchmark();
      }
    });
  }

  emitLanTelemetry(bench.enqueuedBytes >= bench.totalBytes);
}

/** Reads files strictly in order, keeping the next blocks in flight while one is sent. */
function lanBlockFor(job: LanFileJob): LanReadBlock {
  const head = lanReadQueue[0];
  if (!head || head.fileIndex !== job.fileIndex || head.startByte > job.nextOffset || head.endByte <= job.nextOffset) {
    lanReadQueue = [];
    startLanRead(job, job.nextOffset);
  }
  let jobIndex = lanJobs.indexOf(job);
  while (lanReadQueue.length <= READ_AHEAD_BLOCKS) {
    const last = lanReadQueue[lanReadQueue.length - 1]!;
    const lastJob = lanJobs[jobIndex]!;
    if (last.fileIndex !== lastJob.fileIndex) {
      jobIndex = lanJobs.findIndex((j) => j.fileIndex === last.fileIndex);
      continue;
    }
    if (last.endByte < lastJob.file.size) {
      startLanRead(lastJob, last.endByte);
      continue;
    }
    const next = lanJobs.slice(jobIndex + 1).find((j) => !j.sentEmitted && j.file.size > j.nextOffset);
    if (!next) break;
    startLanRead(next, next.nextOffset);
  }
  return lanReadQueue[0]!;
}

function startLanRead(job: LanFileJob, startByte: number): void {
  const endByte = Math.min(startByte + configuredReadSlabBytes, job.file.size);
  const bytes = job.file
    .slice(startByte, endByte)
    .arrayBuffer()
    .then((raw) => new Uint8Array(raw));
  // A read abandoned by a cancel must not surface as an unhandled rejection.
  bytes.catch(() => {});
  lanReadQueue.push({ fileIndex: job.fileIndex, startByte, endByte, bytes });
}

async function pumpLanDirect(): Promise<void> {
  if (lanPaused || lanPeerHold || !lanCipher) return;
  if (lanPumping) {
    // Never drop a drain/encrypt-completion wakeup that fires mid-pump.
    lanRepumpPending = true;
    return;
  }
  lanPumping = true;
  lanRepumpPending = false;
  const epoch = lanEpoch;
  const batchGen = lanBatchEpoch;
  const batchTag = lanActiveBatchTag;

  try {
    while (epoch === lanEpoch && batchGen === lanBatchEpoch && !lanPaused && !lanPeerHold && lanCipher) {
      const openLanes = getOpenLanLanes();
      if (openLanes.length === 0) {
        setLanWaitingForDrain(false);
        return;
      }

      // Highest priority: resend any missing/dropped tail slabs by re-reading from disk (zero RAM kept).
      if (lanRequeueSlabs.length > 0) {
        const firstPick = pickBestLanLane(openLanes, lanRrCursor);
        if (!firstPick) {
          const anyEncrypting = openLanes.some((l) => l.inFlightEncrypts > 0);
          if (!anyEncrypting) {
            setLanWaitingForDrain(true);
          }
          emitLanTelemetry(false);
          return;
        }
        setLanWaitingForDrain(false);

        const ref = lanRequeueSlabs.shift()!;
        lanRequeueKeys.delete(`${ref.fileIndex}:${ref.startOffset}:${ref.endOffset}`);
        const requeueJob = lanJobs.find((j) => j.fileIndex === ref.fileIndex);
        if (!requeueJob || ref.startOffset >= requeueJob.file.size) {
          continue;
        }
        const safeEnd = Math.min(ref.endOffset, requeueJob.file.size);
        const raw = await requeueJob.file.slice(ref.startOffset, safeEnd).arrayBuffer();
        if (epoch !== lanEpoch || batchGen !== lanBatchEpoch || lanPaused || !lanCipher) return;

        const retryOpen = getOpenLanLanes();
        const picked = pickBestLanLane(retryOpen, lanRrCursor);
        if (!picked) {
          enqueueLanRequeueSlab(ref.fileIndex, ref.startOffset, safeEnd);
          const anyEncrypting = retryOpen.some((l) => l.inFlightEncrypts > 0);
          if (!anyEncrypting) {
            setLanWaitingForDrain(true);
          }
          emitLanTelemetry(false);
          return;
        }

        const { lane, nextCursor } = picked;
        lanRrCursor = nextCursor;
        const payload = new Uint8Array(raw);
        const payloadLength = payload.byteLength;
        const plainFrame = encodeLanSlabFrame(ref.fileIndex, ref.startOffset, payload);
        const cipher = lanCipher;
        lane.inFlightEncrypts += 1;
        lane.inFlightBytes += payloadLength;
        lane.enqueuedBytes += payloadLength;
        requeueJob.enqueuedBytes += payloadLength;

        void cipher.encrypt(LAN_FRAME_SLAB, lane.laneId, plainFrame, batchTag).then(
          (packet) => {
            if (epoch !== lanEpoch || batchGen !== lanBatchEpoch) return;
            if (lane.state === 'open' && lane.ws.readyState === PIPE_OPEN) {
              lane.ws.send(packet);
            } else {
              enqueueLanRequeueSlab(ref.fileIndex, ref.startOffset, safeEnd);
            }
          },
          (err: unknown) => {
            if (epoch === lanEpoch && batchGen === lanBatchEpoch) {
              ctx.postMessage({
                type: 'error',
                fileIndex: ref.fileIndex,
                message: err instanceof Error ? err.message : 'LAN slab encryption failed.',
              });
            }
          },
        ).finally(() => {
          lane.inFlightEncrypts = Math.max(0, lane.inFlightEncrypts - 1);
          lane.inFlightBytes = Math.max(0, lane.inFlightBytes - payloadLength);
          if (epoch === lanEpoch && !lanPaused && (lanJobs.length > 0 || lanRequeueSlabs.length > 0)) {
            void pumpLanDirect();
          }
        });
        emitLanTelemetry(false);
        continue;
      }

      const job = lanJobs.find((j) => !j.sentEmitted);
      if (!job) {
        setLanWaitingForDrain(false);
        reportUntilDrained(epoch, batchGen);
        return;
      }

      if (job.file.size === 0 || job.nextOffset >= job.file.size) {
        job.sentEmitted = true;
        ctx.postMessage({
          type: 'file-sent',
          fileIndex: job.fileIndex,
          totalBytes: job.file.size,
        });
        finalizeLanJobHash(job, epoch, batchGen);
        continue;
      }

      const nextLanLen = Math.min(lanSlabBytes, job.file.size - job.nextOffset);
      if (job.nextOffset + nextLanLen > job.maxByteOffset) {
        emitLanTelemetry(false);
        return;
      }

      const firstPick = pickBestLanLane(openLanes, lanRrCursor);
      if (!firstPick) {
        const anyEncrypting = openLanes.some((l) => l.inFlightEncrypts > 0);
        if (!anyEncrypting) {
          setLanWaitingForDrain(true);
        }
        emitLanTelemetry(false);
        return;
      }
      setLanWaitingForDrain(false);

      // Load a single aligned read slab (4 MB desktop / 1 MB mobile) and hash ONCE in RAM.
      const block = lanBlockFor(job);
      const blockBytes = await block.bytes;
      if (epoch !== lanEpoch || batchGen !== lanBatchEpoch || lanPaused || !lanCipher) return;
      if (!job.compressor.isDecided) {
        await job.compressor.probe(blockBytes.subarray(0, COMPRESSION_PROBE_BYTES));
        if (epoch !== lanEpoch || batchGen !== lanBatchEpoch || lanPaused || !lanCipher) return;
      }
      if (block.endByte > job.merkleHashedUpToByte) {
        if (job.merkleEligible && job.merkle && block.startByte === job.merkleHashedUpToByte) {
          job.merkle.pushSlice(block.startByte, blockBytes, true);
          job.merkleHashedUpToByte = block.endByte;
        } else if (block.startByte > job.merkleHashedUpToByte) {
          job.merkleEligible = false;
          job.merkle?.clear();
          job.merkle = null;
        }
      }

      const cipher = lanCipher;
      let sentAnyInBlock = false;
      while (job.nextOffset < block.endByte && epoch === lanEpoch && batchGen === lanBatchEpoch && !lanPaused && !lanPeerHold) {
        const slabStart = job.nextOffset;
        const slabEnd = Math.min(slabStart + lanSlabBytes, block.endByte);
        if (slabEnd > job.maxByteOffset) {
          break;
        }
        const activeOpen = getOpenLanLanes();
        const picked = pickBestLanLane(activeOpen, lanRrCursor);
        if (!picked) {
          const anyEncrypting = activeOpen.some((l) => l.inFlightEncrypts > 0);
          if (!anyEncrypting) {
            setLanWaitingForDrain(true);
          }
          break;
        }

        const { lane, nextCursor } = picked;
        lanRrCursor = nextCursor;

        const relStart = slabStart - block.startByte;
        const relEnd = slabEnd - block.startByte;
        const payload = blockBytes.subarray(relStart, relEnd);
        const payloadLength = payload.byteLength;

        job.nextOffset = slabEnd;
        job.enqueuedBytes += payloadLength;
        lane.inFlightEncrypts += 1;
        lane.inFlightBytes += payloadLength;
        lane.enqueuedBytes += payloadLength;
        sentAnyInBlock = true;

        const useCompression = !job.compressor.isBypassed;
        const sendPromise = useCompression
          ? job.compressor.compress(payload).then((res) => {
              if (epoch !== lanEpoch || batchGen !== lanBatchEpoch) return null;
              const msgType = res.compressed ? LAN_FRAME_SLAB_COMPRESSED : LAN_FRAME_SLAB;
              const plainFrame = res.compressed
                ? encodeCompressedLanSlabFrame(job.fileIndex, slabStart, res.rawBytes, res.bytes)
                : encodeLanSlabFrame(job.fileIndex, slabStart, payload);
              return cipher.encrypt(msgType, lane.laneId, plainFrame, batchTag);
            })
          : cipher.encrypt(
              LAN_FRAME_SLAB,
              lane.laneId,
              encodeLanSlabFrame(job.fileIndex, slabStart, payload),
              batchTag,
            );

        void sendPromise.then(
          (packet) => {
            if (!packet || epoch !== lanEpoch || batchGen !== lanBatchEpoch) return;
            if (lane.state === 'open' && lane.ws.readyState === PIPE_OPEN) {
              lane.ws.send(packet);
            } else {
              // Lane closed while encrypting — recover exact byte range from disk.
              enqueueLanRequeueSlab(job.fileIndex, slabStart, slabEnd);
            }
          },
          (err: unknown) => {
            if (epoch === lanEpoch && batchGen === lanBatchEpoch) {
              ctx.postMessage({
                type: 'error',
                fileIndex: job.fileIndex,
                message: err instanceof Error ? err.message : 'LAN slab encryption failed.',
              });
            }
          },
        ).finally(() => {
          lane.inFlightEncrypts = Math.max(0, lane.inFlightEncrypts - 1);
          lane.inFlightBytes = Math.max(0, lane.inFlightBytes - payloadLength);
          if (epoch === lanEpoch && !lanPaused && (lanJobs.length > 0 || lanRequeueSlabs.length > 0)) {
            void pumpLanDirect();
          }
        });
      }

      if (job.nextOffset >= block.endByte && lanReadQueue[0] === block) {
        lanReadQueue.shift();
      }

      if (job.nextOffset >= job.file.size) {
        job.sentEmitted = true;
        ctx.postMessage({
          type: 'file-sent',
          fileIndex: job.fileIndex,
          totalBytes: job.file.size,
        });
        finalizeLanJobHash(job, epoch, batchGen);
      }

      emitLanTelemetry(false);
      if (!sentAnyInBlock) {
        return;
      }
    }
  } catch (err) {
    if (epoch === lanEpoch && batchGen === lanBatchEpoch) {
      ctx.postMessage({
        type: 'error',
        fileIndex: null,
        message: err instanceof Error ? err.message : 'Sender worker failed during LAN TCP stream.',
      });
    }
  } finally {
    if (epoch === lanEpoch) {
      lanPumping = false;
      if (lanRepumpPending && !lanPaused && lanCipher && (lanJobs.length > 0 || lanRequeueSlabs.length > 0)) {
        lanRepumpPending = false;
        void pumpLanDirect();
      } else {
        lanRepumpPending = false;
      }
    }
  }
}

async function connectLanInWorker(cmd: Extract<SenderWorkerCommand, { type: 'lan-connect' }>): Promise<void> {
  closeLanSockets();
  const epoch = lanEpoch;

  lanHighWaterBytes = Math.max(512 * 1024, Math.floor(cmd.highWaterBytes));
  lanLowWaterBytes = Math.max(128 * 1024, Math.floor(cmd.lowWaterBytes));
  lanMaxInFlightEncrypts = Math.max(2, Math.floor(cmd.maxInFlightEncryptsPerLane));
  lanSlabBytes = Math.max(16 * 1024, Math.min(LAN_SLAB_MAX_BYTES, Math.floor(cmd.slabBytes ?? LAN_SLAB_MAX_BYTES)));

  let cipher: LanFrameCipher;
  try {
    cipher = await LanFrameCipher.create(cmd.sessionSecret, 'sender');
  } catch (err) {
    if (epoch !== lanEpoch) return;
    ctx.postMessage({
      type: 'error',
      fileIndex: null,
      message: err instanceof Error ? err.message : 'AES-256-GCM unavailable for LAN TCP Turbo.',
    });
    ctx.postMessage({ type: 'lan-ready', openLanes: 0, lanes: [] });
    return;
  }
  if (epoch !== lanEpoch) return;
  lanCipher = cipher;

  const laneCount = Math.max(1, Math.min(8, Math.floor(cmd.laneCount)));
  const openLane = (laneId: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(buildLaneUrl(cmd.endpoint, cmd.roomId, laneId, 'sender'));
      ws.binaryType = 'arraybuffer';

      const lane: WorkerLanLane = {
        laneId,
        kind: 'websocket',
        ws,
        state: 'connecting',
        enqueuedBytes: 0,
        inFlightEncrypts: 0,
        inFlightBytes: 0,
        controlChain: Promise.resolve(),
      };
      lanLanes.set(laneId, lane);
      ctx.postMessage({ type: 'lan-lane-state', laneId, state: 'connecting' });

      let settled = false;
      ws.onopen = () => {
        if (epoch !== lanEpoch) {
          ws.close(1000, 'STALE');
          return;
        }
        lane.state = 'open';
        lane.error = undefined;
        ctx.postMessage({ type: 'lan-lane-state', laneId, state: 'open' });
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      ws.onmessage = (event) => {
        if (epoch !== lanEpoch || !lanCipher) return;
        const raw = event.data;
        if (!(raw instanceof ArrayBuffer)) return;
        const activeCipher = lanCipher;
        void activeCipher.decrypt(raw).then(
          ({ msgType, plaintext }) => {
            if (epoch !== lanEpoch) return;
            if (msgType === LAN_FRAME_CONTROL) {
              const json = textDecoder.decode(new Uint8Array(plaintext));
              if (json === PIPE_HOLD_ON || json === PIPE_HOLD_OFF) {
                lanPeerHold = json === PIPE_HOLD_ON;
                if (!lanPeerHold) {
                  lanSelector.resumed();
                  wakeLanPump();
                }
                return;
              }
              const delivery = parsePipeDelivery(json);
              if (delivery) {
                lanDelivered = delivery;
                return;
              }
              ctx.postMessage({ type: 'lan-control', json });
            }
          },
          () => {
            // Ignore undecryptable noise frames.
          },
        );
      };

      ws.onerror = () => {
        lane.error = 'TCP stream error';
        if (!settled) {
          settled = true;
          lane.state = 'closed';
          ctx.postMessage({ type: 'lan-lane-state', laneId, state: 'closed', error: lane.error });
          reject(new Error(`LAN TCP lane ${laneId} error.`));
        } else {
          ctx.postMessage({ type: 'lan-lane-state', laneId, state: 'closed', error: lane.error });
        }
      };

      ws.onclose = () => {
        lane.state = 'closed';
        if (!settled) {
          settled = true;
          lane.error = lane.error ?? 'TCP stream closed';
          ctx.postMessage({ type: 'lan-lane-state', laneId, state: 'closed', error: lane.error });
          reject(new Error(`LAN TCP lane ${laneId} closed.`));
        } else {
          ctx.postMessage({ type: 'lan-lane-state', laneId, state: 'closed', error: lane.error });
        }
      };
    });

  try {
    await openLane(0);
    if (laneCount > 1 && epoch === lanEpoch) {
      const aux: Promise<void>[] = [];
      for (let laneId = 1; laneId < laneCount; laneId++) {
        aux.push(openLane(laneId).catch(() => {}));
      }
      await Promise.allSettled(aux);
    }
  } catch {
    // Lane 0 failed to open; report openLanes: 0 so main thread falls back to WebRTC.
  }

  if (epoch !== lanEpoch) return;
  if (cmd.endpoint.webTransport) void openQuicLanes(cmd.endpoint, cmd.roomId, epoch);
  const openLanes = [...lanLanes.values()].filter(isLaneOpen).length;
  ctx.postMessage({
    type: 'lan-ready',
    openLanes,
    lanes: snapshotLanLanes(),
  });
}

/** QUIC lanes join a pipe that already works over TCP; failing to open them costs nothing. */
async function openQuicLanes(endpoint: PipeEndpoint, roomId: string, epoch: number): Promise<void> {
  try {
    const session = await openWebTransportSession(endpoint, roomId, 'sender');
    if (epoch !== lanEpoch) {
      session.close();
      return;
    }
    lanQuicSession = session;
    for (let i = 0; i < WEBTRANSPORT_LANES; i += 1) {
      const socket = await WebTransportLaneSocket.open(session);
      if (epoch !== lanEpoch) return;
      const lane: WorkerLanLane = {
        laneId: WEBTRANSPORT_LANE_BASE + i,
        kind: 'webtransport',
        ws: socket,
        state: 'open',
        enqueuedBytes: 0,
        inFlightEncrypts: 0,
        inFlightBytes: 0,
        controlChain: Promise.resolve(),
      };
      socket.onclose = () => {
        lane.state = 'closed';
      };
      lanLanes.set(lane.laneId, lane);
    }
    wakeLanPump();
  } catch (err) {
    console.info('[Starlink][Pipe] QUIC unavailable, staying on TCP:', String(err));
  }
}

// ---------- WebRTC Worker Prefetch & Block Merkle Hashing ----------

function startPrefetchForTarget(entry: SenderFileEntry, startByte: number, epoch: number): void {
  if (getMaxPrefetchBlocks() < 2 || startByte >= entry.file.size) {
    return;
  }

  const firstChunkEnd = Math.min(startByte + entry.chunkSize, entry.file.size);
  if (
    blockCoversRange(cachedBlock, entry, startByte, firstChunkEnd) ||
    blockCoversRange(pendingPrefetch, entry, startByte, firstChunkEnd)
  ) {
    return;
  }

  const endByte = Math.min(startByte + getBlockSpanBytes(entry.chunkSize), entry.file.size);
  const promise: Promise<PrefetchResult> = entry.file
    .slice(startByte, endByte)
    .arrayBuffer()
    .then(
      (rawBuffer) => {
        if (epoch !== pumpEpoch) {
          return { block: null, error: null };
        }
        return {
          block: {
            fileIndex: entry.fileIndex,
            file: entry.file,
            startByte,
            endByte,
            bytes: new Uint8Array(rawBuffer),
          },
          error: null,
        };
      },
      (error: unknown) => ({ block: null, error }),
    );

  pendingPrefetch = {
    fileIndex: entry.fileIndex,
    file: entry.file,
    startByte,
    endByte,
    promise,
  };
}

function scheduleLookaheadPrefetch(
  currentEntry: SenderFileEntry,
  currentBlockEndByte: number,
  epoch: number,
): void {
  if (getMaxPrefetchBlocks() < 2 || epoch !== pumpEpoch) {
    return;
  }

  if (currentBlockEndByte < currentEntry.file.size) {
    startPrefetchForTarget(currentEntry, currentBlockEndByte, epoch);
    return;
  }

  for (let i = 0; i < streamQueue.length; i++) {
    const candidate = streamQueue[i]!;
    if (candidate === currentEntry || candidate.sentEmitted) continue;
    if (candidate.nextChunkIndex < candidate.totalChunks) {
      startPrefetchForTarget(candidate, candidate.nextChunkIndex * candidate.chunkSize, epoch);
      return;
    }
  }
}

async function readSuperBlock(
  entry: SenderFileEntry,
  startByte: number,
  epoch: number,
): Promise<CachedSuperBlock | null> {
  const firstChunkEnd = Math.min(startByte + entry.chunkSize, entry.file.size);
  if (cachedBlock && blockCoversRange(cachedBlock, entry, startByte, firstChunkEnd)) {
    return cachedBlock;
  }

  if (pendingPrefetch && blockCoversRange(pendingPrefetch, entry, startByte, firstChunkEnd)) {
    const prefetch = pendingPrefetch;
    pendingPrefetch = null;
    const result = await prefetch.promise;
    if (epoch !== pumpEpoch) {
      return null;
    }
    if (result.error !== null) {
      throw result.error;
    }
    if (result.block) {
      cachedBlock = result.block;
      return result.block;
    }
  }

  const endByte = Math.min(startByte + getBlockSpanBytes(entry.chunkSize), entry.file.size);
  const rawBuffer = await entry.file.slice(startByte, endByte).arrayBuffer();
  if (epoch !== pumpEpoch) {
    return null;
  }

  const block: CachedSuperBlock = {
    fileIndex: entry.fileIndex,
    file: entry.file,
    startByte,
    endByte,
    bytes: new Uint8Array(rawBuffer),
  };
  cachedBlock = block;
  return block;
}

function canRunDeferredHashes(): boolean {
  return !webrtcPaused && !pumping && streamQueue.length === 0 && requeueQueue.length === 0;
}

async function runDeferredHashLoop(epoch: number): Promise<void> {
  if (deferredHashing || epoch !== pumpEpoch || !canRunDeferredHashes()) return;
  deferredHashing = true;

  try {
    while (epoch === pumpEpoch && canRunDeferredHashes()) {
      let job = pausedDeferredJob;
      pausedDeferredJob = null;

      if (!job) {
        const nextEntry = deferredHashQueue.shift();
        if (!nextEntry) return;
        job = {
          entry: nextEntry,
          hasher: new Sha256Hasher(),
          offset: 0,
        };
      }

      const { entry, hasher } = job;
      if (
        entry.verifyIntegrity === false ||
        entry.hashEmitted ||
        fileEntries.get(entry.fileIndex) !== entry
      ) {
        continue;
      }

      try {
        if (isHardwareHashSupported()) {
          const merkle = new BlockMerkleAccumulator(entry.file.size, 1, MERKLE_BLOCK_BYTES);
          for (let offset = 0; offset < entry.file.size; offset += MERKLE_BLOCK_BYTES) {
            if (epoch !== pumpEpoch || fileEntries.get(entry.fileIndex) !== entry) break;
            const end = Math.min(offset + MERKLE_BLOCK_BYTES, entry.file.size);
            const buf = await entry.file.slice(offset, end).arrayBuffer();
            merkle.pushSlice(offset, new Uint8Array(buf));
          }
          if (epoch !== pumpEpoch || fileEntries.get(entry.fileIndex) !== entry) continue;
          const sha256 = await merkle.finalizeRootHex();
          if (epoch !== pumpEpoch || fileEntries.get(entry.fileIndex) !== entry) continue;
          entry.hashEmitted = true;
          ctx.postMessage({
            type: 'file-hash',
            fileIndex: entry.fileIndex,
            sha256,
            totalBytes: entry.file.size,
            hashScheme: 'merkle-4m',
          });
          continue;
        }

        const totalBytes = entry.file.size;
        if (totalBytes > PURE_JS_SHA256_MAX_BYTES) {
          entry.hashEmitted = true;
          ctx.postMessage({
            type: 'file-hash',
            fileIndex: entry.fileIndex,
            sha256: '',
            totalBytes,
            hashScheme: 'transport-only',
          });
          continue;
        }
        let offset = job.offset;

        while (offset < totalBytes) {
          if (epoch !== pumpEpoch || fileEntries.get(entry.fileIndex) !== entry) break;
          if (!canRunDeferredHashes()) {
            pausedDeferredJob = { entry, hasher, offset };
            return;
          }
          const end = Math.min(offset + configuredReadSlabBytes, totalBytes);
          const buffer = await entry.file.slice(offset, end).arrayBuffer();
          if (epoch !== pumpEpoch || fileEntries.get(entry.fileIndex) !== entry) break;
          hasher.update(new Uint8Array(buffer));
          offset = end;
        }

        if (epoch !== pumpEpoch || offset < totalBytes || fileEntries.get(entry.fileIndex) !== entry) {
          continue;
        }
        entry.hashEmitted = true;
        ctx.postMessage({
          type: 'file-hash',
          fileIndex: entry.fileIndex,
          sha256: hasher.digestHex(),
          totalBytes,
          hashScheme: 'sha256',
        });
      } catch (err) {
        if (epoch !== pumpEpoch || fileEntries.get(entry.fileIndex) !== entry) continue;
        ctx.postMessage({
          type: 'error',
          fileIndex: entry.fileIndex,
          message: err instanceof Error ? err.message : 'Sender worker failed to compute file hash.',
        });
      }
    }
  } finally {
    if (epoch === pumpEpoch) {
      deferredHashing = false;
    }
  }
}

function maybeStartDeferredHashes(): void {
  if (
    deferredHashing ||
    !canRunDeferredHashes() ||
    (pausedDeferredJob === null && deferredHashQueue.length === 0)
  ) {
    return;
  }
  void runDeferredHashLoop(pumpEpoch);
}

function scheduleFallbackHash(entry: SenderFileEntry): void {
  if (entry.verifyIntegrity === false || entry.hashQueued || entry.hashEmitted) return;
  entry.hashQueued = true;
  entry.merkle?.clear();
  entry.merkle = null;

  if (!isHardwareHashSupported()) {
    entry.hashEmitted = true;
    ctx.postMessage({
      type: 'file-hash',
      fileIndex: entry.fileIndex,
      sha256: '',
      totalBytes: entry.file.size,
      hashScheme: 'transport-only',
    });
    return;
  }

  if (entry.file.size <= SUBTLE_SHA256_MAX_BYTES) {
    void computeFastSha256Hex(entry.file).then(
      (sha256) => {
        if (fileEntries.get(entry.fileIndex) !== entry || entry.hashEmitted) return;
        entry.hashEmitted = true;
        ctx.postMessage({
          type: 'file-hash',
          fileIndex: entry.fileIndex,
          sha256,
          totalBytes: entry.file.size,
          hashScheme: 'merkle-4m',
        });
      },
      () => {},
    );
    return;
  }

  deferredHashQueue.push(entry);
  maybeStartDeferredHashes();
}

function hashSequentialBlockInline(
  entry: SenderFileEntry,
  block: CachedSuperBlock,
  epoch: number,
): void {
  if (!entry.verifyIntegrity || entry.hashEmitted || entry.hashQueued) return;

  if (!isHardwareHashSupported()) {
    entry.hashQueued = true;
    entry.hashEmitted = true;
    ctx.postMessage({
      type: 'file-hash',
      fileIndex: entry.fileIndex,
      sha256: '',
      totalBytes: entry.file.size,
      hashScheme: 'transport-only',
    });
    return;
  }

  if (!entry.merkleEligible) return;

  if (block.startByte === entry.merkleHashedUpToByte) {
    if (!entry.merkle) {
      entry.merkle = new BlockMerkleAccumulator(
        entry.file.size,
        configuredMaxActiveMerkleBlocks,
        MERKLE_BLOCK_BYTES,
      );
    }
    entry.merkle.pushSlice(block.startByte, block.bytes, true);
    entry.merkleHashedUpToByte = block.endByte;

    if (entry.merkleHashedUpToByte >= entry.file.size) {
      const merkle = entry.merkle;
      entry.merkle = null;
      entry.hashQueued = true;
      void merkle.finalizeRootHex().then(
        (sha256) => {
          if (epoch !== pumpEpoch || fileEntries.get(entry.fileIndex) !== entry || entry.hashEmitted) {
            return;
          }
          entry.hashEmitted = true;
          ctx.postMessage({
            type: 'file-hash',
            fileIndex: entry.fileIndex,
            sha256,
            totalBytes: entry.file.size,
            hashScheme: 'merkle-4m',
          });
        },
        (err: unknown) => {
          if (epoch !== pumpEpoch || fileEntries.get(entry.fileIndex) !== entry) return;
          entry.hashQueued = false;
          ctx.postMessage({
            type: 'error',
            fileIndex: entry.fileIndex,
            message: err instanceof Error ? err.message : 'Sender Merkle hash failed.',
          });
        },
      );
    }
  } else if (block.startByte > entry.merkleHashedUpToByte) {
    entry.merkleEligible = false;
    entry.merkle?.clear();
    entry.merkle = null;
  }
}

function emitFileSent(entry: SenderFileEntry): void {
  if (entry.sentEmitted) return;
  entry.sentEmitted = true;
  ctx.postMessage({
    type: 'file-sent',
    fileIndex: entry.fileIndex,
    totalBytes: entry.file.size,
  });
  if (!entry.hashQueued && !entry.hashEmitted) {
    scheduleFallbackHash(entry);
  }
}

async function processRequeueBatch(
  epoch: number,
  setActiveErrorFileIndex: (fileIndex: number | null) => void,
): Promise<boolean> {
  const chunks: SenderBatchChunk[] = [];
  const transferables: Transferable[] = [];
  let requeueScratchBlock: CachedSuperBlock | null = null;
  let batchBytes = 0;

  // Sort once per batch so sibling chunks in the same 4 MB disk block are read
  // together in O(N) instead of O(N^2) scanning of requeueQueue.
  if (requeueQueue.length > 1) {
    requeueQueue.sort((a, b) => a.fileIndex - b.fileIndex || a.chunkIndex - b.chunkIndex);
  }

  while (requeueQueue.length > 0 && epoch === pumpEpoch && !webrtcPaused) {
    const item = requeueQueue.shift()!;
    requeueKeySet.delete(makeRequeueKey(item.fileIndex, item.chunkIndex));

    const entry = fileEntries.get(item.fileIndex);
    if (!entry || item.chunkIndex < 0 || item.chunkIndex >= entry.totalChunks) continue;

    setActiveErrorFileIndex(entry.fileIndex);
    const chunkStart = item.chunkIndex * entry.chunkSize;
    const chunkEnd = Math.min(chunkStart + entry.chunkSize, entry.file.size);
    if (chunkEnd > entry.maxByteOffset) continue;
    let payload: Uint8Array;

    if (cachedBlock && blockCoversRange(cachedBlock, entry, chunkStart, chunkEnd)) {
      payload = cachedBlock.bytes.subarray(
        chunkStart - cachedBlock.startByte,
        chunkEnd - cachedBlock.startByte,
      );
    } else if (
      requeueScratchBlock &&
      blockCoversRange(requeueScratchBlock, entry, chunkStart, chunkEnd)
    ) {
      payload = requeueScratchBlock.bytes.subarray(
        chunkStart - requeueScratchBlock.startByte,
        chunkEnd - requeueScratchBlock.startByte,
      );
    } else {
      const chunksPerBlock = getChunksPerBlock(entry.chunkSize);
      const blockIndex = Math.floor(item.chunkIndex / chunksPerBlock);
      const nextQueued = requeueQueue[0];
      const hasSibling =
        nextQueued !== undefined &&
        nextQueued.fileIndex === entry.fileIndex &&
        Math.floor(nextQueued.chunkIndex / chunksPerBlock) === blockIndex;
      if (hasSibling) {
        const blockStart = blockIndex * getBlockSpanBytes(entry.chunkSize);
        const blockEnd = Math.min(blockStart + getBlockSpanBytes(entry.chunkSize), entry.file.size);
        const rawBlock = await entry.file.slice(blockStart, blockEnd).arrayBuffer();
        if (epoch !== pumpEpoch) return false;
        if (webrtcPaused) {
          const key = makeRequeueKey(item.fileIndex, item.chunkIndex);
          if (!requeueKeySet.has(key)) {
            requeueKeySet.add(key);
            requeueQueue.unshift(item);
          }
          break;
        }
        requeueScratchBlock = {
          fileIndex: entry.fileIndex,
          file: entry.file,
          startByte: blockStart,
          endByte: blockEnd,
          bytes: new Uint8Array(rawBlock),
        };
        payload = requeueScratchBlock.bytes.subarray(
          chunkStart - blockStart,
          chunkEnd - blockStart,
        );
      } else {
        const rawSlice = await entry.file.slice(chunkStart, chunkEnd).arrayBuffer();
        if (epoch !== pumpEpoch) return false;
        if (webrtcPaused) {
          const key = makeRequeueKey(item.fileIndex, item.chunkIndex);
          if (!requeueKeySet.has(key)) {
            requeueKeySet.add(key);
            requeueQueue.unshift(item);
          }
          break;
        }
        payload = new Uint8Array(rawSlice);
      }
    }

    const frame = encodeChunkFrame(entry.fileIndex, item.chunkIndex, payload);
    transferables.push(frame);
    chunks.push({
      fileIndex: entry.fileIndex,
      chunkIndex: item.chunkIndex,
      payloadLength: payload.byteLength,
      frame,
    });
    batchBytes += payload.byteLength;

    if (batchBytes >= configuredMaxBatchBytes) break;
  }

  if (epoch !== pumpEpoch) return false;

  if (chunks.length > 0) {
    ctx.postMessage({ type: 'chunk-batch', chunks }, transferables);
  }
  return true;
}

/** Macrotask yield without timers (timers are throttled in background tabs). */
function yieldMacrotask(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

async function pump(): Promise<void> {
  if (pumping || webrtcPaused) return;
  pumping = true;
  const epoch = pumpEpoch;
  let errorFileIndex: number | null = null;

  try {
    while (epoch === pumpEpoch && !webrtcPaused) {
      if (requeueQueue.length > 0) {
        const ok = await processRequeueBatch(epoch, (fileIndex) => {
          errorFileIndex = fileIndex;
        });
        if (!ok || webrtcPaused) return;
        // Yield a macrotask between requeue batches so cancel/pause/pull commands never starve.
        if (requeueQueue.length > 0) {
          await yieldMacrotask();
          if (epoch !== pumpEpoch || webrtcPaused) return;
        }
        continue;
      }

      if (pullQueue.length === 0 || streamQueue.length === 0) {
        if (streamQueue.length === 0) {
          pendingPrefetch = null;
        }
        return;
      }

      const entry = streamQueue[0]!;
      errorFileIndex = entry.fileIndex;
      if (entry.sentEmitted || entry.nextChunkIndex >= entry.totalChunks) {
        streamQueue.shift();
        emitFileSent(entry);
        continue;
      }

      const startChunkIndex = entry.nextChunkIndex;
      const startByte = startChunkIndex * entry.chunkSize;
      const nextChunkLen = Math.min(entry.chunkSize, entry.file.size - startByte);
      if (startByte + nextChunkLen > entry.maxByteOffset) {
        // Sequential stream credit ceiling reached — wait for receiver `stream-credit`.
        return;
      }
      const block = await readSuperBlock(entry, startByte, epoch);
      if (!block || webrtcPaused) return;

      hashSequentialBlockInline(entry, block, epoch);
      scheduleLookaheadPrefetch(entry, block.endByte, epoch);

      const relStart = startByte - block.startByte;
      const availableBytes = block.bytes.byteLength - relStart;
      const isFinalBlock = block.endByte >= entry.file.size;
      const availableChunks = isFinalBlock
        ? Math.ceil(availableBytes / entry.chunkSize)
        : Math.floor(availableBytes / entry.chunkSize);

      if (availableChunks <= 0) {
        cachedBlock = null;
        continue;
      }

      const pull = pullQueue[0]!;
      const maxBatchChunksByBytes = Math.max(1, Math.floor(configuredMaxBatchBytes / entry.chunkSize));
      const maxCount = Math.min(pull.remainingCount, maxBatchChunksByBytes, availableChunks);

      let batchCount = 0;
      let batchBytes = 0;
      for (let i = 0; i < maxCount; i++) {
        const chunkStartAbs = startByte + i * entry.chunkSize;
        const chunkLen = Math.min(entry.chunkSize, entry.file.size - chunkStartAbs);
        if (chunkLen <= 0) break;
        if (chunkStartAbs + chunkLen > entry.maxByteOffset) break;

        if (batchBytes + chunkLen > pull.remainingBytes) {
          if (batchCount === 0 && !pull.sentAny && pull.remainingBytes > 0) {
            batchCount = 1;
            batchBytes = chunkLen;
          }
          break;
        }
        batchCount += 1;
        batchBytes += chunkLen;
      }

      if (batchCount === 0) {
        pullQueue.shift();
        continue;
      }

      const relEnd = Math.min(relStart + batchBytes, block.bytes.byteLength);
      const batchSlice = block.bytes.subarray(relStart, relEnd);
      const transferables: Transferable[] = [];
      let compressedRawBytes = 0;
      let compressedWireBytes = 0;
      let chunks: SenderBatchChunk[];
      const canCompress = !entry.compressor.isBypassed && batchBytes > 0;
      if (canCompress) {
        const chunkSpecs: Array<{ chunkIndex: number; rawStart: number; payloadLength: number }> = [];
        let relPos = relStart;
        let idxOffset = 0;
        while (relPos < relEnd) {
          const endPos = Math.min(relPos + entry.chunkSize, relEnd);
          const payloadLength = endPos - relPos;
          chunkSpecs.push({
            chunkIndex: startChunkIndex + idxOffset,
            rawStart: relPos,
            payloadLength,
          });
          relPos = endPos;
          idxOffset += 1;
        }

        chunks = [];
        // Test the first chunk serially so incompressible files bypass immediately without extra work.
        const firstSpec = chunkSpecs[0]!;
        const firstSlice = block.bytes.subarray(firstSpec.rawStart, firstSpec.rawStart + firstSpec.payloadLength);
        const firstComp = await entry.compressor.compress(firstSlice);
        if (epoch !== pumpEpoch || webrtcPaused) return;
        compressedRawBytes += firstComp.rawBytes;
        compressedWireBytes += firstComp.wireBytes;
        const firstFrame = firstComp.compressed
          ? encodeCompressedChunkFrame(entry.fileIndex, firstSpec.chunkIndex, firstComp.rawBytes, firstComp.bytes)
          : encodeChunkFrame(entry.fileIndex, firstSpec.chunkIndex, firstSlice);
        transferables.push(firstFrame);
        chunks.push({
          fileIndex: entry.fileIndex,
          chunkIndex: firstSpec.chunkIndex,
          payloadLength: firstSpec.payloadLength,
          frame: firstFrame,
        });

        const COMP_CONCURRENCY = 8;
        if (!entry.compressor.isBypassed && chunkSpecs.length > 1) {
          for (let i = 1; i < chunkSpecs.length; i += COMP_CONCURRENCY) {
            if (epoch !== pumpEpoch || webrtcPaused) return;
            if (entry.compressor.isBypassed) {
              for (let j = i; j < chunkSpecs.length; j++) {
                const spec = chunkSpecs[j]!;
                const rawSlice = block.bytes.subarray(spec.rawStart, spec.rawStart + spec.payloadLength);
                const frame = encodeChunkFrame(entry.fileIndex, spec.chunkIndex, rawSlice);
                transferables.push(frame);
                chunks.push({
                  fileIndex: entry.fileIndex,
                  chunkIndex: spec.chunkIndex,
                  payloadLength: spec.payloadLength,
                  frame,
                });
              }
              break;
            }
            const sliceSpecs = chunkSpecs.slice(i, i + COMP_CONCURRENCY);
            const results = await Promise.all(
              sliceSpecs.map(async (spec) => {
                const rawSlice = block.bytes.subarray(spec.rawStart, spec.rawStart + spec.payloadLength);
                const comp = await entry.compressor.compress(rawSlice);
                return { spec, rawSlice, comp };
              }),
            );
            if (epoch !== pumpEpoch || webrtcPaused) return;
            for (const { spec, rawSlice, comp } of results) {
              compressedRawBytes += comp.rawBytes;
              compressedWireBytes += comp.wireBytes;
              const frame = comp.compressed
                ? encodeCompressedChunkFrame(entry.fileIndex, spec.chunkIndex, comp.rawBytes, comp.bytes)
                : encodeChunkFrame(entry.fileIndex, spec.chunkIndex, rawSlice);
              transferables.push(frame);
              chunks.push({
                fileIndex: entry.fileIndex,
                chunkIndex: spec.chunkIndex,
                payloadLength: spec.payloadLength,
                frame,
              });
            }
          }
        } else if (chunkSpecs.length > 1) {
          for (let i = 1; i < chunkSpecs.length; i++) {
            const spec = chunkSpecs[i]!;
            const rawSlice = block.bytes.subarray(spec.rawStart, spec.rawStart + spec.payloadLength);
            const frame = encodeChunkFrame(entry.fileIndex, spec.chunkIndex, rawSlice);
            transferables.push(frame);
            chunks.push({
              fileIndex: entry.fileIndex,
              chunkIndex: spec.chunkIndex,
              payloadLength: spec.payloadLength,
              frame,
            });
          }
        }
      } else {
        const packed = packSuperBlockFrames(
          entry.fileIndex,
          startChunkIndex,
          entry.chunkSize,
          batchSlice,
        );
        chunks = packed.map((item) => {
          transferables.push(item.frame);
          return {
            fileIndex: entry.fileIndex,
            chunkIndex: item.chunkIndex,
            payloadLength: item.payloadLength,
            frame: item.frame,
          };
        });
      }

      if (epoch !== pumpEpoch || webrtcPaused) return;
      entry.nextChunkIndex = startChunkIndex + chunks.length;
      if (
        cachedBlock === block &&
        (entry.nextChunkIndex >= entry.totalChunks ||
          entry.nextChunkIndex * entry.chunkSize >= block.endByte)
      ) {
        cachedBlock = null;
      }
      pull.remainingCount -= chunks.length;
      if (Number.isFinite(pull.remainingBytes)) {
        pull.remainingBytes = Math.max(0, pull.remainingBytes - batchBytes);
      }
      pull.sentAny = true;
      if (pull.remainingCount <= 0 || pull.remainingBytes <= 0) {
        pullQueue.shift();
      }

      ctx.postMessage(
        {
          type: 'chunk-batch',
          chunks,
          readBytes: batchBytes,
          ...(compressedRawBytes > 0
            ? { compressedRawBytes, compressedWireBytes }
            : {}),
        },
        transferables,
      );

      if (entry.nextChunkIndex >= entry.totalChunks) {
        streamQueue.shift();
        emitFileSent(entry);
      }
    }
  } catch (err) {
    if (epoch === pumpEpoch) {
      ctx.postMessage({
        type: 'error',
        fileIndex: errorFileIndex,
        message: err instanceof Error ? err.message : 'Sender worker failed to read file block.',
      });
    }
  } finally {
    if (epoch === pumpEpoch) {
      pumping = false;
      maybeStartDeferredHashes();
    }
  }
}

ctx.onmessage = (event) => {
  const cmd = event.data;
  if (!cmd || typeof cmd !== 'object') return;
  try {
    handleSenderWorkerCommand(cmd);
  } catch (err) {
    ctx.postMessage({
      type: 'error',
      fileIndex: null,
      message: err instanceof Error ? err.message : 'Sender worker command failed.',
    });
  }
};

function handleSenderWorkerCommand(cmd: SenderWorkerCommand): void {
  switch (cmd.type) {
    case 'configure': {
      if (Number.isFinite(cmd.readSlabBytes) && cmd.readSlabBytes >= 64 * 1024) {
        configuredReadSlabBytes = Math.floor(cmd.readSlabBytes);
      }
      if (Number.isFinite(cmd.prefetchWindowBytes) && cmd.prefetchWindowBytes >= configuredReadSlabBytes) {
        configuredPrefetchWindowBytes = Math.floor(cmd.prefetchWindowBytes);
      }
      if (Number.isFinite(cmd.maxBatchBytes) && cmd.maxBatchBytes >= 64 * 1024) {
        configuredMaxBatchBytes = Math.floor(cmd.maxBatchBytes);
      }
      if (
        typeof cmd.maxActiveMerkleBlocks === 'number' &&
        Number.isFinite(cmd.maxActiveMerkleBlocks) &&
        cmd.maxActiveMerkleBlocks >= 1
      ) {
        configuredMaxActiveMerkleBlocks = Math.floor(cmd.maxActiveMerkleBlocks);
      }
      return;
    }

    case 'lan-connect':
      void connectLanInWorker(cmd);
      return;

    case 'lan-send-control': {
      const lane0 = lanLanes.get(0);
      const cipher = lanCipher;
      if (!lane0 || !cipher || lane0.state !== 'open' || lane0.ws.readyState !== PIPE_OPEN) {
        return;
      }
      const payload = textEncoder.encode(cmd.json);
      const epoch = lanEpoch;
      lane0.controlChain = lane0.controlChain
        .then(async () => {
          if (epoch !== lanEpoch || lane0.ws.readyState !== PIPE_OPEN) return;
          const packet = await cipher.encrypt(LAN_FRAME_CONTROL, 0, payload);
          if (epoch === lanEpoch && lane0.ws.readyState === PIPE_OPEN) {
            lane0.ws.send(packet);
          }
        })
        .catch(() => {});
      return;
    }

    case 'lan-enqueue-files': {
      lanBatchEpoch += 1;
      lanActiveBatchTag =
        typeof cmd.batchTag === 'number' && Number.isInteger(cmd.batchTag)
          ? cmd.batchTag & 0x07
          : 0;
      lanRequeueSlabs = [];
      lanRequeueKeys.clear();
      lanReadQueue = [];
      lanSelector = new PipeSelector();
      lanPaused = cmd.paused === true;
      lanPeerHold = false;
      lanRepumpPending = false;
      for (const lane of lanLanes.values()) {
        lane.enqueuedBytes = 0;
      }
      lanJobs = cmd.files.map((item) => {
        const startOff = Math.max(0, Math.min(item.file.size, Math.floor(item.startOffset ?? 0)));
        const windowBytes =
          typeof item.initialStreamWindowBytes === 'number' &&
          Number.isFinite(item.initialStreamWindowBytes) &&
          item.initialStreamWindowBytes > 0
            ? Math.floor(item.initialStreamWindowBytes)
            : DEFAULT_SEQUENTIAL_STREAM_WINDOW_BYTES;
        return {
          fileIndex: item.fileIndex,
          file: item.file,
          verifyIntegrity: item.verifyIntegrity,
          nextOffset: startOff,
          enqueuedBytes: item.deliveredBytes ?? startOff,
          sentEmitted: false,
          hashEmitted: false,
          merkle:
            item.verifyIntegrity && startOff === 0 && isHardwareHashSupported() && item.file.size > 0
              ? new BlockMerkleAccumulator(
                  item.file.size,
                  configuredMaxActiveMerkleBlocks,
                  MERKLE_BLOCK_BYTES,
                )
              : null,
          merkleHashedUpToByte: 0,
          merkleEligible: item.verifyIntegrity && startOff === 0 && isHardwareHashSupported(),
          wholeFileHash:
            item.verifyIntegrity && startOff > 0 && isHardwareHashSupported()
              ? hashWholeFile(item.file, lanBatchEpoch)
              : null,
          maxByteOffset: item.sequentialStream ? startOff + windowBytes : Number.POSITIVE_INFINITY,
          compressor: new AdaptiveSlabCompressor(
            item.file.name,
            item.file.type,
            item.compressionEnabled !== false,
          ),
        };
      });
      for (const job of lanJobs) job.wholeFileHash?.catch(() => {});
      for (const item of cmd.files) {
        for (const [start, end] of item.gaps ?? []) {
          for (let at = start; at < end; at += lanSlabBytes) {
            enqueueLanRequeueSlab(item.fileIndex, at, Math.min(end, at + lanSlabBytes));
          }
        }
      }
      lanLastTelemetryMs = 0;
      void pumpLanDirect();
      return;
    }

    case 'lan-pause':
      lanPaused = true;
      setLanWaitingForDrain(false);
      return;

    case 'lan-resume':
      lanPaused = false;
      lanSelector.resumed();
      void pumpLanDirect();
      return;

    case 'lan-cancel':
      lanBatchEpoch += 1;
      lanActiveBatchTag = 0;
      setLanWaitingForDrain(false);
      lanPaused = false;
      lanRepumpPending = false;
      lanRequeueSlabs = [];
      lanRequeueKeys.clear();
      lanReadQueue = [];
      lanPeerHold = false;
      for (const job of lanJobs) {
        job.merkle?.clear();
        job.merkle = null;
      }
      lanJobs = [];
      return;

    case 'lan-requeue-ranges': {
      const job = lanJobs.find((j) => j.fileIndex === cmd.fileIndex);
      if (!job) return;
      const step = Math.max(16 * 1024, Math.floor(cmd.slabBytes ?? lanSlabBytes));
      let added = false;
      for (const [startIdx, endIdx] of cmd.ranges) {
        if (!Number.isFinite(startIdx) || !Number.isFinite(endIdx) || endIdx < startIdx) continue;
        const from = Math.max(0, Math.floor(startIdx));
        const to = Math.floor(endIdx);
        for (let idx = from; idx <= to; idx += 1) {
          const startOffset = idx * step;
          // Bytes past the read position are missing only because they were not sent yet.
          if (startOffset >= Math.min(job.file.size, job.nextOffset)) break;
          const endOffset = Math.min(startOffset + step, job.file.size);
          if (enqueueLanRequeueSlab(job.fileIndex, startOffset, endOffset)) {
            added = true;
          }
          if (lanRequeueSlabs.length >= MAX_LAN_REQUEUE_SLABS) break;
        }
        if (lanRequeueSlabs.length >= MAX_LAN_REQUEUE_SLABS) break;
      }
      if (added && !lanPaused) {
        void pumpLanDirect();
      }
      return;
    }

    case 'lan-drain-tick':
      wakeLanPump();
      return;

    case 'lan-benchmark-start': {
      for (const lane of lanLanes.values()) {
        lane.enqueuedBytes = 0;
      }
      const pattern = new Uint8Array(lanSlabBytes);
      for (let i = 0; i < pattern.length; i++) pattern[i] = i & 0xff;
      const slabs: ArrayBuffer[] = [];
      for (let i = 0; i < BENCHMARK_SLAB_COUNT; i++) {
        slabs.push(encodeLanSlabFrame(BENCHMARK_FILE_INDEX, 0, pattern));
      }
      const rem = cmd.totalBytes % lanSlabBytes;
      const tailSlab =
        rem > 0 ? encodeLanSlabFrame(BENCHMARK_FILE_INDEX, 0, pattern.subarray(0, rem)) : null;
      lanBenchmark = {
        active: true,
        totalBytes: cmd.totalBytes,
        enqueuedBytes: 0,
        slabs,
        tailSlab,
        tailPayloadLength: rem,
        rrCursor: 0,
      };
      lanLastTelemetryMs = 0;
      pumpLanBenchmark();
      return;
    }

    case 'lan-benchmark-stop':
      lanBenchmark = null;
      setLanWaitingForDrain(false);
      return;

    case 'lan-close':
      closeLanSockets();
      return;

    case 'enqueue-file': {
      if (!Number.isSafeInteger(cmd.chunkSize) || cmd.chunkSize <= 0) {
        ctx.postMessage({
          type: 'error',
          fileIndex: cmd.fileIndex,
          message: 'Invalid chunkSize passed to sender worker.',
        });
        return;
      }

      const previous = fileEntries.get(cmd.fileIndex);
      if (previous) {
        previous.merkle?.clear();
        streamQueue = streamQueue.filter((item) => item !== previous);
        deferredHashQueue = deferredHashQueue.filter((item) => item !== previous);
        if (pausedDeferredJob?.entry === previous) pausedDeferredJob = null;
        requeueQueue = requeueQueue.filter((item) => {
          if (item.fileIndex === cmd.fileIndex) {
            requeueKeySet.delete(makeRequeueKey(item.fileIndex, item.chunkIndex));
            return false;
          }
          return true;
        });
        if (cachedBlock?.fileIndex === cmd.fileIndex) cachedBlock = null;
        if (pendingPrefetch?.fileIndex === cmd.fileIndex) pendingPrefetch = null;
      }

      const totalChunks = computeTotalChunks(cmd.file.size, cmd.chunkSize);
      const rawStart = cmd.startChunkIndex ?? 0;
      const startChunkIndex = Number.isFinite(rawStart)
        ? Math.max(0, Math.min(Math.floor(rawStart), totalChunks))
        : 0;
      const verifyIntegrity = cmd.verifyIntegrity !== false;

      const windowBytes =
        typeof cmd.initialStreamWindowBytes === 'number' &&
        Number.isFinite(cmd.initialStreamWindowBytes) &&
        cmd.initialStreamWindowBytes > 0
          ? Math.floor(cmd.initialStreamWindowBytes)
          : DEFAULT_SEQUENTIAL_STREAM_WINDOW_BYTES;

      const entry: SenderFileEntry = {
        fileIndex: cmd.fileIndex,
        file: cmd.file,
        chunkSize: cmd.chunkSize,
        verifyIntegrity,
        totalChunks,
        nextChunkIndex: startChunkIndex,
        sentEmitted: false,
        hashQueued: false,
        hashEmitted: false,
        merkle: null,
        merkleEligible: verifyIntegrity && startChunkIndex === 0 && isHardwareHashSupported(),
        merkleHashedUpToByte: 0,
        maxByteOffset: cmd.sequentialStream
          ? startChunkIndex * cmd.chunkSize + windowBytes
          : Number.POSITIVE_INFINITY,
        compressor: new AdaptiveSlabCompressor(
          cmd.file.name,
          cmd.file.type,
          cmd.compressionEnabled !== false,
        ),
      };
      fileEntries.set(cmd.fileIndex, entry);

      ctx.postMessage({
        type: 'file-initialized',
        fileIndex: cmd.fileIndex,
        totalChunks,
      });

      if (cmd.file.size === 0 || totalChunks === 0) {
        entry.sentEmitted = true;
        ctx.postMessage({
          type: 'file-sent',
          fileIndex: cmd.fileIndex,
          totalBytes: 0,
        });
        if (verifyIntegrity) {
          entry.hashQueued = true;
          entry.hashEmitted = true;
          ctx.postMessage({
            type: 'file-hash',
            fileIndex: cmd.fileIndex,
            sha256: isHardwareHashSupported() ? EMPTY_SHA256_HEX : '',
            totalBytes: 0,
            hashScheme: isHardwareHashSupported() ? 'merkle-4m' : 'transport-only',
          });
        }
        return;
      }

      if (startChunkIndex >= totalChunks) {
        emitFileSent(entry);
        return;
      }

      streamQueue.push(entry);
      void pump();
      return;
    }

    case 'stream-credit': {
      if (!Number.isFinite(cmd.maxByteOffset) || cmd.maxByteOffset < 0) return;
      const entry = fileEntries.get(cmd.fileIndex);
      if (entry && Number.isFinite(entry.maxByteOffset) && cmd.maxByteOffset > entry.maxByteOffset) {
        entry.maxByteOffset = Math.floor(cmd.maxByteOffset);
        void pump();
      }
      const lanJob = lanJobs.find((j) => j.fileIndex === cmd.fileIndex);
      if (lanJob && Number.isFinite(lanJob.maxByteOffset) && cmd.maxByteOffset > lanJob.maxByteOffset) {
        lanJob.maxByteOffset = Math.floor(cmd.maxByteOffset);
        if (!lanPaused) void pumpLanDirect();
      }
      return;
    }

    case 'pull': {
      const count = Math.floor(cmd.count);
      if (!Number.isFinite(count) || count <= 0) return;

      let maxBytes = Number.POSITIVE_INFINITY;
      if (cmd.maxBytes !== undefined) {
        if (!Number.isFinite(cmd.maxBytes) || cmd.maxBytes <= 0) return;
        maxBytes = Math.floor(cmd.maxBytes);
      }

      pullQueue.push({
        remainingCount: count,
        remainingBytes: maxBytes,
        sentAny: false,
      });
      if (!webrtcPaused) {
        void pump();
      }
      return;
    }

    case 'requeue-chunks': {
      let added = false;
      for (let i = 0; i < cmd.chunks.length; i++) {
        const ref = cmd.chunks[i]!;
        const entry = fileEntries.get(ref.fileIndex);
        if (
          !entry ||
          !Number.isSafeInteger(ref.chunkIndex) ||
          ref.chunkIndex < 0 ||
          ref.chunkIndex >= entry.totalChunks
        ) {
          continue;
        }
        const key = makeRequeueKey(ref.fileIndex, ref.chunkIndex);
        if (requeueKeySet.has(key)) continue;
        requeueKeySet.add(key);
        requeueQueue.push({ fileIndex: ref.fileIndex, chunkIndex: ref.chunkIndex });
        added = true;
      }
      if (added && !webrtcPaused) void pump();
      return;
    }

    case 'pause':
      webrtcPaused = true;
      pullQueue = [];
      return;

    case 'resume':
      webrtcPaused = false;
      if (requeueQueue.length > 0 || (pullQueue.length > 0 && streamQueue.length > 0)) {
        void pump();
      } else {
        maybeStartDeferredHashes();
      }
      return;

    case 'cancel':
      resetWebRtcState();
      return;

    case 'dispose':
      resetWebRtcState();
      closeLanSockets();
      return;
  }
}
