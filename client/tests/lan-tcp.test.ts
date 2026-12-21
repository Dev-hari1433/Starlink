import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  LAN_FRAME_CHUNK,
  LAN_FRAME_CONTROL,
  LanFrameCipher,
  isLocalLanHost,
  resolveLanStreamUrl,
} from '../src/lib/lan-crypto.js';
import { LanTcpTransport, type LanTransportSocketLike } from '../src/lib/lan-transport.js';
import { bytesToBase64Url } from '../src/lib/crypto.js';

class MockLanSocket implements LanTransportSocketLike {
  binaryType: BinaryType | string = 'arraybuffer';
  readyState = 0; // CONNECTING
  bufferedAmount = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  peer: MockLanSocket | null = null;
  wirePackets: ArrayBuffer[] = [];
  url: string;
  closed = false;

  constructor(url: string) {
    this.url = url;
    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = 1; // OPEN
      this.onopen?.({});
    });
  }

  send(data: ArrayBuffer | Uint8Array): void {
    const buf =
      data instanceof ArrayBuffer
        ? data.slice(0)
        : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    this.wirePackets.push(buf as ArrayBuffer);
    if (this.peer && this.peer.readyState === 1) {
      const delivered = buf as ArrayBuffer;
      queueMicrotask(() => {
        this.peer?.onmessage?.({ data: delivered });
      });
    }
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3; // CLOSED
    this.onclose?.({ code, reason });
  }
}

