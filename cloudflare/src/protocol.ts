/**
 * Zero-dependency Web-standards signaling protocol & room-ID helpers
 * matching `/server/src/protocol.ts` and `/server/src/room-id.ts` byte-for-byte.
 * Runs identically in Cloudflare Workers and Node 20+.
 */

export const ROOM_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_ID_LENGTH = 6;
export const MAX_SIGNAL_LANE = 15;

const ROOM_ID_PATTERN = new RegExp(`^[${ROOM_ID_ALPHABET}]{${ROOM_ID_LENGTH}}$`);
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_NONCE_LENGTH = 128;
const MAX_MAC_LENGTH = 128;
const MAX_RECONNECT_TOKEN_LENGTH = 128;
const MAX_ECDH_KEY_LENGTH = 128;
const MIN_ECDH_KEY_LENGTH = 80;
const MAX_SDP_LENGTH = 48 * 1024;
const MAX_CANDIDATE_LENGTH = 4 * 1024;
const MAX_ERROR_MESSAGE_LENGTH = 256;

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
  | {
      type: 'lan-stream-token';
      roomId: string;
      token: string;
      relay: { url: string; ticket: string };
    }
  | { type: 'peer-left'; roomId: string; role: PeerRole }
  | { type: 'error'; code: ErrorCode; message: string; roomId?: string };

export type ParseResult =
  | { ok: true; message: ClientMessage }
  | { ok: false; code: ErrorCode; message: string };

export function randomBytesWeb(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

export function randomBase64Url(byteLength = 24): string {
  const bytes = randomBytesWeb(byteLength);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function generateRoomId(
  randomBytesFn: (size: number) => Uint8Array = randomBytesWeb,
): string {
  const bytes = randomBytesFn(ROOM_ID_LENGTH);
  let result = '';
  for (let i = 0; i < ROOM_ID_LENGTH; i++) {
    result += ROOM_ID_ALPHABET[bytes[i]! & 0x1f]!;
  }
  return result;
}

export function normalizeRoomId(raw: string): string {
  return raw
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00A0]/g, '')
    .replace(/[\s\-_]+/g, '')
    .toUpperCase();
}

export function isValidRoomId(roomId: string): boolean {
  return ROOM_ID_PATTERN.test(roomId);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedSet = new Set(allowed);
  return Object.keys(obj).every((key) => allowedSet.has(key));
}

