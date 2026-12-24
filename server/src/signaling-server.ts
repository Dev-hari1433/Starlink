import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import type { Duplex } from 'node:stream';
import type { Socket as NetSocket } from 'node:net';
import WebSocket, { WebSocketServer, type RawData } from 'ws';
import {
  MAX_PIPE_LANE,
  MAX_SIGNAL_LANE,
  parseClientMessage,
  type ClientMessage,
  type ErrorCode,
  type PeerRole,
  type ServerMessage,
} from './protocol.js';
import { isValidRoomId, normalizeRoomId } from './room-id.js';
import { mintRelayTicket } from './relay-ticket.js';
import { createStaticHandler } from './static-files.js';
import {
  DEFAULT_ROOM_TTL_MS,
  DEFAULT_SENDER_GRACE_MS,
  InMemoryRoomStore,
  type RoomStore,
} from './room-store.js';

export const DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024;
export const DEFAULT_LAN_STREAM_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
export const DEFAULT_CLEANUP_INTERVAL_MS = 30_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_MAX_FAILED_JOINS_PER_MIN = 5;
export const FAILED_JOIN_WINDOW_MS = 60_000;

export const LAN_PIPE_HIGH_WATER_BYTES = 16 * 1024 * 1024;
export const LAN_PIPE_LOW_WATER_BYTES = 4 * 1024 * 1024;
const STREAM_PATH_PATTERN = /^\/(stream|lan-stream)\/([A-Za-z0-9]+)\/([0-9]+)$/;
const ICE_CACHE_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_SERVER_STUN_URLS = [
  'stun:stun.cloudflare.com:3478',
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
] as const;

export interface IceServerEntry {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface SignalingServerOptions {
  port?: number;
  host?: string;
  roomTtlMs?: number;
  senderGraceMs?: number;
  maxFailedJoinsPerMin?: number;
  cleanupIntervalMs?: number;
  heartbeatIntervalMs?: number;
  maxPayloadBytes?: number;
  lanStreamMaxPayloadBytes?: number;
  allowedOrigins?: string[];
  enableCloudPipe?: boolean;
  /** Public base URL of the standalone relay, e.g. `wss://relay.example.com`. */
  relayUrl?: string;
  /** HMAC key shared with that relay. Never sent to browsers. */
  relaySecret?: string;
  /** Built client to serve, so a LAN install needs a single port and no proxy hop. */
  staticDir?: string;
  defaultStunUrls?: string[];
  cloudflareTurnKeyId?: string;
  cloudflareTurnApiToken?: string;
  fetchImpl?: typeof fetch;
  roomStore?: RoomStore<WebSocket>;
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
}

export interface UpgradeTarget {
  on(
    event: 'upgrade',
    listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void,
  ): unknown;
}

interface SocketMeta {
  roomId: string | null;
  role: PeerRole | null;
  isAlive: boolean;
  clientIp: string;
}

interface LanStreamLane {
  sender: WebSocket | null;
  receiver: WebSocket | null;
  pendingToReceiver: RawData[];
  pendingToSender: RawData[];
  s2rPendingBytes: number;
  r2sPendingBytes: number;
  senderPaused: boolean;
  receiverPaused: boolean;
}

interface LanStreamMeta {
  roomId: string;
  laneId: number;
  role: PeerRole;
  isAlive: boolean;
}

export interface SignalingServerInstance {
  httpServer: http.Server;
  /** Mounts the signaling + stream endpoints on an existing HTTP(S) server. */
  attach(target: UpgradeTarget): void;
  handleRequest(req: IncomingMessage, res: ServerResponse): void;
  /** True for paths this server owns (WebSocket or HTTP). */
  ownsPath(path: string): boolean;
  wss: WebSocketServer;
  lanStreamWss: WebSocketServer;
  roomStore: RoomStore<WebSocket>;
  start(): Promise<{ port: number; host: string }>;
  close(): Promise<void>;
}

function sendJson(ws: WebSocket, message: ServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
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

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}

function rawDataByteLength(data: RawData): number {
  if (typeof data === 'string') return Buffer.byteLength(data);
  if (Array.isArray(data)) {
    let total = 0;
    for (const part of data) total += part.byteLength;
    return total;
  }
  return data.byteLength;
}

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  if (!socket.destroyed) {
    socket.write(
      `HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(reason)}\r\n\r\n${reason}`,
    );
    socket.destroy();
  }
}

function extractClientIp(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  } else if (Array.isArray(forwarded) && forwarded[0]) {
    const first = forwarded[0].split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

function sanitizeIceUrl(rawEntry: string): string | null {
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

function sanitizeStunUrls(entries?: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of entries ?? []) {
    const clean = sanitizeIceUrl(raw);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      result.push(clean);
    }
  }
  return result.length > 0 ? result : [...DEFAULT_SERVER_STUN_URLS];
}

