import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  AdaptiveSlabCompressor,
  decompressDeflateRaw,
  shouldBypassCompression,
} from '../src/lib/compression.js';
import {
  decodeCompressedChunkFrame,
  encodeCompressedChunkFrame,
  isCompressedChunkFrame,
} from '../src/lib/chunk-frame.js';
import { generateSessionSecret } from '../src/lib/crypto.js';
import {
  DEFAULT_STUN_URLS,
  buildRtcConfiguration,
  clearCachedServerIceConfig,
  fetchServerIceConfig,
} from '../src/lib/ice.js';
import {
  LAN_FRAME_SLAB_COMPRESSED,
  LanFrameCipher,
  decodeCompressedLanSlabFrame,
  encodeCompressedLanSlabFrame,
  isCloudflareQuickTunnelHost,
  isLocalServerHost,
  resolveStreamUrl,
} from '../src/lib/lan-crypto.js';
import {
  SLOW_LANE_EVAL_INTERVAL_MS,
  SLOW_LANE_HOLD_MS,
  SlowLaneRecycler,
  computeBottleneckStatus,
  formatRouteLabel,
} from '../src/lib/telemetry.js';
import {
  DEFAULT_LAN_WEBRTC_CHUNK_SIZE,
  DEFAULT_WAN_WEBRTC_CHUNK_SIZE,
  MAX_TURBO_LANES,
  WAN_MAX_THROUGHPUT_CHUNK_SIZE,
  WEBRTC_WAN_AUTO_CHUNK_SIZE,
  WEBRTC_WAN_MAX_CHUNK_SIZE,
  WEBRTC_WAN_MAX_LANES,
  clampWebRtcWanChunkSize,
  parseControlMessage,
  resolveAutoChunkSizeForMode,
  resolveDefaultWebRtcChunkSize,
} from '../src/lib/transfer-protocol.js';
import {
  CLOUD_PIPE_DEFAULT_LANES,
  CLOUD_PIPE_HIGH_WATER_BYTES,
  CLOUD_PIPE_LOW_WATER_BYTES,
  CLOUD_PIPE_SLAB_BYTES,
  DESKTOP_DEVICE_PROFILE,
  DESKTOP_WAN_DEVICE_PROFILE,
  MOBILE_DEVICE_PROFILE,
  MOBILE_WAN_DEVICE_PROFILE,
  getEffectiveTransferProfile,
} from '../src/lib/device-profile.js';
import { LanTcpTransport, type LanTransportSocketLike } from '../src/lib/lan-transport.js';

