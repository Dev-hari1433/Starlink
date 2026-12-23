import {
  generateRoomId,
  randomBase64Url,
  type AuthMode,
  type PeerRole,
} from './protocol.js';

export const DEFAULT_ROOM_TTL_MS = 10 * 60 * 1000;
/** Lifetime of a room once both peers are verified; ends early when either peer leaves. */
export const PAIRED_ROOM_TTL_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_SENDER_GRACE_MS = 60 * 1000;
export const MAX_FAILED_JOINS_PER_MIN = 5;
export const FAILED_JOIN_WINDOW_MS = 60 * 1000;

export interface DurableRoomRecord {
  roomId: string;
  createdAt: number;
  expiresAt: number;
  reconnectToken: string;
  senderOnline: boolean;
  senderGraceUntil: number | null;
  hasReceiver: boolean;
  authMode: AuthMode;
  senderSasApproved: boolean;
  senderVerified: boolean;
  receiverVerified: boolean;
}

function safeTokenEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Hibernation-safe room metadata store for Cloudflare Durable Objects.
 * Zero file names, file contents, or encryption keys are ever stored.
 */
export class DurableRoomStore {
  private readonly rooms = new Map<string, DurableRoomRecord>();
  private readonly failedJoins = new Map<string, number[]>();
  private readonly ttlMs: number;
  private readonly senderGraceMs: number;
  private readonly now: () => number;
  private readonly generateId: () => string;

  constructor(options: {
    ttlMs?: number;
    senderGraceMs?: number;
    now?: () => number;
    generateId?: () => string;
  } = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_ROOM_TTL_MS;
    this.senderGraceMs = options.senderGraceMs ?? DEFAULT_SENDER_GRACE_MS;
    this.now = options.now ?? (() => Date.now());
    this.generateId = options.generateId ?? (() => generateRoomId());
  }

  loadSnapshot(records: DurableRoomRecord[]): void {
    this.rooms.clear();
    const t = this.now();
    for (const rec of records) {
      if (t >= rec.expiresAt) continue;
      if (!rec.senderOnline && rec.senderGraceUntil !== null && t >= rec.senderGraceUntil) continue;
      this.rooms.set(rec.roomId, { ...rec });
    }
  }

  dumpSnapshot(): DurableRoomRecord[] {
    this.cleanupExpired();
    return [...this.rooms.values()];
  }

  create(): DurableRoomRecord {
    const t = this.now();
    this.cleanupExpired(t);
    let roomId = '';
    for (let i = 0; i < 32; i++) {
      const candidate = this.generateId();
      if (!this.rooms.has(candidate)) {
        roomId = candidate;
        break;
      }
    }
    if (!roomId) throw new Error('Failed to allocate a unique room ID.');

    const record: DurableRoomRecord = {
      roomId,
      createdAt: t,
      expiresAt: t + this.ttlMs,
      reconnectToken: randomBase64Url(24),
      senderOnline: true,
      senderGraceUntil: null,
      hasReceiver: false,
      authMode: 'secret',
      senderSasApproved: false,
      senderVerified: false,
      receiverVerified: false,
    };
    this.rooms.set(roomId, record);
    return record;
  }

  get(roomId: string): DurableRoomRecord | undefined {
    const rec = this.rooms.get(roomId);
    if (!rec) return undefined;
    const t = this.now();
    if (t >= rec.expiresAt || (!rec.senderOnline && rec.senderGraceUntil !== null && t >= rec.senderGraceUntil)) {
      this.rooms.delete(roomId);
      return undefined;
    }
    return rec;
  }

  join(
    roomId: string,
    authMode: AuthMode = 'secret',
  ): { ok: true; room: DurableRoomRecord } | { ok: false; reason: 'not_found' | 'full' } {
    const rec = this.get(roomId);
    if (!rec) return { ok: false, reason: 'not_found' };
    if (rec.hasReceiver) return { ok: false, reason: 'full' };
    rec.hasReceiver = true;
    rec.authMode = authMode;
    rec.senderSasApproved = false;
    rec.senderVerified = false;
    rec.receiverVerified = false;
    return { ok: true, room: rec };
  }

  markSenderDisconnected(roomId: string): DurableRoomRecord | null {
    const rec = this.get(roomId);
    if (!rec) return null;
    rec.senderOnline = false;
    rec.senderGraceUntil = this.now() + this.senderGraceMs;
    return rec;
  }

