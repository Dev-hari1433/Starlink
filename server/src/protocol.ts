import { isValidRoomId, normalizeRoomId } from './room-id.js';

export type PeerRole = 'sender' | 'receiver';
export type AuthMode = 'secret' | 'ecdh';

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

export const MAX_SIGNAL_LANE = 15;
/** Highest lane of the LAN pipe, which uses fewer sockets than WebRTC uses connections. */
export const MAX_PIPE_LANE = 7;

export type ClientMessage =
  | { type: 'create-room' }
  | { type: 'resume-room'; roomId: string; reconnectToken: string }
  | { type: 'join-room'; roomId: string; authMode?: AuthMode }
  | { type: 'ecdh-public-key'; roomId: string; publicKey: string }
  | { type: 'sas-approve'; roomId: string }
  | { type: 'auth-challenge'; roomId: string; nonce: string }
  | { type: 'auth-response'; roomId: string; mac: string; verified?: undefined }
  | { type: 'auth-response'; roomId: string; verified: true; mac?: undefined }
  | { type: 'signal'; roomId: string; lane?: number; signal: SignalPayload }
  | { type: 'peer-left'; roomId?: string }
  | { type: 'error'; roomId?: string; code: 'AUTH_FAILED'; message?: string };

export type ServerMessage =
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
  | { type: 'lan-stream-token'; roomId: string; token: string; relay?: RelayGrant }
  | { type: 'peer-left'; roomId: string; role: PeerRole }
  | { type: 'error'; code: ErrorCode; message: string; roomId?: string };

/** Access to the standalone E2EE relay (`/relay`), granted only to a verified pair. */
export interface RelayGrant {
  url: string;
  ticket: string;
}

export type ParseResult =
  | { ok: true; message: ClientMessage }
  | { ok: false; code: ErrorCode; message: string };

const MAX_NONCE_LENGTH = 128;
const MAX_MAC_LENGTH = 128;
const MAX_RECONNECT_TOKEN_LENGTH = 128;
const MAX_ECDH_KEY_LENGTH = 128;
const MIN_ECDH_KEY_LENGTH = 80;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_SDP_LENGTH = 48 * 1024;
const MAX_CANDIDATE_LENGTH = 4 * 1024;
const MAX_ERROR_MESSAGE_LENGTH = 256;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedSet = new Set(allowed);
  return Object.keys(obj).every((key) => allowedSet.has(key));
}

function parseRoomIdField(value: unknown): { ok: true; roomId: string } | { ok: false; message: string } {
  if (typeof value !== 'string') {
    return { ok: false, message: 'roomId must be a string.' };
  }
  const normalized = normalizeRoomId(value);
  if (!isValidRoomId(normalized)) {
    return { ok: false, message: 'roomId must be a valid 6-character code.' };
  }
  return { ok: true, roomId: normalized };
}

function parseSignalPayload(value: unknown): SignalPayload | null {
  if (!isRecord(value)) return null;

  if (value.kind === 'sdp') {
    if (!hasOnlyKeys(value, ['kind', 'description'])) return null;
    const desc = value.description;
    if (!isRecord(desc) || !hasOnlyKeys(desc, ['type', 'sdp'])) return null;
    if (desc.type !== 'offer' && desc.type !== 'answer') return null;
    if (typeof desc.sdp !== 'string' || desc.sdp.length === 0 || desc.sdp.length > MAX_SDP_LENGTH) {
      return null;
    }
    return {
      kind: 'sdp',
      description: { type: desc.type, sdp: desc.sdp },
    };
  }

  if (value.kind === 'transport') {
    if (value.action === 'cancel') {
      if (!hasOnlyKeys(value, ['kind', 'action', 'batchId'])) return null;
      if (typeof value.batchId !== 'string' || !/^[0-9a-f]{16}$/.test(value.batchId)) return null;
      return { kind: 'transport', action: 'cancel', batchId: value.batchId };
    }
    if (value.action === 'pause' || value.action === 'resume') {
      if (!hasOnlyKeys(value, ['kind', 'action', 'batchId', 'seq'])) return null;
      if (typeof value.batchId !== 'string' || !/^[0-9a-f]{16}$/.test(value.batchId)) return null;
      if (typeof value.seq !== 'number' || !Number.isSafeInteger(value.seq) || value.seq < 1) {
        return null;
      }
      return { kind: 'transport', action: value.action, batchId: value.batchId, seq: value.seq };
    }
    if (!hasOnlyKeys(value, ['kind', 'action'])) return null;
    if (value.action !== 'use-relay' && value.action !== 'restart-ice') return null;
    return { kind: 'transport', action: value.action };
  }

  if (value.kind === 'ice') {
    if (!hasOnlyKeys(value, ['kind', 'candidate'])) return null;
    const cand = value.candidate;
    if (
      !isRecord(cand) ||
      !hasOnlyKeys(cand, ['candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment'])
    ) {
      return null;
    }
    if (typeof cand.candidate !== 'string' || cand.candidate.length > MAX_CANDIDATE_LENGTH) {
      return null;
    }
    if (cand.sdpMid !== undefined && cand.sdpMid !== null && typeof cand.sdpMid !== 'string') {
      return null;
    }
    if (
      cand.sdpMLineIndex !== undefined &&
      cand.sdpMLineIndex !== null &&
      (typeof cand.sdpMLineIndex !== 'number' || !Number.isInteger(cand.sdpMLineIndex))
    ) {
      return null;
    }
    if (
      cand.usernameFragment !== undefined &&
      cand.usernameFragment !== null &&
      typeof cand.usernameFragment !== 'string'
    ) {
      return null;
    }
    return {
      kind: 'ice',
      candidate: {
        candidate: cand.candidate,
        ...(cand.sdpMid !== undefined ? { sdpMid: cand.sdpMid } : {}),
        ...(cand.sdpMLineIndex !== undefined ? { sdpMLineIndex: cand.sdpMLineIndex } : {}),
        ...(cand.usernameFragment !== undefined ? { usernameFragment: cand.usernameFragment } : {}),
      },
    };
  }

  return null;
}

