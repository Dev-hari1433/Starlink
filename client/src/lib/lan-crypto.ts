import {
  base64UrlToBytes,
  LEGACY_SECRET_BYTE_LENGTH,
  SECRET_BYTE_LENGTH,
} from './crypto.js';
import { isLocalNetworkIpOrHost } from './telemetry.js';

export const LAN_FRAME_CONTROL = 0x01;
export const LAN_FRAME_CHUNK = 0x02;
export const LAN_FRAME_SLAB = 0x03;
export const LAN_FRAME_SLAB_COMPRESSED = 0x04;
export const LAN_SLAB_HEADER_BYTES = 16; // uint32 fileIndex + uint32 offsetHigh + uint32 offsetLow + uint32 payloadLength
export const LAN_COMPRESSED_SLAB_HEADER_BYTES = 20; // uint32 fileIndex + offsetHigh + offsetLow + rawLength + compLength
export const LAN_SLAB_MAX_BYTES = 512 * 1024;
export const LAN_FRAME_HEADER_BYTES = 13; // 1 byte msgType + 12 byte AES-GCM IV
export const AES_GCM_TAG_BYTES = 16;

/** Worker-to-worker control frames: a receiver whose disk falls behind pauses the pump. */
export const PIPE_HOLD_ON = '{"type":"pipe-hold","on":true}';
export const PIPE_HOLD_OFF = '{"type":"pipe-hold","on":false}';

/** Worker-to-worker report of bytes received per transport, while both are open. */
export interface PipeDeliveryReport {
  type: 'pipe-delivered';
  webtransport: number;
  websocket: number;
}

export function parsePipeDelivery(json: string): PipeDeliveryReport | null {
  if (!json.startsWith('{"type":"pipe-delivered"')) return null;
  const report = JSON.parse(json) as PipeDeliveryReport;
  return Number.isFinite(report.webtransport) && Number.isFinite(report.websocket) ? report : null;
}

export type LanFrameMsgType =
  | typeof LAN_FRAME_CONTROL
  | typeof LAN_FRAME_CHUNK
  | typeof LAN_FRAME_SLAB
  | typeof LAN_FRAME_SLAB_COMPRESSED;

export function encodeCompressedLanSlabFrame(
  fileIndex: number,
  offsetBytes: number,
  rawLength: number,
  compressedPayload: Uint8Array,
): ArrayBuffer {
  const frame = new ArrayBuffer(LAN_COMPRESSED_SLAB_HEADER_BYTES + compressedPayload.byteLength);
  const view = new DataView(frame);
  const high = Math.floor(offsetBytes / 0x1_0000_0000) >>> 0;
  const low = offsetBytes >>> 0;
  view.setUint32(0, fileIndex >>> 0, false);
  view.setUint32(4, high, false);
  view.setUint32(8, low, false);
  view.setUint32(12, rawLength >>> 0, false);
  view.setUint32(16, compressedPayload.byteLength >>> 0, false);
  new Uint8Array(frame, LAN_COMPRESSED_SLAB_HEADER_BYTES).set(compressedPayload);
  return frame;
}

export interface DecodedCompressedLanSlabFrame {
  fileIndex: number;
  offsetBytes: number;
  rawLength: number;
  compressedLength: number;
  compressedPayload: Uint8Array;
}

export function decodeCompressedLanSlabFrame(frame: ArrayBuffer): DecodedCompressedLanSlabFrame {
  if (frame.byteLength < LAN_COMPRESSED_SLAB_HEADER_BYTES) {
    throw new Error('Compressed LAN slab frame is truncated.');
  }
  const view = new DataView(frame);
  const fileIndex = view.getUint32(0, false);
  const high = view.getUint32(4, false);
  const low = view.getUint32(8, false);
  const rawLength = view.getUint32(12, false);
  const compressedLength = view.getUint32(16, false);
  if (LAN_COMPRESSED_SLAB_HEADER_BYTES + compressedLength !== frame.byteLength) {
    throw new Error('Compressed LAN slab frame payload length mismatch.');
  }
  return {
    fileIndex,
    offsetBytes: high * 0x1_0000_0000 + low,
    rawLength,
    compressedLength,
    compressedPayload: new Uint8Array(frame, LAN_COMPRESSED_SLAB_HEADER_BYTES, compressedLength),
  };
}

/**
 * Encodes a 512 KB high-speed LAN slab with a 16-byte big-endian header
 * supporting multi-terabyte byte offsets without float rounding.
 */
