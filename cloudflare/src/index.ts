import {
  MAX_SIGNAL_LANE,
  buildCorsHeaders,
  isOriginAllowed,
  parseClientMessage,
  parseStunUrls,
  readMaxPayload,
  safeCloseCode,
  sanitizeTurnIceServers,
  utf8ByteLength,
  type ErrorCode,
  type PeerRole,
  type ServerMessage,
} from './protocol.js';
import { mintRelayTicket } from './relay-ticket.js';
import {
  DurableRoomStore,
  type DurableRoomRecord,
} from './room-store.js';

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
  /** Standalone E2EE relay (see /relay). Bulk data never passes through this Worker. */
  RELAY_URL?: string;
  RELAY_SECRET?: string;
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

interface CfWebSocketRequestResponsePair {
  new (request: string, response: string): unknown;
}

declare const WebSocketRequestResponsePair: CfWebSocketRequestResponsePair | undefined;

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
  setWebSocketAutoResponse?(pair: unknown): void;
  blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T>;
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

/**
 * SQLite-backed Durable Object signaling hub using the Cloudflare WebSocket
 * Hibernation API (zero cold starts, zero credit card, zero-knowledge relay).
 */
export class SignalHub {
  private readonly ctx: DurableObjectState;
  private readonly env: Env;
  private readonly store = new DurableRoomStore();
  private readonly startedAt = Date.now();
  private lastAlarmDue: number | null | undefined = undefined;
  private iceCache: { servers: Array<Record<string, unknown>>; turnEnabled: boolean; expiresAt: number } | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
    if (
      typeof this.ctx.setWebSocketAutoResponse === 'function' &&
      typeof WebSocketRequestResponsePair === 'function'
    ) {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    }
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

  private persist(): Promise<void> {
    const json = JSON.stringify(this.store.dumpSnapshot());
    this.ctx.storage.sql.exec(
      'INSERT INTO rooms (id, snapshot) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot',
      json,
    );
    return this.syncAlarm();
  }

