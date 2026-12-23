import crypto from 'node:crypto';
import { createSelfSignedCert } from './dev-cert.js';

/**
 * Optional HTTP/3 (QUIC) listener. Each unidirectional stream a peer opens is
 * copied byte for byte onto a new unidirectional stream towards the other peer,
 * so the relay does no framing, parsing or buffering beyond QUIC flow control.
 */
export interface WebTransportListener {
  port: number;
  /** Set only for the built-in self-signed certificate. */
  certHash: string | null;
  bytesRelayed(): number;
  close(): void;
}

export interface WebTransportListenerOptions {
  port: number;
  host: string;
  publicHost?: string;
  certPem?: string;
  keyPem?: string;
  maxRooms: number;
  authorize(roomId: string, ticket: string): boolean;
}

interface WtSession {
  ready: Promise<unknown>;
  closed: Promise<unknown>;
  userData: { roomId?: string; role?: 'sender' | 'receiver' };
  incomingUnidirectionalStreams: ReadableStream<ReadableStream<Uint8Array>>;
  createUnidirectionalStream(): Promise<WritableStream<Uint8Array>>;
  close(info?: { closeCode?: number; reason?: string }): void;
}

interface Http3ServerLike {
  ready: Promise<unknown>;
  startServer(): void;
  stopServer(): void;
  address(): { port: number } | null;
  sessionStream(path: string): ReadableStream<WtSession>;
  setRequestCallback(
    cb: (args: { header: Record<string, string> }) => Promise<Record<string, unknown>>,
  ): void;
}

interface WtRoom {
  sender: WtSession | null;
  receiver: WtSession | null;
  waiters: { sender: Array<(s: WtSession) => void>; receiver: Array<(s: WtSession) => void> };
}

const STREAM_WINDOW = 8 * 1024 * 1024;

export async function startWebTransportListener(
  options: WebTransportListenerOptions,
): Promise<WebTransportListener> {
  // Optional dependency: resolved at run time so a WebSocket-only install stays light.
  const moduleName = '@fails-components/webtransport';
  const lib = (await import(moduleName)) as {
    Http3Server: new (init: Record<string, unknown>) => Http3ServerLike;
    quicheLoaded: Promise<unknown>;
  };
  await lib.quicheLoaded;

  let certHash: string | null = null;
  let { certPem, keyPem } = options;
  if (!certPem || !keyPem) {
    const generated = createSelfSignedCert([
      options.publicHost ?? 'localhost',
      'localhost',
      '127.0.0.1',
    ]);
    certPem = generated.certPem;
    keyPem = generated.keyPem;
    certHash = generated.sha256Base64;
  }

  const server = new lib.Http3Server({
    port: options.port,
    host: options.host,
    secret: crypto.randomBytes(32).toString('hex'),
    cert: certPem,
    privKey: keyPem,
    initialStreamFlowControlWindow: STREAM_WINDOW,
    initialSessionFlowControlWindow: STREAM_WINDOW * 4,
    streamShouldAutoTuneReceiveWindow: true,
    sessionShouldAutoTuneReceiveWindow: true,
    streamFlowControlWindowSizeLimit: STREAM_WINDOW * 2,
    sessionFlowControlWindowSizeLimit: STREAM_WINDOW * 8,
  });
  const rooms = new Map<string, WtRoom>();
  let relayed = 0;
  let closed = false;

  server.setRequestCallback(async ({ header }) => {
    const url = new URL(header[':path'] ?? '/', 'https://relay');
    const roomId = url.searchParams.get('room') ?? '';
    const role = url.searchParams.get('role');
    if (url.pathname !== '/wt') return { path: url.pathname, status: 404 };
    if (
      (role !== 'sender' && role !== 'receiver') ||
      !options.authorize(roomId, url.searchParams.get('token') ?? '') ||
      (!rooms.has(roomId) && rooms.size >= options.maxRooms)
    ) {
      return { path: '/wt', status: 403 };
    }
    return { path: '/wt', status: 200, userData: { roomId, role } };
  });

  const waitForPeer = (room: WtRoom, role: 'sender' | 'receiver'): Promise<WtSession> => {
    const present = room[role];
    if (present) return Promise.resolve(present);
    return new Promise((resolve) => room.waiters[role].push(resolve));
  };

  const pipe = async (
    room: WtRoom,
    to: 'sender' | 'receiver',
    stream: ReadableStream<Uint8Array>,
  ): Promise<void> => {
    const peer = await waitForPeer(room, to);
    const writer = (await peer.createUnidirectionalStream()).getWriter();
    const reader = stream.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        relayed += value.byteLength;
        await writer.ready;
        writer.write(value).catch(() => {});
      }
      await writer.close();
    } catch (err) {
      await Promise.allSettled([reader.cancel(err), writer.abort(err)]);
    }
  };

  const serve = async (session: WtSession): Promise<void> => {
    const { roomId, role } = session.userData;
    if (!roomId || !role) return session.close();
    await session.ready;
    let room = rooms.get(roomId);
    if (!room) {
      room = { sender: null, receiver: null, waiters: { sender: [], receiver: [] } };
      rooms.set(roomId, room);
    }
    const active = room;
    active[role]?.close({ closeCode: 4009, reason: 'REPLACED' });
    active[role] = session;
    for (const resolve of active.waiters[role].splice(0)) resolve(session);
    void session.closed
      .catch(() => {})
      .then(() => {
        if (active[role] !== session) return;
        active[role] = null;
        if (!active.sender && !active.receiver) rooms.delete(roomId);
      });
    const to = role === 'sender' ? 'receiver' : 'sender';
    const incoming = session.incomingUnidirectionalStreams.getReader();
    for (;;) {
      const { value, done } = await incoming.read();
      if (done) return;
      void pipe(active, to, value).catch(() => {});
    }
  };

  void (async () => {
    const sessions = server.sessionStream('/wt').getReader();
    while (!closed) {
      const { value, done } = await sessions.read();
      if (done) return;
      void serve(value).catch(() => {});
    }
  })().catch(() => {});

  server.startServer();
  await server.ready;
  return {
    port: server.address()?.port ?? options.port,
    certHash,
    bytesRelayed: () => relayed,
    close() {
      closed = true;
      for (const room of rooms.values()) {
        room.sender?.close();
        room.receiver?.close();
      }
      rooms.clear();
      server.stopServer();
    },
  };
}
