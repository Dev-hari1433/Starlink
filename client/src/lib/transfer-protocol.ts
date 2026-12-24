import type { ControlMessage, FileManifestItem, TransferItemKind } from '../types/protocol.js';
import { CHUNK_HEADER_BYTES } from './chunk-frame.js';

export type ChunkSizeOption = 16384 | 32768 | 65536 | 131072 | 262144;
export type ChunkSizePreference = 'auto' | ChunkSizeOption;
export const CHUNK_SIZE_OPTIONS = [16384, 32768, 65536, 131072, 262144] as const;
export const DEFAULT_CHUNK_SIZE_PREFERENCE: ChunkSizePreference = 'auto';
export const DEFAULT_PREFERRED_CHUNK_SIZE: ChunkSizeOption = 65536;
export const BENCHMARK_FILE_INDEX = 0xffff_fffe;
export const BENCHMARK_TOTAL_BYTES = 256 * 1024 * 1024;

export const MAX_CHUNK_SIZE = 256 * 1024 - 12;
export const DEFAULT_CHUNK_SIZE = 64 * 1024;
export const FALLBACK_CHUNK_SIZE = 16 * 1024;
export const TURBO_FILE_SIZE_THRESHOLD = 50 * 1024 * 1024;
export const MAX_TURBO_LANES = 8;
export const DEFAULT_SPEED_LANES = 6;
export const SPEED_LANE_OPTIONS = [1, 2, 4, 6, 8] as const;
export const DEFAULT_LAN_WEBRTC_CHUNK_SIZE: ChunkSizeOption = 32768;
export const DEFAULT_WAN_WEBRTC_CHUNK_SIZE: ChunkSizeOption = 16384;
export const WEBRTC_WAN_AUTO_CHUNK_SIZE: ChunkSizeOption = 65536;
export const WEBRTC_WAN_MAX_CHUNK_SIZE: ChunkSizeOption = 65536;
/**
 * Browsers cut a connection's speed on every lost packet, so over the internet the total grows
 * with the number of connections. MAX_TURBO_LANES still limits the LAN and relay pipes.
 */
export const WEBRTC_MAX_LANES = 16;
export const WEBRTC_WAN_MAX_LANES = WEBRTC_MAX_LANES;
export const WEBRTC_WAN_SPEED_LANE_OPTIONS = [1, 2, 4, 8, 16] as const;
export const WEBRTC_WAN_CHUNK_SIZE_OPTIONS = [16384, 32768, 65536] as const;
export const WAN_MAX_THROUGHPUT_CHUNK_SIZE: ChunkSizeOption = WEBRTC_WAN_AUTO_CHUNK_SIZE;

export function resolveDefaultWebRtcChunkSize(mode: 'lan' | 'wan'): ChunkSizeOption {
  return mode === 'lan' ? DEFAULT_LAN_WEBRTC_CHUNK_SIZE : DEFAULT_WAN_WEBRTC_CHUNK_SIZE;
}

/**
 * Resolves the Auto starting chunk size tuned for reliable throughput:
 * 64 KB in both modes. Lossy or high-latency links step the next transfer down
 * to 32 KB and then 16 KB, and clean ones climb back.
 */
export function resolveAutoChunkSizeForMode(_mode: 'lan' | 'wan'): ChunkSizeOption {
  return WEBRTC_WAN_AUTO_CHUNK_SIZE;
}

/**
 * Hard-caps WebRTC WAN chunk sizes at 64 KB so legacy persisted 128 KB / 256 KB
 * settings can never trigger UDP fragmentation collapse or dcSCTP deadlocks.
 */
export function clampWebRtcWanChunkSize(bytes: number | undefined | null): ChunkSizeOption {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return WEBRTC_WAN_AUTO_CHUNK_SIZE;
  }
  if (bytes > WEBRTC_WAN_MAX_CHUNK_SIZE) {
    return WEBRTC_WAN_MAX_CHUNK_SIZE;
  }
  if (bytes <= 16384) return 16384;
  if (bytes <= 32768) return 32768;
  return 65536;
}
export const CONTROL_BATCH_SIZE = 20;
export const CONTROL_BATCH_FLUSH_MS = 250;