  private async syncAlarm(): Promise<void> {
    const due = this.store.nextAlarmTime();
    if (this.lastAlarmDue === due) return;
    this.lastAlarmDue = due;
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
      if (typeof sock.readyState === 'number' && sock.readyState !== 1) continue;
      const att = this.getAttachment(sock);
      if (att.roomId === roomId && att.role === role) {
        return sock;
      }
    }
    return null;
  }

  private relayUrl(): string | null {
    const url = this.env.RELAY_URL?.trim().replace(/\/+$/, '');
    return url && this.env.RELAY_SECRET?.trim() ? url : null;
  }

  /** Once both peers are verified, give each a short ticket for the external relay. */
  private async grantRelay(roomId: string): Promise<void> {
    const url = this.relayUrl();
    if (!url || !this.store.isFullyVerified(roomId)) return;
    const room = this.store.get(roomId);
    if (!room) return;
    const ticket = await mintRelayTicket(
      this.env.RELAY_SECRET!.trim(),
      roomId,
      Math.floor(room.expiresAt / 1000),
    );
    for (const role of ['sender', 'receiver'] as const) {
      const peer = this.findPeerSocket(roomId, role);
      if (peer) {
        sendJson(peer, {
          type: 'lan-stream-token',
          roomId,
          token: ticket,
          relay: { url, ticket },
        });
      }
    }
  }

  private async resolveIceConfig(): Promise<{
    iceServers: Array<Record<string, unknown>>;
    turnEnabled: boolean;
    cloudPipeEnabled: boolean;
    maxLanes: number;
    ttlSeconds: number;
  }> {
    const baseServers: Array<Record<string, unknown>> = [{ urls: parseStunUrls(this.env.STUN_URLS) }];
    const keyId = this.env.CLOUDFLARE_TURN_KEY_ID?.trim();
    const apiToken = this.env.CLOUDFLARE_TURN_API_TOKEN?.trim();

    if (!keyId || !apiToken) {
      return {
        iceServers: baseServers,
        turnEnabled: false,
        cloudPipeEnabled: this.relayUrl() !== null,
        maxLanes: MAX_SIGNAL_LANE + 1,
        ttlSeconds: 0,
      };
    }

    const now = Date.now();
    if (this.iceCache && this.iceCache.turnEnabled && this.iceCache.expiresAt > now) {
      return {
        iceServers: this.iceCache.servers,
        turnEnabled: true,
        cloudPipeEnabled: this.relayUrl() !== null,
        maxLanes: MAX_SIGNAL_LANE + 1,
        ttlSeconds: Math.max(0, Math.floor((this.iceCache.expiresAt - now) / 1000)),
      };
    }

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
        const json = (await res.json()) as { iceServers?: unknown };
        const turnEntries = sanitizeTurnIceServers(json.iceServers);
        if (turnEntries.length > 0) {
          const merged = [...baseServers, ...turnEntries];
          const ttlMs = 30 * 60 * 1000;
          this.iceCache = { servers: merged, turnEnabled: true, expiresAt: now + ttlMs };
          return {
            iceServers: merged,
            turnEnabled: true,
            cloudPipeEnabled: this.relayUrl() !== null,
            maxLanes: MAX_SIGNAL_LANE + 1,
            ttlSeconds: Math.floor(ttlMs / 1000),
          };
        }
      }
    } catch {
      // Do not negatively cache transient TURN failures; fall back to STUN defaults.
    }

    return {
      iceServers: baseServers,
      turnEnabled: false,
      cloudPipeEnabled: this.relayUrl() !== null,
      maxLanes: MAX_SIGNAL_LANE + 1,
      ttlSeconds: 0,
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
          cloudPipe: this.relayUrl() !== null,
          ...(this.relayUrl() ? { relayUrl: this.relayUrl() } : {}),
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
      for (const role of ['sender', 'receiver'] as const) {
        const peer = this.findPeerSocket(room.roomId, role);
        if (!peer) continue;
        this.setAttachment(peer, { ...this.getAttachment(peer), roomId: null, role: null });
        sendError(peer, 'ROOM_NOT_FOUND', 'Room session expired.', room.roomId);
        try {
          peer.close(4001, 'ROOM_EXPIRED');
        } catch {
          // Ignore.
        }
      }
    }
    this.store.pruneExpiredFailedJoins();
    await this.persist();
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
      this.setAttachment(ws, { ...att, roomId: null, role: null });
      sendError(ws, 'ROOM_NOT_FOUND', 'Room not found or expired.', att.roomId);
      return null;
    }
    const peerRole: PeerRole = att.role === 'sender' ? 'receiver' : 'sender';
    const peer = this.findPeerSocket(att.roomId, peerRole);
    if (!peer) {
      if (att.role === 'receiver' && !room.senderOnline) {
        sendJson(ws, {
          type: 'sender-disconnected',
          roomId: att.roomId,
          graceMs: Math.max(0, (room.senderGraceUntil ?? Date.now()) - Date.now()),
        });
        return null;
      }
      sendError(ws, 'PEER_NOT_CONNECTED', 'Waiting for the other peer to connect.', att.roomId);
      return null;
    }
    return { roomId: att.roomId, role: att.role, peer };
  }

  private detachPeer(ws: CfWebSocket, explicitLeave: boolean): Promise<void> {
    const att = this.getAttachment(ws);
    if (!att.roomId || !att.role) return Promise.resolve();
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
      return this.persist();
    }

    const sender = this.findPeerSocket(roomId, 'sender');
    this.store.clearReceiver(roomId);
    if (sender) {
      sendJson(sender, { type: 'peer-left', roomId, role: 'receiver' });
    }
    return this.persist();
  }

  async webSocketMessage(ws: CfWebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
    if (typeof rawMessage !== 'string') {
      sendError(ws, 'INVALID_MESSAGE', 'Binary frames are not permitted on the signaling channel.');
      return;
    }
    const maxPayloadBytes = readMaxPayload(this.env);
    if (rawMessage.length > maxPayloadBytes || utf8ByteLength(rawMessage) > maxPayloadBytes) {
      sendError(ws, 'PAYLOAD_TOO_LARGE', 'Signaling message exceeds maximum size.');
      return;
    }

    const parsed = parseClientMessage(rawMessage);
    if (!parsed.ok) {
      if (parsed.code === 'INVALID_ROOM_ID') {
        this.store.recordFailedJoin(this.getAttachment(ws).clientIp);
      }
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
        const alarmSync = this.persist();
        sendJson(ws, {
          type: 'create-room',
          roomId: room.roomId,
          role: 'sender',
          expiresAt: room.expiresAt,
          reconnectToken: room.reconnectToken,
        });
        await alarmSync;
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
        const alarmSync = this.persist();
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
        await alarmSync;
        await this.grantRelay(result.room.roomId);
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
        const alarmSync = this.persist();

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
        await alarmSync;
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
        const alarmSync = this.persist();
        sendJson(ctx.peer, { type: 'sas-approve', roomId: ctx.roomId, from: 'sender' });
        await alarmSync;
        await this.grantRelay(ctx.roomId);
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
          const alarmSync = this.persist();
          sendJson(ctx.peer, {
            type: 'auth-response',
            roomId: ctx.roomId,
            from: ctx.role,
            verified: true,
          });
          await alarmSync;
          await this.grantRelay(ctx.roomId);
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
        await this.detachPeer(ws, true);
        return;

      case 'error': {
        if (att.role === 'sender' && att.roomId && (!message.roomId || message.roomId === att.roomId)) {
          const room = this.store.get(att.roomId);
          const receiver = room ? this.findPeerSocket(att.roomId, 'receiver') : null;
          if (room && receiver && !this.store.isFullyVerified(att.roomId)) {
            this.store.recordFailedJoin(this.getAttachment(receiver).clientIp);
            this.store.clearReceiver(att.roomId);
            this.setAttachment(receiver, { ...this.getAttachment(receiver), roomId: null, role: null });
            const alarmSync = this.persist();
            sendError(receiver, 'AUTH_FAILED', message.message ?? 'Peer authentication failed.', att.roomId);
            try {
              receiver.close(4003, 'AUTH_FAILED');
            } catch {
              // Ignore.
            }
            await alarmSync;
          }
          return;
        }
        if (att.role === 'receiver') {
          await this.detachPeer(ws, true);
        }
      }
    }
  }

  async webSocketClose(ws: CfWebSocket, code = 1000, reason = ''): Promise<void> {
    await this.detachPeer(ws, false);
    if (typeof ws.readyState !== 'number' || ws.readyState === 1 || ws.readyState === 2) {
      try {
        ws.close(safeCloseCode(code), typeof reason === 'string' ? reason : '');
      } catch {
        // Ignore if already closed.
      }
    }
  }

  async webSocketError(ws: CfWebSocket): Promise<void> {
    await this.detachPeer(ws, false);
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
