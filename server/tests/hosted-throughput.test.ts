import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import {
  DEFAULT_LAN_STREAM_MAX_PAYLOAD_BYTES,
  LAN_PIPE_HIGH_WATER_BYTES,
  LAN_PIPE_LOW_WATER_BYTES,
  createSignalingServer,
} from '../src/signaling-server.js';
import { MAX_SIGNAL_LANE, parseClientMessage } from '../src/protocol.js';

function connectWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function attachJsonQueue(ws: WebSocket): { next: () => Promise<Record<string, unknown>> } {
  const queue: Array<Record<string, unknown>> = [];
  const waiters: Array<(msg: Record<string, unknown>) => void> = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
    const waiter = waiters.shift();
    if (waiter) waiter(msg);
    else queue.push(msg);
  });
  return {
    next: () => {
      const queued = queue.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

function expectUpgradeRejected(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.on('error', () => {});
    ws.once('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.once('open', () => {
      ws.close();
      reject(new Error(`Expected upgrade rejection for ${url}`));
    });
  });
}

describe('hosted throughput server features', () => {
  it('allows 16 parallel WebRTC signaling lanes (0..15) and rejects lane 16', () => {
    assert.equal(MAX_SIGNAL_LANE, 15);
    const ok15 = parseClientMessage(
      JSON.stringify({
        type: 'signal',
        roomId: 'AB23CD',
        lane: 15,
        signal: { kind: 'sdp', description: { type: 'offer', sdp: 'v=0\r\n' } },
      }),
    );
    assert.equal(ok15.ok, true);

    const bad16 = parseClientMessage(
      JSON.stringify({
        type: 'signal',
        roomId: 'AB23CD',
        lane: 16,
        signal: { kind: 'sdp', description: { type: 'offer', sdp: 'v=0\r\n' } },
      }),
    );
    assert.equal(bad16.ok, false);
  });

  it('serves /api/ice-config with STUN defaults and cached Cloudflare TURN credentials without leaking secrets', async () => {
    let fetchCalls = 0;
    const server = createSignalingServer({
      port: 0,
      host: '127.0.0.1',
      cloudflareTurnKeyId: 'key-123',
      cloudflareTurnApiToken: 'super-secret-api-token',
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({
            iceServers: {
              urls: ['turn:turn.cloudflare.com:3478?transport=udp'],
              username: 'cf-temp-user',
              credential: 'cf-temp-cred',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    const { port } = await server.start();
    try {
      const r1 = await fetch(`http://127.0.0.1:${port}/api/ice-config`);
      assert.equal(r1.status, 200);
      const body1 = await r1.text();
      assert.equal(body1.includes('super-secret-api-token'), false);
      const json1 = JSON.parse(body1) as {
        iceServers: Array<{ urls: string | string[]; username?: string }>;
        turnEnabled: boolean;
        cloudPipeEnabled: boolean;
        maxLanes: number;
      };
      assert.equal(json1.turnEnabled, true);
      assert.equal(json1.cloudPipeEnabled, true);
      assert.equal(json1.maxLanes, 16);
      assert.ok(json1.iceServers.some((s) => JSON.stringify(s.urls).includes('stun.cloudflare.com')));
      assert.ok(json1.iceServers.some((s) => s.username === 'cf-temp-user'));

      // Second request hits 30-min cache.
      const r2 = await fetch(`http://127.0.0.1:${port}/api/ice-config`);
      assert.equal(r2.status, 200);
      assert.equal(fetchCalls, 1);
    } finally {
      await server.close();
    }
  });

  it('relays opaque encrypted binary frames on /stream/:room/:lane and respects enableCloudPipe: false', async () => {
    const enabled = createSignalingServer({ port: 0, host: '127.0.0.1', enableCloudPipe: true });
    const { port: p1 } = await enabled.start();
    try {
      const base = `ws://127.0.0.1:${p1}`;
      const sender = await connectWs(`${base}/ws`);
      const receiver = await connectWs(`${base}/ws`);
      const sxQ = attachJsonQueue(sender);
      const rxQ = attachJsonQueue(receiver);

      sender.send(JSON.stringify({ type: 'create-room' }));
      const created = await sxQ.next();
      const roomId = String(created.roomId);

      receiver.send(JSON.stringify({ type: 'join-room', roomId }));
      await rxQ.next();
      await sxQ.next();

      sender.send(JSON.stringify({ type: 'auth-response', roomId, verified: true }));
      await rxQ.next();
      receiver.send(JSON.stringify({ type: 'auth-response', roomId, verified: true }));
      await sxQ.next();

      const tokMsgA = await sxQ.next();
      const tokMsgB = await rxQ.next();
      const token = String(tokMsgA.token ?? tokMsgB.token);

      const tx = await connectWs(`${base}/stream/${roomId}/7?role=sender&token=${token}`);
      const rx = await connectWs(`${base}/stream/${roomId}/7?role=receiver&token=${token}`);

      const opaque = Buffer.from([0x04, 0xaa, 0xbb, 0xcc, 0xdd]);
      const receivedPromise = new Promise<Buffer>((resolve) => {
        rx.once('message', (data) => resolve(Buffer.from(data as Buffer)));
      });
      tx.send(opaque, { binary: true });
      const got = await receivedPromise;
      assert.deepEqual(got, opaque);

      tx.close();
      rx.close();
      sender.close();
      receiver.close();
    } finally {
      await enabled.close();
    }

    const disabled = createSignalingServer({ port: 0, host: '127.0.0.1', enableCloudPipe: false });
    const { port: p2 } = await disabled.start();
    try {
      const health = (await (await fetch(`http://127.0.0.1:${p2}/health`)).json()) as {
        cloudPipe: boolean;
      };
      assert.equal(health.cloudPipe, false);
      const status = await expectUpgradeRejected(
        `ws://127.0.0.1:${p2}/stream/AB23CD/0?role=sender&token=fake`,
      );
      assert.equal(status, 403);
    } finally {
      await disabled.close();
    }
  });

  it('uses uncapped WAN Cloud Pipe payload and backpressure budgets', () => {
    assert.equal(DEFAULT_LAN_STREAM_MAX_PAYLOAD_BYTES, 4 * 1024 * 1024);
    assert.equal(LAN_PIPE_HIGH_WATER_BYTES, 16 * 1024 * 1024);
    assert.equal(LAN_PIPE_LOW_WATER_BYTES, 4 * 1024 * 1024);
  });

  it('enforces CORS headers, OPTIONS preflight, and STUN URL sanitization on /health and /api/ice-config', async () => {
    const server = createSignalingServer({
      port: 0,
      host: '127.0.0.1',
      allowedOrigins: ['https://app.example'],
      defaultStunUrls: ['stun://stun.cloudflare.com:3478', 'https://invalid.example', 'stun.l.google.com:19302'],
    });
    const { port } = await server.start();
    try {
      const optRes = await fetch(`http://127.0.0.1:${port}/api/ice-config`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://app.example' },
      });
      assert.equal(optRes.status, 204);
      assert.equal(optRes.headers.get('access-control-allow-origin'), 'https://app.example');
      assert.equal(optRes.headers.get('vary'), 'Origin');

      const deniedRes = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Origin: 'https://evil.example' },
      });
      assert.equal(deniedRes.status, 200);
      assert.equal(deniedRes.headers.get('access-control-allow-origin'), null);
      assert.equal(deniedRes.headers.get('vary'), 'Origin');

      const iceRes = await fetch(`http://127.0.0.1:${port}/api/ice-config`, {
        headers: { Origin: 'https://app.example' },
      });
      assert.equal(iceRes.status, 200);
      assert.equal(iceRes.headers.get('access-control-allow-origin'), 'https://app.example');
      const iceJson = (await iceRes.json()) as {
        iceServers: Array<{ urls: string[] }>;
        turnEnabled: boolean;
        ttlSeconds: number;
      };
      assert.equal(iceJson.turnEnabled, false);
      assert.equal(iceJson.ttlSeconds, 0);
      assert.deepEqual(iceJson.iceServers, [
        { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] },
      ]);
    } finally {
      await server.close();
    }
  });
});