export function createSignalingServer(
  options: SignalingServerOptions = {},
): SignalingServerInstance {
  const port = options.port ?? 3001;
  const host = options.host ?? '0.0.0.0';
  const maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
  const lanStreamMaxPayloadBytes =
    options.lanStreamMaxPayloadBytes ?? DEFAULT_LAN_STREAM_MAX_PAYLOAD_BYTES;
  const senderGraceMs = options.senderGraceMs ?? DEFAULT_SENDER_GRACE_MS;
  const maxFailedJoinsPerMin = options.maxFailedJoinsPerMin ?? DEFAULT_MAX_FAILED_JOINS_PER_MIN;
  const cleanupIntervalMs = options.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const allowedOrigins = (options.allowedOrigins ?? [])
    .map((origin) => origin.trim())
    .filter(Boolean);
  const enableCloudPipe = options.enableCloudPipe ?? true;
  const relayUrl = options.relayUrl?.trim().replace(/\/+$/, '') || '';
  const relaySecret = options.relaySecret?.trim() || '';
  const relayEnabled = relayUrl !== '' && relaySecret !== '';
  const serveStatic = options.staticDir ? createStaticHandler(options.staticDir) : null;
  const defaultStunUrls = sanitizeStunUrls(options.defaultStunUrls);
  const cloudflareTurnKeyId = options.cloudflareTurnKeyId?.trim() || '';
  const cloudflareTurnApiToken = options.cloudflareTurnApiToken?.trim() || '';
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  let cachedTurn: { iceServers: IceServerEntry[]; expiresAt: number } | null = null;
  const roomStore =
    options.roomStore ??
    new InMemoryRoomStore<WebSocket>({
      ttlMs: options.roomTtlMs ?? DEFAULT_ROOM_TTL_MS,
      senderGraceMs,
    });
  const logger = options.logger ?? console;
  const startTime = Date.now();
  const socketMeta = new WeakMap<WebSocket, SocketMeta>();
  const lanStreamMeta = new WeakMap<WebSocket, LanStreamMeta>();
  const failedJoinsByIp = new Map<string, number[]>();
  // Pure in-memory room -> laneId -> pipe state (zero disk caching, zero plaintext inspection).
  const lanPipes = new Map<string, Map<number, LanStreamLane>>();

  const pruneFailedJoins = (ip: string, now = Date.now()): number[] => {
    const timestamps = failedJoinsByIp.get(ip);
    if (!timestamps) return [];
    const cutoff = now - FAILED_JOIN_WINDOW_MS;
    const recent = timestamps.filter((ts) => ts > cutoff);
    if (recent.length === 0) {
      failedJoinsByIp.delete(ip);
    } else {
      failedJoinsByIp.set(ip, recent);
    }
    return recent;
  };

  const isJoinRateLimited = (ip: string): boolean => {
    return pruneFailedJoins(ip).length >= maxFailedJoinsPerMin;
  };

  const recordFailedJoin = (ip: string): void => {
    const now = Date.now();
    const recent = pruneFailedJoins(ip, now);
    recent.push(now);
    failedJoinsByIp.set(ip, recent);
  };

  const getMeta = (ws: WebSocket): SocketMeta => {
    let meta = socketMeta.get(ws);
    if (!meta) {
      meta = { roomId: null, role: null, isAlive: true, clientIp: 'unknown' };
      socketMeta.set(ws, meta);
    }
    return meta;
  };

  const resetMeta = (ws: WebSocket): void => {
    const meta = getMeta(ws);
    meta.roomId = null;
    meta.role = null;
  };

  const closeRoomLanStreams = (roomId: string, code = 1000, reason = 'ROOM_CLOSED'): void => {
    const lanes = lanPipes.get(roomId);
    if (!lanes) return;
    lanPipes.delete(roomId);
    for (const lane of lanes.values()) {
      for (const peer of [lane.sender, lane.receiver]) {
        if (!peer) continue;
        try {
          if (peer.readyState === WebSocket.OPEN || peer.readyState === WebSocket.CONNECTING) {
            peer.close(code, reason);
          } else {
            peer.terminate();
          }
        } catch {
          // Ignore already-closed sockets.
        }
      }
      lane.sender = null;
      lane.receiver = null;
      lane.pendingToReceiver.length = 0;
      lane.pendingToSender.length = 0;
      lane.s2rPendingBytes = 0;
      lane.r2sPendingBytes = 0;
    }
  };

  const isOriginAllowed = (req: IncomingMessage): boolean => {
    if (allowedOrigins.length === 0 || allowedOrigins.includes('*')) return true;
    const origin = req.headers.origin ?? '';
    return allowedOrigins.includes(origin);
  };

  const buildCorsHeaders = (req: IncomingMessage): Record<string, string> => {
    const origin = req.headers.origin ?? '';
    const wildcard = allowedOrigins.length === 0 || allowedOrigins.includes('*');
    let allowOrigin = '';
    if (wildcard) {
      allowOrigin = '*';
    } else if (origin && allowedOrigins.includes(origin)) {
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
  };

  const resolveIceServers = async (): Promise<{ iceServers: IceServerEntry[]; turnEnabled: boolean }> => {
    const base: IceServerEntry[] = [{ urls: [...defaultStunUrls] }];
    if (!cloudflareTurnKeyId || !cloudflareTurnApiToken || typeof fetchImpl !== 'function') {
      return { iceServers: base, turnEnabled: false };
    }
    const now = Date.now();
    if (cachedTurn && cachedTurn.expiresAt > now) {
      return { iceServers: cachedTurn.iceServers, turnEnabled: true };
    }
    try {
      const response = await fetchImpl(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(cloudflareTurnKeyId)}/credentials/generate`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cloudflareTurnApiToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ttl: 3600 }),
        },
      );
      if (!response.ok) {
        logger.warn(`[signaling] Cloudflare TURN credentials request failed: HTTP ${response.status}`);
        return { iceServers: base, turnEnabled: false };
      }
      const data = (await response.json()) as {
        iceServers?: IceServerEntry | IceServerEntry[];
      };
      const rawEntries = Array.isArray(data.iceServers)
        ? data.iceServers
        : data.iceServers
          ? [data.iceServers]
          : [];
      const sanitized: IceServerEntry[] = [];
      for (const entry of rawEntries) {
        if (!entry || !entry.urls) continue;
        let urls: string | string[] | null = null;
        if (typeof entry.urls === 'string') {
          const clean = sanitizeIceUrl(entry.urls);
          if (clean) urls = clean;
        } else if (Array.isArray(entry.urls)) {
          const cleanUrls = entry.urls
            .filter((u): u is string => typeof u === 'string')
            .map((u) => sanitizeIceUrl(u))
            .filter((u): u is string => u !== null);
          if (cleanUrls.length > 0) urls = cleanUrls;
        }
        if (!urls) continue;
        sanitized.push({
          urls,
          ...(typeof entry.username === 'string' ? { username: entry.username } : {}),
          ...(typeof entry.credential === 'string' ? { credential: entry.credential } : {}),
        });
      }
      if (sanitized.length === 0) {
        return { iceServers: base, turnEnabled: false };
      }
      const merged = [...base, ...sanitized];
      cachedTurn = { iceServers: merged, expiresAt: now + ICE_CACHE_TTL_MS };
      return { iceServers: merged, turnEnabled: true };
    } catch (err) {
      logger.warn('[signaling] Failed to fetch Cloudflare TURN credentials:', err);
      return { iceServers: base, turnEnabled: false };
    }
  };

  const handleHttpRequest = (req: IncomingMessage, res: ServerResponse): void => {
    const urlPath = (req.url ?? '/').split('?')[0];
    const cors = buildCorsHeaders(req);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/ice-config') {
      void resolveIceServers().then(({ iceServers, turnEnabled }) => {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          ...cors,
        });
        res.end(
          JSON.stringify({
            iceServers,
            turnEnabled,
            cloudPipeEnabled: enableCloudPipe || relayEnabled,
            maxLanes: MAX_SIGNAL_LANE + 1,
            ttlSeconds: turnEnabled ? 1800 : 0,
          }),
        );
      });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/lan-ip') {
      const ips: string[] = [];
      const interfaces = os.networkInterfaces();
      for (const entries of Object.values(interfaces)) {
        if (!entries) continue;
        for (const info of entries) {
          if (info.family === 'IPv4' && !info.internal) {
            ips.push(info.address);
          }
        }
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...cors,
      });
      res.end(JSON.stringify({ ip: ips[0] ?? null, ips }));
      return;
    }

    if (req.method === 'GET' && urlPath === '/health') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...cors,
      });
      res.end(
        JSON.stringify({
          status: 'ok',
          rooms: roomStore.size(),
          lanStream: true,
          cloudPipe: enableCloudPipe || relayEnabled,
          ...(relayEnabled ? { relayUrl } : {}),
          maxLanes: MAX_SIGNAL_LANE + 1,
          uptimeSec: Math.floor((Date.now() - startTime) / 1000),
        }),
      );
      return;
    }

    if (serveStatic && (req.method === 'GET' || req.method === 'HEAD')) {
      serveStatic(req, res);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', ...cors });
    res.end(JSON.stringify({ error: 'Not Found' }));
  };

  const httpServer = http.createServer(handleHttpRequest);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: maxPayloadBytes,
    perMessageDeflate: false,
  });
  const lanStreamWss = new WebSocketServer({
    noServer: true,
    maxPayload: lanStreamMaxPayloadBytes,
    perMessageDeflate: false,
  });

  const detachPeer = (ws: WebSocket, explicitLeave = false): void => {
    const meta = getMeta(ws);
    const { roomId, role } = meta;
    if (!roomId) return;

    // Preserve rooms for 60 s when a mobile sender's WebSocket drops unexpectedly (sleep / app switch).
    if (!explicitLeave && role === 'sender') {
      const room = roomStore.get(roomId);
      if (room && room.sender === ws) {
        resetMeta(ws);
        // Stream sockets carry their own token: a signaling blip must not cut a live transfer.
        const updated = roomStore.markSenderDisconnected(roomId, senderGraceMs);
        if (updated?.receiver && updated.receiver.readyState === WebSocket.OPEN) {
          sendJson(updated.receiver, {
            type: 'sender-disconnected',
            roomId,
            graceMs: senderGraceMs,
          });
        }
        return;
      }
      resetMeta(ws);
      return;
    }

    const result = roomStore.removePeer(roomId, ws);
    resetMeta(ws);
    closeRoomLanStreams(roomId, 1000, 'PEER_LEFT');

    if (result.remainingPeer && result.role) {
      sendJson(result.remainingPeer, {
        type: 'peer-left',
        roomId,
        role: result.role,
      });
      if (result.roomDeleted) {
        resetMeta(result.remainingPeer);
      }
    }
  };

  const getActiveRoomAndPeer = (
    ws: WebSocket,
    requestedRoomId: string,
  ): { roomId: string; role: PeerRole; peer: WebSocket } | null => {
    const meta = getMeta(ws);
    if (!meta.roomId || !meta.role || meta.roomId !== requestedRoomId) {
      sendError(ws, 'NOT_IN_ROOM', 'You are not a member of this room.', requestedRoomId);
      return null;
    }
    const room = roomStore.get(meta.roomId);
    if (!room) {
      resetMeta(ws);
      closeRoomLanStreams(requestedRoomId, 4001, 'ROOM_EXPIRED');
      sendError(ws, 'ROOM_NOT_FOUND', 'Room does not exist or has expired.', requestedRoomId);
      return null;
    }
    const peer = meta.role === 'sender' ? room.receiver : room.sender;
    if (!peer || peer.readyState !== WebSocket.OPEN) {
      if (meta.role === 'receiver' && !room.senderOnline) {
        sendJson(ws, {
          type: 'sender-disconnected',
          roomId: meta.roomId,
          graceMs: Math.max(0, (room.senderGraceUntil ?? Date.now()) - Date.now()),
        });
        return null;
      }
      sendError(ws, 'PEER_NOT_CONNECTED', 'No active peer is connected in this room.', meta.roomId);
      return null;
    }
    return { roomId: meta.roomId, role: meta.role, peer };
  };

  const maybeEmitStreamToken = (roomId: string, a: WebSocket, b: WebSocket): void => {
    const streamToken = roomStore.ensureStreamToken(roomId);
    if (streamToken) {
      const room = roomStore.get(roomId);
      const relay =
        relayEnabled && room
          ? {
              url: relayUrl,
              ticket: mintRelayTicket(relaySecret, roomId, Math.floor(room.expiresAt / 1000)),
            }
          : undefined;
      const message: ServerMessage = {
        type: 'lan-stream-token',
        roomId,
        token: streamToken,
        ...(relay ? { relay } : {}),
      };
      sendJson(a, message);
      sendJson(b, message);
    }
  };

  const handleMessage = (ws: WebSocket, message: ClientMessage): void => {
    const meta = getMeta(ws);

    switch (message.type) {
      case 'create-room': {
        if (meta.roomId) {
          sendError(ws, 'ALREADY_IN_ROOM', 'Leave the current room before creating a new one.');
          return;
        }
        const room = roomStore.create(ws);
        meta.roomId = room.roomId;
        meta.role = 'sender';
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
        if (meta.roomId && meta.roomId !== message.roomId) {
          sendError(ws, 'ALREADY_IN_ROOM', 'Leave the current room before resuming another.');
          return;
        }
        const result = roomStore.resumeSender(message.roomId, message.reconnectToken, ws);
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
        meta.roomId = result.room.roomId;
        meta.role = 'sender';
        const peerConnected = Boolean(
          result.room.receiver && result.room.receiver.readyState === WebSocket.OPEN,
        );
        sendJson(ws, {
          type: 'resume-room',
          roomId: result.room.roomId,
          role: 'sender',
          expiresAt: result.room.expiresAt,
          peerConnected,
        });
        if (peerConnected && result.room.receiver) {
          sendJson(result.room.receiver, {
            type: 'sender-reconnected',
            roomId: result.room.roomId,
          });
          if (roomStore.isFullyVerified(result.room.roomId)) {
            maybeEmitStreamToken(result.room.roomId, ws, result.room.receiver);
          }
        }
        return;
      }

      case 'join-room': {
        if (meta.roomId) {
          sendError(ws, 'ALREADY_IN_ROOM', 'Leave the current room before joining another.');
          return;
        }
        if (isJoinRateLimited(meta.clientIp)) {
          sendError(
            ws,
            'RATE_LIMITED',
            'Too many failed attempts. Please wait a minute and try again.',
            message.roomId,
          );
          return;
        }
        const authMode = message.authMode ?? 'secret';
        const result = roomStore.join(message.roomId, ws, authMode);
        if (!result.ok) {
          if (result.reason === 'full') {
            sendError(ws, 'ROOM_FULL', 'This room already has two peers connected.', message.roomId);
          } else {
            recordFailedJoin(meta.clientIp);
            sendError(ws, 'ROOM_NOT_FOUND', 'Room not found or expired.', message.roomId);
          }
          return;
        }
        meta.roomId = result.room.roomId;
        meta.role = 'receiver';

        const senderOnline =
          result.room.senderOnline && result.room.sender.readyState === WebSocket.OPEN;

        sendJson(ws, {
          type: 'join-room',
          roomId: result.room.roomId,
          role: 'receiver',
          expiresAt: result.room.expiresAt,
          authMode,
          senderOnline,
        });

        if (senderOnline) {
          sendJson(result.room.sender, {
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
        const ctx = getActiveRoomAndPeer(ws, message.roomId);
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
        const ctx = getActiveRoomAndPeer(ws, message.roomId);
        if (!ctx) return;
        if (ctx.role !== 'sender') {
          sendError(ws, 'UNAUTHORIZED', 'Only the sender can approve a code connection.', ctx.roomId);
          return;
        }
        roomStore.markSasApproved(ctx.roomId);
        sendJson(ctx.peer, {
          type: 'sas-approve',
          roomId: ctx.roomId,
          from: 'sender',
        });
        maybeEmitStreamToken(ctx.roomId, ws, ctx.peer);
        return;
      }

      case 'auth-challenge': {
        const ctx = getActiveRoomAndPeer(ws, message.roomId);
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
        const ctx = getActiveRoomAndPeer(ws, message.roomId);
        if (!ctx) return;

        if (message.verified === true) {
          const verifiedRole: PeerRole = ctx.role === 'sender' ? 'receiver' : 'sender';
          roomStore.markVerified(ctx.roomId, verifiedRole);
          sendJson(ctx.peer, {
            type: 'auth-response',
            roomId: ctx.roomId,
            from: ctx.role,
            verified: true,
          });
          // Once BOTH peers verify each other (plus sender SAS approval in ecdh mode),
          // issue an ephemeral random token for the zero-knowledge /lan-stream TCP pipe.
          maybeEmitStreamToken(ctx.roomId, ws, ctx.peer);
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
        const ctx = getActiveRoomAndPeer(ws, message.roomId);
        if (!ctx) return;
        if (!roomStore.isFullyVerified(ctx.roomId)) {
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

      case 'peer-left': {
        detachPeer(ws, true);
        return;
      }

      case 'error': {
        if (meta.role === 'sender' && meta.roomId && (!message.roomId || message.roomId === meta.roomId)) {
          const room = roomStore.get(meta.roomId);
          if (room && room.receiver && !roomStore.isFullyVerified(meta.roomId)) {
            const receiverIp = getMeta(room.receiver).clientIp;
            recordFailedJoin(receiverIp);
            const evicted = roomStore.evictReceiver(meta.roomId);
            if (evicted) {
              resetMeta(evicted);
              closeRoomLanStreams(meta.roomId, 4003, 'AUTH_FAILED');
              sendError(
                evicted,
                'AUTH_FAILED',
                message.message ?? 'Peer authentication failed.',
                meta.roomId,
              );
              evicted.close(4003, 'AUTH_FAILED');
            }
          }
          return;
        }
        if (meta.role === 'receiver') {
          detachPeer(ws, true);
        }
        return;
      }
    }
  };

  wss.on('connection', (ws, req) => {
    const meta = getMeta(ws);
    meta.isAlive = true;
    meta.clientIp = extractClientIp(req);

    ws.on('pong', () => {
      getMeta(ws).isAlive = true;
    });

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        sendError(ws, 'INVALID_MESSAGE', 'Binary frames are not permitted on the signaling channel.');
        return;
      }
      const parsed = parseClientMessage(rawDataToString(data));
      if (!parsed.ok) {
        if (parsed.code === 'INVALID_ROOM_ID') {
          recordFailedJoin(meta.clientIp);
        }
        sendError(ws, parsed.code, parsed.message);
        return;
      }
      handleMessage(ws, parsed.message);
    });

    ws.on('close', () => {
      detachPeer(ws, false);
    });

    ws.on('error', (err) => {
      if ((err as { code?: string }).code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
        sendError(ws, 'PAYLOAD_TOO_LARGE', `Message exceeds ${maxPayloadBytes} byte limit.`);
      }
      detachPeer(ws, false);
    });
  });

  const attachLanStreamSocket = (
    ws: WebSocket,
    roomId: string,
    laneId: number,
    role: PeerRole,
  ): void => {
    lanStreamMeta.set(ws, { roomId, laneId, role, isAlive: true });

    let roomLanes = lanPipes.get(roomId);
    if (!roomLanes) {
      roomLanes = new Map();
      lanPipes.set(roomId, roomLanes);
    }

    let lane = roomLanes.get(laneId);
    if (!lane) {
      lane = {
        sender: null,
        receiver: null,
        pendingToReceiver: [],
        pendingToSender: [],
        s2rPendingBytes: 0,
        r2sPendingBytes: 0,
        senderPaused: false,
        receiverPaused: false,
      };
      roomLanes.set(laneId, lane);
    }

    const existing = role === 'sender' ? lane.sender : lane.receiver;
    if (existing && existing !== ws) {
      // The token already proves this is the same verified peer reconnecting.
      // Frames of the old socket are dropped: the app resends from the receiver's BitSet.
      if (role === 'sender') {
        lane.sender = null;
        lane.senderPaused = false;
        lane.pendingToReceiver.length = 0;
        lane.s2rPendingBytes = 0;
      } else {
        lane.receiver = null;
        lane.receiverPaused = false;
        lane.pendingToSender.length = 0;
        lane.r2sPendingBytes = 0;
      }
      existing.close(4009, 'REPLACED');
    }

    const attachDrainResume = (
      activeLane: LanStreamLane,
      fromRole: PeerRole,
      peer: WebSocket,
    ): void => {
      const rawSocket = (peer as unknown as { _socket?: NetSocket })._socket;
      if (!rawSocket || typeof rawSocket.once !== 'function') return;
      rawSocket.once('drain', () => {
        if (fromRole === 'sender') {
          if (
            activeLane.senderPaused &&
            activeLane.s2rPendingBytes <= LAN_PIPE_LOW_WATER_BYTES &&
            peer.bufferedAmount <= LAN_PIPE_LOW_WATER_BYTES &&
            activeLane.sender?.readyState === WebSocket.OPEN
          ) {
            activeLane.senderPaused = false;
            activeLane.sender.resume();
          }
        } else if (
          activeLane.receiverPaused &&
          activeLane.r2sPendingBytes <= LAN_PIPE_LOW_WATER_BYTES &&
          peer.bufferedAmount <= LAN_PIPE_LOW_WATER_BYTES &&
          activeLane.receiver?.readyState === WebSocket.OPEN
        ) {
          activeLane.receiverPaused = false;
          activeLane.receiver.resume();
        }
      });
    };

    const forwardData = (
      activeLane: LanStreamLane,
      fromRole: PeerRole,
      fromWs: WebSocket,
      peer: WebSocket,
      data: RawData,
    ): void => {
      const byteLen = rawDataByteLength(data);
      if (fromRole === 'sender') {
        activeLane.s2rPendingBytes += byteLen;
        if (
          !activeLane.senderPaused &&
          (activeLane.s2rPendingBytes >= LAN_PIPE_HIGH_WATER_BYTES ||
            peer.bufferedAmount >= LAN_PIPE_HIGH_WATER_BYTES)
        ) {
          activeLane.senderPaused = true;
          fromWs.pause();
          attachDrainResume(activeLane, 'sender', peer);
        }
        peer.send(data, { binary: true }, () => {
          activeLane.s2rPendingBytes = Math.max(0, activeLane.s2rPendingBytes - byteLen);
          if (
            activeLane.senderPaused &&
            activeLane.s2rPendingBytes <= LAN_PIPE_LOW_WATER_BYTES &&
            peer.bufferedAmount <= LAN_PIPE_LOW_WATER_BYTES &&
            activeLane.sender?.readyState === WebSocket.OPEN
          ) {
            activeLane.senderPaused = false;
            activeLane.sender.resume();
          }
        });
      } else {
        activeLane.r2sPendingBytes += byteLen;
        if (
          !activeLane.receiverPaused &&
          (activeLane.r2sPendingBytes >= LAN_PIPE_HIGH_WATER_BYTES ||
            peer.bufferedAmount >= LAN_PIPE_HIGH_WATER_BYTES)
        ) {
          activeLane.receiverPaused = true;
          fromWs.pause();
          attachDrainResume(activeLane, 'receiver', peer);
        }
        peer.send(data, { binary: true }, () => {
          activeLane.r2sPendingBytes = Math.max(0, activeLane.r2sPendingBytes - byteLen);
          if (
            activeLane.receiverPaused &&
            activeLane.r2sPendingBytes <= LAN_PIPE_LOW_WATER_BYTES &&
            peer.bufferedAmount <= LAN_PIPE_LOW_WATER_BYTES &&
            activeLane.receiver?.readyState === WebSocket.OPEN
          ) {
            activeLane.receiverPaused = false;
            activeLane.receiver.resume();
          }
        });
      }
    };

    if (role === 'sender') {
      lane.sender = ws;
      if (lane.pendingToSender.length > 0 && lane.receiver) {
        const queued = lane.pendingToSender.splice(0);
        lane.r2sPendingBytes = 0;
        for (const frame of queued) {
          forwardData(lane, 'receiver', lane.receiver, ws, frame);
        }
      }
      if (lane.receiverPaused && lane.receiver?.readyState === WebSocket.OPEN && lane.r2sPendingBytes <= LAN_PIPE_LOW_WATER_BYTES) {
        lane.receiverPaused = false;
        lane.receiver.resume();
      }
    } else {
      lane.receiver = ws;
      if (lane.pendingToReceiver.length > 0 && lane.sender) {
        const queued = lane.pendingToReceiver.splice(0);
        lane.s2rPendingBytes = 0;
        for (const frame of queued) {
          forwardData(lane, 'sender', lane.sender, ws, frame);
        }
      }
      if (lane.senderPaused && lane.sender?.readyState === WebSocket.OPEN && lane.s2rPendingBytes <= LAN_PIPE_LOW_WATER_BYTES) {
        lane.senderPaused = false;
        lane.sender.resume();
      }
    }

    ws.on('pong', () => {
      const m = lanStreamMeta.get(ws);
      if (m) m.isAlive = true;
    });

    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        ws.close(1003, 'BINARY_ONLY');
        return;
      }

      const activeLane = lanPipes.get(roomId)?.get(laneId);
      if (!activeLane) return;

      const peer = role === 'sender' ? activeLane.receiver : activeLane.sender;
      if (!peer || peer.readyState !== WebSocket.OPEN) {
        // Peer socket is not open yet: hold the already-read frame in RAM (bounded) and pause TCP reads.
        const byteLen = rawDataByteLength(data);
        if (role === 'sender') {
          if (activeLane.s2rPendingBytes + byteLen <= LAN_PIPE_HIGH_WATER_BYTES) {
            activeLane.pendingToReceiver.push(data);
            activeLane.s2rPendingBytes += byteLen;
          }
          if (!activeLane.senderPaused) {
            activeLane.senderPaused = true;
            ws.pause();
          }
        } else {
          if (activeLane.r2sPendingBytes + byteLen <= LAN_PIPE_HIGH_WATER_BYTES) {
            activeLane.pendingToSender.push(data);
            activeLane.r2sPendingBytes += byteLen;
          }
          if (!activeLane.receiverPaused) {
            activeLane.receiverPaused = true;
            ws.pause();
          }
        }
        return;
      }

      forwardData(activeLane, role, ws, peer, data);
    });

    const cleanupLanePeer = () => {
      const activeLanes = lanPipes.get(roomId);
      const activeLane = activeLanes?.get(laneId);
      if (!activeLane) return;
      if (role === 'sender' && activeLane.sender === ws) {
        activeLane.sender = null;
        activeLane.senderPaused = false;
        activeLane.pendingToReceiver.length = 0;
        activeLane.s2rPendingBytes = 0;
        if (activeLane.receiverPaused && activeLane.receiver?.readyState === WebSocket.OPEN) {
          activeLane.receiverPaused = false;
          activeLane.receiver.resume();
        }
      } else if (role === 'receiver' && activeLane.receiver === ws) {
        activeLane.receiver = null;
        activeLane.receiverPaused = false;
        activeLane.pendingToSender.length = 0;
        activeLane.r2sPendingBytes = 0;
        if (activeLane.senderPaused && activeLane.sender?.readyState === WebSocket.OPEN) {
          activeLane.senderPaused = false;
          activeLane.sender.resume();
        }
      }
      if (!activeLane.sender && !activeLane.receiver) {
        activeLanes?.delete(laneId);
        if (activeLanes && activeLanes.size === 0) {
          lanPipes.delete(roomId);
        }
      }
    };

    ws.on('close', cleanupLanePeer);
    ws.on('error', cleanupLanePeer);
  };

  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (!isOriginAllowed(req)) {
      rejectUpgrade(socket, 403, 'Origin not allowed');
      return;
    }

    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const urlPath = parsedUrl.pathname;

    if (urlPath === '/' || urlPath === '/ws') {
      if ('setNoDelay' in socket && typeof (socket as NetSocket).setNoDelay === 'function') {
        (socket as NetSocket).setNoDelay(true);
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
      return;
    }

    const streamMatch = STREAM_PATH_PATTERN.exec(urlPath);
    if (streamMatch) {
      const routeKind = streamMatch[1];
      if (routeKind === 'stream' && !enableCloudPipe) {
        rejectUpgrade(socket, 403, 'Cloud pipe disabled');
        return;
      }
      const roomId = normalizeRoomId(streamMatch[2]);
      const laneId = Number.parseInt(streamMatch[3], 10);
      const roleParam = parsedUrl.searchParams.get('role');
      const tokenParam = parsedUrl.searchParams.get('token') ?? '';

      if (
        !isValidRoomId(roomId) ||
        !Number.isInteger(laneId) ||
        laneId < 0 ||
        laneId > MAX_PIPE_LANE
      ) {
        rejectUpgrade(socket, 400, 'Invalid room or lane');
        return;
      }
      if (roleParam !== 'sender' && roleParam !== 'receiver') {
        rejectUpgrade(socket, 400, 'Invalid role');
        return;
      }

      const room = roomStore.get(roomId);
      if (!room || !roomStore.isFullyVerified(roomId) || !room.streamToken) {
        rejectUpgrade(socket, 403, 'Room not verified');
        return;
      }
      if (!tokenParam || !safeTokenEquals(tokenParam, room.streamToken)) {
        rejectUpgrade(socket, 403, 'Invalid stream token');
        return;
      }

      // Disable Nagle's algorithm so 16 KB–64 KB frames flush with zero TCP delay.
      if ('setNoDelay' in socket && typeof (socket as NetSocket).setNoDelay === 'function') {
        (socket as NetSocket).setNoDelay(true);
      }

      lanStreamWss.handleUpgrade(req, socket, head, (ws) => {
        attachLanStreamSocket(ws, roomId, laneId, roleParam);
      });
      return;
    }

    rejectUpgrade(socket, 404, 'Not Found');
  };
  httpServer.on('upgrade', handleUpgrade);

  const ownsPath = (path: string): boolean =>
    path === '/ws' ||
    path === '/health' ||
    path.startsWith('/api/') ||
    STREAM_PATH_PATTERN.test(path);

  const attach = (target: UpgradeTarget): void => {
    target.on('upgrade', (req, socket, head) => {
      const path = (req.url ?? '/').split('?')[0]!;
      if (ownsPath(path)) handleUpgrade(req, socket, head);
    });
  };

  const cleanupTimer = setInterval(() => {
    const expiredRooms = roomStore.cleanupExpired();
    for (const room of expiredRooms) {
      closeRoomLanStreams(room.roomId, 4001, 'ROOM_EXPIRED');
      for (const peer of [room.sender, room.receiver]) {
        if (!peer) continue;
        resetMeta(peer);
        sendError(peer, 'ROOM_NOT_FOUND', 'Room session expired.', room.roomId);
        if (peer.readyState === WebSocket.OPEN) {
          peer.close(4001, 'ROOM_EXPIRED');
        }
      }
    }
    const now = Date.now();
    for (const ip of [...failedJoinsByIp.keys()]) {
      pruneFailedJoins(ip, now);
    }
  }, cleanupIntervalMs);
  cleanupTimer.unref();

  const heartbeatTimer = setInterval(() => {
    for (const client of wss.clients) {
      const meta = getMeta(client);
      if (!meta.isAlive) {
        detachPeer(client);
        client.terminate();
        continue;
      }
      meta.isAlive = false;
      client.ping();
    }
    for (const client of lanStreamWss.clients) {
      const meta = lanStreamMeta.get(client);
      // A back-pressured socket is not being read, so its pongs cannot arrive.
      if (!meta || client.isPaused) continue;
      if (!meta.isAlive) {
        client.terminate();
        continue;
      }
      meta.isAlive = false;
      client.ping();
    }
  }, heartbeatIntervalMs);
  heartbeatTimer.unref();

  const start = (): Promise<{ port: number; host: string }> =>
    new Promise((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      httpServer.once('error', onError);
      httpServer.listen(port, host, () => {
        httpServer.off('error', onError);
        const addr = httpServer.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : port;
        logger.info(
          `[signaling] listening on http://${host}:${boundPort} (ws path: /ws, stream: /stream/:room/:lane, lan-stream: /lan-stream/:room/:lane, ice-config: /api/ice-config, health: /health)`,
        );
        resolve({ port: boundPort, host });
      });
    });

  const close = (): Promise<void> =>
    new Promise((resolve) => {
      clearInterval(cleanupTimer);
      clearInterval(heartbeatTimer);
      for (const roomId of [...lanPipes.keys()]) {
        closeRoomLanStreams(roomId, 1001, 'SERVER_CLOSING');
      }
      for (const client of wss.clients) {
        client.terminate();
      }
      for (const client of lanStreamWss.clients) {
        client.terminate();
      }
      lanStreamWss.close(() => {
        wss.close(() => {
          httpServer.close(() => {
            roomStore.clear();
            resolve();
          });
        });
      });
    });

  return {
    httpServer,
    attach,
    handleRequest: handleHttpRequest,
    ownsPath,
    wss,
    lanStreamWss,
    roomStore,
    start,
    close,
  };
}