const MIN_CHUNK_SIZE = 1024;
const MAX_PREFERRED_CHUNK_SIZE = 256 * 1024;
const MAX_SCTP_MESSAGE_SIZE = 16_777_216;
const MAX_MISSING_RANGES = 512;
const MAX_CONTROL_BATCH_ITEMS = 256;
const MAX_SAFE_FILE_NAME_LENGTH = 255;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

export function resolveChunkSize(maxMessageSize?: number | null): number {
  if (
    typeof maxMessageSize === 'number' &&
    Number.isFinite(maxMessageSize) &&
    maxMessageSize > 0 &&
    maxMessageSize < DEFAULT_CHUNK_SIZE
  ) {
    return Math.max(MIN_CHUNK_SIZE, Math.min(FALLBACK_CHUNK_SIZE, Math.floor(maxMessageSize)));
  }
  return DEFAULT_CHUNK_SIZE;
}

/**
 * Resolves the optimal payload size per binary frame while accounting for the
 * 12-byte big-endian chunk header so total SCTP message size stays within both
 * peers' advertised sctp.maxMessageSize and the caller's preferredChunkSize.
 */
export function resolveFramedChunkSize(
  maxMessageSize?: number | null,
  remoteMaxMessageSize?: number | null,
  preferredChunkSize?: number | null,
): number {
  const hasPreferred =
    typeof preferredChunkSize === 'number' &&
    Number.isFinite(preferredChunkSize) &&
    preferredChunkSize > 0;
  const targetCap = hasPreferred
    ? Math.max(
        MIN_CHUNK_SIZE,
        Math.min(MAX_CHUNK_SIZE, Math.floor(preferredChunkSize) - CHUNK_HEADER_BYTES),
      )
    : DEFAULT_PREFERRED_CHUNK_SIZE - CHUNK_HEADER_BYTES;

  const validSizes: number[] = [];
  if (typeof maxMessageSize === 'number' && Number.isFinite(maxMessageSize) && maxMessageSize > 0) {
    validSizes.push(maxMessageSize);
  }
  if (
    typeof remoteMaxMessageSize === 'number' &&
    Number.isFinite(remoteMaxMessageSize) &&
    remoteMaxMessageSize > 0
  ) {
    validSizes.push(remoteMaxMessageSize);
  }
  if (validSizes.length === 0) {
    return hasPreferred ? targetCap : DEFAULT_CHUNK_SIZE;
  }
  const negotiatedLimit = Math.floor(Math.min(...validSizes)) - CHUNK_HEADER_BYTES;
  return Math.max(MIN_CHUNK_SIZE, Math.min(targetCap, MAX_CHUNK_SIZE, negotiatedLimit));
}

export function computeTotalChunks(size: number, chunkSize: number): number {
  if (size <= 0) return 0;
  return Math.ceil(size / chunkSize);
}

export function sanitizeFilename(name: string): string {
  const withoutControls = Array.from(name)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join('');
  const parts = withoutControls.split(/[\\/]/);
  const basename = (parts[parts.length - 1] ?? '').trim().replace(/^\.+$/, '');
  if (!basename) return 'file';
  return basename.slice(0, MAX_SAFE_FILE_NAME_LENGTH);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown, maxLen = 512): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLen;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isValidSctpMaxMessageSize(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_SCTP_MESSAGE_SIZE
  );
}

function isValidChunkSize(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= MIN_CHUNK_SIZE &&
    value <= MAX_CHUNK_SIZE
  );
}

function parseMissingRanges(value: unknown): Array<[number, number]> | null {
  if (!Array.isArray(value) || value.length > MAX_MISSING_RANGES) return null;
  const ranges: Array<[number, number]> = [];
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2) return null;
    const start = entry[0];
    const end = entry[1];
    if (!isNonNegativeInt(start) || !isNonNegativeInt(end) || start > end) {
      return null;
    }
    ranges.push([start, end]);
  }
  return ranges;
}

