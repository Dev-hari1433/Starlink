import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { verifyRelayTicket } from './token.js';
import { startWebTransportListener, type WebTransportListener } from './webtransport.js';

export const MAX_LANES = 8;
export const PIPE_HIGH_WATER_BYTES = 16 * 1024 * 1024;
export const PIPE_LOW_WATER_BYTES = 4 * 1024 * 1024;
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;

const STREAM_PATH = /^\/stream\/([A-HJ-NP-Z2-9]{6})\/([0-7])$/;

export type PeerRole = 'sender' | 'receiver';

export interface WebTransportOptions {
  port: number;
  /** Public host name advertised to browsers; defaults to the request's Host. */
  publicHost?: string;
  publicPort?: number;
  certPem?: string;
  keyPem?: string;
}

export interface RelayServerOptions {
  port?: number;
  host?: string;
  /** HMAC key shared with the signaling server. */
  secret: string;
  allowedOrigins?: string[];
  maxRooms?: number;
  heartbeatIntervalMs?: number;
  webTransport?: WebTransportOptions;
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
}

export interface RelayServer {
  httpServer: http.Server;
  start(): Promise<{ port: number; host: string; webTransportPort: number | null }>;
  close(): Promise<void>;
  stats(): RelayStats;
}

export interface RelayStats {
  rooms: number;
  sockets: number;
  bytesRelayed: number;
}

interface Endpoint {
  ws: WebSocket;
  isAlive: boolean;
}

interface Lane {
  sender: Endpoint | null;
  receiver: Endpoint | null;
  /** Frames read before the opposite peer attached. Bounded by pausing the socket. */
  waiting: { sender: RawData[]; receiver: RawData[] };
}