function parseRoomIdField(
  value: unknown,
): { ok: true; roomId: string } | { ok: false; message: string } {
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
    return { kind: 'sdp', description: { type: desc.type, sdp: desc.sdp } };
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
    case 'create-room':
      if (!hasOnlyKeys(data, ['type'])) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Unexpected fields in create-room.' };
      }
      return { ok: true, message: { type: 'create-room' } };

    case 'resume-room': {
      if (!hasOnlyKeys(data, ['type', 'roomId', 'reconnectToken'])) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Unexpected fields in resume-room.' };
      }
      const room = parseRoomIdField(data.roomId);
      if (!room.ok) return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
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
      if (!room.ok) return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
      let authMode: AuthMode | undefined;
      if (data.authMode !== undefined) {
        if (data.authMode !== 'secret' && data.authMode !== 'ecdh') {
          return { ok: false, code: 'INVALID_MESSAGE', message: 'Invalid authMode.' };
        }
        authMode = data.authMode;
      }
      return {
        ok: true,
        message: { type: 'join-room', roomId: room.roomId, ...(authMode !== undefined ? { authMode } : {}) },
      };
    }

    case 'ecdh-public-key': {
      if (!hasOnlyKeys(data, ['type', 'roomId', 'publicKey'])) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Unexpected fields in ecdh-public-key.' };
      }
      const room = parseRoomIdField(data.roomId);
      if (!room.ok) return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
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
      if (!room.ok) return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
      return { ok: true, message: { type: 'sas-approve', roomId: room.roomId } };
    }

    case 'auth-challenge': {
      if (!hasOnlyKeys(data, ['type', 'roomId', 'nonce'])) {
        return { ok: false, code: 'INVALID_MESSAGE', message: 'Unexpected fields in auth-challenge.' };
      }
      const room = parseRoomIdField(data.roomId);
      if (!room.ok) return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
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
      if (!room.ok) return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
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
      if (!room.ok) return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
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
        if (!room.ok) return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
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
        if (!room.ok) return { ok: false, code: 'INVALID_ROOM_ID', message: room.message };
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

export const DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024;
export const DEFAULT_STUN_URLS = [
  'stun:stun.cloudflare.com:3478',
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
] as const;

const TEXT_ENCODER = new TextEncoder();

export interface CorsEnv {
  ALLOWED_ORIGINS?: string;
}

export function parseOrigins(raw?: string): string[] {
  return (raw ?? '*')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function buildCorsHeaders(
  request: Request,
  env: CorsEnv,
): Record<string, string> {
  const allowed = parseOrigins(env.ALLOWED_ORIGINS);
  const origin = request.headers.get('Origin') ?? '';
  let allowOrigin = '';
  const wildcard = allowed.length === 0 || allowed.includes('*');
  if (wildcard) {
    allowOrigin = '*';
  } else if (origin && allowed.includes(origin)) {
    allowOrigin = origin;
  }
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
  if (allowOrigin) {
    headers['Access-Control-Allow-Origin'] = allowOrigin;
  }
  if (!wildcard) {
    headers['Vary'] = 'Origin';
  }
  return headers;
}

export function isOriginAllowed(request: Request, env: CorsEnv): boolean {
  const allowed = parseOrigins(env.ALLOWED_ORIGINS);
  if (allowed.length === 0 || allowed.includes('*')) return true;
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  return allowed.includes(origin);
}

export function readMaxPayload(env: { MAX_PAYLOAD_BYTES?: string }): number {
  const parsed = Number.parseInt(env.MAX_PAYLOAD_BYTES ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_PAYLOAD_BYTES;
}

export function sanitizeIceUrl(rawEntry: string): string | null {
  const trimmed = rawEntry.trim().replace(/^['"]+|['"]+$/g, '').trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return null;

  const iceMatch = /^(stun|stuns|turn|turns):(.*)$/i.exec(trimmed);
  if (iceMatch) {
    const scheme = iceMatch[1]!.toLowerCase();
    let rest = iceMatch[2]!;
    if (rest.startsWith('//')) {
      rest = rest.slice(2);
    }
    const hostPort = rest.split('?')[0] ?? '';
    if (!hostPort || hostPort.includes('/')) return null;
    return `${scheme}:${rest}`;
  }

  if (trimmed.includes('://') || trimmed.includes('/')) return null;
  if (trimmed.includes(':') && !/^(?:\[[0-9a-f:]+\]|[a-z0-9.-]+):\d{1,5}$/i.test(trimmed)) {
    return null;
  }
  return `stun:${trimmed}`;
}

export function parseStunUrls(raw?: string): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const part of (raw ?? '').split(',')) {
    const clean = sanitizeIceUrl(part);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      list.push(clean);
    }
  }
  return list.length > 0 ? list : [...DEFAULT_STUN_URLS];
}

export function sanitizeTurnIceServers(raw: unknown): Array<Record<string, unknown>> {
  const entries = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const sanitized: Array<Record<string, unknown>> = [];
  for (const candidate of entries) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const entry = candidate as Record<string, unknown>;
    let urls: string | string[] | null = null;
    if (typeof entry.urls === 'string') {
      const clean = sanitizeIceUrl(entry.urls);
      if (clean) urls = clean;
    } else if (Array.isArray(entry.urls)) {
      const cleanUrls: string[] = [];
      for (const u of entry.urls) {
        if (typeof u !== 'string') continue;
        const clean = sanitizeIceUrl(u);
        if (clean) cleanUrls.push(clean);
      }
      if (cleanUrls.length > 0) urls = cleanUrls;
    }
    if (!urls) continue;
    sanitized.push({
      urls,
      ...(typeof entry.username === 'string' ? { username: entry.username } : {}),
      ...(typeof entry.credential === 'string' ? { credential: entry.credential } : {}),
    });
  }
  return sanitized;
}

export function safeCloseCode(code: number): number {
  if (Number.isInteger(code) && code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015) {
    return code;
  }
  return 1000;
}

export function utf8ByteLength(text: string): number {
  return TEXT_ENCODER.encode(text).byteLength;
}
