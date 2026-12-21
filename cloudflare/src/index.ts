import {
  MAX_SIGNAL_LANE,
  parseClientMessage,
  type ErrorCode,
  type PeerRole,
  type ServerMessage,
} from './protocol.js';
import {
  DurableRoomStore,
  type DurableRoomRecord,
} from './room-store.js';

export const DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024;
export const DEFAULT_STUN_URLS = [
  'stun:stun.cloudflare.com:3478',
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
] as const;

const ROOMS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS rooms (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  snapshot TEXT NOT NULL
)`;

interface SocketAttachment {
  roomId: string | null;
  role: PeerRole | null;
  clientIp: string;
}

interface Env {
  SIGNAL_HUB: DurableObjectNamespace;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  ALLOWED_ORIGINS?: string;
  STUN_URLS?: string;
  MAX_PAYLOAD_BYTES?: string;
  CLOUDFLARE_TURN_KEY_ID?: string;
  CLOUDFLARE_TURN_API_TOKEN?: string;
}

interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

interface CfWebSocket extends WebSocket {
  serializeAttachment(value: SocketAttachment): void;
  deserializeAttachment(): SocketAttachment | null;
}

interface CfWebSocketPair {
  0: CfWebSocket;
  1: CfWebSocket;
}

declare const WebSocketPair: {
  new (): CfWebSocketPair;
};

interface DurableObjectState {
  storage: {
    sql: {
      exec(query: string, ...bindings: unknown[]): { toArray(): Array<Record<string, unknown>> };
    };
    setAlarm(scheduledTime: number): Promise<void>;
    deleteAlarm(): Promise<void>;
  };
  acceptWebSocket(ws: WebSocket): void;
  getWebSockets(): CfWebSocket[];
  blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T>;
}

function parseOrigins(raw?: string): string[] {
  return (raw ?? '*')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildCorsHeaders(request: Request, env: Env): Record<string, string> {
  const allowed = parseOrigins(env.ALLOWED_ORIGINS);
  const origin = request.headers.get('Origin') ?? '';
  let allowOrigin = '';
  if (allowed.includes('*')) {
    allowOrigin = '*';
  } else if (origin && allowed.includes(origin)) {
    allowOrigin = origin;
  } else if (allowed.length === 1) {
    allowOrigin = allowed[0]!;
  }
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
  if (allowOrigin) {
    headers['Access-Control-Allow-Origin'] = allowOrigin;
  }
  return headers;
}

function isOriginAllowed(request: Request, env: Env): boolean {
  const allowed = parseOrigins(env.ALLOWED_ORIGINS);
  if (allowed.length === 0 || allowed.includes('*')) return true;
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  return allowed.includes(origin);
}

function sendJson(ws: WebSocket, msg: ServerMessage): void {
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    // Peer socket may have already closed.
  }
}

function sendError(ws: WebSocket, code: ErrorCode, message: string, roomId?: string): void {
  sendJson(ws, {
    type: 'error',
    code,
    message,
    ...(roomId ? { roomId } : {}),
  });
}

function readMaxPayload(env: Env): number {
  const parsed = Number.parseInt(env.MAX_PAYLOAD_BYTES ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_PAYLOAD_BYTES;
}

function parseStunUrls(raw?: string): string[] {
  const list = (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) =>
      /^(stun|stuns|turn|turns):/i.test(entry) ? entry : `stun:${entry}`,
    );
  return list.length > 0 ? list : [...DEFAULT_STUN_URLS];
}

/**
 * SQLite-backed Durable Object signaling hub using the Cloudflare WebSocket
 * Hibernation API (zero cold starts, zero credit card, zero-knowledge relay).
 */
export class SignalHub {
  private readonly ctx: DurableObjectState;
  private readonly env: Env;
  private readonly store = new DurableRoomStore();
  private readonly startedAt = Date.now();
  private iceCache: { servers: Array<Record<string, unknown>>; turnEnabled: boolean; expiresAt: number } | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
    void this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(ROOMS_TABLE_SQL);
      const rows = this.ctx.storage.sql.exec('SELECT snapshot FROM rooms WHERE id = 1').toArray();
      const raw = rows[0]?.snapshot;
      if (typeof raw === 'string' && raw) {
        try {
          const parsed = JSON.parse(raw) as DurableRoomRecord[];
          if (Array.isArray(parsed)) {
            this.store.loadSnapshot(parsed);
          }
        } catch {
          // Start clean if snapshot JSON was corrupted.
        }
      }
      await this.syncAlarm();
    });
  }

  private persist(): void {
    const json = JSON.stringify(this.store.dumpSnapshot());
    this.ctx.storage.sql.exec(
      'INSERT INTO rooms (id, snapshot) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot',
      json,
    );
    void this.syncAlarm();
  }

  private async syncAlarm(): Promise<void> {
    const due = this.store.nextAlarmTime();
    if (due === null) {
      await this.ctx.storage.deleteAlarm();
    } else {
      await this.ctx.storage.setAlarm(due);
    }
  }

  private getAttachment(ws: CfWebSocket): SocketAttachment {
    return (
      ws.deserializeAttachment() ?? {
        roomId: null,
        role: null,
        clientIp: 'unknown',
      }
    );
  }

  private setAttachment(ws: CfWebSocket, att: SocketAttachment): void {
    ws.serializeAttachment(att);
  }

  private findPeerSocket(roomId: string, role: PeerRole): CfWebSocket | null {
    for (const sock of this.ctx.getWebSockets()) {
      const att = this.getAttachment(sock);
      if (att.roomId === roomId && att.role === role) {
        return sock;
      }
    }
    return null;
  }

  private async resolveIceConfig(): Promise<{
    iceServers: Array<Record<string, unknown>>;
    turnEnabled: boolean;
    cloudPipeEnabled: boolean;
    maxLanes: number;
    ttlSeconds: number;
  }> {
    const now = Date.now();
    if (this.iceCache && this.iceCache.expiresAt > now) {
      return {
        iceServers: this.iceCache.servers,
        turnEnabled: this.iceCache.turnEnabled,
        cloudPipeEnabled: false,
        maxLanes: MAX_SIGNAL_LANE + 1,
        ttlSeconds: Math.floor((this.iceCache.expiresAt - now) / 1000),
      };
    }

    const iceServers: Array<Record<string, unknown>> = [{ urls: parseStunUrls(this.env.STUN_URLS) }];
    let turnEnabled = false;
    const keyId = this.env.CLOUDFLARE_TURN_KEY_ID?.trim();
    const apiToken = this.env.CLOUDFLARE_TURN_API_TOKEN?.trim();

    if (keyId && apiToken) {
      try {
        const res = await fetch(
          `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ ttl: 3600 }),
          },
        );
        if (res.ok) {
          const json = (await res.json()) as { iceServers?: Record<string, unknown> };
          if (json.iceServers) {
            iceServers.push(json.iceServers);
            turnEnabled = true;
          }
        }
      } catch {
        // Fall back to STUN defaults if TURN generation fails.
      }
    }

    const ttlMs = 30 * 60 * 1000;
    this.iceCache = { servers: iceServers, turnEnabled, expiresAt: now + ttlMs };
    return {
      iceServers,
      turnEnabled,
      cloudPipeEnabled: false,
      maxLanes: MAX_SIGNAL_LANE + 1,
      ttlSeconds: Math.floor(ttlMs / 1000),
    };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const cors = buildCorsHeaders(request, this.env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    if (request.method === 'GET' && url.pathname === '/health') {
      return new Response(
        JSON.stringify({
          status: 'ok',
          rooms: this.store.size(),
          lanStream: false,
          cloudPipe: false,
          maxLanes: MAX_SIGNAL_LANE + 1,
          runtime: 'cloudflare-workers',
          uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            ...cors,
          },
        },
      );
    }

    if (request.method === 'GET' && url.pathname === '/api/ice-config') {
      const cfg = await this.resolveIceConfig();
      return new Response(JSON.stringify(cfg), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          ...cors,
        },
      });
    }

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade.', { status: 426, headers: cors });
      }
      if (!isOriginAllowed(request, this.env)) {
        return new Response('Origin not allowed.', { status: 403, headers: cors });
      }

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      const clientIp = request.headers.get('cf-connecting-ip') ?? 'unknown';

      this.ctx.acceptWebSocket(server);
      this.setAttachment(server, { roomId: null, role: null, clientIp });
      return new Response(null, { status: 101, webSocket: client } as ResponseInit);
    }

    return new Response(JSON.stringify({ error: 'Not Found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors },
    });
  }

  async alarm(): Promise<void> {
    const expired = this.store.cleanupExpired();
    for (const room of expired) {
      const sender = this.findPeerSocket(room.roomId, 'sender');
      const receiver = this.findPeerSocket(room.roomId, 'receiver');
      if (sender) {
        this.setAttachment(sender, { ...this.getAttachment(sender), roomId: null, role: null });
        sendError(sender, 'ROOM_NOT_FOUND', 'Room expired.', room.roomId);
        try {
          sender.close(1000, 'ROOM_EXPIRED');
        } catch {
          // Ignore.
        }
      }
      if (receiver) {
        this.setAttachment(receiver, { ...this.getAttachment(receiver), roomId: null, role: null });
        sendJson(receiver, { type: 'peer-left', roomId: room.roomId, role: 'sender' });
        try {
          receiver.close(1000, 'ROOM_EXPIRED');
        } catch {
          // Ignore.
        }
      }
    }
    this.persist();
  }

  private getActiveRoomAndPeer(
    ws: CfWebSocket,
    requestedRoomId: string,
  ): { roomId: string; role: PeerRole; peer: CfWebSocket } | null {
    const att = this.getAttachment(ws);
    if (!att.roomId || !att.role || att.roomId !== requestedRoomId) {
      sendError(ws, 'NOT_IN_ROOM', 'Join or create the room before sending messages.', requestedRoomId);
      return null;
    }
    const room = this.store.get(att.roomId);
    if (!room) {
      sendError(ws, 'ROOM_NOT_FOUND', 'Room not found or expired.', att.roomId);
      return null;
    }
    const peerRole: PeerRole = att.role === 'sender' ? 'receiver' : 'sender';
    const peer = this.findPeerSocket(att.roomId, peerRole);
    if (!peer) {
      sendError(ws, 'PEER_NOT_CONNECTED', 'Waiting for the other peer to connect.', att.roomId);
      return null;
    }
    return { roomId: att.roomId, role: att.role, peer };
  }

  private detachPeer(ws: CfWebSocket, explicitLeave: boolean): void {
    const att = this.getAttachment(ws);
    if (!att.roomId || !att.role) return;
    const { roomId, role } = att;
    this.setAttachment(ws, { ...att, roomId: null, role: null });

    if (role === 'sender') {
      if (explicitLeave) {
        const receiver = this.findPeerSocket(roomId, 'receiver');
        this.store.deleteRoom(roomId);
        if (receiver) {
          this.setAttachment(receiver, { ...this.getAttachment(receiver), roomId: null, role: null });
          sendJson(receiver, { type: 'peer-left', roomId, role: 'sender' });
        }
      } else {
        const room = this.store.markSenderDisconnected(roomId);
        const receiver = this.findPeerSocket(roomId, 'receiver');
        if (room && receiver) {
          sendJson(receiver, {
            type: 'sender-disconnected',
            roomId,
            graceMs: Math.max(0, (room.senderGraceUntil ?? Date.now()) - Date.now()),
          });
        }
      }
      this.persist();
      return;
    }

    const sender = this.findPeerSocket(roomId, 'sender');
    this.store.clearReceiver(roomId);
    if (sender) {
      sendJson(sender, { type: 'peer-left', roomId, role: 'receiver' });
    }
    this.persist();
  }

  async webSocketMessage(ws: CfWebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
    if (typeof rawMessage !== 'string') {
      sendError(ws, 'INVALID_MESSAGE', 'Binary frames are not permitted on the signaling channel.');
      return;
    }
    if (rawMessage.length > readMaxPayload(this.env)) {
      sendError(ws, 'PAYLOAD_TOO_LARGE', 'Signaling message exceeds maximum size.');
      return;
    }

    const parsed = parseClientMessage(rawMessage);
    if (!parsed.ok) {
      sendError(ws, parsed.code, parsed.message);
      return;
    }

    const message = parsed.message;
    const att = this.getAttachment(ws);

    switch (message.type) {
      case 'create-room': {
        if (att.roomId) {
          sendError(ws, 'ALREADY_IN_ROOM', 'Leave the current room before creating a new one.');
          return;
        }
        const room = this.store.create();
        this.setAttachment(ws, { ...att, roomId: room.roomId, role: 'sender' });
        this.persist();
        sendJson(ws, {
          type: 'create-room',
          roomId: room.roomId,
          role: 'sender',
          expiresAt: room.expiresAt,
          reconnectToken: room.reconnectToken,
        });
        return;
      }

      case 'resume-room': {
        if (att.roomId && att.roomId !== message.roomId) {
          sendError(ws, 'ALREADY_IN_ROOM', 'Leave the current room before resuming another.');
          return;
        }
        const result = this.store.resumeSender(message.roomId, message.reconnectToken);
        if (!result.ok) {
          sendError(
            ws,
            result.reason === 'not_found' ? 'ROOM_NOT_FOUND' : 'UNAUTHORIZED',
            result.reason === 'not_found'
              ? 'Room expired while offline. Start a new session to share again.'
              : 'Invalid reconnect token.',
            message.roomId,
          );
          return;
        }
        const oldSender = this.findPeerSocket(result.room.roomId, 'sender');
        if (oldSender && oldSender !== ws) {
          this.setAttachment(oldSender, { ...this.getAttachment(oldSender), roomId: null, role: null });
          try {
            oldSender.close(1000, 'REPLACED');
          } catch {
            // Ignore.
          }
        }
        this.setAttachment(ws, { ...att, roomId: result.room.roomId, role: 'sender' });
        this.persist();
        const receiver = this.findPeerSocket(result.room.roomId, 'receiver');
        sendJson(ws, {
          type: 'resume-room',
          roomId: result.room.roomId,
          role: 'sender',
          expiresAt: result.room.expiresAt,
          peerConnected: Boolean(receiver),
        });
        if (receiver) {
          sendJson(receiver, { type: 'sender-reconnected', roomId: result.room.roomId });
        }
        return;
      }

      case 'join-room': {
        if (att.roomId) {
          sendError(ws, 'ALREADY_IN_ROOM', 'Leave the current room before joining another.');
          return;
        }
        if (this.store.isJoinRateLimited(att.clientIp)) {
          sendError(
            ws,
            'RATE_LIMITED',
            'Too many failed attempts. Please wait a minute and try again.',
            message.roomId,
          );
          return;
        }
        const authMode = message.authMode ?? 'secret';
        const result = this.store.join(message.roomId, authMode);
        if (!result.ok) {
          if (result.reason === 'full') {
            sendError(ws, 'ROOM_FULL', 'This room already has two peers connected.', message.roomId);
          } else {
            this.store.recordFailedJoin(att.clientIp);
            sendError(ws, 'ROOM_NOT_FOUND', 'Room not found or expired.', message.roomId);
          }
          return;
        }
        this.setAttachment(ws, { ...att, roomId: result.room.roomId, role: 'receiver' });
        this.persist();

        const sender = this.findPeerSocket(result.room.roomId, 'sender');
        const senderOnline = result.room.senderOnline && Boolean(sender);
        sendJson(ws, {
          type: 'join-room',
          roomId: result.room.roomId,
          role: 'receiver',
          expiresAt: result.room.expiresAt,
          authMode,
          senderOnline,
        });
        if (senderOnline && sender) {
          sendJson(sender, {
            type: 'join-room',
            roomId: result.room.roomId,
            role: 'receiver',
            peerJoined: true,
            authMode,
          });
        } else {
          sendJson(ws, {
            type: 'sender-disconnected',
            roomId: result.room.roomId,
            graceMs: Math.max(0, (result.room.senderGraceUntil ?? Date.now()) - Date.now()),
          });
        }
        return;
      }

      case 'ecdh-public-key': {
        const ctx = this.getActiveRoomAndPeer(ws, message.roomId);
        if (!ctx) return;
        sendJson(ctx.peer, {
          type: 'ecdh-public-key',
          roomId: ctx.roomId,
          from: ctx.role,
          publicKey: message.publicKey,
        });
        return;
      }

      case 'sas-approve': {
        const ctx = this.getActiveRoomAndPeer(ws, message.roomId);
        if (!ctx) return;
        if (ctx.role !== 'sender') {
          sendError(ws, 'UNAUTHORIZED', 'Only the sender can approve a code connection.', ctx.roomId);
          return;
        }
        this.store.markSasApproved(ctx.roomId);
        this.persist();
        sendJson(ctx.peer, { type: 'sas-approve', roomId: ctx.roomId, from: 'sender' });
        return;
      }

      case 'auth-challenge': {
        const ctx = this.getActiveRoomAndPeer(ws, message.roomId);
        if (!ctx) return;
        sendJson(ctx.peer, {
          type: 'auth-challenge',
          roomId: ctx.roomId,
          from: ctx.role,
          nonce: message.nonce,
        });
        return;
      }

      case 'auth-response': {
        const ctx = this.getActiveRoomAndPeer(ws, message.roomId);
        if (!ctx) return;
        if (message.verified === true) {
          const verifiedRole: PeerRole = ctx.role === 'sender' ? 'receiver' : 'sender';
          this.store.markVerified(ctx.roomId, verifiedRole);
          this.persist();
          sendJson(ctx.peer, {
            type: 'auth-response',
            roomId: ctx.roomId,
            from: ctx.role,
            verified: true,
          });
          return;
        }
        sendJson(ctx.peer, {
          type: 'auth-response',
          roomId: ctx.roomId,
          from: ctx.role,
          mac: message.mac,
        });
        return;
      }

      case 'signal': {
        const ctx = this.getActiveRoomAndPeer(ws, message.roomId);
        if (!ctx) return;
        if (!this.store.isFullyVerified(ctx.roomId)) {
          sendError(
            ws,
            'UNAUTHORIZED',
            'Complete mutual authentication before exchanging WebRTC signals.',
            ctx.roomId,
          );
          return;
        }
        sendJson(ctx.peer, {
          type: 'signal',
          roomId: ctx.roomId,
          from: ctx.role,
          ...(message.lane !== undefined ? { lane: message.lane } : {}),
          signal: message.signal,
        });
        return;
      }

      case 'peer-left':
        this.detachPeer(ws, true);
        return;

      case 'error': {
        if (att.role === 'sender' && att.roomId && (!message.roomId || message.roomId === att.roomId)) {
          const receiver = this.findPeerSocket(att.roomId, 'receiver');
          if (receiver && !this.store.isFullyVerified(att.roomId)) {
            this.store.recordFailedJoin(this.getAttachment(receiver).clientIp);
            this.store.clearReceiver(att.roomId);
            this.setAttachment(receiver, { ...this.getAttachment(receiver), roomId: null, role: null });
            this.persist();
            sendError(receiver, 'AUTH_FAILED', message.message ?? 'Peer authentication failed.', att.roomId);
            try {
              receiver.close(4003, 'AUTH_FAILED');
            } catch {
              // Ignore.
            }
          }
          return;
        }
        if (att.role === 'receiver') {
          this.detachPeer(ws, true);
        }
      }
    }
  }

  async webSocketClose(ws: CfWebSocket): Promise<void> {
    this.detachPeer(ws, false);
  }

  async webSocketError(ws: CfWebSocket): Promise<void> {
    this.detachPeer(ws, false);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (
      url.pathname === '/ws' ||
      url.pathname === '/health' ||
      url.pathname === '/api/ice-config'
    ) {
      const id = env.SIGNAL_HUB.idFromName('global');
      const stub = env.SIGNAL_HUB.get(id);
      return stub.fetch(request);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response(
      JSON.stringify({
        service: 'starlink-signal',
        runtime: 'cloudflare-workers',
        endpoints: ['/ws', '/health', '/api/ice-config'],
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          ...buildCorsHeaders(request, env),
        },
      },
    );
  },
};
