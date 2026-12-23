import { create } from 'zustand';
import type { NetworkMode, TransferItemKind } from '../types/protocol.js';
import type { SessionSnapshot } from '../types/transfer.js';
import type { PairingTarget } from '../lib/pairing.js';
import {
  createTextClipboardEntry,
  inferItemKind,
  MAX_IMAGE_PREVIEW_BYTES,
  type ParsedClipboardEntry,
} from '../lib/clipboard.js';
import {
  getDeviceProfile,
  getEffectiveTransferProfile,
  migrateStaleChunkSizePreference,
} from '../lib/device-profile.js';
import { detectStorageBackend } from '../lib/storage/detect.js';
import {
  BENCHMARK_TOTAL_BYTES,
  DEFAULT_CHUNK_SIZE_PREFERENCE,
  resolveAutoChunkSizeForMode,
  type ChunkSizePreference,
} from '../lib/transfer-protocol.js';
import { WebRTCSession } from '../lib/webrtc-session.js';

export type SpeedUnit = 'MBps' | 'Mbps';

export interface SendQueueEntry {
  id: string;
  file: File;
  kind: TransferItemKind;
  textContent?: string;
  previewUrl?: string;
}

interface TransferStore extends SessionSnapshot {
  selectedFiles: File[];
  selectedItems: SendQueueEntry[];
  noteCounter: number;
  speedUnit: SpeedUnit;
  addFiles: (files: File[]) => void;
  addClipboardEntries: (entries: ParsedClipboardEntry[]) => void;
  addTextNote: (text: string) => void;
  updateTextNote: (id: string, text: string) => void;
  removeFile: (index: number) => void;
  removeQueueItem: (id: string) => void;
  clearSelectedFiles: () => void;
  toggleSpeedUnit: () => void;
  /** Creates the session early so server features (such as the relay) show up at once. */
  prepare: () => void;
  setMode: (mode: NetworkMode) => void;
  setTurboLanes: (lanes: number) => void;
  setPreferredChunkSize: (pref: ChunkSizePreference) => void;
  setOrderedChannels: (ordered: boolean) => void;
  setLanTcpEnabled: (enabled: boolean) => void;
  setCompressionEnabled: (enabled: boolean) => void;
  setAutoSpeedBoost: (enabled: boolean) => void;
  setPreferredWanEngine: (engine: 'webrtc' | 'cloud-pipe') => void;
  setVerifyIntegrity: (enabled: boolean) => void;
  boostToCloudPipe: () => Promise<void>;
  startSender: () => Promise<void>;
  connectWithPairingTarget: (target: PairingTarget) => Promise<void>;
  startReceiver: (roomId: string, secret?: string | null, mode?: NetworkMode) => Promise<void>;
  approvePendingConnection: () => void;
  rejectPendingConnection: () => void;
  switchToInternetMode: () => Promise<void>;
  sendSelectedFiles: () => Promise<void>;
  sendImmediateEntries: (entries: ParsedClipboardEntry[]) => Promise<void>;
  runSpeedBenchmark: (engine?: 'webrtc' | 'cloud-pipe') => Promise<void>;
  stopSpeedBenchmark: () => void;
  acceptOffer: () => Promise<void>;
  declineOffer: () => void;
  pauseTransfer: () => void;
  resumeTransfer: () => Promise<void>;
  retryReconnect: () => void;
  cancelTransfer: () => void;
  markFileSaved: (fileId: string) => void;
  saveAllFiles: () => void;
  saveAllAsZip: () => Promise<void>;
  deleteReceivedItem: (fileId: string) => void;
  deleteOpfsTemp: (fileId: string) => void;
  releaseIdleMemory: () => void;
  disconnect: () => void;
  reset: () => void;
}

let sessionInstance: WebRTCSession | null = null;
let entryIdCounter = 0;

function nextEntryId(): string {
  entryIdCounter += 1;
  return `q-${Date.now().toString(36)}-${entryIdCounter}`;
}

