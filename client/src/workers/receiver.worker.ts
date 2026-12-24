import {
  decodeChunkFrame,
  decodeCompressedChunkFrame,
  encodeChunkFrame,
  isCompressedChunkFrame,
  type DecodedChunkFrame,
} from '../lib/chunk-frame.js';
import { decompressDeflateRaw } from '../lib/compression.js';
import { ByteIntervalTracker } from '../lib/byte-interval-tracker.js';
import { BlockAssembler } from '../lib/block-assembler.js';
import { ChunkTracker } from '../lib/chunk-tracker.js';
import {
  LAN_FRAME_CONTROL,
  LAN_FRAME_CHUNK,
  LAN_FRAME_SLAB,
  LAN_FRAME_SLAB_COMPRESSED,
  LAN_SLAB_MAX_BYTES,
  LanFrameCipher,
  decodeCompressedLanSlabFrame,
  decodeLanSlabFrame,
  PIPE_HOLD_OFF,
  PIPE_HOLD_ON,
  type PipeDeliveryReport,
} from '../lib/lan-crypto.js';
import {
  PIPE_OPEN,
  WEBTRANSPORT_LANE_BASE,
  buildLaneUrl,
  openWebTransportSession,
  receiveWebTransportPackets,
  type PipeEndpoint,
} from '../lib/transport/pipe-socket.js';
import {
  BlockMerkleAccumulator,
  EMPTY_SHA256_HEX,
  MERKLE_BLOCK_BYTES,
  computeBufferMerkleRootHex,
  isHardwareHashSupported,
  type HashScheme,
} from '../lib/merkle-hash.js';
import {
  buildSessionTempName,
  deleteOpfsSessionFiles,
  deleteOpfsTempEntryByName,
  getFluxDropTempDirWithReason,
  sweepOrphanedOpfsTempFiles,
  type OpfsDirLike,
} from '../lib/opfs-cleanup.js';
import { SAFE_MEMORY_LIMIT_BYTES } from '../lib/storage/detect.js';
import {
  RAM_POOL_BUDGET_BYTES,
  SMALL_FILE_RAM_LIMIT_BYTES,
  selectReceiverStorageTier,
} from '../lib/transfer-pipeline.js';
import {
  BENCHMARK_FILE_INDEX,
  sanitizeFilename,
} from '../lib/transfer-protocol.js';
import type { StorageBackendKind } from '../types/transfer.js';

interface SyncAccessHandleLike {
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  flush(): void;
  close(): void;
  getSize(): number;
}

interface OpfsFileHandleLike extends FileSystemFileHandle {
  createSyncAccessHandle?: () => Promise<SyncAccessHandleLike>;
}

interface WorkerScope {
  onmessage: ((event: MessageEvent<ReceiverWorkerCommand>) => void) | null;
  postMessage(message: ReceiverWorkerEvent, transfer?: Transferable[]): void;
}

const ctx = self as unknown as WorkerScope;

/** Unwritten bytes at which the sender is asked to hold, and at which it may continue. */
const DISK_BACKLOG_HIGH_BYTES = 64 * 1024 * 1024;
const DISK_BACKLOG_LOW_BYTES = 16 * 1024 * 1024;
const MIN_OPEN_BLOCKS = 6;
/** The most a `sync-status` message may carry. */
const MAX_REPORTED_RANGES = 512;
const PROGRESS_EMIT_INTERVAL_MS = 250;
const LAN_TELEMETRY_INTERVAL_MS = 250;
const MAX_EARLY_CHUNKS = 8192;
/** How much newly settled data is worth telling the page about. */
const INTAKE_REPORT_STEP_BYTES = 1024 * 1024;
const DEFAULT_EARLY_MAX_BYTES = 64 * 1024 * 1024;

let configuredSessionId = 's0';
let configuredSmallFileRamLimitBytes = SMALL_FILE_RAM_LIMIT_BYTES;
let configuredRamPoolBudgetBytes = RAM_POOL_BUDGET_BYTES;
let configuredEarlyArrivalMaxBytes = DEFAULT_EARLY_MAX_BYTES;
let configuredMaxActiveMerkleBlocks = 4;

export interface ReceiverLanLaneSnapshot {
  laneId: number;
  state: 'connecting' | 'open' | 'closed';
  bytesReceived: number;
  error?: string;
}

export type ReceiverWorkerCommand =
  | {
      type: 'configure';
      sessionId?: string;
      readSlabBytes: number;
      smallFileRamLimitBytes: number;
      ramPoolBudgetBytes: number;
      earlyArrivalMaxBytes: number;
      maxActiveMerkleBlocks?: number;
    }
  | { type: 'cleanup-stale-opfs'; activeSessionIds?: string[] }
  | { type: 'delete-session-opfs'; sessionId?: string }
  | {
      type: 'open-file';
      fileIndex: number;
      fileId: string;
      name: string;
      size: number;
      mimeType: string;
      totalChunks: number;
      chunkSize: number;
      verifyIntegrity: boolean;
      fsaHandle?: FileSystemFileHandle;
      swStreamAvailable?: boolean;
      /** Browser storage is too small for this batch: stream it to Downloads instead. */
      preferSwStream?: boolean;
      lanBatchTag?: number;
    }
  | { type: 'set-lan-batch-tag'; batchTag: number | null }
  | { type: 'chunk'; frame: ArrayBuffer }
  | { type: 'chunk-batch'; frames: ArrayBuffer[] }
  | {
      type: 'lan-connect';
      roomId: string;
      sessionSecret: string;
      laneCount: number;
      slabBytes?: number;
      endpoint: PipeEndpoint;
    }
  | { type: 'lan-send-control'; json: string }
  | { type: 'lan-close' }
  | { type: 'query-status'; fileIndex: number; useLanSlabs?: boolean }
  | { type: 'flush-deferred-hashes' }
  | { type: 'reset-benchmark' }
  | { type: 'query-benchmark' }
  | { type: 'delete-opfs'; tempName: string }
  | { type: 'abort-file'; fileIndex: number }
  | { type: 'abort-all' }
  | { type: 'dispose' };

export type ReceiverWorkerEvent =
  | {
      type: 'file-opened';
      fileIndex: number;
      fileId: string;
      nextChunkIndex: number;
      storageBackend: StorageBackendKind;
      storageFallbackReason?: string;
    }
  | {
      type: 'sw-stream-chunk';
      fileIndex: number;
      fileId: string;
      offsetBytes: number;
      bytes: ArrayBuffer;
    }
  | {
      type: 'finalizing';
      fileIndex: number;
      fileId: string;
    }
  | {
      type: 'progress';
      fileIndex: number;
      fileId: string;
      bytesWritten: number;
      nextContiguousChunk: number;
      receivedCount: number;
    }
  | {
      type: 'file-status';
      fileIndex: number;
      nextChunkIndex: number;
      missingRanges: Array<[number, number]>;
      completed: boolean;
      isLanSlab?: boolean;
      slabSize?: number;
    }
  | { type: 'benchmark-progress'; bytesReceived: number }
  | {
      type: 'file-received-bytes';
      fileIndex: number;
      fileId: string;
      bytesWritten: number;
    }
  | {
      type: 'file-complete';
      fileIndex: number;
      fileId: string;
      sha256: string;
      hashScheme: HashScheme;
      verificationSkipped: boolean;
      bytesWritten: number;
      storageBackend: StorageBackendKind;
      savedDirectly: boolean;
      finalizeElapsedMs?: number;
      opfsTempName?: string;
      file?: Blob;
    }
  | {
      type: 'opfs-swept';
      removedCount: number;
      freedBytes: number;
    }
  | {
      type: 'lan-ready';
      openLanes: number;
      lanes: ReceiverLanLaneSnapshot[];
    }
  | {
      type: 'lan-lane-state';
      laneId: number;
      state: 'connecting' | 'open' | 'closed';
      error?: string;
    }
  | { type: 'lan-control'; json: string }
  /** Bytes of the frames posted so far that no longer sit in this worker's memory. */
  | { type: 'intake'; settledBytes: number }
  | {
      type: 'lan-telemetry';
      lanes: ReceiverLanLaneSnapshot[];
    }
  | {
      type: 'error';
      fileIndex: number | null;
      message: string;
    };

interface ActiveReceiverFile {
  fileIndex: number;
  fileId: string;
  name: string;
  size: number;
  mimeType: string;
  totalChunks: number;
  chunkSize: number;
  verifyIntegrity: boolean;
  tracker: ChunkTracker;
  lanSlabTracker: ChunkTracker | null;
  coverage: ByteIntervalTracker | null;
  lanSlabSize: number;
  /** Hashing for tiers that do not write whole blocks to disk. */
  merkle: BlockMerkleAccumulator | null;
  /** Hashes and writes whole 4 MB blocks (FSA and OPFS tiers). */
  assembler: BlockAssembler | null;
  bytesWritten: number;
  lastProgressEmitAt: number;
  backend: StorageBackendKind;