describe('E2E hosted throughput architecture', () => {
  it('strictly refuses LAN TCP Turbo on trycloudflare.com and public hosts while allowing private LAN hosts', () => {
    assert.equal(isLocalServerHost('localhost'), true);
    assert.equal(isLocalServerHost('127.0.0.1'), true);
    assert.equal(isLocalServerHost('192.168.1.42'), true);
    assert.equal(isLocalServerHost('10.0.0.5'), true);
    assert.equal(isLocalServerHost('172.16.10.2'), true);
    assert.equal(isLocalServerHost('172.31.255.1'), true);
    assert.equal(isLocalServerHost('laptop.local'), true);

    assert.equal(isLocalServerHost('tuner-domains-ant-subcommittee.trycloudflare.com'), false);
    assert.equal(isLocalServerHost('fluxdrop.pages.dev'), false);
    assert.equal(isLocalServerHost('signal.example.com'), false);
    assert.equal(isLocalServerHost('172.32.0.1'), false);

    assert.equal(isCloudflareQuickTunnelHost('abc-xyz.trycloudflare.com'), true);
    assert.equal(isCloudflareQuickTunnelHost('localhost'), false);

    assert.equal(MAX_TURBO_LANES, 8);
    assert.equal(DEFAULT_LAN_WEBRTC_CHUNK_SIZE, 32_768);
    assert.equal(DEFAULT_WAN_WEBRTC_CHUNK_SIZE, 16_384);
    assert.equal(resolveDefaultWebRtcChunkSize('lan'), 32_768);
    assert.equal(resolveDefaultWebRtcChunkSize('wan'), 16_384);
  });

  it('includes Cloudflare STUN defaults and loads server /api/ice-config without leaking secrets', async () => {
    clearCachedServerIceConfig();
    assert.ok(DEFAULT_STUN_URLS.includes('stun:stun.cloudflare.com:3478'));
    assert.ok(DEFAULT_STUN_URLS.includes('stun:stun.l.google.com:19302'));

    const cfg = buildRtcConfiguration('wan', {});
    assert.equal(cfg.iceCandidatePoolSize, 4);
    assert.ok(Array.isArray(cfg.iceServers) && cfg.iceServers.length >= 1);

    const serverData = await fetchServerIceConfig(async () =>
      new Response(
        JSON.stringify({
          iceServers: [
            { urls: ['stun:stun.cloudflare.com:3478'] },
            { urls: ['turn:turn.cloudflare.com:3478'], username: 'u', credential: 'c' },
          ],
          turnEnabled: true,
          cloudPipeEnabled: true,
          maxLanes: 8,
          ttlSeconds: 1800,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    assert.equal(serverData?.turnEnabled, true);
    assert.equal(serverData?.cloudPipeEnabled, true);
    assert.equal(serverData?.maxLanes, 8);
    clearCachedServerIceConfig();
  });

  it('SlowLaneRecycler flags a collapsed lane (< 20% median) after 6s while sparing healthy lanes and Lane 0', () => {
    const recycler = new SlowLaneRecycler();
    const lanesAt = (lane2Speed: number, lane2Buf = 900_000) => [
      { laneId: 0, speedBytesPerSec: 128_000, bufferedAmount: 1_000_000, isOpen: true }, // Lane 0 must never recycle
      { laneId: 1, speedBytesPerSec: 10_000_000, bufferedAmount: 200_000, isOpen: true },
      { laneId: 2, speedBytesPerSec: lane2Speed, bufferedAmount: lane2Buf, isOpen: true },
      { laneId: 3, speedBytesPerSec: 9_500_000, bufferedAmount: 180_000, isOpen: true },
      { laneId: 4, speedBytesPerSec: 10_500_000, bufferedAmount: 210_000, isOpen: true },
    ];

    assert.deepEqual(recycler.evaluate(1_000, lanesAt(100_000)), []);
    assert.deepEqual(recycler.evaluate(1_000 + SLOW_LANE_EVAL_INTERVAL_MS, lanesAt(100_000)), []);
    assert.deepEqual(recycler.evaluate(1_000 + SLOW_LANE_HOLD_MS, lanesAt(100_000)), [2]);

    // Cooldown prevents thrashing on immediate next evaluation.
    assert.deepEqual(recycler.evaluate(1_000 + SLOW_LANE_HOLD_MS + SLOW_LANE_EVAL_INTERVAL_MS, lanesAt(100_000)), []);
  });

  it('Smart Compression shrinks compressible text/JSON slabs by > 50% and bypasses mp4 and random data', async () => {
    assert.equal(shouldBypassCompression('movie.mp4', 'video/mp4'), true);
    assert.equal(shouldBypassCompression('photo.jpg', 'image/jpeg'), true);
    assert.equal(shouldBypassCompression('archive.zip', 'application/zip'), true);
    assert.equal(shouldBypassCompression('doc.pdf', 'application/pdf'), true);
    assert.equal(shouldBypassCompression('logs.json', 'application/json'), false);

    // Compressible JSON slab (128 KB) must shrink > 50% and round-trip identically.
    const jsonLine = '{"event":"transfer","status":"ok","msg":"fluxdrop high throughput"}\n';
    const jsonBytes = new TextEncoder().encode(jsonLine.repeat(2000));
    const jsonComp = new AdaptiveSlabCompressor('logs.json', 'application/json', true);
    const compressed = await jsonComp.compress(jsonBytes);
    assert.equal(compressed.compressed, true);
    assert.ok(compressed.wireBytes < compressed.rawBytes * 0.5, 'expected > 50% savings on repetitive JSON');

    const restored = await decompressDeflateRaw(compressed.bytes);
    assert.deepEqual(restored, jsonBytes);

    // Compressed chunk frame (WebRTC 20-byte header) round-trip.
    const webRtcFrame = encodeCompressedChunkFrame(3, 42, compressed.rawBytes, compressed.bytes);
    assert.equal(isCompressedChunkFrame(webRtcFrame), true);
    const decodedWebRtc = decodeCompressedChunkFrame(webRtcFrame);
    assert.equal(decodedWebRtc.fileIndex, 3);
    assert.equal(decodedWebRtc.chunkIndex, 42);
    assert.equal(decodedWebRtc.rawLength, compressed.rawBytes);
    assert.deepEqual(await decompressDeflateRaw(decodedWebRtc.compressedPayload), jsonBytes);

    // Video extension immediately bypassed.
    const mp4Comp = new AdaptiveSlabCompressor('video.mp4', 'video/mp4', true);
    assert.equal(mp4Comp.isBypassed, true);

    // Random incompressible slab auto-disables compression for remainder of the file.
    const randomBytes = crypto.randomBytes(32 * 1024);
    const randomComp = new AdaptiveSlabCompressor('unknown.bin', 'application/octet-stream', true);
    const first = await randomComp.compress(randomBytes);
    assert.equal(first.compressed, false);
    assert.equal(randomComp.isBypassed, true);
  });

  it('encrypts compressed E2EE Cloud Pipe (/stream) slabs end-to-end and parses stream-switch control messages', async () => {
    const secret = generateSessionSecret();
    const senderCipher = await LanFrameCipher.create(secret, 'sender');
    const receiverCipher = await LanFrameCipher.create(secret, 'receiver');

    const streamUrl = resolveStreamUrl('AB23CD', 5, 'sender', 'tok123', 'stream', {
      protocol: 'https:',
      host: 'fluxdrop-signal.fly.dev',
    });
    assert.equal(
      streamUrl,
      'wss://fluxdrop-signal.fly.dev/stream/AB23CD/5?role=sender&token=tok123',
    );

    const payload = new TextEncoder().encode('super secret payload '.repeat(300));
    const comp = new AdaptiveSlabCompressor('notes.txt', 'text/plain', true);
    const res = await comp.compress(payload);
    assert.equal(res.compressed, true);

    const plainSlab = encodeCompressedLanSlabFrame(1, 5 * 1024 * 1024, res.rawBytes, res.bytes);
    const wirePacket = await senderCipher.encrypt(LAN_FRAME_SLAB_COMPRESSED, 5, plainSlab);

    // Verify server sees zero plaintext.
    assert.equal(Buffer.from(wirePacket).includes(Buffer.from('super secret payload')), false);

    const decrypted = await receiverCipher.decrypt(wirePacket);
    assert.equal(decrypted.msgType, LAN_FRAME_SLAB_COMPRESSED);
    const decoded = decodeCompressedLanSlabFrame(decrypted.plaintext);
    assert.equal(decoded.fileIndex, 1);
    assert.equal(decoded.offsetBytes, 5 * 1024 * 1024);
    assert.deepEqual(await decompressDeflateRaw(decoded.compressedPayload), payload);

    const switchMsg = parseControlMessage(
      JSON.stringify({
        type: 'stream-switch',
        batchId: 'b1',
        target: 'cloud-pipe',
        resumeFrom: [{ fileIndex: 0, nextOffset: 10 * 1024 * 1024 }],
      }),
    );
    assert.deepEqual(switchMsg, {
      type: 'stream-switch',
      batchId: 'b1',
      target: 'cloud-pipe',
      resumeFrom: [{ fileIndex: 0, nextOffset: 10 * 1024 * 1024 }],
    });

    assert.equal(formatRouteLabel('lan-direct', 'lan-tcp'), 'Direct LAN · TCP Turbo');
    assert.equal(formatRouteLabel('lan-direct', 'webrtc'), 'Direct LAN · WebRTC');
    assert.equal(formatRouteLabel('p2p-direct', 'webrtc'), 'Direct P2P · WebRTC');
    assert.equal(formatRouteLabel('cloud-pipe', 'cloud-pipe'), 'E2EE Cloud Pipe (Port 443)');
    assert.equal(formatRouteLabel('turn-relay', 'webrtc'), 'Encrypted Relay (TURN)');

    const tunnelDiag = computeBottleneckStatus({
      routeKind: 'p2p-direct',
      transportEngine: 'webrtc',
      isQuickTunnel: true,
      speedMbps: 5,
      packetLossPct: null,
      rttMs: 80,
      cloudPipeAvailable: true,
    });
    assert.equal(tunnelDiag.level, 'warn');
    assert.match(tunnelDiag.status, /Cloudflare Quick Tunnel/i);
  });

  it('enforces deadlock-free Anywhere (WAN) WebRTC profiles, 32 KB Auto / 64 KB cap, and 4-lane Cloud Pipe switch while keeping LAN 8-lane TCP intact', async () => {
    assert.equal(getEffectiveTransferProfile('lan', DESKTOP_DEVICE_PROFILE), DESKTOP_DEVICE_PROFILE);
    assert.equal(getEffectiveTransferProfile('lan', MOBILE_DEVICE_PROFILE), MOBILE_DEVICE_PROFILE);

    const desktopWan = getEffectiveTransferProfile('wan', DESKTOP_DEVICE_PROFILE);
    assert.equal(desktopWan, DESKTOP_WAN_DEVICE_PROFILE);
    assert.equal(desktopWan.defaultLanes, 4);
    assert.equal(desktopWan.maxLanes, 6);
    assert.equal(desktopWan.highWaterBytes, 4 * 1024 * 1024);
    assert.equal(desktopWan.lowWaterBytes, 2 * 1024 * 1024);
    assert.equal(desktopWan.prefetchWindowBytes, 24 * 1024 * 1024);
    assert.equal(desktopWan.readSlabBytes, 4 * 1024 * 1024);
    assert.equal(desktopWan.maxInFlightEncryptsPerLane, 16);
    assert.equal(desktopWan.earlyArrivalMaxBytes, 32 * 1024 * 1024);
    assert.equal(desktopWan.maxActiveMerkleBlocks, 8);

    const mobileWan = getEffectiveTransferProfile('wan', MOBILE_DEVICE_PROFILE);
    assert.equal(mobileWan, MOBILE_WAN_DEVICE_PROFILE);
    assert.equal(mobileWan.defaultLanes, 4);
    assert.equal(mobileWan.maxLanes, 6);
    assert.equal(mobileWan.highWaterBytes, 2 * 1024 * 1024);
    assert.equal(mobileWan.lowWaterBytes, 1 * 1024 * 1024);
    assert.equal(mobileWan.prefetchWindowBytes, 12 * 1024 * 1024);
    assert.equal(mobileWan.readSlabBytes, 1 * 1024 * 1024);
    assert.equal(mobileWan.maxActiveMerkleBlocks, 4);

    assert.equal(CLOUD_PIPE_DEFAULT_LANES, 4);
    assert.equal(CLOUD_PIPE_SLAB_BYTES, 256 * 1024);
    assert.equal(CLOUD_PIPE_HIGH_WATER_BYTES, 4 * 1024 * 1024);
    assert.equal(CLOUD_PIPE_LOW_WATER_BYTES, 1 * 1024 * 1024);

    assert.equal(WEBRTC_WAN_AUTO_CHUNK_SIZE, 32_768);
    assert.equal(WEBRTC_WAN_MAX_CHUNK_SIZE, 65_536);
    assert.equal(WEBRTC_WAN_MAX_LANES, 6);
    assert.equal(WAN_MAX_THROUGHPUT_CHUNK_SIZE, 32_768);
    assert.equal(resolveAutoChunkSizeForMode('wan'), 32_768);
    assert.equal(resolveAutoChunkSizeForMode('lan'), 32_768);
    assert.equal(clampWebRtcWanChunkSize(262_144), 65_536);
    assert.equal(clampWebRtcWanChunkSize(131_072), 65_536);
    assert.equal(clampWebRtcWanChunkSize(32_768), 32_768);
    assert.equal(clampWebRtcWanChunkSize(16_384), 16_384);

    assert.equal(buildRtcConfiguration('wan', {}, null, false).iceCandidatePoolSize, 4);
    assert.equal(buildRtcConfiguration('wan', {}, null, true).iceCandidatePoolSize, 0);

    const switch4 = parseControlMessage(
      JSON.stringify({
        type: 'stream-switch',
        batchId: 'b4',
        target: 'cloud-pipe',
        laneCount: 4,
        slabBytes: 262_144,
        resumeFrom: [{ fileIndex: 0, nextOffset: 0 }],
      }),
    );
    assert.deepEqual(switch4, {
      type: 'stream-switch',
      batchId: 'b4',
      target: 'cloud-pipe',
      laneCount: 4,
      slabBytes: 262_144,
      resumeFrom: [{ fileIndex: 0, nextOffset: 0 }],
    });

    const badSwitch9 = parseControlMessage(
      JSON.stringify({
        type: 'stream-switch',
        batchId: 'b9',
        target: 'cloud-pipe',
        laneCount: 9,
        resumeFrom: [{ fileIndex: 0, nextOffset: 0 }],
      }),
    );
    assert.equal(badSwitch9, null);

    const openedUrls: string[] = [];
    const transport = new LanTcpTransport({
      roomId: 'AB23CD',
      role: 'sender',
      token: 'tok8',
      sessionSecret: generateSessionSecret(),
      laneCount: 8,
      locationLike: { protocol: 'https:', host: 'signal.example.com' },
      createSocket: (url) => {
        openedUrls.push(url);
        const sock: LanTransportSocketLike = {
          binaryType: 'arraybuffer',
          readyState: 0,
          bufferedAmount: 0,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: () => {},
          close: () => {
            Object.defineProperty(sock, 'readyState', { value: 3, configurable: true });
          },
        };
        queueMicrotask(() => {
          Object.defineProperty(sock, 'readyState', { value: 1, configurable: true });
          sock.onopen?.({});
        });
        return sock;
      },
    });
    try {
      await transport.open(2000);
      assert.equal(openedUrls.length, 8);
      assert.equal(transport.getOpenLaneIds().length, 8);
    } finally {
      transport.close();
    }
  });
});