function makePreviewUrlIfImage(file: File, kind: TransferItemKind): string | undefined {
  if (kind !== 'image' || file.size > MAX_IMAGE_PREVIEW_BYTES) return undefined;
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return undefined;
  try {
    return URL.createObjectURL(file);
  } catch {
    return undefined;
  }
}

function revokePreviewUrls(entries: SendQueueEntry[]): void {
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
  for (const entry of entries) {
    if (entry.previewUrl) {
      URL.revokeObjectURL(entry.previewUrl);
    }
  }
}

function getSession(onUpdate: (snapshot: SessionSnapshot) => void): WebRTCSession {
  if (!sessionInstance) {
    sessionInstance = new WebRTCSession(onUpdate);
  }
  return sessionInstance;
}

// Reset any legacy persisted 256 KB WebRTC chunk size back to 'auto' on boot.
migrateStaleChunkSizePreference();

const initialWanProfile = getEffectiveTransferProfile('wan', getDeviceProfile());
const initialWanChunkSize = resolveAutoChunkSizeForMode('wan');

const initialSnapshot: SessionSnapshot = {
  role: null,
  mode: 'wan',
  authMode: 'secret',
  phase: 'idle',
  transferState: 'idle',
  lastBatchOutcome: null,
  canSend: false,
  canPause: false,
  canResume: false,
  canRetry: false,
  canCancel: false,
  canEndSession: false,
  isBatchInFlight: false,
  roomId: null,
  sessionSecret: null,
  shareUrl: null,
  expiresAt: null,
  pendingApproval: null,
  localSasCode: null,
  senderAway: false,
  turboLanes: initialWanProfile.defaultLanes,
  chunkSizePreference: DEFAULT_CHUNK_SIZE_PREFERENCE,
  preferredChunkSize: initialWanChunkSize,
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
  security: {
    hmacVerified: false,
    dtlsState: 'pending',
    tlsVersion: null,
    dtlsCipher: null,
    routeKind: 'unknown',
    localCandidateType: null,
    remoteCandidateType: null,
  },
  telemetry: {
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
    targetLanes: initialWanProfile.defaultLanes,
    chunkSizeBytes: initialWanChunkSize - 12,
    channelMode: 'Unordered Reliable',
    transportEngine: 'webrtc',
    orderedChannels: true,
    rttMs: null,
    mainThreadLagMs: 0,
    receiverSpeedBytesPerSec: null,
    receiverSpeedMbps: null,
    finalizing: false,
    finalizeElapsedMs: null,
    storageFallbackReason: null,
    iceConnectionState: 'new',
    connectionState: 'new',
    candidatePairSummary: null,
    senderWorkerState: 'idle',
    receiverWorkerState: 'idle',
    lastErrorReason: null,
    lanes: [],
  },
  benchmark: {
    status: 'idle',
    totalBytes: BENCHMARK_TOTAL_BYTES,
    bytesTransferred: 0,
    speedBytesPerSec: 0,
    speedMbps: 0,
    elapsedMs: 0,
    laneBreakdown: [],
  },
  pendingOffer: null,
  transfers: [],
  receivedClearedAll: false,
  batchActive: false,
  paused: false,
  pausedBy: null,
  reconnectAttempt: 0,
  reconnectMaxAttempts: 5,
  reconnectCountdownSec: null,
  lastCompletedSummary: null,
  error: null,
  errorKind: null,
  notice: null,
};