  // Fast contiguous RAM pool for small files
  ramBuffer?: Uint8Array<ArrayBuffer>;
  ramReservedBytes: number;

  // FSA direct disk stream (0 bytes in OPFS!)
  fsaHandle?: FileSystemFileHandle;
  fsaWritable?: FileSystemWritableFileStream;
  writeChain: Promise<void>;
  writeError: Error | null;

  // OPFS sync access handle inside /fluxdrop-temp/
  opfsDir?: OpfsDirLike;
  opfsHandle?: OpfsFileHandleLike;
  opfsSync?: SyncAccessHandleLike;
  opfsTempName?: string;

  // Sparse in-memory fallback (only <= 500 MB if both FSA and OPFS fail)
  memoryChunks: Map<number, Uint8Array<ArrayBuffer>>;
  memorySlabs: Map<number, Uint8Array<ArrayBuffer>>;
  storageFallbackReason?: string;
  lastByteReceivedAt: number | null;

  completing: boolean;
  failed: boolean;
  finalizePromise: Promise<void> | null;
}

interface CompletedFileRecord {
  fileId: string;
  nextChunkIndex: number;
  isLanSlab: boolean;
  slabSize: number;
}

type EarlyBufferedEntry =
  | { kind: 'chunk'; frame: ArrayBuffer }
  | { kind: 'slab'; frame: ArrayBuffer };

const files = new Map<number, ActiveReceiverFile>();
const completedFiles = new Map<number, CompletedFileRecord>();
const abortedFiles = new Set<number>();
const fileAbortGen = new Map<number, number>();
const fileChains = new Map<number, Promise<void>>();
const openingOpfsNames = new Set<string>();

const earlyEntriesByFile = new Map<number, EarlyBufferedEntry[]>();
let earlyEntryCount = 0;
let earlyEntryBytes = 0;
let lastEarlyDropWarnAt = 0;

let ramPoolUsedBytes = 0;
let pendingOpenCount = 0;

let benchmarkBytesReceived = 0;
let lastBenchmarkEmitAt = 0;

let batchEpoch = 0;

// ---------- Direct Worker LAN TCP Turbo Receiver State ----------
interface WorkerRxLanLane {
  laneId: number;
  ws: WebSocket;
  state: 'connecting' | 'open' | 'closed';
  bytesReceived: number;
  error?: string;
  controlChain: Promise<void>;
}

let diskBacklogBytes = 0;
let intakeBytes = 0;
let reportedSettledBytes = 0;
let holdRequested = false;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

let lanEpoch = 0;
let lanCipher: LanFrameCipher | null = null;
let lanLanes = new Map<number, WorkerRxLanLane>();
let lanQuicSession: WebTransport | null = null;
let quicBytesReceived = 0;
let lanSlabSize = LAN_SLAB_MAX_BYTES;
let expectedLanBatchTag: number | null = null;
let lanLastTelemetryMs = 0;