  resumeSender(
    roomId: string,
    reconnectToken: string,
  ): { ok: true; room: DurableRoomRecord } | { ok: false; reason: 'not_found' | 'invalid_token' } {
    const rec = this.get(roomId);
    if (!rec) return { ok: false, reason: 'not_found' };
    if (!reconnectToken || !safeTokenEquals(reconnectToken, rec.reconnectToken)) {
      return { ok: false, reason: 'invalid_token' };
    }
    rec.senderOnline = true;
    rec.senderGraceUntil = null;
    return { ok: true, room: rec };
  }

  deleteRoom(roomId: string): boolean {
    return this.rooms.delete(roomId);
  }

  clearReceiver(roomId: string): boolean {
    const rec = this.rooms.get(roomId);
    if (!rec || !rec.hasReceiver) return false;
    rec.hasReceiver = false;
    rec.expiresAt = this.now() + this.ttlMs;
    rec.authMode = 'secret';
    rec.senderSasApproved = false;
    rec.senderVerified = false;
    rec.receiverVerified = false;
    return true;
  }

  markSasApproved(roomId: string): boolean {
    const rec = this.get(roomId);
    if (!rec || !rec.hasReceiver) return false;
    rec.senderSasApproved = true;
    this.extendIfPaired(rec);
    return true;
  }

  markVerified(roomId: string, verifiedRole: PeerRole): boolean {
    const rec = this.get(roomId);
    if (!rec || !rec.hasReceiver) return false;
    if (verifiedRole === 'sender') rec.senderVerified = true;
    else rec.receiverVerified = true;
    this.extendIfPaired(rec);
    return true;
  }

  /** The short TTL protects unused invitations. A paired room must outlive any transfer. */
  private extendIfPaired(rec: DurableRoomRecord): void {
    if (this.isFullyVerified(rec.roomId)) {
      rec.expiresAt = Math.max(rec.expiresAt, this.now() + PAIRED_ROOM_TTL_MS);
    }
  }

  isFullyVerified(roomId: string): boolean {
    const rec = this.get(roomId);
    if (!rec || !rec.hasReceiver || !rec.senderVerified || !rec.receiverVerified) {
      return false;
    }
    if (rec.authMode === 'ecdh' && !rec.senderSasApproved) {
      return false;
    }
    return true;
  }

  cleanupExpired(nowMs: number = this.now()): DurableRoomRecord[] {
    const removed: DurableRoomRecord[] = [];
    for (const [id, rec] of this.rooms) {
      const ttlExpired = nowMs >= rec.expiresAt;
      const graceExpired =
        !rec.senderOnline && rec.senderGraceUntil !== null && nowMs >= rec.senderGraceUntil;
      if (ttlExpired || graceExpired) {
        this.rooms.delete(id);
        removed.push(rec);
      }
    }
    return removed;
  }

  nextAlarmTime(): number | null {
    let earliest: number | null = null;
    for (const rec of this.rooms.values()) {
      const due =
        !rec.senderOnline && rec.senderGraceUntil !== null
          ? Math.min(rec.expiresAt, rec.senderGraceUntil)
          : rec.expiresAt;
      if (earliest === null || due < earliest) earliest = due;
    }
    return earliest;
  }

  size(): number {
    this.cleanupExpired();
    return this.rooms.size;
  }

  isJoinRateLimited(ip: string, nowMs: number = this.now()): boolean {
    const recent = (this.failedJoins.get(ip) ?? []).filter((ts) => nowMs - ts < FAILED_JOIN_WINDOW_MS);
    if (recent.length > 0) this.failedJoins.set(ip, recent);
    else this.failedJoins.delete(ip);
    return recent.length >= MAX_FAILED_JOINS_PER_MIN;
  }

  recordFailedJoin(ip: string, nowMs: number = this.now()): void {
    const recent = (this.failedJoins.get(ip) ?? []).filter((ts) => nowMs - ts < FAILED_JOIN_WINDOW_MS);
    recent.push(nowMs);
    this.failedJoins.set(ip, recent);
  }

  pruneExpiredFailedJoins(nowMs: number = this.now()): void {
    for (const [ip, timestamps] of this.failedJoins) {
      const recent = timestamps.filter((ts) => nowMs - ts < FAILED_JOIN_WINDOW_MS);
      if (recent.length > 0) this.failedJoins.set(ip, recent);
      else this.failedJoins.delete(ip);
    }
  }
}