export function encodeLanSlabFrame(
  fileIndex: number,
  offsetBytes: number,
  payload: Uint8Array,
): ArrayBuffer {
  const frame = new ArrayBuffer(LAN_SLAB_HEADER_BYTES + payload.byteLength);
  const view = new DataView(frame);
  const high = Math.floor(offsetBytes / 0x1_0000_0000) >>> 0;
  const low = offsetBytes >>> 0;
  view.setUint32(0, fileIndex >>> 0, false);
  view.setUint32(4, high, false);
  view.setUint32(8, low, false);
  view.setUint32(12, payload.byteLength >>> 0, false);
  new Uint8Array(frame, LAN_SLAB_HEADER_BYTES).set(payload);
  return frame;
}

export interface DecodedLanSlabFrame {
  fileIndex: number;
  offsetBytes: number;
  payloadLength: number;
  payload: Uint8Array;
}

export function decodeLanSlabFrame(frame: ArrayBuffer): DecodedLanSlabFrame {
  if (frame.byteLength < LAN_SLAB_HEADER_BYTES) {
    throw new Error('LAN slab frame is truncated.');
  }
  const view = new DataView(frame);
  const fileIndex = view.getUint32(0, false);
  const high = view.getUint32(4, false);
  const low = view.getUint32(8, false);
  const payloadLength = view.getUint32(12, false);
  if (LAN_SLAB_HEADER_BYTES + payloadLength !== frame.byteLength) {
    throw new Error('LAN slab frame payload length mismatch.');
  }
  return {
    fileIndex,
    offsetBytes: high * 0x1_0000_0000 + low,
    payloadLength,
    payload: new Uint8Array(frame, LAN_SLAB_HEADER_BYTES, payloadLength),
  };
}

const LAN_KEY_DOMAIN = new TextEncoder().encode('fluxdrop-lan-aes-256-gcm-v1');

export function isLocalLanHost(hostname?: string | null): boolean {
  if (!hostname || typeof hostname !== 'string') return false;
  const cleaned = hostname.trim().toLowerCase();
  if (!cleaned) return false;
  if (cleaned === 'localhost' || cleaned === '[::1]') return true;
  return isLocalNetworkIpOrHost(cleaned);
}

/**
 * Strict guard ensuring LAN TCP Turbo never routes Same-Wi-Fi traffic
 * out through a public tunnel (`*.trycloudflare.com`) or remote cloud host.
 */
export function isLocalServerHost(hostname?: string | null): boolean {
  if (!hostname || typeof hostname !== 'string') return false;
  const cleaned = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!cleaned) return false;
  if (cleaned.endsWith('.trycloudflare.com')) return false;
  return isLocalLanHost(cleaned);
}

export function isCloudflareQuickTunnelHost(hostname?: string | null): boolean {
  if (!hostname || typeof hostname !== 'string') return false;
  return hostname.trim().toLowerCase().replace(/\.+$/, '').endsWith('.trycloudflare.com');
}

export function resolveStreamUrl(
  roomId: string,
  laneId: number,
  role: 'sender' | 'receiver',
  token: string,
  streamPath: 'lan-stream' | 'stream' = 'lan-stream',
  locationLike: { protocol: string; host: string } = window.location,
): string {
  const wsProto = locationLike.protocol === 'https:' ? 'wss:' : 'ws:';
  const params = new URLSearchParams({ role, token });
  return `${wsProto}//${locationLike.host}/${streamPath}/${encodeURIComponent(roomId)}/${laneId}?${params.toString()}`;
}

export function resolveLanStreamUrl(
  roomId: string,
  laneId: number,
  role: 'sender' | 'receiver',
  token: string,
  locationLike: { protocol: string; host: string } = window.location,
): string {
  return resolveStreamUrl(roomId, laneId, role, token, 'lan-stream', locationLike);
}

/**
 * Derives an end-to-end 256-bit AES-GCM key exclusively in the browser from the
 * URL-fragment #sessionSecret (never transmitted to the server).
 */
