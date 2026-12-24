export type PeerRole = 'sender' | 'receiver';
export type NetworkMode = 'lan' | 'wan';
export type AuthMode = 'secret' | 'ecdh';

export const MAX_SIGNAL_LANE = 7;

export type ErrorCode =
  | 'INVALID_MESSAGE'
  | 'PAYLOAD_TOO_LARGE'
  | 'ROOM_NOT_FOUND'
  | 'ROOM_FULL'
  | 'ALREADY_IN_ROOM'
  | 'NOT_IN_ROOM'
  | 'PEER_NOT_CONNECTED'
  | 'UNAUTHORIZED'
  | 'AUTH_FAILED'
  | 'INVALID_ROOM_ID'
  | 'RATE_LIMITED'
  | 'SENDER_AWAY';

export interface SdpSignal {
  kind: 'sdp';
  description: {
    type: 'offer' | 'answer';
    sdp: string;
  };
}

export interface IceSignal {
  kind: 'ice';
  candidate: {
    candidate: string;
    sdpMid?: string | null;
    sdpMLineIndex?: number | null;
    usernameFragment?: string | null;
  };
}

/** Session steps that must not wait behind file data on a congested peer link. */
export type TransportSignal =
  | { kind: 'transport'; action: 'use-relay' | 'restart-ice' }
  | { kind: 'transport'; action: 'cancel'; batchId: string }
  | { kind: 'transport'; action: 'pause' | 'resume'; batchId: string; seq: number };

export type SignalPayload = SdpSignal | IceSignal | TransportSignal;

export type ClientSignalingMessage =
  | { type: 'create-room' }
  | { type: 'resume-room'; roomId: string; reconnectToken: string }
  | { type: 'join-room'; roomId: string; authMode?: AuthMode }
  | { type: 'ecdh-public-key'; roomId: string; publicKey: string }
  | { type: 'sas-approve'; roomId: string }
  | { type: 'auth-challenge'; roomId: string; nonce: string }
  | { type: 'auth-response'; roomId: string; mac: string }
  | { type: 'auth-response'; roomId: string; verified: true }
  | { type: 'signal'; roomId: string; lane?: number; signal: SignalPayload }
  | { type: 'peer-left'; roomId?: string }
  | { type: 'error'; roomId?: string; code: 'AUTH_FAILED'; message?: string };

export type ServerSignalingMessage =
  | {
      type: 'create-room';
      roomId: string;
      role: 'sender';
      expiresAt: number;
      reconnectToken: string;
    }
  | {
      type: 'resume-room';
      roomId: string;
      role: 'sender';
      expiresAt: number;
      peerConnected: boolean;
    }
  | {
      type: 'join-room';
      roomId: string;
      role: 'receiver';
      expiresAt?: number;
      peerJoined?: boolean;
      authMode?: AuthMode;
      senderOnline?: boolean;
    }
  | { type: 'ecdh-public-key'; roomId: string; from: PeerRole; publicKey: string }
  | { type: 'sas-approve'; roomId: string; from: 'sender' }
  | { type: 'sender-disconnected'; roomId: string; graceMs: number }
  | { type: 'sender-reconnected'; roomId: string }
  | { type: 'auth-challenge'; roomId: string; from: PeerRole; nonce: string }
  | {
      type: 'auth-response';
      roomId: string;
      from: PeerRole;
      mac?: string;
      verified?: true;
    }
  | { type: 'signal'; roomId: string; from: PeerRole; lane?: number; signal: SignalPayload }
  | {
      type: 'lan-stream-token';
      roomId: string;
      token: string;
      relay?: { url: string; ticket: string };
    }
  | { type: 'peer-left'; roomId: string; role: PeerRole }
  | { type: 'error'; code: ErrorCode; message: string; roomId?: string };

export type TransferItemKind = 'file' | 'text' | 'image';

export interface FileManifestItem {
  id: string;
  name: string;
  size: number;
  type: string;
  totalChunks: number;
  chunkSize: number;
  kind?: TransferItemKind;
}