/**
 * Strictly validates and whitelists incoming client signaling frames so
 * arbitrary metadata, file names, or keys can never be relayed or logged.
 */
export function parseClientMessage(raw: string): ParseResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'INVALID_MESSAGE', message: 'Malformed JSON payload.' };
  }

  if (!isRecord(data) || typeof data.type !== 'string') {
    return { ok: false, code: 'INVALID_MESSAGE', message: 'Message must be a JSON object with a type.' };
  }

  switch (data.type) {
    case 'create-room': {
      if (!hasOnlyKeys(data, ['type'])) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Unexpected fields in create-room.' };
      }
      return { ok: true, message: { type: 'create-room' } };
    }

    case 'resume-room': {
      if (!hasOnlyKeys(data, ['type', 'roomId', 'reconnectToken'])) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Unexpected fields in resume-room.' };
      }
      const room = parseRoomIdField(data.roomId);
      if (!room.ok) {
        return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
      }
      if (
        typeof data.reconnectToken !== 'string' ||
        data.reconnectToken.length < 16 ||
        data.reconnectToken.length > MAX_RECONNECT_TOKEN_LENGTH ||
        !BASE64URL_PATTERN.test(data.reconnectToken)
      ) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Invalid reconnectToken.' };
      }
      return {
        ok: true,
        message: { type: 'resume-room', roomId: room.roomId, reconnectToken: data.reconnectToken },
      };
    }

    case 'join-room': {
      if (!hasOnlyKeys(data, ['type', 'roomId', 'authMode'])) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Unexpected fields in join-room.' };
      }
      const room = parseRoomIdField(data.roomId);
      if (!room.ok) {
        return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
      }
      let authMode: AuthMode | undefined;
      if (data.authMode !== undefined) {
        if (data.authMode !== 'secret' && data.authMode !== 'ecdh') {
          return { ok: false, code: 'INVALID_MESSAGE', message: 'Invalid authMode.' };
        }
        authMode = data.authMode;
      }
      return {
        ok: true,
        message: {
          type: 'join-room',
          roomId: room.roomId,
          ...(authMode !== undefined ? { authMode } : {}),
        },
      };
    }

    case 'ecdh-public-key': {
      if (!hasOnlyKeys(data, ['type', 'roomId', 'publicKey'])) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Unexpected fields in ecdh-public-key.' };
      }
      const room = parseRoomIdField(data.roomId);
      if (!room.ok) {
        return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
      }
      if (
        typeof data.publicKey !== 'string' ||
        data.publicKey.length < MIN_ECDH_KEY_LENGTH ||
        data.publicKey.length > MAX_ECDH_KEY_LENGTH ||
        !BASE64URL_PATTERN.test(data.publicKey)
      ) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Invalid ECDH public key.' };
      }
      return {
        ok: true,
        message: { type: 'ecdh-public-key', roomId: room.roomId, publicKey: data.publicKey },
      };
    }

    case 'sas-approve': {
      if (!hasOnlyKeys(data, ['type', 'roomId'])) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Unexpected fields in sas-approve.' };
      }
      const room = parseRoomIdField(data.roomId);
      if (!room.ok) {
        return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
      }
      return { ok: true, message: { type: 'sas-approve', roomId: room.roomId } };
    }

    case 'auth-challenge': {
      if (!hasOnlyKeys(data, ['type', 'roomId', 'nonce'])) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Unexpected fields in auth-challenge.' };
      }
      const room = parseRoomIdField(data.roomId);
      if (!room.ok) {
        return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
      }
      if (typeof data.nonce !== 'string' || data.nonce.length < 8 || data.nonce.length > MAX_NONCE_LENGTH) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Invalid auth challenge nonce.' };
      }
      return { ok: true, message: { type: 'auth-challenge', roomId: room.roomId, nonce: data.nonce } };
    }

    case 'auth-response': {
      if (!hasOnlyKeys(data, ['type', 'roomId', 'mac', 'verified'])) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Unexpected fields in auth-response.' };
      }
      const room = parseRoomIdField(data.roomId);
      if (!room.ok) {
        return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
      }
      const hasMac = data.mac !== undefined;
      const hasVerified = data.verified !== undefined;
      if (hasMac === hasVerified) {
        return {
          ok: false,
          code: 'INVALID_MESSAGE',
          message: 'auth-response must contain either mac or verified.',
        };
      }
      if (hasMac) {
        if (typeof data.mac !== 'string' || data.mac.length < 1 || data.mac.length > MAX_MAC_LENGTH) {
          return { ok: false, code: 'INVALID_MESSAGE', message: 'Invalid auth response MAC.' };
        }
        return { ok: true, message: { type: 'auth-response', roomId: room.roomId, mac: data.mac } };
      }
      if (data.verified !== true) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'verified must be true.' };
      }
      return { ok: true, message: { type: 'auth-response', roomId: room.roomId, verified: true } };
    }

    case 'signal': {
      if (!hasOnlyKeys(data, ['type', 'roomId', 'lane', 'signal'])) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Unexpected fields in signal.' };
      }
      const room = parseRoomIdField(data.roomId);
      if (!room.ok) {
        return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
      }
      let lane: number | undefined;
      if (data.lane !== undefined) {
        if (
          typeof data.lane !== 'number' ||
          !Number.isInteger(data.lane) ||
          data.lane < 0 ||
          data.lane > MAX_SIGNAL_LANE
        ) {
          return {
            ok: false,
            code: 'INVALID_MESSAGE',
            message: `lane must be an integer between 0 and ${MAX_SIGNAL_LANE}.`,
          };
        }
        lane = data.lane;
      }
      const signal = parseSignalPayload(data.signal);
      if (!signal) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Invalid WebRTC signal payload.' };
      }
      return {
        ok: true,
        message: {
          type: 'signal',
          roomId: room.roomId,
          ...(lane !== undefined ? { lane } : {}),
          signal,
        },
      };
    }

    case 'peer-left': {
      if (!hasOnlyKeys(data, ['type', 'roomId'])) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Unexpected fields in peer-left.' };
      }
      if (data.roomId !== undefined) {
        const room = parseRoomIdField(data.roomId);
        if (!room.ok) {
          return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
        }
        return { ok: true, message: { type: 'peer-left', roomId: room.roomId } };
      }
      return { ok: true, message: { type: 'peer-left' } };
    }

    case 'error': {
      if (!hasOnlyKeys(data, ['type', 'roomId', 'code', 'message'])) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Unexpected fields in error.' };
      }
      if (data.code !== 'AUTH_FAILED') {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Unsupported client error code.' };
      }
      let roomId: string | undefined;
      if (data.roomId !== undefined) {
        const room = parseRoomIdField(data.roomId);
        if (!room.ok) {
          return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
        }
        roomId = room.roomId;
      }
      const message =
        typeof data.message === 'string'
          ? data.message.slice(0, MAX_ERROR_MESSAGE_LENGTH)
          : undefined;
      return {
        ok: true,
        message: {
          type: 'error',
          code: 'AUTH_FAILED',
          ...(roomId !== undefined ? { roomId } : {}),
          ...(message !== undefined ? { message } : {}),
        },
      };
    }

    default:
      return { ok: false, code: 'INVALID_MESSAGE', message: `Unknown message type: ${data.type}` };
  }
}