export const useTransferStore = create<TransferStore>((set, get) => {
  const sync = (snapshot: SessionSnapshot) => set(snapshot);

  return {
    ...initialSnapshot,
    selectedFiles: [],
    selectedItems: [],
    noteCounter: 0,
    speedUnit: 'MBps',

    addFiles: (incoming) =>
      set((state) => {
        const existingKeys = new Set(
          state.selectedItems
            .filter((e) => e.kind !== 'text')
            .map((e) => `${e.file.name}:${e.file.size}:${e.file.lastModified}`),
        );
        const added: SendQueueEntry[] = [];
        for (const file of incoming) {
          const key = `${file.name}:${file.size}:${file.lastModified}`;
          if (existingKeys.has(key)) continue;
          existingKeys.add(key);
          const kind = inferItemKind(file.type, file.name);
          added.push({
            id: nextEntryId(),
            file,
            kind,
            previewUrl: makePreviewUrlIfImage(file, kind),
          });
        }
        const selectedItems = [...state.selectedItems, ...added];
        return {
          selectedItems,
          selectedFiles: selectedItems.map((e) => e.file),
        };
      }),

    addClipboardEntries: (entries) =>
      set((state) => {
        if (entries.length === 0) return state;
        let noteCounter = state.noteCounter;
        const added: SendQueueEntry[] = entries.map((entry) => {
          if (entry.kind === 'text') {
            noteCounter += 1;
            const text = entry.textContent ?? '';
            const normalized = createTextClipboardEntry(text, noteCounter);
            return {
              id: nextEntryId(),
              file: normalized.file,
              kind: 'text',
              textContent: text,
            };
          }
          const kind = inferItemKind(entry.file.type, entry.file.name, entry.kind);
          return {
            id: nextEntryId(),
            file: entry.file,
            kind,
            previewUrl: makePreviewUrlIfImage(entry.file, kind),
          };
        });
        const selectedItems = [...state.selectedItems, ...added];
        return {
          noteCounter,
          selectedItems,
          selectedFiles: selectedItems.map((e) => e.file),
        };
      }),

    addTextNote: (text) => {
      if (!text.trim() && text.length === 0) return;
      set((state) => {
        const nextIndex = state.noteCounter + 1;
        const created = createTextClipboardEntry(text, nextIndex);
        const selectedItems: SendQueueEntry[] = [
          ...state.selectedItems,
          {
            id: nextEntryId(),
            file: created.file,
            kind: 'text',
            textContent: text,
          },
        ];
        return {
          noteCounter: nextIndex,
          selectedItems,
          selectedFiles: selectedItems.map((e) => e.file),
        };
      });
    },

    updateTextNote: (id, text) =>
      set((state) => {
        const selectedItems = state.selectedItems.map((entry) => {
          if (entry.id !== id || entry.kind !== 'text') return entry;
          const bytes = new TextEncoder().encode(text);
          const file = new File([bytes], entry.file.name, {
            type: 'text/plain;charset=utf-8',
            lastModified: Date.now(),
          });
          return { ...entry, file, textContent: text };
        });
        return {
          selectedItems,
          selectedFiles: selectedItems.map((e) => e.file),
        };
      }),

    removeFile: (index) =>
      set((state) => {
        const removed = state.selectedItems[index];
        if (removed?.previewUrl) revokePreviewUrls([removed]);
        const selectedItems = state.selectedItems.filter((_, idx) => idx !== index);
        return {
          selectedItems,
          selectedFiles: selectedItems.map((e) => e.file),
        };
      }),

    removeQueueItem: (id) =>
      set((state) => {
        const removed = state.selectedItems.find((e) => e.id === id);
        if (removed?.previewUrl) revokePreviewUrls([removed]);
        const selectedItems = state.selectedItems.filter((e) => e.id !== id);
        return {
          selectedItems,
          selectedFiles: selectedItems.map((e) => e.file),
        };
      }),

    clearSelectedFiles: () =>
      set((state) => {
        revokePreviewUrls(state.selectedItems);
        return { selectedItems: [], selectedFiles: [] };
      }),

    toggleSpeedUnit: () =>
      set((state) => ({ speedUnit: state.speedUnit === 'MBps' ? 'Mbps' : 'MBps' })),

    setMode: (mode) => {
      getSession(sync).setMode(mode);
    },

    setTurboLanes: (lanes) => {
      getSession(sync).setTurboLanes(lanes);
    },

    setPreferredChunkSize: (pref) => {
      getSession(sync).setPreferredChunkSize(pref);
    },

    setOrderedChannels: (ordered) => {
      getSession(sync).setOrderedChannels(ordered);
    },

    setLanTcpEnabled: (enabled) => {
      getSession(sync).setLanTcpEnabled(enabled);
    },

    setCompressionEnabled: (enabled) => {
      getSession(sync).setCompressionEnabled(enabled);
    },

    prepare: () => {
      getSession(sync);
    },

    setAutoSpeedBoost: (enabled) => {
      getSession(sync).setAutoSpeedBoost(enabled);
    },

    setPreferredWanEngine: (engine) => {
      getSession(sync).setPreferredWanEngine(engine);
    },

    boostToCloudPipe: async () => {
      await getSession(sync).boostToCloudPipe();
    },

    setVerifyIntegrity: (enabled) => {
      getSession(sync).setVerifyIntegrity(enabled);
    },

    startSender: async () => {
      const mode = get().mode;
      await getSession(sync).startSender(mode);
    },

    connectWithPairingTarget: async (target) => {
      await getSession(sync).connectWithPairingTarget(target);
    },

    startReceiver: async (roomId, secret = null, mode) => {
      await getSession(sync).startReceiver(roomId, secret, mode ?? get().mode);
    },

    approvePendingConnection: () => {
      getSession(sync).approvePendingConnection();
    },

    rejectPendingConnection: () => {
      getSession(sync).rejectPendingConnection();
    },

    switchToInternetMode: async () => {
      const { role, roomId, sessionSecret, authMode } = get();
      if (role === 'receiver' && roomId) {
        await getSession(sync).connectWithPairingTarget({
          roomId,
          secret: authMode === 'ecdh' ? null : sessionSecret,
          mode: 'wan',
        });
        return;
      }
      await getSession(sync).startSender('wan');
    },

    sendSelectedFiles: async () => {
      const items = get().selectedItems;
      if (items.length === 0) return;
      try {
        const outcome = await getSession(sync).sendFiles(
          items.map((item) => ({
            file: item.file,
            kind: item.kind,
            textContent: item.textContent,
          })),
        );
        if (outcome === 'completed' || outcome === 'cancelled') {
          revokePreviewUrls(items);
          set({ selectedItems: [], selectedFiles: [] });
        }
      } catch (err) {
        set({
          error: err instanceof Error ? err.message : 'Unable to start transfer.',
          errorKind: 'generic',
        });
      }
    },

    sendImmediateEntries: async (entries) => {
      if (entries.length === 0) return;
      try {
        await getSession(sync).sendFiles(entries);
      } catch (err) {
        set({
          error: err instanceof Error ? err.message : 'Unable to send clipboard item.',
          errorKind: 'generic',
        });
      }
    },

    runSpeedBenchmark: async (engine) => {
      await getSession(sync).runSpeedBenchmark(engine);
    },

    stopSpeedBenchmark: () => {
      getSession(sync).stopSpeedBenchmark();
    },

    acceptOffer: async () => {
      await getSession(sync).acceptOffer();
    },

    declineOffer: () => {
      getSession(sync).declineOffer();
    },

    pauseTransfer: () => {
      getSession(sync).pauseTransfer();
    },

    resumeTransfer: async () => {
      await getSession(sync).resumeTransfer();
    },

    retryReconnect: () => {
      getSession(sync).retryReconnect();
    },

    cancelTransfer: () => {
      getSession(sync).cancelTransfer();
    },

    markFileSaved: (fileId) => {
      getSession(sync).markFileSaved(fileId);
    },

    saveAllFiles: () => {
      getSession(sync).saveAllFiles();
    },

    saveAllAsZip: async () => {
      await getSession(sync).saveAllAsZip();
    },

    deleteReceivedItem: (fileId) => {
      getSession(sync).deleteReceivedItem(fileId);
    },

    deleteOpfsTemp: (fileId) => {
      getSession(sync).deleteReceivedItem(fileId);
    },

    releaseIdleMemory: () => {
      getSession(sync).releaseIdleMemory();
    },

    disconnect: () => {
      getSession(sync).disconnect();
    },

    reset: () => {
      revokePreviewUrls(get().selectedItems);
      getSession(sync).reset();
      set({ selectedItems: [], selectedFiles: [], noteCounter: 0 });
    },
  };
});