export type ControlMessage =
  | {
      type: 'manifest';
      batchId: string;
      files: FileManifestItem[];
      turboLanes?: number;
      /** WebRTC connections to open. Separate so peers that know only `turboLanes` still accept. */
      webrtcLanes?: number;
      verifyIntegrity?: boolean;
      sctpMaxMessageSize?: number;
      preferredChunkSize?: number;
      orderedChannels?: boolean;
      lanBatchTag?: number;
    }
  | {
      type: 'accept';
      batchId: string;
      sctpMaxMessageSize?: number;
      negotiatedChunkSize?: number;
      sequentialStream?: boolean;
      maxLanes?: number;
    }
  | { type: 'decline'; batchId: string }
  | {
      type: 'file-start';
      batchId: string;
      fileId: string;
      fileIndex: number;
      chunkSize?: number;
      totalChunks?: number;
    }
  | {
      type: 'file-ready';
      batchId: string;
      fileId: string;
      fileIndex: number;
      nextChunkIndex: number;
    }
  | {
      type: 'file-hash';
      batchId: string;
      fileId: string;
      fileIndex: number;
      sha256: string;
      hashScheme?: 'merkle-4m' | 'transport-only' | 'sha256';
    }
  | {
      type: 'file-received';
      batchId: string;
      fileId: string;
      fileIndex: number;
      sha256: string;
      verified: boolean;
      skipped?: boolean;
      hashScheme?: 'merkle-4m' | 'transport-only' | 'sha256';
    }
  | { type: 'sync-request'; batchId: string; fileIndex: number }
  | {
      type: 'sync-status';
      batchId: string;
      fileIndex: number;
      nextChunkIndex: number;
      missingRanges: Array<[number, number]>;
      completed?: boolean;
      isLanSlab?: boolean;
      slabSize?: number;
    }
  /** `seq` rises with every Pause or Resume in a batch, so a late copy can be told apart. */
  | { type: 'pause'; batchId: string; seq?: number; reason?: string }
  | { type: 'resume'; batchId: string; seq?: number }
  | {
      type: 'resume-from';
      batchId?: string;
      fileIndex: number;
      nextChunkIndex: number;
      missingRanges?: Array<[number, number]>;
    }
  | {
      type: 'stream-credit';
      batchId: string;
      fileIndex: number;
      maxByteOffset: number;
    }
  | {
      type: 'stream-switch';
      batchId: string;
      target: 'cloud-pipe';
      resumeFrom: Array<{
        fileIndex: number;
        nextOffset: number;
        missingRanges?: Array<[number, number]>;
      }>;
      laneCount?: number;
      slabBytes?: number;
    }
  | { type: 'stream-switch-ready'; batchId: string; target: 'cloud-pipe' }
  | { type: 'transfer-complete'; batchId: string }
  | { type: 'cancel'; batchId: string; reason?: string }
  | {
      type: 'file-start-batch';
      batchId: string;
      items: Array<{
        fileId: string;
        fileIndex: number;
        chunkSize?: number;
        totalChunks?: number;
      }>;
    }
  | {
      type: 'file-hash-batch';
      batchId: string;
      items: Array<{
        fileId: string;
        fileIndex: number;
        sha256: string;
        hashScheme?: 'merkle-4m' | 'transport-only' | 'sha256';
      }>;
    }
  | {
      type: 'file-received-batch';
      batchId: string;
      items: Array<{
        fileId: string;
        fileIndex: number;
        sha256: string;
        verified: boolean;
        skipped?: boolean;
        hashScheme?: 'merkle-4m' | 'transport-only' | 'sha256';
      }>;
    }
  | {
      type: 'rx-stats';
      batchId: string;
      bytesPerSec: number;
      mbps: number;
      ackedFiles?: Array<{ fileIndex: number; nextChunk: number }>;
      /** The receiver's disk is behind; stop sending file data until this is false again. */
      hold?: boolean;
    }
  | { type: 'benchmark-start'; batchId: string; totalBytes: number; chunkSize: number }
  | { type: 'benchmark-ready'; batchId: string }
  | { type: 'benchmark-done'; batchId: string; bytesReceived: number; elapsedMs: number }
  | { type: 'benchmark-cancel'; batchId: string };
