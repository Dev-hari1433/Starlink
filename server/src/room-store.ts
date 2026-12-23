import crypto from 'node:crypto';
import type { AuthMode, PeerRole } from './protocol.js';
import { generateRoomId } from './room-id.js';

export const DEFAULT_ROOM_TTL_MS = 10 * 60 * 1000;
/** Lifetime of a room once both peers are verified; ends early when either peer leaves. */
export const PAIRED_ROOM_TTL_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_SENDER_GRACE_MS = 60 * 1000;

export interface RoomRecord<TPeer> {
  roomId: string;
  createdAt: number;
  expiresAt: number;
  sender: TPeer;
  receiver: TPeer | null;
  reconnectToken: string;
  senderOnline: boolean;
  senderGraceUntil: number | null;
  authMode: AuthMode;
  senderSasApproved: boolean;
  senderVerified: boolean;
  receiverVerified: boolean;
  streamToken: string | null;
}

export type JoinRoomResult<TPeer> =
  | { ok: true; room: RoomRecord<TPeer> }
  | { ok: false; reason: 'not_found' | 'full' };

export type ResumeRoomResult<TPeer> =
  | { ok: true; room: RoomRecord<TPeer> }
  | { ok: false; reason: 'not_found' | 'invalid_token' };

export interface RemovePeerResult<TPeer> {
  roomDeleted: boolean;
  remainingPeer: TPeer | null;
  role: PeerRole | null;
}

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Abstract ephemeral room storage contract.
 * Swap InMemoryRoomStore for a Redis/Valkey/Durable Object adapter in multi-node deployments.
 */
export interface RoomStore<TPeer> {
  create(sender: TPeer): RoomRecord<TPeer>;
  get(roomId: string): RoomRecord<TPeer> | undefined;
  join(roomId: string, receiver: TPeer, authMode?: AuthMode): JoinRoomResult<TPeer>;
  markSenderDisconnected(roomId: string, graceMs?: number): RoomRecord<TPeer> | null;
  resumeSender(roomId: string, reconnectToken: string, newSender: TPeer): ResumeRoomResult<TPeer>;
  removePeer(roomId: string, peer: TPeer): RemovePeerResult<TPeer>;
  evictReceiver(roomId: string): TPeer | null;
  markSasApproved(roomId: string): boolean;
  markVerified(roomId: string, verifiedRole: PeerRole): boolean;
  ensureStreamToken(roomId: string): string | null;
  isFullyVerified(roomId: string): boolean;
  cleanupExpired(now?: number): RoomRecord<TPeer>[];
  size(): number;
  clear(): void;
}

export interface InMemoryRoomStoreOptions {
  ttlMs?: number;
  senderGraceMs?: number;
  now?: () => number;
  generateId?: () => string;
  maxIdAttempts?: number;
}

export class InMemoryRoomStore<TPeer> implements RoomStore<TPeer> {
  private readonly rooms = new Map<string, RoomRecord<TPeer>>();
  private readonly ttlMs: number;
  private readonly senderGraceMs: number;
  private readonly now: () => number;
  private readonly generateId: () => string;
  private readonly maxIdAttempts: number;

  constructor(options: InMemoryRoomStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_ROOM_TTL_MS;
    this.senderGraceMs = options.senderGraceMs ?? DEFAULT_SENDER_GRACE_MS;
    this.now = options.now ?? (() => Date.now());
    this.generateId = options.generateId ?? (() => generateRoomId());
    this.maxIdAttempts = options.maxIdAttempts ?? 32;
  }

  create(sender: TPeer): RoomRecord<TPeer> {
    const timestamp = this.now();
    this.cleanupExpired(timestamp);

    let roomId = '';
    for (let attempt = 0; attempt < this.maxIdAttempts; attempt++) {
      const candidate = this.generateId();
      if (!this.rooms.has(candidate)) {
        roomId = candidate;
        break;
      }
    }
    if (!roomId) {
      throw new Error('Failed to allocate a unique room ID.');
    }

    const record: RoomRecord<TPeer> = {
      roomId,
      createdAt: timestamp,
      expiresAt: timestamp + this.ttlMs,
      sender,
      receiver: null,
      reconnectToken: crypto.randomBytes(24).toString('base64url'),
      senderOnline: true,
      senderGraceUntil: null,
      authMode: 'secret',
      senderSasApproved: false,
      senderVerified: false,
      receiverVerified: false,
      streamToken: null,
    };
    this.rooms.set(roomId, record);
    return record;
  }

  get(roomId: string): RoomRecord<TPeer> | undefined {
    const room = this.rooms.get(roomId);
    if (!room) return undefined;
    if (this.isExpired(room, this.now())) {
      this.rooms.delete(roomId);
      return undefined;
    }
    return room;
  }