function parseManifestItem(value: unknown): FileManifestItem | null {
  if (!isRecord(value)) return null;
  if (!isNonEmptyString(value.id, 128)) return null;
  if (typeof value.name !== 'string' || value.name.length === 0 || value.name.length > 1024) {
    return null;
  }
  if (!isNonNegativeInt(value.size)) return null;
  if (typeof value.type !== 'string' || value.type.length > 256) return null;
  if (!isValidChunkSize(value.chunkSize)) {
    return null;
  }
  if (
    !isNonNegativeInt(value.totalChunks) ||
    value.totalChunks !== computeTotalChunks(value.size, value.chunkSize)
  ) {
    return null;
  }

  let kind: TransferItemKind | undefined;
  if (value.kind !== undefined) {
    if (value.kind !== 'file' && value.kind !== 'text' && value.kind !== 'image') {
      return null;
    }
    kind = value.kind;
  }

  return {
    id: value.id,
    name: sanitizeFilename(value.name),
    size: value.size,
    type: value.type || 'application/octet-stream',
    totalChunks: value.totalChunks,
    chunkSize: value.chunkSize,
    ...(kind !== undefined ? { kind } : {}),
  };
}

export function parseControlMessage(raw: string): ControlMessage | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(data) || typeof data.type !== 'string') return null;

  switch (data.type) {
    case 'manifest': {
      if (!isNonEmptyString(data.batchId, 128)) return null;
      if (!Array.isArray(data.files) || data.files.length === 0) return null;
      const files: FileManifestItem[] = [];
      const seenIds = new Set<string>();
      for (const entry of data.files) {
        const parsed = parseManifestItem(entry);
        if (!parsed || seenIds.has(parsed.id)) return null;
        seenIds.add(parsed.id);
        files.push(parsed);
      }
      let turboLanes: number | undefined;
      if (data.turboLanes !== undefined) {
        if (
          typeof data.turboLanes !== 'number' ||
          !Number.isInteger(data.turboLanes) ||
          data.turboLanes < 1 ||
          data.turboLanes > MAX_TURBO_LANES
        ) {
          return null;
        }
        turboLanes = data.turboLanes;
      }
      let webrtcLanes: number | undefined;
      if (data.webrtcLanes !== undefined) {
        if (!isNonNegativeInt(data.webrtcLanes) || data.webrtcLanes < 1) return null;
        webrtcLanes = Math.min(data.webrtcLanes, WEBRTC_MAX_LANES);
      }
      let verifyIntegrity: boolean | undefined;
      if (data.verifyIntegrity !== undefined) {
        if (typeof data.verifyIntegrity !== 'boolean') return null;
        verifyIntegrity = data.verifyIntegrity;
      }
      let sctpMaxMessageSize: number | undefined;
      if (data.sctpMaxMessageSize !== undefined) {
        if (!isValidSctpMaxMessageSize(data.sctpMaxMessageSize)) return null;
        sctpMaxMessageSize = data.sctpMaxMessageSize;
      }
      let preferredChunkSize: number | undefined;
      if (data.preferredChunkSize !== undefined) {
        if (
          typeof data.preferredChunkSize !== 'number' ||
          !Number.isSafeInteger(data.preferredChunkSize) ||
          data.preferredChunkSize < MIN_CHUNK_SIZE ||
          data.preferredChunkSize > MAX_PREFERRED_CHUNK_SIZE
        ) {
          return null;
        }
        preferredChunkSize = data.preferredChunkSize;
      }
      let orderedChannels: boolean | undefined;
      if (data.orderedChannels !== undefined) {
        if (typeof data.orderedChannels !== 'boolean') return null;
        orderedChannels = data.orderedChannels;
      }
      let lanBatchTag: number | undefined;
      if (data.lanBatchTag !== undefined) {
        if (
          typeof data.lanBatchTag !== 'number' ||
          !Number.isInteger(data.lanBatchTag) ||
          data.lanBatchTag < 0 ||
          data.lanBatchTag > 7
        ) {
          return null;
        }
        lanBatchTag = data.lanBatchTag;
      }
      return {
        type: 'manifest',
        batchId: data.batchId,
        files,
        ...(turboLanes !== undefined ? { turboLanes } : {}),
        ...(webrtcLanes !== undefined ? { webrtcLanes } : {}),
        ...(verifyIntegrity !== undefined ? { verifyIntegrity } : {}),
        ...(sctpMaxMessageSize !== undefined ? { sctpMaxMessageSize } : {}),
        ...(preferredChunkSize !== undefined ? { preferredChunkSize } : {}),
        ...(orderedChannels !== undefined ? { orderedChannels } : {}),
        ...(lanBatchTag !== undefined ? { lanBatchTag } : {}),
      };
    }

    case 'accept': {
      if (!isNonEmptyString(data.batchId, 128)) return null;
      let sctpMaxMessageSize: number | undefined;
      if (data.sctpMaxMessageSize !== undefined) {
        if (!isValidSctpMaxMessageSize(data.sctpMaxMessageSize)) return null;
        sctpMaxMessageSize = data.sctpMaxMessageSize;
      }
      let negotiatedChunkSize: number | undefined;
      if (data.negotiatedChunkSize !== undefined) {
        if (!isValidChunkSize(data.negotiatedChunkSize)) return null;
        negotiatedChunkSize = data.negotiatedChunkSize;
      }
      let sequentialStream: boolean | undefined;
      if (data.sequentialStream !== undefined) {
        if (typeof data.sequentialStream !== 'boolean') return null;
        sequentialStream = data.sequentialStream;
      }
      let maxLanes: number | undefined;
      if (data.maxLanes !== undefined) {
        if (
          typeof data.maxLanes !== 'number' ||
          !Number.isInteger(data.maxLanes) ||
          data.maxLanes < 1 ||
          data.maxLanes > MAX_TURBO_LANES
        ) {
          return null;
        }
        maxLanes = data.maxLanes;
      }
      return {
        type: 'accept',
        batchId: data.batchId,
        ...(sctpMaxMessageSize !== undefined ? { sctpMaxMessageSize } : {}),
        ...(negotiatedChunkSize !== undefined ? { negotiatedChunkSize } : {}),
        ...(sequentialStream !== undefined ? { sequentialStream } : {}),
        ...(maxLanes !== undefined ? { maxLanes } : {}),
      };
    }

    case 'decline':
      return isNonEmptyString(data.batchId, 128)
        ? { type: 'decline', batchId: data.batchId }
        : null;

    case 'file-start': {
      if (
        !isNonEmptyString(data.batchId, 128) ||
        !isNonEmptyString(data.fileId, 128) ||
        !isNonNegativeInt(data.fileIndex)
      ) {
        return null;
      }
      let chunkSize: number | undefined;
      if (data.chunkSize !== undefined) {
        if (!isValidChunkSize(data.chunkSize)) return null;
        chunkSize = data.chunkSize;
      }
      let totalChunks: number | undefined;
      if (data.totalChunks !== undefined) {
        if (!isNonNegativeInt(data.totalChunks)) return null;
        totalChunks = data.totalChunks;
      }
      return {
        type: 'file-start',
        batchId: data.batchId,
        fileId: data.fileId,
        fileIndex: data.fileIndex,
        ...(chunkSize !== undefined ? { chunkSize } : {}),
        ...(totalChunks !== undefined ? { totalChunks } : {}),
      };
    }

    case 'file-ready':
      return isNonEmptyString(data.batchId, 128) &&
        isNonEmptyString(data.fileId, 128) &&
        isNonNegativeInt(data.fileIndex) &&
        isNonNegativeInt(data.nextChunkIndex)
        ? {
            type: 'file-ready',
            batchId: data.batchId,
            fileId: data.fileId,
            fileIndex: data.fileIndex,
            nextChunkIndex: data.nextChunkIndex,
          }
        : null;

    case 'file-hash': {
      if (
        !isNonEmptyString(data.batchId, 128) ||
        !isNonEmptyString(data.fileId, 128) ||
        !isNonNegativeInt(data.fileIndex) ||
        typeof data.sha256 !== 'string'
      ) {
        return null;
      }
      const hashScheme =
        data.hashScheme === 'merkle-4m' ||
        data.hashScheme === 'transport-only' ||
        data.hashScheme === 'sha256'
          ? data.hashScheme
          : undefined;
      const allowEmpty = hashScheme === 'transport-only' && data.sha256 === '';
      if (!allowEmpty && !SHA256_HEX_PATTERN.test(data.sha256)) {
        return null;
      }
      return {
        type: 'file-hash',
        batchId: data.batchId,
        fileId: data.fileId,
        fileIndex: data.fileIndex,
        sha256: allowEmpty ? '' : data.sha256.toLowerCase(),
        ...(hashScheme !== undefined ? { hashScheme } : {}),
      };
    }

    case 'file-received': {
      if (
        !isNonEmptyString(data.batchId, 128) ||
        !isNonEmptyString(data.fileId, 128) ||
        !isNonNegativeInt(data.fileIndex) ||
        typeof data.sha256 !== 'string' ||
        typeof data.verified !== 'boolean'
      ) {
        return null;
      }
      let skipped: boolean | undefined;
      if (data.skipped !== undefined) {
        if (typeof data.skipped !== 'boolean') return null;
        skipped = data.skipped;
      }
      const hashScheme =
        data.hashScheme === 'merkle-4m' ||
        data.hashScheme === 'transport-only' ||
        data.hashScheme === 'sha256'
          ? data.hashScheme
          : undefined;
      const allowEmptySha =
        (skipped === true || hashScheme === 'transport-only') && data.sha256 === '';
      if (!allowEmptySha && !SHA256_HEX_PATTERN.test(data.sha256)) {
        return null;
      }
      return {
        type: 'file-received',
        batchId: data.batchId,
        fileId: data.fileId,
        fileIndex: data.fileIndex,
        sha256: allowEmptySha ? '' : data.sha256.toLowerCase(),
        verified: data.verified,
        ...(skipped !== undefined ? { skipped } : {}),
        ...(hashScheme !== undefined ? { hashScheme } : {}),
      };
    }

    case 'sync-request':
      return isNonEmptyString(data.batchId, 128) && isNonNegativeInt(data.fileIndex)
        ? { type: 'sync-request', batchId: data.batchId, fileIndex: data.fileIndex }
        : null;

    case 'sync-status': {
      if (
        !isNonEmptyString(data.batchId, 128) ||
        !isNonNegativeInt(data.fileIndex) ||
        !isNonNegativeInt(data.nextChunkIndex)
      ) {
        return null;
      }
      const missingRanges = parseMissingRanges(data.missingRanges);
      if (!missingRanges) return null;
      let completed: boolean | undefined;
      if (data.completed !== undefined) {
        if (typeof data.completed !== 'boolean') return null;
        completed = data.completed;
      }
      let isLanSlab: boolean | undefined;
      if (data.isLanSlab !== undefined) {
        if (typeof data.isLanSlab !== 'boolean') return null;
        isLanSlab = data.isLanSlab;
      }
      let slabSize: number | undefined;
      if (data.slabSize !== undefined) {
        if (!isNonNegativeInt(data.slabSize) || data.slabSize <= 0) return null;
        slabSize = data.slabSize;
      }
      return {
        type: 'sync-status',
        batchId: data.batchId,
        fileIndex: data.fileIndex,
        nextChunkIndex: data.nextChunkIndex,
        missingRanges,
        ...(completed !== undefined ? { completed } : {}),
        ...(isLanSlab !== undefined ? { isLanSlab } : {}),
        ...(slabSize !== undefined ? { slabSize } : {}),
      };
    }

    case 'pause':
      if (!isNonEmptyString(data.batchId, 128)) return null;
      return {
        type: 'pause',
        batchId: data.batchId,
        ...(isNonNegativeInt(data.seq) ? { seq: data.seq } : {}),
        ...(typeof data.reason === 'string' ? { reason: data.reason.slice(0, 256) } : {}),
      };

    case 'resume':
      return isNonEmptyString(data.batchId, 128)
        ? {
            type: 'resume',
            batchId: data.batchId,
            ...(isNonNegativeInt(data.seq) ? { seq: data.seq } : {}),
          }
        : null;

    case 'resume-from': {
      if (!isNonNegativeInt(data.fileIndex) || !isNonNegativeInt(data.nextChunkIndex)) {
        return null;
      }
      let missingRanges: Array<[number, number]> | undefined;
      if (data.missingRanges !== undefined) {
        const parsed = parseMissingRanges(data.missingRanges);
        if (!parsed) return null;
        missingRanges = parsed;
      }
      return {
        type: 'resume-from',
        ...(isNonEmptyString(data.batchId, 128) ? { batchId: data.batchId } : {}),
        fileIndex: data.fileIndex,
        nextChunkIndex: data.nextChunkIndex,
        ...(missingRanges !== undefined ? { missingRanges } : {}),
      };
    }

    case 'stream-credit':
      if (
        !isNonEmptyString(data.batchId, 128) ||
        !isNonNegativeInt(data.fileIndex) ||
        !isNonNegativeInt(data.maxByteOffset)
      ) {
        return null;
      }
      return {
        type: 'stream-credit',
        batchId: data.batchId,
        fileIndex: data.fileIndex,
        maxByteOffset: data.maxByteOffset,
      };

    case 'stream-switch': {
      if (
        !isNonEmptyString(data.batchId, 128) ||
        data.target !== 'cloud-pipe' ||
        !Array.isArray(data.resumeFrom)
      ) {
        return null;
      }
      const resumeFrom: Array<{
        fileIndex: number;
        nextOffset: number;
        missingRanges?: Array<[number, number]>;
      }> = [];
      for (const entry of data.resumeFrom) {
        if (
          !isRecord(entry) ||
          !isNonNegativeInt(entry.fileIndex) ||
          !isNonNegativeInt(entry.nextOffset)
        ) {
          return null;
        }
        let missingRanges: Array<[number, number]> | undefined;
        if (entry.missingRanges !== undefined) {
          const parsed = parseMissingRanges(entry.missingRanges);
          if (!parsed) return null;
          missingRanges = parsed;
        }
        resumeFrom.push({
          fileIndex: entry.fileIndex,
          nextOffset: entry.nextOffset,
          ...(missingRanges !== undefined ? { missingRanges } : {}),
        });
      }
      let laneCount: number | undefined;
      if (data.laneCount !== undefined) {
        if (
          typeof data.laneCount !== 'number' ||
          !Number.isInteger(data.laneCount) ||
          data.laneCount < 1 ||
          data.laneCount > MAX_TURBO_LANES
        ) {
          return null;
        }
        laneCount = data.laneCount;
      }
      let slabBytes: number | undefined;
      if (data.slabBytes !== undefined) {
        if (
          typeof data.slabBytes !== 'number' ||
          !Number.isInteger(data.slabBytes) ||
          data.slabBytes < 16 * 1024 ||
          data.slabBytes > 1024 * 1024
        ) {
          return null;
        }
        slabBytes = data.slabBytes;
      }
      return {
        type: 'stream-switch',
        batchId: data.batchId,
        target: 'cloud-pipe',
        resumeFrom,
        ...(laneCount !== undefined ? { laneCount } : {}),
        ...(slabBytes !== undefined ? { slabBytes } : {}),
      };
    }

    case 'stream-switch-ready':
      return isNonEmptyString(data.batchId, 128) && data.target === 'cloud-pipe'
        ? { type: 'stream-switch-ready', batchId: data.batchId, target: 'cloud-pipe' }
        : null;

    case 'transfer-complete':
      return isNonEmptyString(data.batchId, 128)
        ? { type: 'transfer-complete', batchId: data.batchId }
        : null;

    case 'cancel':
      if (!isNonEmptyString(data.batchId, 128)) return null;
      return {
        type: 'cancel',
        batchId: data.batchId,
        ...(typeof data.reason === 'string' ? { reason: data.reason.slice(0, 256) } : {}),
      };

    case 'benchmark-start':
      if (
        !isNonEmptyString(data.batchId, 128) ||
        !isNonNegativeInt(data.totalBytes) ||
        data.totalBytes <= 0 ||
        !isValidChunkSize(data.chunkSize)
      ) {
        return null;
      }
      return {
        type: 'benchmark-start',
        batchId: data.batchId,
        totalBytes: data.totalBytes,
        chunkSize: data.chunkSize,
      };

    case 'benchmark-ready':
      return isNonEmptyString(data.batchId, 128)
        ? { type: 'benchmark-ready', batchId: data.batchId }
        : null;

    case 'benchmark-done':
      if (
        !isNonEmptyString(data.batchId, 128) ||
        !isNonNegativeInt(data.bytesReceived) ||
        typeof data.elapsedMs !== 'number' ||
        !Number.isFinite(data.elapsedMs) ||
        data.elapsedMs < 0
      ) {
        return null;
      }
      return {
        type: 'benchmark-done',
        batchId: data.batchId,
        bytesReceived: data.bytesReceived,
        elapsedMs: data.elapsedMs,
      };

    case 'file-start-batch': {
      if (!isNonEmptyString(data.batchId, 128) || !Array.isArray(data.items) || data.items.length === 0 || data.items.length > MAX_CONTROL_BATCH_ITEMS) {
        return null;
      }
      const items: Array<{ fileId: string; fileIndex: number; chunkSize?: number; totalChunks?: number }> = [];
      for (const entry of data.items) {
        if (!isRecord(entry) || !isNonEmptyString(entry.fileId, 128) || !isNonNegativeInt(entry.fileIndex)) {
          return null;
        }
        let chunkSize: number | undefined;
        if (entry.chunkSize !== undefined) {
          if (!isValidChunkSize(entry.chunkSize)) return null;
          chunkSize = entry.chunkSize;
        }
        let totalChunks: number | undefined;
        if (entry.totalChunks !== undefined) {
          if (!isNonNegativeInt(entry.totalChunks)) return null;
          totalChunks = entry.totalChunks;
        }
        items.push({
          fileId: entry.fileId,
          fileIndex: entry.fileIndex,
          ...(chunkSize !== undefined ? { chunkSize } : {}),
          ...(totalChunks !== undefined ? { totalChunks } : {}),
        });
      }
      return { type: 'file-start-batch', batchId: data.batchId, items };
    }

    case 'file-hash-batch': {
      if (!isNonEmptyString(data.batchId, 128) || !Array.isArray(data.items) || data.items.length === 0 || data.items.length > MAX_CONTROL_BATCH_ITEMS) {
        return null;
      }
      const items: Array<{ fileId: string; fileIndex: number; sha256: string; hashScheme?: 'merkle-4m' | 'transport-only' | 'sha256' }> = [];
      for (const entry of data.items) {
        if (
          !isRecord(entry) ||
          !isNonEmptyString(entry.fileId, 128) ||
          !isNonNegativeInt(entry.fileIndex) ||
          typeof entry.sha256 !== 'string'
        ) {
          return null;
        }
        const hashScheme =
          entry.hashScheme === 'merkle-4m' ||
          entry.hashScheme === 'transport-only' ||
          entry.hashScheme === 'sha256'
            ? entry.hashScheme
            : undefined;
        const allowEmpty = hashScheme === 'transport-only' && entry.sha256 === '';
        if (!allowEmpty && !SHA256_HEX_PATTERN.test(entry.sha256)) {
          return null;
        }
        items.push({
          fileId: entry.fileId,
          fileIndex: entry.fileIndex,
          sha256: allowEmpty ? '' : entry.sha256.toLowerCase(),
          ...(hashScheme !== undefined ? { hashScheme } : {}),
        });
      }
      return { type: 'file-hash-batch', batchId: data.batchId, items };
    }

    case 'file-received-batch': {
      if (!isNonEmptyString(data.batchId, 128) || !Array.isArray(data.items) || data.items.length === 0 || data.items.length > MAX_CONTROL_BATCH_ITEMS) {
        return null;
      }
      const items: Array<{
        fileId: string;
        fileIndex: number;
        sha256: string;
        verified: boolean;
        skipped?: boolean;
        hashScheme?: 'merkle-4m' | 'transport-only' | 'sha256';
      }> = [];
      for (const entry of data.items) {
        if (
          !isRecord(entry) ||
          !isNonEmptyString(entry.fileId, 128) ||
          !isNonNegativeInt(entry.fileIndex) ||
          typeof entry.sha256 !== 'string' ||
          typeof entry.verified !== 'boolean'
        ) {
          return null;
        }
        let skipped: boolean | undefined;
        if (entry.skipped !== undefined) {
          if (typeof entry.skipped !== 'boolean') return null;
          skipped = entry.skipped;
        }
        const hashScheme =
          entry.hashScheme === 'merkle-4m' ||
          entry.hashScheme === 'transport-only' ||
          entry.hashScheme === 'sha256'
            ? entry.hashScheme
            : undefined;
        const allowEmptySha =
          (skipped === true || hashScheme === 'transport-only') && entry.sha256 === '';
        if (!allowEmptySha && !SHA256_HEX_PATTERN.test(entry.sha256)) {
          return null;
        }
        items.push({
          fileId: entry.fileId,
          fileIndex: entry.fileIndex,
          sha256: allowEmptySha ? '' : entry.sha256.toLowerCase(),
          verified: entry.verified,
          ...(skipped !== undefined ? { skipped } : {}),
          ...(hashScheme !== undefined ? { hashScheme } : {}),
        });
      }
      return { type: 'file-received-batch', batchId: data.batchId, items };
    }

    case 'rx-stats': {
      if (
        !isNonEmptyString(data.batchId, 128) ||
        typeof data.bytesPerSec !== 'number' ||
        !Number.isFinite(data.bytesPerSec) ||
        data.bytesPerSec < 0 ||
        typeof data.mbps !== 'number' ||
        !Number.isFinite(data.mbps) ||
        data.mbps < 0
      ) {
        return null;
      }
      if (data.hold !== undefined && typeof data.hold !== 'boolean') return null;
      let ackedFiles: Array<{ fileIndex: number; nextChunk: number }> | undefined;
      if (data.ackedFiles !== undefined) {
        if (!Array.isArray(data.ackedFiles) || data.ackedFiles.length > 64) {
          return null;
        }
        ackedFiles = [];
        for (const entry of data.ackedFiles) {
          if (
            !isRecord(entry) ||
            !isNonNegativeInt(entry.fileIndex) ||
            !isNonNegativeInt(entry.nextChunk)
          ) {
            return null;
          }
          ackedFiles.push({
            fileIndex: entry.fileIndex,
            nextChunk: entry.nextChunk,
          });
        }
      }
      return {
        type: 'rx-stats',
        batchId: data.batchId,
        bytesPerSec: data.bytesPerSec,
        mbps: data.mbps,
        ...(ackedFiles !== undefined ? { ackedFiles } : {}),
        ...(data.hold !== undefined ? { hold: data.hold } : {}),
      };
    }

    case 'benchmark-cancel':
      return isNonEmptyString(data.batchId, 128)
        ? { type: 'benchmark-cancel', batchId: data.batchId }
        : null;

    default:
      return null;
  }
}