function randomSuffix(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function isOpenCancelled(fileIndex: number, epoch: number, fileGen: number): boolean {
  return epoch !== batchEpoch || (fileAbortGen.get(fileIndex) ?? 0) !== fileGen;
}

function releaseRamPool(state: ActiveReceiverFile): void {
  state.ramBuffer = undefined;
  if (state.ramReservedBytes > 0) {
    ramPoolUsedBytes = Math.max(0, ramPoolUsedBytes - state.ramReservedBytes);
    state.ramReservedBytes = 0;
  }
}

function runForFile(fileIndex: number, task: () => Promise<void>): void {
  const prev = fileChains.get(fileIndex) ?? Promise.resolve();
  const next = prev
    .then(task)
    .catch((err) => {
      console.error('[FluxDrop][ReceiverWorker] file lifecycle error:', { fileIndex, error: err });
    })
    .finally(() => {
      if (fileChains.get(fileIndex) === next) {
        fileChains.delete(fileIndex);
      }
    });
  fileChains.set(fileIndex, next);
}

function bufferEarlyEntry(fileIndex: number, entry: EarlyBufferedEntry): void {
  if (
    earlyEntryCount >= MAX_EARLY_CHUNKS ||
    earlyEntryBytes + entry.frame.byteLength > configuredEarlyArrivalMaxBytes
  ) {
    const now = performance.now();
    if (now - lastEarlyDropWarnAt >= 1000) {
      lastEarlyDropWarnAt = now;
      console.warn('[FluxDrop][ReceiverWorker] Early arrival buffer full; dropping frame:', {
        fileIndex,
        earlyEntryCount,
        earlyEntryBytes,
      });
    }
    return;
  }
  let queue = earlyEntriesByFile.get(fileIndex);
  if (!queue) {
    queue = [];
    earlyEntriesByFile.set(fileIndex, queue);
  }
  queue.push(entry);
  earlyEntryCount += 1;
  earlyEntryBytes += entry.frame.byteLength;
}

function takeEarlyEntries(fileIndex: number): EarlyBufferedEntry[] {
  const queue = earlyEntriesByFile.get(fileIndex);
  if (!queue || queue.length === 0) return [];
  earlyEntriesByFile.delete(fileIndex);
  let bytes = 0;
  for (const item of queue) bytes += item.frame.byteLength;
  earlyEntryCount = Math.max(0, earlyEntryCount - queue.length);
  earlyEntryBytes = Math.max(0, earlyEntryBytes - bytes);
  return queue;
}

function clearEarlyEntries(fileIndex: number): void {
  if (takeEarlyEntries(fileIndex).length > 0) reportIntake();
}

function clearAllEarlyEntries(): void {
  earlyEntriesByFile.clear();
  earlyEntryCount = 0;
  earlyEntryBytes = 0;
  reportIntake();
}

function snapshotLanLanes(): ReceiverLanLaneSnapshot[] {
  return [...lanLanes.values()]
    .sort((a, b) => a.laneId - b.laneId)
    .map((lane) => ({
      laneId: lane.laneId,
      state: lane.state,
      bytesReceived: lane.bytesReceived,
      ...(lane.error ? { error: lane.error } : {}),
    }));
}

function emitLanTelemetry(force = false): void {
  const now = performance.now();
  if (!force && now - lanLastTelemetryMs < LAN_TELEMETRY_INTERVAL_MS) return;
  lanLastTelemetryMs = now;
  if (lanQuicSession) {
    const report: PipeDeliveryReport = {
      type: 'pipe-delivered',
      webtransport: quicBytesReceived,
      websocket: [...lanLanes.values()].reduce((sum, lane) => sum + lane.bytesReceived, 0),
    };
    sendLanControl(JSON.stringify(report));
  }
  ctx.postMessage({
    type: 'lan-telemetry',
    lanes: snapshotLanLanes(),
  });
}

function closeLanSockets(): void {
  lanEpoch += 1;
  expectedLanBatchTag = null;
  for (const lane of lanLanes.values()) {
    lane.state = 'closed';
    lane.ws.onopen = null;
    lane.ws.onmessage = null;
    lane.ws.onerror = null;
    lane.ws.onclose = null;
    try {
      lane.ws.close(1000, 'WORKER_CLOSED');
    } catch {
      // Ignore.
    }
  }
  lanLanes.clear();
  lanCipher = null;
  holdRequested = false;
  quicBytesReceived = 0;
  try {
    lanQuicSession?.close();
  } catch {
    // Already closed.
  }
  lanQuicSession = null;
}

function sendLanControl(json: string): void {
  const lane0 = lanLanes.get(0);
  const cipher = lanCipher;
  if (!lane0 || !cipher || lane0.state !== 'open' || lane0.ws.readyState !== PIPE_OPEN) return;
  const payload = textEncoder.encode(json);
  const epoch = lanEpoch;
  lane0.controlChain = lane0.controlChain
    .then(async () => {
      if (epoch !== lanEpoch || lane0.ws.readyState !== PIPE_OPEN) return;
      const packet = await cipher.encrypt(LAN_FRAME_CONTROL, 0, payload);
      if (epoch === lanEpoch && lane0.ws.readyState === PIPE_OPEN) lane0.ws.send(packet);
    })
    .catch(() => {});
}

/** Lets the page see how far behind this worker is, so it can slow a WebRTC sender down. */
function reportIntake(): void {
  const settledBytes = Math.max(0, intakeBytes - diskBacklogBytes - earlyEntryBytes);
  if (Math.abs(settledBytes - reportedSettledBytes) < INTAKE_REPORT_STEP_BYTES) return;
  reportedSettledBytes = settledBytes;
  ctx.postMessage({ type: 'intake', settledBytes });
}

/** Browsers cannot stop reading a WebSocket, so a slow disk has to slow the sender instead. */
function trackDiskBacklog(deltaBytes: number): void {
  diskBacklogBytes = Math.max(0, diskBacklogBytes + deltaBytes);
  if (deltaBytes < 0) reportIntake();
  if (!holdRequested && diskBacklogBytes >= DISK_BACKLOG_HIGH_BYTES) {
    holdRequested = true;
    sendLanControl(PIPE_HOLD_ON);
  } else if (holdRequested && diskBacklogBytes <= DISK_BACKLOG_LOW_BYTES) {
    holdRequested = false;
    sendLanControl(PIPE_HOLD_OFF);
  }
}

async function closeAndDiscard(state: ActiveReceiverFile): Promise<void> {
  state.failed = true;
  state.merkle?.clear();
  state.merkle = null;
  state.assembler?.clear();
  state.assembler = null;
  releaseRamPool(state);
  state.memoryChunks.clear();
  state.memorySlabs.clear();

  try {
    await state.writeChain;
  } catch {
    // Ignore errors from earlier writes during abort.
  }

  if (state.fsaWritable) {
    try {
      await state.fsaWritable.abort();
    } catch {
      // Ignore.
    }
    state.fsaWritable = undefined;
  }

  if (state.opfsSync) {
    try {
      state.opfsSync.close();
    } catch {
      // Ignore.
    }
    state.opfsSync = undefined;
  }

  if (state.opfsTempName) {
    openingOpfsNames.delete(state.opfsTempName);
  }

  if (state.opfsDir && state.opfsTempName) {
    try {
      await state.opfsDir.removeEntry(state.opfsTempName);
    } catch {
      // Ignore.
    }
    state.opfsTempName = undefined;
  }
}

function failState(state: ActiveReceiverFile, message: string): void {
  if (state.failed) return;
  state.failed = true;
  state.merkle?.clear();
  state.merkle = null;
  releaseRamPool(state);
  if (files.get(state.fileIndex) === state) {
    files.delete(state.fileIndex);
  }
  abortedFiles.add(state.fileIndex);
  clearEarlyEntries(state.fileIndex);
  console.error('[FluxDrop][ReceiverWorker] File failed:', {
    fileIndex: state.fileIndex,
    backend: state.backend,
    bytesWritten: state.bytesWritten,
    message,
  });
  void closeAndDiscard(state);
  ctx.postMessage({
    type: 'error',
    fileIndex: state.fileIndex,
    message,
  });
}

function emitFileComplete(
  state: ActiveReceiverFile,
  sha256: string,
  hashScheme: HashScheme,
  verificationSkipped: boolean,
  file?: Blob,
  finalizeElapsedMs?: number,
): void {
  if (state.failed) return;
  if (files.get(state.fileIndex) === state) {
    files.delete(state.fileIndex);
  }
  const usedLanSlabs = Boolean(
    state.coverage || (state.lanSlabTracker && state.lanSlabTracker.receivedCount > 0),
  );
  completedFiles.set(state.fileIndex, {
    fileId: state.fileId,
    nextChunkIndex: usedLanSlabs
      ? (state.lanSlabTracker?.totalChunks ?? Math.ceil(state.size / Math.max(1, state.lanSlabSize)))
      : state.totalChunks,
    isLanSlab: usedLanSlabs,
    slabSize: state.lanSlabSize,
  });

  if (state.backend === 'fsa' || state.backend === 'sw-stream') {
    ctx.postMessage({
      type: 'file-complete',
      fileIndex: state.fileIndex,
      fileId: state.fileId,
      sha256,
      hashScheme,
      verificationSkipped,
      bytesWritten: state.bytesWritten,
      storageBackend: state.backend,
      savedDirectly: true,
      ...(finalizeElapsedMs !== undefined ? { finalizeElapsedMs } : {}),
    });
    return;
  }

  if (state.backend === 'opfs') {
    const opfsTempName = state.opfsTempName;
    ctx.postMessage({
      type: 'file-complete',
      fileIndex: state.fileIndex,
      fileId: state.fileId,
      sha256,
      hashScheme,
      verificationSkipped,
      bytesWritten: state.bytesWritten,
      storageBackend: 'opfs',
      savedDirectly: false,
      ...(finalizeElapsedMs !== undefined ? { finalizeElapsedMs } : {}),
      ...(opfsTempName ? { opfsTempName } : {}),
      ...(file ? { file } : {}),
    });
    return;
  }

  ctx.postMessage({
    type: 'file-complete',
    fileIndex: state.fileIndex,
    fileId: state.fileId,
    sha256,
    hashScheme,
    verificationSkipped,
    bytesWritten: state.bytesWritten,
    storageBackend: 'memory',
    savedDirectly: false,
    ...(finalizeElapsedMs !== undefined ? { finalizeElapsedMs } : {}),
    ...(file ? { file } : {}),
  });
}

function writeToDisk(
  state: ActiveReceiverFile,
  offset: number,
  bytes: Uint8Array<ArrayBuffer>,
): void | Promise<void> {
  if (state.failed) return;
  if (state.opfsSync) {
    // Synchronous: while this blocks, the socket's receive window closes by itself.
    try {
      const written = state.opfsSync.write(bytes, { at: offset });
      if (written !== bytes.byteLength) {
        throw new Error(
          `OPFS short write at offset ${offset}: expected ${bytes.byteLength} bytes, wrote ${written}.`,
        );
      }
    } catch (err) {
      failState(state, err instanceof Error ? err.message : 'OPFS disk write failed.');
    }
    return;
  }
  const writable = state.fsaWritable;
  if (!writable) return;
  trackDiskBacklog(bytes.byteLength);
  state.writeChain = state.writeChain
    .then(async () => {
      if (!state.failed) await writable.write({ type: 'write', position: offset, data: bytes });
    })
    .catch((err) => {
      const error = err instanceof Error ? err : new Error('Direct disk write failed.');
      state.writeError ??= error;
      failState(state, error.message);
    })
    .finally(() => trackDiskBacklog(-bytes.byteLength));
  return state.writeChain;
}

function finalizeFile(state: ActiveReceiverFile): Promise<void> {
  if (state.completing || state.failed) {
    return state.finalizePromise ?? Promise.resolve();
  }
  state.completing = true;
  const finalizeStartMs = state.lastByteReceivedAt ?? performance.now();
  const elapsedMs = () => Math.max(0, Math.round(performance.now() - finalizeStartMs));
  ctx.postMessage({
    type: 'finalizing',
    fileIndex: state.fileIndex,
    fileId: state.fileId,
  });

  const task = (async () => {
    try {
      const hardwareHash = isHardwareHashSupported();

      // Fast contiguous RAM-pool path (small files <= 8 MB desktop / 4 MB mobile).
      if (state.ramBuffer) {
        if (state.bytesWritten !== state.size) {
          throw new Error(
            `Byte count mismatch: expected ${state.size} bytes, wrote ${state.bytesWritten}.`,
          );
        }
        const buffer = state.ramBuffer;
        const blob = new Blob([buffer], { type: state.mimeType || 'application/octet-stream' });
        releaseRamPool(state);
        state.merkle?.clear();
        state.merkle = null;

        ctx.postMessage({
          type: 'file-received-bytes',
          fileIndex: state.fileIndex,
          fileId: state.fileId,
          bytesWritten: state.bytesWritten,
        });

        if (!state.verifyIntegrity) {
          emitFileComplete(state, '', 'merkle-4m', true, blob, elapsedMs());
          return;
        }
        if (!hardwareHash) {
          emitFileComplete(state, '', 'transport-only', true, blob, elapsedMs());
          return;
        }
        const sha256 = await computeBufferMerkleRootHex(buffer, MERKLE_BLOCK_BYTES);
        if (state.failed) return;
        emitFileComplete(state, sha256, 'merkle-4m', false, blob, elapsedMs());
        return;
      }

      state.assembler?.flush();
      await state.writeChain;
      if (state.writeError) throw state.writeError;
      if (state.failed) return;

      if (state.bytesWritten !== state.size) {
        throw new Error(
          `Byte count mismatch: expected ${state.size} bytes, wrote ${state.bytesWritten}.`,
        );
      }

      if (state.backend === 'fsa' && state.fsaWritable) {
        await state.fsaWritable.close();
        state.fsaWritable = undefined;
      }

      if (state.backend === 'opfs' && state.opfsSync) {
        // No fsync: this is a temp file read back through the same OS cache.
        const persistedSize = state.opfsSync.getSize();
        state.opfsSync.close();
        state.opfsSync = undefined;
        if (persistedSize !== state.size) {
          throw new Error(
            `OPFS size mismatch after flush: expected ${state.size} bytes, got ${persistedSize}.`,
          );
        }
      }

      if (state.failed) return;

      ctx.postMessage({
        type: 'file-received-bytes',
        fileIndex: state.fileIndex,
        fileId: state.fileId,
        bytesWritten: state.bytesWritten,
      });

      let outputFile: Blob | undefined;
      if (state.backend === 'opfs' && state.opfsHandle) {
        outputFile = await state.opfsHandle.getFile();
        if (state.failed) return;
        if (outputFile.size !== state.size) {
          throw new Error(
            `Persisted OPFS file size mismatch: expected ${state.size} bytes, found ${outputFile.size}.`,
          );
        }
      } else if (state.backend === 'memory') {
        if (state.size > SAFE_MEMORY_LIMIT_BYTES) {
          state.memoryChunks.clear();
          state.memorySlabs.clear();
          throw new Error(
            'Refusing to assemble file over 500 MB in browser memory. Open over HTTPS or localhost for direct disk streaming.',
          );
        }
        const parts: BlobPart[] = [];
        if (state.memorySlabs.size > 0) {
          const orderedOffsets = Array.from(state.memorySlabs.keys()).sort((a, b) => a - b);
          for (const offset of orderedOffsets) {
            const slab = state.memorySlabs.get(offset);
            if (slab) parts.push(slab);
          }
          state.memorySlabs.clear();
        } else {
          for (let idx = 0; idx < state.totalChunks; idx += 1) {
            const part = state.memoryChunks.get(idx);
            if (!part) throw new Error(`Missing buffered chunk ${idx} while assembling file.`);
            parts.push(part);
          }
          state.memoryChunks.clear();
        }
        outputFile = new Blob(parts, { type: state.mimeType || 'application/octet-stream' });
      }

      if (!state.verifyIntegrity) {
        state.merkle?.clear();
        state.merkle = null;
        emitFileComplete(state, '', 'merkle-4m', true, outputFile, elapsedMs());
        return;
      }

      if (state.size === 0) {
        state.merkle?.clear();
        state.merkle = null;
        emitFileComplete(state, EMPTY_SHA256_HEX, 'merkle-4m', false, outputFile, elapsedMs());
        return;
      }

      if (!hardwareHash) {
        state.merkle?.clear();
        state.merkle = null;
        emitFileComplete(state, '', 'transport-only', true, outputFile, elapsedMs());
        return;
      }

      // Instant zero-readback Merkle root finalization (< 1 ms on 3 GB!).
      // Only reads back an individual 4 MB block if extreme out-of-order skew evicted it.
      const merkle = state.merkle;
      state.merkle = null;
      const readEvictedBlock = async (offset: number, length: number): Promise<Uint8Array> => {
        if (state.backend === 'fsa' && state.fsaHandle) {
          const file = await state.fsaHandle.getFile();
          const buf = await file.slice(offset, offset + length).arrayBuffer();
          return new Uint8Array(buf);
        }
        if (outputFile) {
          const buf = await outputFile.slice(offset, offset + length).arrayBuffer();
          return new Uint8Array(buf);
        }
        throw new Error('No file handle available to recover evicted Merkle block.');
      };

      let sha256: string;
      if (state.assembler) {
        sha256 = await state.assembler.finalizeRootHex(readEvictedBlock);
        state.assembler = null;
      } else if (merkle) {
        sha256 = await merkle.finalizeRootHex(readEvictedBlock);
      } else {
        const fallback = new BlockMerkleAccumulator(state.size, 1, MERKLE_BLOCK_BYTES);
        sha256 = await fallback.finalizeRootHex(readEvictedBlock);
      }
      if (state.failed) return;
      emitFileComplete(state, sha256, 'merkle-4m', false, outputFile, elapsedMs());
    } catch (err) {
      const wasAborted = state.failed;
      await closeAndDiscard(state);
      if (files.get(state.fileIndex) === state) {
        files.delete(state.fileIndex);
      }
      if (!wasAborted) {
        abortedFiles.add(state.fileIndex);
        const message = err instanceof Error ? err.message : 'Failed to finalize received file.';
        console.error('[FluxDrop][ReceiverWorker] Finalize failed:', {
          fileIndex: state.fileIndex,
          backend: state.backend,
          bytesWritten: state.bytesWritten,
          message,
        });
        ctx.postMessage({ type: 'error', fileIndex: state.fileIndex, message });
      }
    } finally {
      state.finalizePromise = null;
    }
  })();

  state.finalizePromise = task;
  return task;
}

function replayEarlyEntries(state: ActiveReceiverFile): void {
  const buffered = takeEarlyEntries(state.fileIndex);
  if (buffered.length > 0) reportIntake();
  for (const item of buffered) {
    if (state.failed || state.completing) break;
    try {
      if (item.kind === 'slab') {
        const slab = decodeLanSlabFrame(item.frame);
        processDecodedSlab(state, slab.offsetBytes, slab.payload);
      } else {
        const decoded = decodeChunkFrame(item.frame);
        processDecodedChunk(state, decoded);
      }
    } catch (err) {
      failState(state, err instanceof Error ? err.message : 'Malformed buffered frame.');
      break;
    }
  }
}

async function openFile(
  cmd: Extract<ReceiverWorkerCommand, { type: 'open-file' }>,
  epoch: number,
  fileGen: number,
): Promise<void> {
  if (isOpenCancelled(cmd.fileIndex, epoch, fileGen)) return;

  pendingOpenCount += 1;
  try {
    if (
      !Number.isSafeInteger(cmd.totalChunks) ||
      cmd.totalChunks < 0 ||
      !Number.isSafeInteger(cmd.size) ||
      cmd.size < 0 ||
      !Number.isSafeInteger(cmd.chunkSize) ||
      cmd.chunkSize <= 0
    ) {
      throw new Error('Invalid file metadata received by receiver worker.');
    }

    const existing = files.get(cmd.fileIndex);
    if (existing && existing.fileId === cmd.fileId && !existing.failed) {
      ctx.postMessage({
        type: 'file-opened',
        fileIndex: existing.fileIndex,
        fileId: existing.fileId,
        nextChunkIndex: existing.tracker.nextContiguousChunk,
        storageBackend: existing.backend,
      });
      replayEarlyEntries(existing);
      return;
    }

    if (existing) {
      files.delete(cmd.fileIndex);
      await closeAndDiscard(existing);
      if (isOpenCancelled(cmd.fileIndex, epoch, fileGen)) return;
    }

    completedFiles.delete(cmd.fileIndex);

    // On Desktop Chromium when user picked a FileSystemFileHandle, prefer direct-to-disk FSA (0 bytes in OPFS!).
    const hasFsa = Boolean(cmd.fsaHandle);
    const tier = hasFsa
      ? 'fsa'
      : selectReceiverStorageTier(cmd.size, ramPoolUsedBytes, false, {
          smallFileLimitBytes: configuredSmallFileRamLimitBytes,
          ramPoolBudgetBytes: configuredRamPoolBudgetBytes,
        });

    let backend: StorageBackendKind = 'memory';
    let ramBuffer: Uint8Array<ArrayBuffer> | undefined;
    let ramReservedBytes = 0;
    let fsaHandle: FileSystemFileHandle | undefined;
    let fsaWritable: FileSystemWritableFileStream | undefined;
    let opfsDir: OpfsDirLike | undefined;
    let opfsHandle: OpfsFileHandleLike | undefined;
    let opfsSync: SyncAccessHandleLike | undefined;
    let opfsTempName: string | undefined;
    const fallbackReasons: string[] = [];

    if (tier === 'fsa' && cmd.fsaHandle) {
      try {
        const writable = await cmd.fsaHandle.createWritable();
        if (isOpenCancelled(cmd.fileIndex, epoch, fileGen)) {
          await writable.abort().catch(() => {});
          return;
        }
        fsaWritable = writable;
        fsaHandle = cmd.fsaHandle;
        backend = 'fsa';
      } catch (err) {
        const reason = `Direct disk access failed (${err instanceof Error ? err.message : String(err)})`;
        fallbackReasons.push(reason);
        console.warn('[FluxDrop][ReceiverWorker] FSA open failed, falling back to OPFS:', err);
        backend = 'memory';
      }
    } else if (!hasFsa && cmd.size > SAFE_MEMORY_LIMIT_BYTES) {
      fallbackReasons.push('Direct disk picker unavailable or skipped');
    }

    if (!fsaWritable && tier === 'ram-pool') {
      try {
        ramBuffer = new Uint8Array(cmd.size);
        ramReservedBytes = cmd.size;
        ramPoolUsedBytes += ramReservedBytes;
        backend = 'memory';
      } catch {
        ramBuffer = undefined;
        ramReservedBytes = 0;
      }
    }

    if (!fsaWritable && !ramBuffer && backend === 'memory' && !cmd.preferSwStream) {
      const tempResult = await getFluxDropTempDirWithReason(undefined, true);
      if (isOpenCancelled(cmd.fileIndex, epoch, fileGen)) return;
      const tempDir = tempResult.dir;
      if (!tempDir) {
        const reason = tempResult.reason ?? 'OPFS disk buffer unavailable';
        fallbackReasons.push(reason);
        console.warn('[FluxDrop][ReceiverWorker] OPFS directory unavailable:', reason);
      } else {
        const candidateName = buildSessionTempName(
          configuredSessionId,
          cmd.fileIndex,
          randomSuffix(),
        );
        openingOpfsNames.add(candidateName);
        try {
          const handle = (await tempDir.getFileHandle(candidateName, { create: true })) as OpfsFileHandleLike;
          if (isOpenCancelled(cmd.fileIndex, epoch, fileGen)) {
            await tempDir.removeEntry(candidateName).catch(() => {});
            openingOpfsNames.delete(candidateName);
            return;
          }
          if (typeof handle.createSyncAccessHandle === 'function') {
            const sync = await handle.createSyncAccessHandle();
            if (isOpenCancelled(cmd.fileIndex, epoch, fileGen)) {
              try {
                sync.close();
              } catch {
                // Ignore.
              }
              await tempDir.removeEntry(candidateName).catch(() => {});
              openingOpfsNames.delete(candidateName);
              return;
            }
            opfsSync = sync;
            opfsDir = tempDir;
            opfsHandle = handle;
            opfsTempName = candidateName;
            backend = 'opfs';
          } else {
            const reason = 'OPFS createSyncAccessHandle unsupported in this browser context';
            fallbackReasons.push(reason);
            console.warn('[FluxDrop][ReceiverWorker]', reason);
            await tempDir.removeEntry(candidateName).catch(() => {});
            openingOpfsNames.delete(candidateName);
          }
        } catch (err) {
          const reason = `OPFS open failed (${err instanceof Error ? err.message : String(err)})`;
          fallbackReasons.push(reason);
          console.warn('[FluxDrop][ReceiverWorker] OPFS open failed:', err);
          await tempDir.removeEntry(candidateName).catch(() => {});
          openingOpfsNames.delete(candidateName);
        }
      }
    }

    const storageFallbackReason =
      backend === 'memory' && !ramBuffer && fallbackReasons.length > 0
        ? fallbackReasons.join('; ')
        : undefined;

    // Tier 3: Service Worker zero-RAM Direct-to-Downloads stream (e.g., Firefox Private / Incognito).
    if (backend === 'memory' && !ramBuffer && cmd.swStreamAvailable === true) {
      backend = 'sw-stream';
    }

    // Hard safety block: NEVER silently hold files > 500 MB in Browser memory RAM.
    if (backend === 'memory' && !ramBuffer && cmd.size > SAFE_MEMORY_LIMIT_BYTES) {
      if (isOpenCancelled(cmd.fileIndex, epoch, fileGen)) return;
      clearEarlyEntries(cmd.fileIndex);
      abortedFiles.add(cmd.fileIndex);
      const detail = storageFallbackReason ?? 'Disk streaming unavailable';
      const message = /SecurityError/i.test(detail)
        ? 'Private/Incognito browsing or strict site-storage settings blocked browser temp storage.'
        : `Open over HTTPS or localhost to stream files over 500 MB directly to disk without freezing. (${detail})`;
      console.error('[FluxDrop][ReceiverWorker] Blocked >500 MB in-memory fallback:', {
        fileIndex: cmd.fileIndex,
        size: cmd.size,
        detail,
      });
      ctx.postMessage({ type: 'error', fileIndex: cmd.fileIndex, message });
      return;
    }

    if (isOpenCancelled(cmd.fileIndex, epoch, fileGen)) {
      if (ramReservedBytes > 0) {
        ramPoolUsedBytes = Math.max(0, ramPoolUsedBytes - ramReservedBytes);
      }
      if (fsaWritable) await fsaWritable.abort().catch(() => {});
      if (opfsSync) {
        try {
          opfsSync.close();
        } catch {
          // Ignore.
        }
      }
      if (opfsDir && opfsTempName) {
        await opfsDir.removeEntry(opfsTempName).catch(() => {});
        openingOpfsNames.delete(opfsTempName);
      }
      return;
    }

    const totalSlabs = cmd.size > 0 ? Math.ceil(cmd.size / lanSlabSize) : 0;
    const verifyIntegrity = cmd.verifyIntegrity !== false;

    const state: ActiveReceiverFile = {
      fileIndex: cmd.fileIndex,
      fileId: cmd.fileId,
      name: sanitizeFilename(cmd.name),
      size: cmd.size,
      mimeType: cmd.mimeType || 'application/octet-stream',
      totalChunks: cmd.totalChunks,
      chunkSize: cmd.chunkSize,
      verifyIntegrity,
      tracker: new ChunkTracker(cmd.totalChunks),
      lanSlabTracker: totalSlabs > 0 ? new ChunkTracker(totalSlabs) : null,
      coverage: null,
      lanSlabSize,
      assembler: null,
      merkle:
        verifyIntegrity && !ramBuffer && backend !== 'fsa' && backend !== 'opfs' && cmd.size > 0 && isHardwareHashSupported()
          ? new BlockMerkleAccumulator(
              cmd.size,
              configuredMaxActiveMerkleBlocks,
              MERKLE_BLOCK_BYTES,
            )
          : null,
      bytesWritten: 0,
      lastProgressEmitAt: performance.now(),
      backend,
      ramBuffer,
      ramReservedBytes,
      fsaHandle,
      fsaWritable,
      writeChain: Promise.resolve(),
      writeError: null,
      opfsDir,
      opfsHandle,
      opfsSync,
      opfsTempName,
      memoryChunks: new Map(),
      memorySlabs: new Map(),
      ...(storageFallbackReason ? { storageFallbackReason } : {}),
      lastByteReceivedAt: cmd.size === 0 ? performance.now() : null,
      completing: false,
      failed: false,
      finalizePromise: null,
    };

    if (backend === 'fsa' || backend === 'opfs') {
      state.assembler = new BlockAssembler(cmd.size, {
        maxOpenBlocks: Math.max(MIN_OPEN_BLOCKS, configuredMaxActiveMerkleBlocks * 2),
        hash: verifyIntegrity && isHardwareHashSupported(),
        write: (offset, bytes) => writeToDisk(state, offset, bytes),
        ...(opfsSync
          ? {
              readWritten: (offset: number, length: number) => {
                const bytes = new Uint8Array(length);
                opfsSync.read(bytes, { at: offset });
                return bytes;
              },
            }
          : {}),
      });
    }

    files.set(state.fileIndex, state);
    if (opfsTempName) {
      openingOpfsNames.delete(opfsTempName);
    }

    ctx.postMessage({
      type: 'file-opened',
      fileIndex: state.fileIndex,
      fileId: state.fileId,
      nextChunkIndex: 0,
      storageBackend: backend,
      ...(storageFallbackReason ? { storageFallbackReason } : {}),
    });

    if (state.size === 0 || state.totalChunks === 0) {
      clearEarlyEntries(state.fileIndex);
      void finalizeFile(state);
      return;
    }

    replayEarlyEntries(state);
  } catch (err) {
    if (isOpenCancelled(cmd.fileIndex, epoch, fileGen)) return;
    clearEarlyEntries(cmd.fileIndex);
    console.error('[FluxDrop][ReceiverWorker] openFile failed:', err);
    ctx.postMessage({
      type: 'error',
      fileIndex: cmd.fileIndex,
      message: err instanceof Error ? err.message : 'Unable to prepare storage for incoming file.',
    });
  } finally {
    pendingOpenCount = Math.max(0, pendingOpenCount - 1);
  }
}

function ensureCoverage(state: ActiveReceiverFile): ByteIntervalTracker {
  if (state.coverage) return state.coverage;
  const cov = new ByteIntervalTracker(state.size);
  if (state.tracker.receivedCount > 0) {
    cov.seedFromChunkTracker(state.tracker, state.chunkSize);
  }
  if (state.lanSlabTracker && state.lanSlabTracker.receivedCount > 0) {
    cov.seedFromChunkTracker(state.lanSlabTracker, state.lanSlabSize);
  }
  // If memory fallback accumulated WebRTC chunks before switching to Cloud Pipe slabs,
  // migrate them into memorySlabs so finalizeFile() sees every byte in exact order.
  if (state.backend === 'memory' && state.memoryChunks.size > 0) {
    for (const [chunkIdx, buf] of state.memoryChunks) {
      state.memorySlabs.set(chunkIdx * state.chunkSize, buf);
    }
    state.memoryChunks.clear();
  }
  state.bytesWritten = cov.coveredBytes;
  state.coverage = cov;
  return cov;
}

function syncActiveFilesLanSlabSize(newSlabSize: number): void {
  for (const state of files.values()) {
    if (state.failed || state.completing) continue;
    if ((state.lanSlabTracker?.receivedCount ?? 0) === 0) {
      state.lanSlabSize = newSlabSize;
      state.lanSlabTracker = state.size > 0 ? new ChunkTracker(Math.ceil(state.size / newSlabSize)) : null;
      if (state.tracker.receivedCount > 0) {
        ensureCoverage(state);
      }
    }
  }
}

function writePayloadAt(state: ActiveReceiverFile, offsetBytes: number, payload: Uint8Array, chunkIndex?: number): boolean {
  if (state.ramBuffer) {
    state.ramBuffer.set(payload, offsetBytes);
    return true;
  }
  if (state.backend === 'sw-stream') {
    try {
      const owned = new Uint8Array(payload.byteLength);
      owned.set(payload);
      ctx.postMessage(
        {
          type: 'sw-stream-chunk',
          fileIndex: state.fileIndex,
          fileId: state.fileId,
          offsetBytes,
          bytes: owned.buffer,
        },
        [owned.buffer],
      );
      return true;
    } catch (err) {
      failState(
        state,
        err instanceof Error ? err.message : 'Unable to forward streaming download chunk.',
      );
      return false;
    }
  }
  if (state.assembler) {
    state.assembler.push(offsetBytes, payload);
    return !state.failed;
  }
  const copy = new Uint8Array(payload.byteLength);
  copy.set(payload);
  if (state.coverage === null && chunkIndex !== undefined) {
    state.memoryChunks.set(chunkIndex, copy);
  } else {
    state.memorySlabs.set(offsetBytes, copy);
  }
  return true;
}

function processDecodedChunk(state: ActiveReceiverFile, decoded: DecodedChunkFrame): void {
  if (state.failed || state.completing) return;
  if (decoded.chunkIndex >= state.totalChunks) {
    failState(state, 'Received chunk index out of bounds.');
    return;
  }

  const offset = decoded.chunkIndex * state.chunkSize;
  if (offset + decoded.payloadLength > state.size) {
    failState(state, 'Received chunk exceeds declared file size.');
    return;
  }

  const useMixedCoverage =
    state.coverage !== null || (state.lanSlabTracker?.receivedCount ?? 0) > 0;
  if (useMixedCoverage) {
    const cov = ensureCoverage(state);
    const uncovered = cov.markRange(offset, offset + decoded.payloadLength);
    if (uncovered.length === 0) return;
    state.tracker.markReceived(decoded.chunkIndex);
    for (let i = 0; i < uncovered.length; i += 1) {
      const [uStart, uEnd] = uncovered[i]!;
      const slice =
        uStart === offset && uEnd === offset + decoded.payloadLength
          ? decoded.payload
          : decoded.payload.subarray(uStart - offset, uEnd - offset);
      state.bytesWritten += slice.byteLength;
      if (state.merkle) {
        state.merkle.pushSlice(uStart, slice);
      }
      if (!writePayloadAt(state, uStart, slice)) return;
    }
    const now = performance.now();
    if (now - state.lastProgressEmitAt >= PROGRESS_EMIT_INTERVAL_MS || cov.isComplete) {
      state.lastProgressEmitAt = now;
      ctx.postMessage({
        type: 'progress',
        fileIndex: state.fileIndex,
        fileId: state.fileId,
        bytesWritten: state.bytesWritten,
        nextContiguousChunk: Math.floor(cov.contiguousPrefixEnd / Math.max(1, state.lanSlabSize)),
        receivedCount: state.lanSlabTracker?.receivedCount ?? state.tracker.receivedCount,
      });
    }
    if (cov.isComplete) {
      state.lastByteReceivedAt = now;
      void finalizeFile(state);
    }
    return;
  }

  if (!state.tracker.markReceived(decoded.chunkIndex)) return;

  state.bytesWritten += decoded.payloadLength;
  if (state.merkle) {
    state.merkle.pushSlice(offset, decoded.payload);
  }

  if (!writePayloadAt(state, offset, decoded.payload, decoded.chunkIndex)) return;

  const now = performance.now();
  if (now - state.lastProgressEmitAt >= PROGRESS_EMIT_INTERVAL_MS || state.tracker.isComplete) {
    state.lastProgressEmitAt = now;
    ctx.postMessage({
      type: 'progress',
      fileIndex: state.fileIndex,
      fileId: state.fileId,
      bytesWritten: state.bytesWritten,
      nextContiguousChunk: state.tracker.nextContiguousChunk,
      receivedCount: state.tracker.receivedCount,
    });
  }

  if (state.tracker.isComplete) {
    state.lastByteReceivedAt = performance.now();
    void finalizeFile(state);
  }
}

function processDecodedSlab(
  state: ActiveReceiverFile,
  offsetBytes: number,
  payload: Uint8Array,
): void {
  if (state.failed || state.completing) return;
  if (offsetBytes < 0 || offsetBytes + payload.byteLength > state.size) {
    failState(state, 'Received LAN slab exceeds declared file size.');
    return;
  }

  const needsCoverage =
    state.coverage !== null ||
    state.tracker.receivedCount > 0 ||
    offsetBytes % state.lanSlabSize !== 0;

  if (needsCoverage) {
    const cov = ensureCoverage(state);
    const uncovered = cov.markRange(offsetBytes, offsetBytes + payload.byteLength);
    if (uncovered.length === 0) return;

    if (state.lanSlabTracker && offsetBytes % state.lanSlabSize === 0) {
      const expectedLen = Math.min(state.lanSlabSize, state.size - offsetBytes);
      if (payload.byteLength >= expectedLen) {
        state.lanSlabTracker.markReceived(Math.floor(offsetBytes / state.lanSlabSize));
      }
    }

    for (let i = 0; i < uncovered.length; i += 1) {
      const [uStart, uEnd] = uncovered[i]!;
      const slice =
        uStart === offsetBytes && uEnd === offsetBytes + payload.byteLength
          ? payload
          : payload.subarray(uStart - offsetBytes, uEnd - offsetBytes);
      state.bytesWritten += slice.byteLength;
      if (state.merkle) {
        state.merkle.pushSlice(uStart, slice);
      }
      if (!writePayloadAt(state, uStart, slice)) return;
    }

    const now = performance.now();
    if (now - state.lastProgressEmitAt >= PROGRESS_EMIT_INTERVAL_MS || cov.isComplete) {
      state.lastProgressEmitAt = now;
      ctx.postMessage({
        type: 'progress',
        fileIndex: state.fileIndex,
        fileId: state.fileId,
        bytesWritten: state.bytesWritten,
        nextContiguousChunk: Math.floor(cov.contiguousPrefixEnd / Math.max(1, state.lanSlabSize)),
        receivedCount: state.lanSlabTracker?.receivedCount ?? 0,
      });
    }

    if (cov.isComplete) {
      state.lastByteReceivedAt = now;
      void finalizeFile(state);
    }
    return;
  }

  // Deduplicate exact slab indices when aligned to lanSlabSize.
  if (state.lanSlabTracker && offsetBytes % state.lanSlabSize === 0) {
    const slabIdx = Math.floor(offsetBytes / state.lanSlabSize);
    if (!state.lanSlabTracker.markReceived(slabIdx)) return;
  }

  state.bytesWritten += payload.byteLength;
  if (state.merkle) {
    state.merkle.pushSlice(offsetBytes, payload);
  }

  if (!writePayloadAt(state, offsetBytes, payload)) return;

  const complete = state.bytesWritten >= state.size || (state.lanSlabTracker?.isComplete ?? false);
  const now = performance.now();
  if (now - state.lastProgressEmitAt >= PROGRESS_EMIT_INTERVAL_MS || complete) {
    state.lastProgressEmitAt = now;
    ctx.postMessage({
      type: 'progress',
      fileIndex: state.fileIndex,
      fileId: state.fileId,
      bytesWritten: state.bytesWritten,
      nextContiguousChunk:
        state.lanSlabTracker?.nextContiguousChunk ??
        Math.floor(state.bytesWritten / Math.max(1, state.chunkSize)),
      receivedCount: state.lanSlabTracker?.receivedCount ?? 0,
    });
  }

  if (complete) {
    state.lastByteReceivedAt = now;
    void finalizeFile(state);
  }
}

function handleChunkFrame(frame: ArrayBuffer): void {
  if (isCompressedChunkFrame(frame)) {
    let comp;
    try {
      comp = decodeCompressedChunkFrame(frame);
    } catch (err) {
      ctx.postMessage({
        type: 'error',
        fileIndex: null,
        message: err instanceof Error ? err.message : 'Malformed compressed chunk frame.',
      });
      return;
    }
    const epoch = batchEpoch;
    if (completedFiles.has(comp.fileIndex) || abortedFiles.has(comp.fileIndex)) {
      return;
    }
    void decompressDeflateRaw(comp.compressedPayload).then(
      (rawBytes) => {
        if (epoch !== batchEpoch) return;
        const state = files.get(comp.fileIndex);
        if (!state) {
          if (completedFiles.has(comp.fileIndex) || abortedFiles.has(comp.fileIndex)) {
            return;
          }
          const rawChunkFrame = encodeChunkFrame(comp.fileIndex, comp.chunkIndex, rawBytes);
          bufferEarlyEntry(comp.fileIndex, { kind: 'chunk', frame: rawChunkFrame });
          return;
        }
        processDecodedChunk(state, {
          fileIndex: comp.fileIndex,
          chunkIndex: comp.chunkIndex,
          payloadLength: rawBytes.byteLength,
          payload: rawBytes,
        });
      },
      (err) => {
        if (epoch !== batchEpoch) return;
        ctx.postMessage({
          type: 'error',
          fileIndex: comp.fileIndex,
          message: err instanceof Error ? err.message : 'Failed to decompress chunk.',
        });
      },
    );
    return;
  }

  let decoded: DecodedChunkFrame;
  try {
    decoded = decodeChunkFrame(frame);
  } catch (err) {
    ctx.postMessage({
      type: 'error',
      fileIndex: null,
      message: err instanceof Error ? err.message : 'Malformed binary chunk frame.',
    });
    return;
  }

  if (decoded.fileIndex === BENCHMARK_FILE_INDEX) {
    benchmarkBytesReceived += decoded.payloadLength;
    const now = performance.now();
    if (now - lastBenchmarkEmitAt >= PROGRESS_EMIT_INTERVAL_MS) {
      lastBenchmarkEmitAt = now;
      ctx.postMessage({ type: 'benchmark-progress', bytesReceived: benchmarkBytesReceived });
    }
    return;
  }

  const state = files.get(decoded.fileIndex);
  if (!state) {
    if (completedFiles.has(decoded.fileIndex) || abortedFiles.has(decoded.fileIndex)) return;
    bufferEarlyEntry(decoded.fileIndex, { kind: 'chunk', frame });
    return;
  }

  processDecodedChunk(state, decoded);
}

function handleSlabFrame(frame: ArrayBuffer): void {
  let slab;
  try {
    slab = decodeLanSlabFrame(frame);
  } catch (err) {
    ctx.postMessage({
      type: 'error',
      fileIndex: null,
      message: err instanceof Error ? err.message : 'Malformed LAN slab frame.',
    });
    return;
  }

  if (slab.fileIndex === BENCHMARK_FILE_INDEX) {
    benchmarkBytesReceived += slab.payloadLength;
    const now = performance.now();
    if (now - lastBenchmarkEmitAt >= PROGRESS_EMIT_INTERVAL_MS) {
      lastBenchmarkEmitAt = now;
      ctx.postMessage({ type: 'benchmark-progress', bytesReceived: benchmarkBytesReceived });
    }
    return;
  }

  const state = files.get(slab.fileIndex);
  if (!state) {
    if (completedFiles.has(slab.fileIndex) || abortedFiles.has(slab.fileIndex)) return;
    bufferEarlyEntry(slab.fileIndex, { kind: 'slab', frame });
    return;
  }

  processDecodedSlab(state, slab.offsetBytes, slab.payload);
}

function handleCompressedSlabFrame(frame: ArrayBuffer): void {
  let slab;
  try {
    slab = decodeCompressedLanSlabFrame(frame);
  } catch (err) {
    ctx.postMessage({
      type: 'error',
      fileIndex: null,
      message: err instanceof Error ? err.message : 'Malformed compressed LAN slab frame.',
    });
    return;
  }
  const epoch = lanEpoch;
  const bEpoch = batchEpoch;
  const bTag = expectedLanBatchTag;
  void decompressDeflateRaw(slab.compressedPayload).then(
    (rawBytes) => {
      if (epoch !== lanEpoch || bEpoch !== batchEpoch) return;
      if (bTag !== null && expectedLanBatchTag !== bTag) return;
      const state = files.get(slab.fileIndex);
      if (!state) {
        if (completedFiles.has(slab.fileIndex) || abortedFiles.has(slab.fileIndex)) return;
        const rawFrame = new ArrayBuffer(16 + rawBytes.byteLength);
        const view = new DataView(rawFrame);
        const high = Math.floor(slab.offsetBytes / 0x1_0000_0000) >>> 0;
        const low = slab.offsetBytes >>> 0;
        view.setUint32(0, slab.fileIndex >>> 0, false);
        view.setUint32(4, high, false);
        view.setUint32(8, low, false);
        view.setUint32(12, rawBytes.byteLength >>> 0, false);
        new Uint8Array(rawFrame, 16).set(rawBytes);
        bufferEarlyEntry(slab.fileIndex, { kind: 'slab', frame: rawFrame });
        return;
      }
      processDecodedSlab(state, slab.offsetBytes, rawBytes);
    },
    (err) => {
      if (epoch !== lanEpoch || bEpoch !== batchEpoch) return;
      ctx.postMessage({
        type: 'error',
        fileIndex: slab.fileIndex,
        message: err instanceof Error ? err.message : 'Failed to decompress stream slab.',
      });
    },
  );
}

/** Decrypts one packet off-thread, then routes it. Packets of one lane may finish out of order. */
function receiveLanPacket(packet: ArrayBuffer, epoch: number, lane: { laneId: number; bytesReceived: number }): void {
  const cipher = lanCipher;
  if (!cipher || epoch !== lanEpoch) return;
  const bEpoch = batchEpoch;
  void cipher.decrypt(packet).then(
    ({ msgType, batchTag, plaintext }) => {
      if (epoch !== lanEpoch) return;
      if (msgType === LAN_FRAME_CONTROL) {
        ctx.postMessage({
          type: 'lan-control',
          json: textDecoder.decode(new Uint8Array(plaintext)),
        });
        return;
      }
      if (bEpoch !== batchEpoch) return;
      if (expectedLanBatchTag !== null && batchTag !== expectedLanBatchTag) return;
      if (msgType === LAN_FRAME_SLAB_COMPRESSED) {
        lane.bytesReceived += Math.max(0, plaintext.byteLength - 20);
        handleCompressedSlabFrame(plaintext);
      } else if (msgType === LAN_FRAME_SLAB) {
        lane.bytesReceived += Math.max(0, plaintext.byteLength - 16);
        handleSlabFrame(plaintext);
      } else if (msgType === LAN_FRAME_CHUNK) {
        lane.bytesReceived += Math.max(0, plaintext.byteLength - 12);
        handleChunkFrame(plaintext);
      }
      emitLanTelemetry(false);
    },
    (err) => {
      if (epoch === lanEpoch) {
        console.warn('[FluxDrop][ReceiverWorker][Pipe] Decrypt failed:', { laneId: lane.laneId, err });
      }
    },
  );
}

async function openQuicReceiver(endpoint: PipeEndpoint, roomId: string, epoch: number): Promise<void> {
  try {
    const session = await openWebTransportSession(endpoint, roomId, 'receiver');
    if (epoch !== lanEpoch) {
      session.close();
      return;
    }
    lanQuicSession = session;
    const lane = { laneId: WEBTRANSPORT_LANE_BASE, bytesReceived: 0 };
    await receiveWebTransportPackets(session, (packet) => {
      quicBytesReceived += packet.byteLength;
      receiveLanPacket(packet, epoch, lane);
    });
  } catch (err) {
    console.info('[Starlink][Pipe] QUIC unavailable, staying on TCP:', String(err));
  }
}

async function connectLanInWorker(cmd: Extract<ReceiverWorkerCommand, { type: 'lan-connect' }>): Promise<void> {
  closeLanSockets();
  const epoch = lanEpoch;
  lanSlabSize = Math.max(16 * 1024, Math.min(LAN_SLAB_MAX_BYTES, Math.floor(cmd.slabBytes ?? LAN_SLAB_MAX_BYTES)));
  syncActiveFilesLanSlabSize(lanSlabSize);

  let cipher: LanFrameCipher;
  try {
    cipher = await LanFrameCipher.create(cmd.sessionSecret, 'receiver');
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
      const ws = new WebSocket(buildLaneUrl(cmd.endpoint, cmd.roomId, laneId, 'receiver'));
      ws.binaryType = 'arraybuffer';

      const lane: WorkerRxLanLane = {
        laneId,
        ws,
        state: 'connecting',
        bytesReceived: 0,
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
        if (epoch !== lanEpoch) return;
        if (event.data instanceof ArrayBuffer) receiveLanPacket(event.data, epoch, lane);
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
  if (cmd.endpoint.webTransport) void openQuicReceiver(cmd.endpoint, cmd.roomId, epoch);
  const openLanes = [...lanLanes.values()].filter((l) => l.state === 'open').length;
  ctx.postMessage({
    type: 'lan-ready',
    openLanes,
    lanes: snapshotLanLanes(),
  });
}

function abortAllActiveFiles(): void {
  batchEpoch += 1;
  expectedLanBatchTag = lanLanes.size > 0 ? -1 : null;
  clearAllEarlyEntries();
  completedFiles.clear();
  abortedFiles.clear();
  const pending = Array.from(files.values());
  files.clear();
  for (const state of pending) {
    void closeAndDiscard(state);
  }
  ramPoolUsedBytes = 0;
}

ctx.onmessage = (event) => {
  const cmd = event.data;
  if (!cmd || typeof cmd !== 'object') return;
  try {
    handleReceiverWorkerCommand(cmd);
  } catch (err) {
    ctx.postMessage({
      type: 'error',
      fileIndex: null,
      message: err instanceof Error ? err.message : 'Receiver worker command failed.',
    });
  }
};

function handleReceiverWorkerCommand(cmd: ReceiverWorkerCommand): void {
  switch (cmd.type) {
    case 'configure':
      if (typeof cmd.sessionId === 'string' && cmd.sessionId.trim()) {
        configuredSessionId = cmd.sessionId.trim();
      }
      if (Number.isFinite(cmd.smallFileRamLimitBytes) && cmd.smallFileRamLimitBytes >= 0) {
        configuredSmallFileRamLimitBytes = Math.floor(cmd.smallFileRamLimitBytes);
      }
      if (Number.isFinite(cmd.ramPoolBudgetBytes) && cmd.ramPoolBudgetBytes >= 0) {
        configuredRamPoolBudgetBytes = Math.floor(cmd.ramPoolBudgetBytes);
      }
      if (Number.isFinite(cmd.earlyArrivalMaxBytes) && cmd.earlyArrivalMaxBytes >= 1024 * 1024) {
        configuredEarlyArrivalMaxBytes = Math.floor(cmd.earlyArrivalMaxBytes);
      }
      if (
        typeof cmd.maxActiveMerkleBlocks === 'number' &&
        Number.isFinite(cmd.maxActiveMerkleBlocks) &&
        cmd.maxActiveMerkleBlocks >= 1
      ) {
        configuredMaxActiveMerkleBlocks = Math.floor(cmd.maxActiveMerkleBlocks);
      }
      return;

    case 'cleanup-stale-opfs': {
      const active = new Set<string>([configuredSessionId]);
      if (cmd.activeSessionIds) {
        for (const id of cmd.activeSessionIds) active.add(id);
      }
      void sweepOrphanedOpfsTempFiles({ activeSessionIds: active }).then((res) => {
        ctx.postMessage({ type: 'opfs-swept', ...res });
      });
      return;
    }

    case 'delete-session-opfs':
      void deleteOpfsSessionFiles(cmd.sessionId ?? configuredSessionId).then((res) => {
        ctx.postMessage({ type: 'opfs-swept', ...res });
      });
      return;

    case 'set-lan-batch-tag':
      expectedLanBatchTag =
        typeof cmd.batchTag === 'number' && Number.isInteger(cmd.batchTag)
          ? cmd.batchTag & 0x07
          : null;
      return;

    case 'open-file': {
      abortedFiles.delete(cmd.fileIndex);
      completedFiles.delete(cmd.fileIndex);
      if (cmd.lanBatchTag !== undefined) {
        expectedLanBatchTag = cmd.lanBatchTag & 0x07;
      } else if (expectedLanBatchTag === -1) {
        expectedLanBatchTag = null;
      }
      const epoch = batchEpoch;
      const fileGen = fileAbortGen.get(cmd.fileIndex) ?? 0;
      runForFile(cmd.fileIndex, () => openFile(cmd, epoch, fileGen));
      return;
    }

    case 'chunk':
      intakeBytes += cmd.frame.byteLength;
      handleChunkFrame(cmd.frame);
      reportIntake();
      return;

    case 'chunk-batch':
      for (let i = 0; i < cmd.frames.length; i++) {
        intakeBytes += cmd.frames[i]!.byteLength;
        handleChunkFrame(cmd.frames[i]!);
      }
      reportIntake();
      return;

    case 'lan-connect':
      void connectLanInWorker(cmd);
      return;

    case 'lan-send-control':
      sendLanControl(cmd.json);
      return;

    case 'lan-close':
      closeLanSockets();
      return;

    case 'query-status': {
      const state = files.get(cmd.fileIndex);
      if (state) {
        if (state.coverage) {
          // After a WebRTC phase, one lagging lane leaves a small hole in nearly every
          // 512 KB slab. Reporting in WebRTC chunks keeps the resend to the real holes.
          const unit = state.tracker.receivedCount > 0 ? state.chunkSize : state.lanSlabSize;
          ctx.postMessage({
            type: 'file-status',
            fileIndex: cmd.fileIndex,
            nextChunkIndex: Math.floor(state.coverage.contiguousPrefixEnd / Math.max(1, unit)),
            missingRanges: state.coverage.getMissingBlockRanges(unit, MAX_REPORTED_RANGES),
            completed: state.coverage.isComplete,
            isLanSlab: true,
            slabSize: unit,
          });
          return;
        }
        const useLanSlabs =
          Boolean(state.lanSlabTracker) &&
          (cmd.useLanSlabs === true || (state.lanSlabTracker?.receivedCount ?? 0) > 0);
        if (useLanSlabs && state.lanSlabTracker) {
          ctx.postMessage({
            type: 'file-status',
            fileIndex: cmd.fileIndex,
            nextChunkIndex: state.lanSlabTracker.nextContiguousChunk,
            missingRanges: state.lanSlabTracker.getMissingRanges(MAX_REPORTED_RANGES),
            completed: state.lanSlabTracker.isComplete || state.bytesWritten >= state.size,
            isLanSlab: true,
            slabSize: state.lanSlabSize,
          });
          return;
        }
        ctx.postMessage({
          type: 'file-status',
          fileIndex: cmd.fileIndex,
          nextChunkIndex: state.tracker.nextContiguousChunk,
          missingRanges: state.tracker.getMissingRanges(MAX_REPORTED_RANGES),
          completed: state.tracker.isComplete,
          isLanSlab: false,
        });
        return;
      }
      const completed = completedFiles.get(cmd.fileIndex);
      if (completed) {
        ctx.postMessage({
          type: 'file-status',
          fileIndex: cmd.fileIndex,
          nextChunkIndex: completed.nextChunkIndex,
          missingRanges: [],
          completed: true,
          isLanSlab: completed.isLanSlab,
          ...(completed.isLanSlab ? { slabSize: completed.slabSize } : {}),
        });
        return;
      }
      ctx.postMessage({
        type: 'file-status',
        fileIndex: cmd.fileIndex,
        nextChunkIndex: 0,
        missingRanges: [],
        completed: false,
      });
      return;
    }

    case 'flush-deferred-hashes':
      return;

    case 'reset-benchmark':
      benchmarkBytesReceived = 0;
      lastBenchmarkEmitAt = 0;
      return;

    case 'query-benchmark':
      lastBenchmarkEmitAt = performance.now();
      ctx.postMessage({ type: 'benchmark-progress', bytesReceived: benchmarkBytesReceived });
      return;

    case 'delete-opfs':
      void deleteOpfsTempEntryByName(cmd.tempName);
      return;

    case 'abort-file': {
      abortedFiles.add(cmd.fileIndex);
      fileAbortGen.set(cmd.fileIndex, (fileAbortGen.get(cmd.fileIndex) ?? 0) + 1);
      clearEarlyEntries(cmd.fileIndex);
      completedFiles.delete(cmd.fileIndex);
      const current = files.get(cmd.fileIndex);
      if (current) {
        files.delete(cmd.fileIndex);
        runForFile(cmd.fileIndex, () => closeAndDiscard(current));
      }
      return;
    }

    case 'abort-all':
      abortAllActiveFiles();
      return;

    case 'dispose':
      abortAllActiveFiles();
      closeLanSockets();
      return;
  }
}