function makeSecret(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

describe('lan-crypto & lan-transport', () => {
  it('identifies local LAN hosts and builds ws/wss /lan-stream URLs without fragment secrets', () => {
    assert.equal(isLocalLanHost('localhost'), true);
    assert.equal(isLocalLanHost('127.0.0.1'), true);
    assert.equal(isLocalLanHost('192.168.1.44'), true);
    assert.equal(isLocalLanHost('10.0.0.5'), true);
    assert.equal(isLocalLanHost('172.20.10.2'), true);
    assert.equal(isLocalLanHost('fluxdrop.example.com'), false);
    assert.equal(isLocalLanHost('203.0.113.9'), false);

    const wsUrl = resolveLanStreamUrl('ABC234', 2, 'sender', 'tok123', {
      protocol: 'http:',
      host: '192.168.1.10:5173',
    });
    assert.equal(wsUrl, 'ws://192.168.1.10:5173/lan-stream/ABC234/2?role=sender&token=tok123');

    const wssUrl = resolveLanStreamUrl('ABC234', 0, 'receiver', 'tok123', {
      protocol: 'https:',
      host: '192.168.1.10:5173',
    });
    assert.equal(wssUrl, 'wss://192.168.1.10:5173/lan-stream/ABC234/0?role=receiver&token=tok123');
  });

  it('encrypts and decrypts frames end-to-end with AES-256-GCM, unique IVs, and AAD tamper rejection', async () => {
    const secret = makeSecret();
    const senderCipher = await LanFrameCipher.create(secret, 'sender');
    const receiverCipher = await LanFrameCipher.create(secret, 'receiver');
    const wrongCipher = await LanFrameCipher.create(makeSecret(), 'receiver');

    const plaintext = new TextEncoder().encode('SECRET-LAN-PAYLOAD-DATA');
    const packet1 = await senderCipher.encrypt(LAN_FRAME_CHUNK, 0, plaintext);
    const packet2 = await senderCipher.encrypt(LAN_FRAME_CHUNK, 0, plaintext);

    // Ciphertext must not contain plaintext and must use unique IVs per frame
    assert.equal(Buffer.from(packet1).includes(Buffer.from(plaintext)), false);
    assert.notDeepEqual(new Uint8Array(packet1, 1, 12), new Uint8Array(packet2, 1, 12));

    // Decrypt succeeds on matching session secret
    const decrypted = await receiverCipher.decrypt(packet1);
    assert.equal(decrypted.msgType, LAN_FRAME_CHUNK);
    assert.deepEqual(new Uint8Array(decrypted.plaintext), plaintext);

    // Wrong key rejects
    await assert.rejects(() => wrongCipher.decrypt(packet1));

    // Tampering with AAD msgType byte rejects
    const tamperedHeader = new Uint8Array(packet1.slice(0));
    tamperedHeader[0] = LAN_FRAME_CONTROL;
    await assert.rejects(() => receiverCipher.decrypt(tamperedHeader.buffer));

    // Tampering with ciphertext byte rejects
    const tamperedBody = new Uint8Array(packet1.slice(0));
    tamperedBody[tamperedBody.length - 1] ^= 0x01;
    await assert.rejects(() => receiverCipher.decrypt(tamperedBody.buffer));
  });

  it('opens 4 parallel encrypted lanes and relays control JSON + binary chunks with backpressure', async () => {
    const secret = makeSecret();
    const senderSockets = new Map<number, MockLanSocket>();
    const receiverSockets = new Map<number, MockLanSocket>();

    const pairIfReady = (laneId: number) => {
      const sx = senderSockets.get(laneId);
      const rx = receiverSockets.get(laneId);
      if (sx && rx) {
        sx.peer = rx;
        rx.peer = sx;
      }
    };

    const parseLaneId = (url: string): number => {
      const match = /\/lan-stream\/[^/]+\/(\d+)/.exec(url);
      return Number(match?.[1] ?? 0);
    };

    const receivedControls: string[] = [];
    const receivedChunks: Array<{ laneId: number; bytes: Uint8Array }> = [];
    const drainedLanes: number[] = [];

    const sender = new LanTcpTransport({
      roomId: 'ABC234',
      role: 'sender',
      token: 'tok-abc',
      sessionSecret: secret,
      laneCount: 4,
      locationLike: { protocol: 'http:', host: '192.168.1.10:5173' },
      createSocket: (url) => {
        const laneId = parseLaneId(url);
        const sock = new MockLanSocket(url);
        senderSockets.set(laneId, sock);
        pairIfReady(laneId);
        return sock;
      },
      onDrain: (laneId) => drainedLanes.push(laneId),
    });

    const receiver = new LanTcpTransport({
      roomId: 'ABC234',
      role: 'receiver',
      token: 'tok-abc',
      sessionSecret: secret,
      laneCount: 4,
      locationLike: { protocol: 'http:', host: '192.168.1.10:5173' },
      createSocket: (url) => {
        const laneId = parseLaneId(url);
        const sock = new MockLanSocket(url);
        receiverSockets.set(laneId, sock);
        pairIfReady(laneId);
        return sock;
      },
      onControlMessage: (json) => receivedControls.push(json),
      onChunkFrame: (laneId, plaintext) => {
        receivedChunks.push({ laneId, bytes: new Uint8Array(plaintext) });
      },
    });

    try {
      await Promise.all([sender.open(), receiver.open()]);
      assert.deepEqual(sender.getOpenLaneIds(), [0, 1, 2, 3]);
      assert.deepEqual(receiver.getOpenLaneIds(), [0, 1, 2, 3]);

      // Send control JSON and verify ciphertext opacity on wire
      const controlPayload = JSON.stringify({ type: 'manifest', secretName: 'private-doc.pdf' });
      sender.sendControl(controlPayload);

      // Send encrypted chunks on all 4 lanes
      for (let laneId = 0; laneId < 4; laneId++) {
        const frame = new Uint8Array(12 + 1024);
        frame[3] = laneId;
        frame.fill(0x41 + laneId, 12);
        assert.equal(sender.enqueueChunk(laneId, frame.buffer, 1024), true);
      }

      // Exercise TCP backpressure gating at highWater (2 MB) and wake-up on drain (<= 512 KB)
      const lane1Sock = senderSockets.get(1)!;
      lane1Sock.bufferedAmount = sender.highWaterBytes;
      assert.equal(sender.canSendChunk(1), false);
      lane1Sock.bufferedAmount = sender.lowWaterBytes - 1024;

      await new Promise((r) => setTimeout(r, 80));

      assert.deepEqual(receivedControls, [controlPayload]);
      assert.equal(receivedChunks.length, 4);
      assert.ok(drainedLanes.includes(1));

      // Verify wire packets on lane 0 never expose plaintext file names or chunk marker bytes
      const lane0Wire = senderSockets.get(0)!.wirePackets;
      assert.ok(lane0Wire.length >= 2);
      for (const pkt of lane0Wire) {
        assert.equal(Buffer.from(pkt).includes(Buffer.from('private-doc.pdf')), false);
        assert.equal(Buffer.from(pkt).includes(Buffer.alloc(512, 0x41)), false);
      }
    } finally {
      sender.close();
      receiver.close();
    }
  });
});