/** Opaque RAM-only pipe: whole WebSocket messages are forwarded, never parsed or stored. */
export function createRelayServer(options: RelayServerOptions): RelayServer {
  if (!options.secret || options.secret.length < 16) {
    throw new Error('RELAY_SECRET must be at least 16 characters.');
  }
  const { secret } = options;
  const host = options.host ?? '0.0.0.0';
  const origins = (options.allowedOrigins ?? []).filter(Boolean);
  const anyOrigin = origins.length === 0 || origins.includes('*');
  const maxRooms = options.maxRooms ?? 500;
  const logger = options.logger ?? console;
  const startedAt = Date.now();
  const rooms = new Map<string, Map<number, Lane>>();
  let bytesRelayed = 0;
  let webTransport: WebTransportListener | null = null;

  const originAllowed = (origin: string | undefined): boolean =>
    anyOrigin || (origin !== undefined && origins.includes(origin));

  const cors = (req: IncomingMessage): Record<string, string> => ({
    'Access-Control-Allow-Origin': anyOrigin
      ? '*'
      : originAllowed(req.headers.origin)
        ? req.headers.origin!
        : 'null',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    ...(anyOrigin ? {} : { Vary: 'Origin' }),
  });

  const stats = (): RelayStats => ({
    rooms: rooms.size,
    sockets: wss.clients.size,
    bytesRelayed: bytesRelayed + (webTransport?.bytesRelayed() ?? 0),
  });

  const webTransportInfo = (req: IncomingMessage) => {
    if (!webTransport) return {};
    const requestHost = (req.headers.host ?? 'localhost').replace(/:\d+$/, '');
    const publicHost = options.webTransport?.publicHost ?? requestHost;
    const publicPort = options.webTransport?.publicPort ?? webTransport.port;
    return {
      webTransportUrl: `https://${publicHost}:${publicPort}/wt`,
      ...(webTransport.certHash ? { webTransportCertHash: webTransport.certHash } : {}),
    };
  };

  const httpServer = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors(req)).end();
      return;
    }
    const found = req.method === 'GET' && path === '/health';
    res.writeHead(found ? 200 : 404, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...cors(req),
    });
    res.end(
      JSON.stringify(
        found
          ? {
              status: 'ok',
              service: 'starlink-relay',
              maxLanes: MAX_LANES,
              rooms: rooms.size,
              uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
              ...webTransportInfo(req),
            }
          : { error: 'Not Found' },
      ),
    );
  });

  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_FRAME_BYTES,
    // One message is at most 512 KB; skip ws' per-event tick deferral.
    allowSynchronousEvents: true,
  });

  const forward = (from: WebSocket, to: WebSocket, data: RawData): void => {
    bytesRelayed += (data as Buffer).byteLength;
    to.send(data, { binary: true }, () => {
      if (from.isPaused && to.bufferedAmount <= PIPE_LOW_WATER_BYTES) from.resume();
    });
    if (!from.isPaused && to.bufferedAmount >= PIPE_HIGH_WATER_BYTES) from.pause();
  };

  const attach = (ws: WebSocket, roomId: string, laneId: number, role: PeerRole): void => {
    let lanes = rooms.get(roomId);
    if (!lanes) {
      lanes = new Map();
      rooms.set(roomId, lanes);
    }
    let lane = lanes.get(laneId);
    if (!lane) {
      lane = { sender: null, receiver: null, waiting: { sender: [], receiver: [] } };
      lanes.set(laneId, lane);
    }
    const active = lane;
    const other: PeerRole = role === 'sender' ? 'receiver' : 'sender';
    const endpoint: Endpoint = { ws, isAlive: true };

    // A reconnecting peer takes over its own slot so recovery never waits for a dead socket.
    const previous = active[role];
    active[role] = endpoint;
    active.waiting[role].length = 0;
    previous?.ws.close(4009, 'REPLACED');

    const peer = active[other]?.ws;
    if (peer?.readyState === WebSocket.OPEN) {
      for (const data of active.waiting[other].splice(0)) forward(peer, ws, data);
      if (peer.isPaused && ws.bufferedAmount <= PIPE_LOW_WATER_BYTES) peer.resume();
    }

    ws.on('pong', () => {
      endpoint.isAlive = true;
    });
    ws.on('message', (data, isBinary) => {
      if (active[role] !== endpoint) return;
      if (!isBinary) {
        ws.close(1003, 'BINARY_ONLY');
        return;
      }
      const target = active[other]?.ws;
      if (target?.readyState === WebSocket.OPEN) {
        forward(ws, target, data);
      } else {
        active.waiting[role].push(data);
        ws.pause();
      }
    });
    const detach = (): void => {
      if (active[role] !== endpoint) return;
      active[role] = null;
      active.waiting[role].length = 0;
      // Whatever was queued for this socket is gone; let its peer keep reading.
      const remaining = active[other]?.ws;
      if (remaining?.isPaused) remaining.resume();
      if (!active.sender && !active.receiver) {
        lanes.delete(laneId);
        if (lanes.size === 0 && rooms.get(roomId) === lanes) rooms.delete(roomId);
      }
    };
    ws.on('close', detach);
    ws.on('error', detach);
  };

  const reject = (socket: Duplex, status: number, reason: string): void => {
    socket.end(
      `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  };

  httpServer.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (!originAllowed(req.headers.origin)) return reject(socket, 403, 'Forbidden');
    const url = new URL(req.url ?? '/', 'http://relay');
    const match = STREAM_PATH.exec(url.pathname);
    if (!match) return reject(socket, 404, 'Not Found');
    const roomId = match[1]!;
    const role = url.searchParams.get('role');
    if (role !== 'sender' && role !== 'receiver') return reject(socket, 400, 'Bad Request');
    if (!verifyRelayTicket(secret, roomId, url.searchParams.get('token') ?? '')) {
      return reject(socket, 403, 'Forbidden');
    }
    if (!rooms.has(roomId) && rooms.size >= maxRooms) {
      return reject(socket, 503, 'Service Unavailable');
    }
    (socket as Socket).setNoDelay(true);
    wss.handleUpgrade(req, socket, head, (ws) => {
      attach(ws, roomId, Number(match[2]), role);
    });
  });

  const heartbeat = setInterval(() => {
    for (const lanes of rooms.values()) {
      for (const lane of lanes.values()) {
        for (const endpoint of [lane.sender, lane.receiver]) {
          if (!endpoint) continue;
          // A back-pressured socket is not being read, so its pongs cannot arrive.
          if (endpoint.ws.isPaused) continue;
          if (!endpoint.isAlive) {
            endpoint.ws.terminate();
            continue;
          }
          endpoint.isAlive = false;
          endpoint.ws.ping();
        }
      }
    }
  }, options.heartbeatIntervalMs ?? 20_000);
  heartbeat.unref();

  return {
    httpServer,
    stats,
    async start() {
      await new Promise<void>((resolve, rejectStart) => {
        httpServer.once('error', rejectStart);
        httpServer.listen(options.port ?? 8790, host, () => {
          httpServer.off('error', rejectStart);
          resolve();
        });
      });
      const { port } = httpServer.address() as AddressInfo;
      if (options.webTransport) {
        try {
          webTransport = await startWebTransportListener({
            ...options.webTransport,
            host,
            maxRooms,
            authorize: (roomId, ticket) => verifyRelayTicket(secret, roomId, ticket),
          });
        } catch (err) {
          logger.warn('[relay] WebTransport unavailable; serving WebSockets only:', err);
        }
      }
      logger.info(
        `[relay] listening on ${host}:${port} (WebSocket /stream/:room/:lane)` +
          (webTransport ? `, WebTransport on UDP ${webTransport.port}` : ''),
      );
      return { port, host, webTransportPort: webTransport?.port ?? null };
    },
    async close() {
      clearInterval(heartbeat);
      webTransport?.close();
      for (const client of wss.clients) client.terminate();
      rooms.clear();
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