export async function deriveLanAesKey(secretBase64Url: string): Promise<CryptoKey> {
  if (!globalThis.crypto?.subtle) {
    throw new Error('Web Crypto subtle API is required for LAN TCP encryption.');
  }
  const secretBytes = base64UrlToBytes(secretBase64Url);
  if (
    secretBytes.length !== SECRET_BYTE_LENGTH &&
    secretBytes.length !== LEGACY_SECRET_BYTE_LENGTH
  ) {
    throw new Error('Session secret must be 128 or 256 bits.');
  }
  const material = new Uint8Array(secretBytes.byteLength + LAN_KEY_DOMAIN.byteLength);
  material.set(secretBytes, 0);
  material.set(LAN_KEY_DOMAIN, secretBytes.byteLength);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', material);
  return globalThis.crypto.subtle.importKey(
    'raw',
    digest,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function toArrayBuffer(view: Uint8Array | ArrayBuffer): ArrayBuffer {
  if (view instanceof ArrayBuffer) return view;
  if (
    view.buffer instanceof ArrayBuffer &&
    view.byteOffset === 0 &&
    view.byteLength === view.buffer.byteLength
  ) {
    return view.buffer;
  }
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
}

/**
 * Zero-knowledge AES-256-GCM frame cipher for `/lan-stream/:roomId/:laneId`.
 * Frame layout:
 *   Byte  0      : msgType (0x01 control JSON, 0x02 binary chunk)
 *   Bytes 1..12  : 12-byte unique IV (4B random salt + 1B role/type + 1B laneId + 6B counter)
 *   Bytes 13..   : AES-256-GCM ciphertext + 16-byte authentication tag
 * Header bytes 0..12 are bound as AAD so tampering with type or IV fails auth.
 */
export class LanFrameCipher {
  private readonly key: CryptoKey;
  private readonly salt: Uint8Array;
  private readonly roleBit: number;
  private counters = new Map<number, number>();

  constructor(key: CryptoKey, role: 'sender' | 'receiver', salt?: Uint8Array) {
    this.key = key;
    this.roleBit = role === 'sender' ? 0x00 : 0x80;
    if (salt && salt.byteLength === 4) {
      this.salt = salt.slice();
    } else {
      this.salt = new Uint8Array(4);
      globalThis.crypto.getRandomValues(this.salt);
    }
  }

  static async create(
    secretBase64Url: string,
    role: 'sender' | 'receiver',
  ): Promise<LanFrameCipher> {
    const key = await deriveLanAesKey(secretBase64Url);
    return new LanFrameCipher(key, role);
  }

  async encrypt(
    msgType: LanFrameMsgType,
    laneId: number,
    plaintext: ArrayBuffer | Uint8Array,
    batchTag = 0,
  ): Promise<ArrayBuffer> {
    const seq = this.counters.get(laneId) ?? 0;
    this.counters.set(laneId, seq + 1);

    const header = new Uint8Array(LAN_FRAME_HEADER_BYTES);
    header[0] = msgType;
    header.set(this.salt, 1);
    header[5] = this.roleBit | ((batchTag & 0x07) << 4) | (msgType & 0x0f);
    header[6] = laneId & 0xff;
    // Write 48-bit monotonic counter into bytes 7..12 (big-endian)
    const high = Math.floor(seq / 0x1_0000_0000);
    const low = seq >>> 0;
    header[7] = (high >>> 8) & 0xff;
    header[8] = high & 0xff;
    header[9] = (low >>> 24) & 0xff;
    header[10] = (low >>> 16) & 0xff;
    header[11] = (low >>> 8) & 0xff;
    header[12] = low & 0xff;

    const iv = header.subarray(1, 13);
    const ciphertext = await globalThis.crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: header,
        tagLength: 128,
      },
      this.key,
      toArrayBuffer(plaintext),
    );

    const packet = new Uint8Array(LAN_FRAME_HEADER_BYTES + ciphertext.byteLength);
    packet.set(header, 0);
    packet.set(new Uint8Array(ciphertext), LAN_FRAME_HEADER_BYTES);
    return packet.buffer;
  }

  async decrypt(
    packet: ArrayBuffer,
  ): Promise<{ msgType: number; batchTag: number; plaintext: ArrayBuffer }> {
    if (packet.byteLength < LAN_FRAME_HEADER_BYTES + AES_GCM_TAG_BYTES) {
      throw new Error('Encrypted LAN frame is truncated.');
    }
    const header = new Uint8Array(packet, 0, LAN_FRAME_HEADER_BYTES);
    const msgType = header[0];
    const batchTag = (header[5]! >>> 4) & 0x07;
    if (
      msgType !== LAN_FRAME_CONTROL &&
      msgType !== LAN_FRAME_CHUNK &&
      msgType !== LAN_FRAME_SLAB &&
      msgType !== LAN_FRAME_SLAB_COMPRESSED
    ) {
      throw new Error(`Unknown encrypted LAN frame type: ${msgType}.`);
    }
    const iv = new Uint8Array(packet, 1, 12);
    const ciphertext = new Uint8Array(packet, LAN_FRAME_HEADER_BYTES);
    const plaintext = await globalThis.crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: header,
        tagLength: 128,
      },
      this.key,
      ciphertext,
    );
    return { msgType, batchTag, plaintext };
  }
}