  join(roomId: string, receiver: TPeer, authMode: AuthMode = 'secret'): JoinRoomResult<TPeer> {
    const room = this.get(roomId);
    if (!room) {
      return { ok: false, reason: 'not_found' };
    }
    if (room.receiver !== null) {
      return { ok: false, reason: 'full' };
    }
    room.receiver = receiver;
    room.authMode = authMode;
    room.senderSasApproved = false;
    room.senderVerified = false;
    room.receiverVerified = false;
    room.streamToken = null;
    return { ok: true, room };
  }

  markSenderDisconnected(
    roomId: string,
    graceMs: number = this.senderGraceMs,
  ): RoomRecord<TPeer> | null {
    const room = this.get(roomId);
    if (!room) return null;
    const now = this.now();
    room.senderOnline = false;
    room.senderGraceUntil = now + Math.max(0, graceMs);
    return room;
  }

  resumeSender(
    roomId: string,
    reconnectToken: string,
    newSender: TPeer,
  ): ResumeRoomResult<TPeer> {
    const room = this.get(roomId);
    if (!room) {
      return { ok: false, reason: 'not_found' };
    }
    if (!reconnectToken || !safeTokenEquals(reconnectToken, room.reconnectToken)) {
      return { ok: false, reason: 'invalid_token' };
    }
    room.sender = newSender;
    room.senderOnline = true;
    room.senderGraceUntil = null;
    return { ok: true, room };
  }

  removePeer(roomId: string, peer: TPeer): RemovePeerResult<TPeer> {
    const room = this.rooms.get(roomId);
    if (!room) {
      return { roomDeleted: false, remainingPeer: null, role: null };
    }
    if (room.sender === peer) {
      this.rooms.delete(roomId);
      return { roomDeleted: true, remainingPeer: room.receiver, role: 'sender' };
    }
    if (room.receiver === peer) {
      room.receiver = null;
      room.expiresAt = this.now() + this.ttlMs;
      room.authMode = 'secret';
      room.senderSasApproved = false;
      room.senderVerified = false;
      room.receiverVerified = false;
      room.streamToken = null;
      return { roomDeleted: false, remainingPeer: room.sender, role: 'receiver' };
    }
    return { roomDeleted: false, remainingPeer: null, role: null };
  }

  evictReceiver(roomId: string): TPeer | null {
    const room = this.rooms.get(roomId);
    if (!room || room.receiver === null) return null;
    const evicted = room.receiver;
    room.receiver = null;
    room.authMode = 'secret';
    room.senderSasApproved = false;
    room.senderVerified = false;
    room.receiverVerified = false;
    room.streamToken = null;
    return evicted;
  }

  markSasApproved(roomId: string): boolean {
    const room = this.get(roomId);
    if (!room || room.receiver === null) return false;
    room.senderSasApproved = true;
    if (this.isFullyVerified(roomId)) {
      room.expiresAt = Math.max(room.expiresAt, this.now() + PAIRED_ROOM_TTL_MS);
    }
    return true;
  }

  markVerified(roomId: string, verifiedRole: PeerRole): boolean {
    const room = this.get(roomId);
    if (!room || room.receiver === null) return false;
    if (verifiedRole === 'sender') {
      room.senderVerified = true;
    } else {
      room.receiverVerified = true;
    }
    // The short TTL protects unused invitations. A paired room must outlive any transfer.
    if (this.isFullyVerified(roomId)) {
      room.expiresAt = Math.max(room.expiresAt, this.now() + PAIRED_ROOM_TTL_MS);
    }
    return true;
  }

  ensureStreamToken(roomId: string): string | null {
    if (!this.isFullyVerified(roomId)) {
      return null;
    }
    const room = this.get(roomId);
    if (!room) return null;
    if (!room.streamToken) {
      room.streamToken = crypto.randomBytes(24).toString('base64url');
    }
    return room.streamToken;
  }

  isFullyVerified(roomId: string): boolean {
    const room = this.get(roomId);
    if (!room || room.receiver === null || !room.senderVerified || !room.receiverVerified) {
      return false;
    }
    if (room.authMode === 'ecdh' && !room.senderSasApproved) {
      return false;
    }
    return true;
  }

  cleanupExpired(now: number = this.now()): RoomRecord<TPeer>[] {
    const expired: RoomRecord<TPeer>[] = [];
    for (const [roomId, room] of this.rooms.entries()) {
      if (this.isExpired(room, now)) {
        this.rooms.delete(roomId);
        expired.push(room);
      }
    }
    return expired;
  }

  size(): number {
    return this.rooms.size;
  }

  clear(): void {
    this.rooms.clear();
  }

  private isExpired(room: RoomRecord<TPeer>, now: number): boolean {
    if (now >= room.expiresAt) return true;
    if (!room.senderOnline && room.senderGraceUntil !== null && now >= room.senderGraceUntil) {
      return true;
    }
    return false;
  }
}
