/**
 * Pluggable worker-side transports for the encrypted stream pipe. Both kinds
 * expose the small part of the WebSocket surface the pump needs, so the sender
 * treats a QUIC stream and a TCP WebSocket as interchangeable lanes.
 */
export type PipeKind = 'websocket' | 'webtransport';

export interface PipeEndpoint {
  /** Lane sockets open at `${base}/${roomId}/${laneId}`. */
  base: string;
  token: string;
  webTransport?: { url: string; token: string; certHash?: string };
}

export interface PipeSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  onopen: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send(data: ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}

export const PIPE_OPEN = 1;
const PIPE_CLOSED = 3;
/** QUIC lanes are numbered after the WebSocket lanes so AES-GCM IVs never collide. */
export const WEBTRANSPORT_LANE_BASE = 8;
export const WEBTRANSPORT_LANES = 6;
const MAX_PACKET_BYTES = 4 * 1024 * 1024;

export function buildLaneUrl(
  endpoint: PipeEndpoint,
  roomId: string,
  laneId: number,
  role: 'sender' | 'receiver',
): string {
  const query = new URLSearchParams({ role, token: endpoint.token });
  return `${endpoint.base}/${encodeURIComponent(roomId)}/${laneId}?${query}`;
}

/** Splits a QUIC byte stream back into packets framed as `[uint32 length][packet]`. */
export class PacketDeframer {
  private header = new Uint8Array(4);
  private headerFill = 0;
  private packet: Uint8Array<ArrayBuffer> | null = null;
  private packetFill = 0;

  push(chunk: Uint8Array, onPacket: (packet: ArrayBuffer) => void): void {
    let pos = 0;
    while (pos < chunk.byteLength) {
      if (!this.packet) {
        this.header[this.headerFill++] = chunk[pos++]!;
        if (this.headerFill < 4) continue;
        this.headerFill = 0;
        const length = new DataView(this.header.buffer).getUint32(0, false);
        if (length === 0 || length > MAX_PACKET_BYTES) {
          throw new Error(`Invalid pipe packet length ${length}.`);
        }
        this.packet = new Uint8Array(length);
        this.packetFill = 0;
        continue;
      }
      const take = Math.min(chunk.byteLength - pos, this.packet.byteLength - this.packetFill);
      this.packet.set(chunk.subarray(pos, pos + take), this.packetFill);
      this.packetFill += take;
      pos += take;
      if (this.packetFill === this.packet.byteLength) {
        const done = this.packet.buffer;
        this.packet = null;
        onPacket(done);
      }
    }
  }
}

export function isWebTransportSupported(): boolean {
  return typeof WebTransport !== 'undefined';
}

