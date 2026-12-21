import {
  LAN_FRAME_CHUNK,
  LAN_FRAME_CONTROL,
  LanFrameCipher,
  resolveLanStreamUrl,
} from './lan-crypto.js';
import { BUFFERED_AMOUNT_LOW_THRESHOLD, MAX_BUFFERED_AMOUNT } from './flow-control.js';
import { MAX_TURBO_LANES } from './transfer-protocol.js';

export interface LanTransportSocketLike {
  binaryType: BinaryType | string;
  readonly readyState: number;
  readonly bufferedAmount: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  send(data: ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface LanTcpTransportOptions {
  roomId: string;
  role: 'sender' | 'receiver';
  token: string;
  sessionSecret: string;
  laneCount: number;
  highWaterBytes?: number;
  lowWaterBytes?: number;
  maxInFlightEncryptsPerLane?: number;
  locationLike?: { protocol: string; host: string };
  createSocket?: (url: string) => LanTransportSocketLike;
  onLaneStateChange?: (laneId: number, state: 'connecting' | 'open' | 'closed', error?: string) => void;
  onControlMessage?: (jsonText: string) => void;
  onChunkFrame?: (laneId: number, plaintext: ArrayBuffer) => void;
  onDrain?: (laneId: number) => void;
}

export interface LanLaneState {
  laneId: number;
  ws: LanTransportSocketLike;
  state: 'connecting' | 'open' | 'closed';
  error?: string;
  enqueuedBytes: number;
  bytesReceived: number;
  inFlightEncrypts: number;
  txChain: Promise<void>;
  rxChain: Promise<void>;
  waitingForDrain: boolean;
}

const WS_OPEN = 1;
const MAX_IN_FLIGHT_ENCRYPTS_PER_LANE = 32;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Multi-lane encrypted binary WebSocket TCP transport (`/lan-stream/:roomId/:laneId`).
 * All payloads (control JSON + binary file chunks) are encrypted end-to-end with
 * AES-256-GCM before leaving the browser; the local server pipes raw ciphertext
 * in memory with TCP backpressure and zero disk caching.
 */
export class LanTcpTransport {
  private readonly options: LanTcpTransportOptions;
  private cipher: LanFrameCipher | null = null;
  private lanes = new Map<number, LanLaneState>();
  private drainTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  readonly highWaterBytes: number;
  readonly lowWaterBytes: number;
  readonly maxInFlightEncryptsPerLane: number;

  constructor(options: LanTcpTransportOptions) {
    this.options = options;
    this.highWaterBytes =
      typeof options.highWaterBytes === 'number' && options.highWaterBytes > 0
        ? Math.floor(options.highWaterBytes)
        : MAX_BUFFERED_AMOUNT;
    this.lowWaterBytes =
      typeof options.lowWaterBytes === 'number' && options.lowWaterBytes > 0
        ? Math.floor(options.lowWaterBytes)
        : BUFFERED_AMOUNT_LOW_THRESHOLD;
    this.maxInFlightEncryptsPerLane =
      typeof options.maxInFlightEncryptsPerLane === 'number' &&
      options.maxInFlightEncryptsPerLane >= 1
        ? Math.floor(options.maxInFlightEncryptsPerLane)
        : MAX_IN_FLIGHT_ENCRYPTS_PER_LANE;
  }

  async open(connectTimeoutMs = 5000): Promise<void> {
    this.cipher = await LanFrameCipher.create(
      this.options.sessionSecret,
      this.options.role,
    );

    const laneCount = Math.max(1, Math.min(MAX_TURBO_LANES, Math.floor(this.options.laneCount)));
    const createSocket =
      this.options.createSocket ??
      ((url: string) => new WebSocket(url) as unknown as LanTransportSocketLike);

    const openLane = (laneId: number): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        const url = resolveLanStreamUrl(
          this.options.roomId,
          laneId,
          this.options.role,
          this.options.token,
          this.options.locationLike,
        );
        const ws = createSocket(url);
        ws.binaryType = 'arraybuffer';

        const lane: LanLaneState = {
          laneId,
          ws,
          state: 'connecting',
          enqueuedBytes: 0,
          bytesReceived: 0,
          inFlightEncrypts: 0,
          txChain: Promise.resolve(),
          rxChain: Promise.resolve(),
          waitingForDrain: false,
        };
        this.lanes.set(laneId, lane);
        this.options.onLaneStateChange?.(laneId, 'connecting');

        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          lane.state = 'closed';
          lane.error = 'TCP stream timeout';
          this.options.onLaneStateChange?.(laneId, 'closed', lane.error);
          try {
            ws.close(1000, 'TIMEOUT');
          } catch {
            // Ignore.
          }
          reject(new Error(`LAN TCP stream lane ${laneId} timed out.`));
        }, connectTimeoutMs);

        ws.onopen = () => {
          if (this.closed) {
            try {
              ws.close(1000, 'CLOSED');
            } catch {
              // Ignore.
            }
            return;
          }
          clearTimeout(timer);
          lane.state = 'open';
          lane.error = undefined;
          this.options.onLaneStateChange?.(laneId, 'open');
          if (!settled) {
            settled = true;
            resolve();
          }
        };

        ws.onmessage = (event) => {
          if (this.closed || !this.cipher) return;
          const raw = event.data;
          let bufferPromise: Promise<ArrayBuffer>;
          if (raw instanceof ArrayBuffer) {
            bufferPromise = Promise.resolve(raw);
          } else if (ArrayBuffer.isView(raw)) {
            const view = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
            const copy = new Uint8Array(view.byteLength);
            copy.set(view);
            bufferPromise = Promise.resolve(copy.buffer);
          } else if (typeof Blob !== 'undefined' && raw instanceof Blob) {
            bufferPromise = raw.arrayBuffer();
          } else {
            return;
          }

          const cipher = this.cipher;
          lane.rxChain = lane.rxChain
            .then(async () => {
              if (this.closed) return;
              const packet = await bufferPromise;
              const { msgType, plaintext } = await cipher.decrypt(packet);
              if (msgType === LAN_FRAME_CONTROL) {
                this.options.onControlMessage?.(textDecoder.decode(new Uint8Array(plaintext)));
              } else if (msgType === LAN_FRAME_CHUNK) {
                lane.bytesReceived += Math.max(0, plaintext.byteLength - 12);
                this.options.onChunkFrame?.(laneId, plaintext);
              }
            })
            .catch((err) => {
              if (this.closed) return;
              console.warn('[Starlink][LanTCP] Failed to decrypt frame:', { laneId, err });
            });
        };

        ws.onerror = () => {
          if (!settled) {
            clearTimeout(timer);
            settled = true;
            lane.state = 'closed';
            lane.error = 'TCP stream error';
            this.options.onLaneStateChange?.(laneId, 'closed', lane.error);
            reject(new Error(`LAN TCP stream lane ${laneId} failed to connect.`));
          } else {
            lane.error = 'TCP stream error';
            this.options.onLaneStateChange?.(laneId, 'closed', lane.error);
          }
        };

        ws.onclose = () => {
          clearTimeout(timer);
          lane.state = 'closed';
          lane.waitingForDrain = false;
          if (!settled) {
            settled = true;
            lane.error = lane.error ?? 'TCP stream closed';
            this.options.onLaneStateChange?.(laneId, 'closed', lane.error);
            reject(new Error(`LAN TCP stream lane ${laneId} closed before opening.`));
          } else {
            this.options.onLaneStateChange?.(laneId, 'closed', lane.error);
          }
        };
      });

    // Open lane 0 first (control + data), then open auxiliary lanes concurrently.
    await openLane(0);
    if (laneCount > 1 && !this.closed) {
      const auxPromises: Promise<void>[] = [];
      for (let laneId = 1; laneId < laneCount; laneId++) {
        auxPromises.push(
          openLane(laneId).catch((err) => {
            console.warn('[Starlink][LanTCP] Auxiliary lane unavailable:', { laneId, err });
          }),
        );
      }
      await Promise.allSettled(auxPromises);
    }

    this.startDrainPump();
  }

  private startDrainPump(): void {
    if (this.drainTimer !== null || this.options.role !== 'sender') return;
    // WebSocket lacks a native `bufferedamountlow` event; poll only to wake backpressured lanes.
    this.drainTimer = setInterval(() => {
      if (this.closed) return;
      for (const lane of this.lanes.values()) {
        if (lane.state !== 'open' || !lane.waitingForDrain) continue;
        if (
          lane.ws.bufferedAmount <= this.lowWaterBytes &&
          lane.inFlightEncrypts < this.maxInFlightEncryptsPerLane
        ) {
          lane.waitingForDrain = false;
          this.options.onDrain?.(lane.laneId);
        }
      }
    }, 8);
  }

  getOpenLaneIds(): number[] {
    const ids: number[] = [];
    for (const lane of this.lanes.values()) {
      if (lane.state === 'open' && lane.ws.readyState === WS_OPEN) {
        ids.push(lane.laneId);
      }
    }
    ids.sort((a, b) => a - b);
    return ids;
  }

  getLane(laneId: number): LanLaneState | undefined {
    return this.lanes.get(laneId);
  }

  getAllLanes(): LanLaneState[] {
    return [...this.lanes.values()].sort((a, b) => a.laneId - b.laneId);
  }

  getBufferedAmount(laneId: number): number {
    const lane = this.lanes.get(laneId);
    return lane && lane.state === 'open' ? lane.ws.bufferedAmount : 0;
  }

  canSendChunk(laneId: number): boolean {
    const lane = this.lanes.get(laneId);
    if (!lane || lane.state !== 'open' || lane.ws.readyState !== WS_OPEN) return false;
    if (lane.inFlightEncrypts >= this.maxInFlightEncryptsPerLane) {
      lane.waitingForDrain = true;
      return false;
    }
    if (lane.ws.bufferedAmount >= this.highWaterBytes) {
      lane.waitingForDrain = true;
      return false;
    }
    return true;
  }

  sendControl(jsonText: string): void {
    const lane = this.lanes.get(0);
    const cipher = this.cipher;
    if (!lane || !cipher || lane.state !== 'open' || lane.ws.readyState !== WS_OPEN) {
      throw new Error('LAN TCP control stream is not open.');
    }
    const payload = textEncoder.encode(jsonText);
    lane.txChain = lane.txChain
      .then(async () => {
        if (this.closed || lane.ws.readyState !== WS_OPEN) return;
        const packet = await cipher.encrypt(LAN_FRAME_CONTROL, 0, payload);
        if (!this.closed && lane.ws.readyState === WS_OPEN) {
          lane.ws.send(packet);
        }
      })
      .catch((err) => {
        console.warn('[Starlink][LanTCP] Control send failed:', err);
      });
  }

  enqueueChunk(laneId: number, plaintextFrame: ArrayBuffer, payloadLength: number): boolean {
    const lane = this.lanes.get(laneId);
    const cipher = this.cipher;
    if (!lane || !cipher || lane.state !== 'open' || lane.ws.readyState !== WS_OPEN) {
      return false;
    }
    lane.inFlightEncrypts += 1;
    lane.enqueuedBytes += payloadLength;

    const encryptPromise = cipher.encrypt(LAN_FRAME_CHUNK, laneId, plaintextFrame);
    lane.txChain = lane.txChain
      .then(async () => {
        const packet = await encryptPromise;
        if (!this.closed && lane.ws.readyState === WS_OPEN) {
          lane.ws.send(packet);
        }
      })
      .catch((err) => {
        console.warn('[Starlink][LanTCP] Chunk encrypt/send failed:', { laneId, err });
      })
      .finally(() => {
        lane.inFlightEncrypts = Math.max(0, lane.inFlightEncrypts - 1);
        if (
          !this.closed &&
          lane.state === 'open' &&
          lane.waitingForDrain &&
          lane.ws.bufferedAmount <= this.lowWaterBytes &&
          lane.inFlightEncrypts < this.maxInFlightEncryptsPerLane
        ) {
          lane.waitingForDrain = false;
          this.options.onDrain?.(laneId);
        }
      });
    return true;
  }

  resetTransferCounters(): void {
    for (const lane of this.lanes.values()) {
      lane.enqueuedBytes = 0;
      lane.bytesReceived = 0;
      lane.waitingForDrain = false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.drainTimer !== null) {
      clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
    for (const lane of this.lanes.values()) {
      lane.state = 'closed';
      lane.waitingForDrain = false;
      lane.ws.onopen = null;
      lane.ws.onmessage = null;
      lane.ws.onerror = null;
      lane.ws.onclose = null;
      try {
        lane.ws.close(1000, 'SESSION_CLOSED');
      } catch {
        // Ignore.
      }
    }
    this.lanes.clear();
    this.cipher = null;
  }
}