export async function openWebTransportSession(
  endpoint: PipeEndpoint,
  roomId: string,
  role: 'sender' | 'receiver',
  timeoutMs = 3000,
): Promise<WebTransport> {
  const target = endpoint.webTransport;
  if (!target || !isWebTransportSupported()) throw new Error('WebTransport is unavailable.');
  const url = new URL(target.url);
  url.searchParams.set('room', roomId);
  url.searchParams.set('role', role);
  url.searchParams.set('token', target.token);
  const session = new WebTransport(url.href, {
    congestionControl: 'throughput',
    ...(target.certHash
      ? {
          serverCertificateHashes: [
            {
              algorithm: 'sha-256',
              value: Uint8Array.from(atob(target.certHash), (c) => c.charCodeAt(0)),
            },
          ],
        }
      : {}),
  });
  session.closed.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      session.ready,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('WebTransport did not connect in time.')),
          timeoutMs,
        );
      }),
    ]);
    return session;
  } catch (err) {
    try {
      session.close();
    } catch {
      // The handshake never finished.
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** One outgoing QUIC stream with WebSocket-like buffering semantics. */
export class WebTransportLaneSocket implements PipeSocket {
  readyState = PIPE_OPEN;
  bufferedAmount = 0;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;

  constructor(stream: WritableStream<Uint8Array>) {
    this.writer = stream.getWriter();
    this.writer.closed.then(
      () => this.markClosed(),
      () => this.markClosed(),
    );
  }

  static async open(session: WebTransport): Promise<WebTransportLaneSocket> {
    return new WebTransportLaneSocket(await session.createUnidirectionalStream());
  }

  send(data: ArrayBuffer): void {
    if (this.readyState !== PIPE_OPEN) return;
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, data.byteLength, false);
    this.bufferedAmount += data.byteLength;
    this.writer.write(header).catch(() => {});
    this.writer.write(new Uint8Array(data)).then(
      () => {
        this.bufferedAmount -= data.byteLength;
      },
      () => this.markClosed(),
    );
  }

  close(): void {
    if (this.readyState !== PIPE_OPEN) return;
    this.readyState = PIPE_CLOSED;
    this.writer.abort().catch(() => {});
  }

  private markClosed(): void {
    if (this.readyState === PIPE_CLOSED) return;
    this.readyState = PIPE_CLOSED;
    this.onclose?.(new Event('close') as CloseEvent);
  }
}

/** Reads every incoming QUIC stream of a session until it closes. */
export async function receiveWebTransportPackets(
  session: WebTransport,
  onPacket: (packet: ArrayBuffer) => void,
): Promise<void> {
  const streams = session.incomingUnidirectionalStreams.getReader();
  for (;;) {
    const { value, done } = await streams.read();
    if (done) return;
    void (async () => {
      const reader = (value as ReadableStream<Uint8Array>).getReader();
      const deframer = new PacketDeframer();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return;
        deframer.push(chunk.value, onPacket);
      }
    })().catch(() => {});
  }
}

export interface PipeLoad {
  open: boolean;
  /** Bytes the receiver reports over that transport. Local send queues look faster than the link. */
  deliveredBytes: number;
}

const PROBE_MS = 1500;
const STALL_MS = 3000;

/**
 * Picks the faster pipe by measurement. QUIC goes first because it copes best
 * with lossy, high-latency links; TCP then gets the same trial, and the quicker
 * one carries the rest. A pipe that stops delivering is abandoned for the other.
 * With only one transport open there is nothing to decide.
 */
export class PipeSelector {
  private phase: 'quic-trial' | 'tcp-trial' | 'decided' = 'quic-trial';
  private trialStartMs: number | null = null;
  private trialStartBytes = 0;
  private quicRate = 0;
  private winner: PipeKind = 'websocket';
  private progressMs = 0;
  private progressBytes = -1;

  select(nowMs: number, quic: PipeLoad, tcp: PipeLoad): PipeKind {
    if (!quic.open) return 'websocket';
    if (!tcp.open) return 'webtransport';

    const total = quic.deliveredBytes + tcp.deliveredBytes;
    if (total !== this.progressBytes) {
      this.progressBytes = total;
      this.progressMs = nowMs;
    }
    if (nowMs - this.progressMs > STALL_MS) {
      const stuck = this.phase === 'decided' ? this.winner : this.trialKind();
      this.winner = stuck === 'webtransport' ? 'websocket' : 'webtransport';
      this.phase = 'decided';
      this.progressMs = nowMs;
    }
    if (this.phase === 'decided') return this.winner;

    const current = this.trialKind();
    const load = this.phase === 'quic-trial' ? quic : tcp;
    if (this.trialStartMs === null) {
      this.trialStartMs = nowMs;
      this.trialStartBytes = load.deliveredBytes;
      return current;
    }
    const elapsed = nowMs - this.trialStartMs;
    if (elapsed < PROBE_MS) return current;

    const rate = (load.deliveredBytes - this.trialStartBytes) / elapsed;
    this.trialStartMs = null;
    if (this.phase === 'quic-trial') {
      this.quicRate = rate;
      this.phase = 'tcp-trial';
      return 'websocket';
    }
    this.phase = 'decided';
    this.winner = this.quicRate >= rate ? 'webtransport' : 'websocket';
    return this.winner;
  }

  /** After a pause, silence so far says nothing about the pipe. */
  resumed(): void {
    this.progressBytes = -1;
  }

  private trialKind(): PipeKind {
    return this.phase === 'quic-trial' ? 'webtransport' : 'websocket';
  }
}
