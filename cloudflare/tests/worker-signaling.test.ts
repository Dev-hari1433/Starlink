import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_STUN_URLS,
  MAX_SIGNAL_LANE,
  buildCorsHeaders,
  generateRoomId,
  isValidRoomId,
  normalizeRoomId,
  parseClientMessage,
  parseStunUrls,
} from '../src/protocol.js';
import {
  DEFAULT_ROOM_TTL_MS,
  DEFAULT_SENDER_GRACE_MS,
  DurableRoomStore,
  MAX_FAILED_JOINS_PER_MIN,
} from '../src/room-store.js';
import { resolveSignalingHttpBase } from '../../client/src/lib/signaling-client.js';
import { SignalHub } from '../src/index.js';

interface FakeSocket {
  sent: string[];
  closedWith: { code: number; reason: string } | null;
  readyState: number;
  attachment: unknown;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

function createFakeSocket(): FakeSocket {
  const sock: FakeSocket = {
    sent: [],
    closedWith: null,
    readyState: 1,
    attachment: null,
    send(data: string) {
      sock.sent.push(data);
    },
    close(code = 1000, reason = '') {
      sock.closedWith = { code, reason };
      sock.readyState = 3;
    },
    serializeAttachment(value: unknown) {
      sock.attachment = value;
    },
    deserializeAttachment() {
      return sock.attachment;
    },
  };
  return sock;
}

function createFakeDurableObjectState() {
  let snapshot = '';
  let scheduledAlarm: number | null = null;
  let alarmDeleted = false;
  let autoResponsePair: unknown = null;
  const sockets: FakeSocket[] = [];
  const state = {
    storage: {
      sql: {
        exec(query: string, ...bindings: unknown[]) {
          if (query.startsWith('SELECT snapshot FROM rooms')) {
            return { toArray: () => (snapshot ? [{ snapshot }] : []) };
          }
          if (query.startsWith('INSERT INTO rooms')) {
            snapshot = String(bindings[0] ?? '');
          }
          return { toArray: () => [] };
        },
      },
      async setAlarm(scheduledTime: number) {
        scheduledAlarm = scheduledTime;
        alarmDeleted = false;
      },
      async deleteAlarm() {
        scheduledAlarm = null;
        alarmDeleted = true;
      },
    },
    acceptWebSocket(ws: WebSocket) {
      sockets.push(ws as unknown as FakeSocket);
    },
    getWebSockets() {
      return sockets as unknown as [];
    },
    setWebSocketAutoResponse(pair: unknown) {
      autoResponsePair = pair;
    },
    async blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T> {
      return cb();
    },
  };
  return {
    state,
    sockets,
    getSnapshot: () => snapshot,
    setSnapshot: (value: string) => {
      snapshot = value;
    },
    getScheduledAlarm: () => scheduledAlarm,
    wasAlarmDeleted: () => alarmDeleted,
    getAutoResponsePair: () => autoResponsePair,
  };
}

function parseSent(sock: FakeSocket): Array<Record<string, unknown>> {
  return sock.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
}

function createJoinedHub(env: Record<string, string | undefined> = {}) {
  const fake = createFakeDurableObjectState();
  const hub = new SignalHub(fake.state as never, {
    SIGNAL_HUB: {} as never,
    ...env,
  });
  const sender = createFakeSocket();
  const receiver = createFakeSocket();
  sender.serializeAttachment({ roomId: null, role: null, clientIp: '198.51.100.1' });
  receiver.serializeAttachment({ roomId: null, role: null, clientIp: '198.51.100.2' });
  fake.sockets.push(sender, receiver);
  return { hub, fake, sender, receiver };
}

describe('Cloudflare Worker signaling port', () => {
  it('generates valid 6-char room IDs and strictly enforces zero-knowledge message parsing', () => {
    const id = generateRoomId();
    assert.equal(id.length, 6);
    assert.equal(isValidRoomId(id), true);
    assert.equal(normalizeRoomId(' ab2-3cd '), 'AB23CD');
    assert.equal(MAX_SIGNAL_LANE, 15);

    const okLane15 = parseClientMessage(
      JSON.stringify({
        type: 'signal',
        roomId: 'AB23CD',
        lane: 15,
        signal: { kind: 'sdp', description: { type: 'offer', sdp: 'v=0\r\n' } },
      }),
    );
    assert.equal(okLane15.ok, true);

    const badLane16 = parseClientMessage(
      JSON.stringify({
        type: 'signal',
        roomId: 'AB23CD',
        lane: 16,
        signal: { kind: 'sdp', description: { type: 'offer', sdp: 'v=0\r\n' } },
      }),
    );
    assert.equal(badLane16.ok, false);

    // Rejects unexpected metadata (e.g., filenames/keys) inside signaling messages.
    const leaked = parseClientMessage(
      JSON.stringify({ type: 'create-room', fileName: 'secret.pdf' }),
    );
    assert.equal(leaked.ok, false);
  });

  it('persists snapshots across hibernation, supports 60s sender resume, ECDH SAS, and 5/min rate limiting', () => {
    let now = 1_000_000;
    const store = new DurableRoomStore({ now: () => now });
    const created = store.create();
    assert.equal(created.expiresAt, now + DEFAULT_ROOM_TTL_MS);

    // Simulate Durable Object hibernation snapshot round-trip.
    const rehydrated = new DurableRoomStore({ now: () => now });
    rehydrated.loadSnapshot(store.dumpSnapshot());
    assert.equal(rehydrated.size(), 1);

    const joined = rehydrated.join(created.roomId, 'ecdh');
    assert.equal(joined.ok, true);
    assert.equal(rehydrated.join(created.roomId, 'ecdh').ok, false); // Max 2 peers

    // Sender disconnects -> kept alive for 60s grace window.
    const disconnected = rehydrated.markSenderDisconnected(created.roomId);
    assert.equal(disconnected?.senderGraceUntil, now + DEFAULT_SENDER_GRACE_MS);

    now += 30_000;
    assert.equal(rehydrated.resumeSender(created.roomId, 'wrong-token').ok, false);
    assert.equal(rehydrated.resumeSender(created.roomId, created.reconnectToken).ok, true);

    // Requires mutual verification + sender SAS approval before signals relay.
    assert.equal(rehydrated.isFullyVerified(created.roomId), false);
    rehydrated.markVerified(created.roomId, 'sender');
    rehydrated.markVerified(created.roomId, 'receiver');
    assert.equal(rehydrated.isFullyVerified(created.roomId), false);
    rehydrated.markSasApproved(created.roomId);
    assert.equal(rehydrated.isFullyVerified(created.roomId), true);

    // Rate-limit failed joins to 5 per IP per minute.
    for (let i = 0; i < MAX_FAILED_JOINS_PER_MIN; i++) {
      assert.equal(rehydrated.isJoinRateLimited('203.0.113.10', now), false);
      rehydrated.recordFailedJoin('203.0.113.10', now);
    }
    assert.equal(rehydrated.isJoinRateLimited('203.0.113.10', now), true);

    // Window clears after 60 seconds.
    assert.equal(rehydrated.isJoinRateLimited('203.0.113.10', now + 61_000), false);
  });

  it('derives HTTP origin from VITE_SIGNALING_URL for split Pages + Workers deployments', () => {
    assert.equal(
      resolveSignalingHttpBase('wss://fluxdrop-signal.example.workers.dev/ws'),
      'https://fluxdrop-signal.example.workers.dev',
    );
    assert.equal(resolveSignalingHttpBase('ws://127.0.0.1:8787/ws'), 'http://127.0.0.1:8787');
    assert.equal(resolveSignalingHttpBase(''), '');
    assert.equal(resolveSignalingHttpBase(undefined), '');
  });

  it('relays ECDH, SAS, auth-challenge, auth-response, and ordered offer/answer/ice across lanes 0..15', async () => {
    const { hub, sender, receiver } = createJoinedHub();

    await hub.webSocketMessage(sender as never, JSON.stringify({ type: 'create-room' }));
    const created = parseSent(sender).at(-1)!;
    assert.equal(created.type, 'create-room');
    const roomId = String(created.roomId);

    await hub.webSocketMessage(
      receiver as never,
      JSON.stringify({ type: 'join-room', roomId, authMode: 'ecdh' }),
    );
    assert.equal(parseSent(receiver).at(-1)?.authMode, 'ecdh');
    assert.equal(parseSent(sender).at(-1)?.peerJoined, true);

    const pubA = 'A'.repeat(87);
    const pubB = 'B'.repeat(87);
    await hub.webSocketMessage(sender as never, JSON.stringify({ type: 'ecdh-public-key', roomId, publicKey: pubA }));
    await hub.webSocketMessage(receiver as never, JSON.stringify({ type: 'ecdh-public-key', roomId, publicKey: pubB }));
    assert.equal(parseSent(receiver).at(-1)?.publicKey, pubA);
    assert.equal(parseSent(sender).at(-1)?.publicKey, pubB);

    await hub.webSocketMessage(sender as never, JSON.stringify({ type: 'auth-challenge', roomId, nonce: 'sender-nonce-123' }));
    await hub.webSocketMessage(receiver as never, JSON.stringify({ type: 'auth-challenge', roomId, nonce: 'recv-nonce-456' }));
    assert.equal(parseSent(receiver).at(-1)?.nonce, 'sender-nonce-123');
    assert.equal(parseSent(sender).at(-1)?.nonce, 'recv-nonce-456');

    await hub.webSocketMessage(sender as never, JSON.stringify({ type: 'auth-response', roomId, mac: 'mac-s' }));
    await hub.webSocketMessage(receiver as never, JSON.stringify({ type: 'auth-response', roomId, mac: 'mac-r' }));
    assert.equal(parseSent(receiver).at(-1)?.mac, 'mac-s');
    assert.equal(parseSent(sender).at(-1)?.mac, 'mac-r');

    await hub.webSocketMessage(sender as never, JSON.stringify({ type: 'auth-response', roomId, verified: true }));
    await hub.webSocketMessage(receiver as never, JSON.stringify({ type: 'auth-response', roomId, verified: true }));
    assert.equal(parseSent(receiver).at(-1)?.verified, true);
    assert.equal(parseSent(sender).at(-1)?.verified, true);

    // Signals remain blocked until sender sends sas-approve in ecdh mode.
    await hub.webSocketMessage(
      sender as never,
      JSON.stringify({
        type: 'signal',
        roomId,
        lane: 0,
        signal: { kind: 'sdp', description: { type: 'offer', sdp: 'v=0\r\n' } },
      }),
    );
    assert.equal(parseSent(sender).at(-1)?.code, 'UNAUTHORIZED');

    // Non-sender cannot approve SAS.
    await hub.webSocketMessage(receiver as never, JSON.stringify({ type: 'sas-approve', roomId }));
    assert.equal(parseSent(receiver).at(-1)?.code, 'UNAUTHORIZED');

    await hub.webSocketMessage(sender as never, JSON.stringify({ type: 'sas-approve', roomId }));
    assert.equal(parseSent(receiver).at(-1)?.type, 'sas-approve');

    const rxStart = receiver.sent.length;
    const sxStart = sender.sent.length;
    const expectedRx: Array<{ lane: number; kind: string; payload: string }> = [];
    const expectedSx: Array<{ lane: number; kind: string; payload: string }> = [];

    for (let lane = 0; lane <= MAX_SIGNAL_LANE; lane++) {
      const offerSdp = `v=0\r\no=- ${lane} 1 IN IP4 127.0.0.1\r\na=lane:${lane}\r\n`;
      const answerSdp = `v=0\r\no=- ${lane} 2 IN IP4 127.0.0.1\r\na=lane:${lane}\r\n`;
      const iceCand = `candidate:${lane} 1 UDP 2122260223 192.0.2.${lane + 1} ${50000 + lane} typ host`;
      await hub.webSocketMessage(
        sender as never,
        JSON.stringify({
          type: 'signal',
          roomId,
          lane,
          signal: { kind: 'sdp', description: { type: 'offer', sdp: offerSdp } },
        }),
      );
      expectedRx.push({ lane, kind: 'sdp', payload: offerSdp });

      await hub.webSocketMessage(
        receiver as never,
        JSON.stringify({
          type: 'signal',
          roomId,
          lane,
          signal: { kind: 'sdp', description: { type: 'answer', sdp: answerSdp } },
        }),
      );
      expectedSx.push({ lane, kind: 'sdp', payload: answerSdp });

      await hub.webSocketMessage(
        sender as never,
        JSON.stringify({
          type: 'signal',
          roomId,
          lane,
          signal: {
            kind: 'ice',
            candidate: {
              candidate: iceCand,
              sdpMid: '0',
              sdpMLineIndex: 0,
              usernameFragment: `ufrag-${lane}`,
            },
          },
        }),
      );
      expectedRx.push({ lane, kind: 'ice', payload: iceCand });

      // Empty end-of-candidates ICE frame must also relay intact.
      await hub.webSocketMessage(
        receiver as never,
        JSON.stringify({
          type: 'signal',
          roomId,
          lane,
          signal: {
            kind: 'ice',
            candidate: { candidate: '', sdpMid: null, sdpMLineIndex: null, usernameFragment: null },
          },
        }),
      );
      expectedSx.push({ lane, kind: 'ice', payload: '' });
    }

    const gotRx = parseSent(receiver).slice(rxStart);
    const gotSx = parseSent(sender).slice(sxStart);
    assert.equal(gotRx.length, expectedRx.length);
    assert.equal(gotSx.length, expectedSx.length);

    for (let i = 0; i < expectedRx.length; i++) {
      const msg = gotRx[i]!;
      const exp = expectedRx[i]!;
      assert.equal(msg.type, 'signal');
      assert.equal(msg.from, 'sender');
      assert.equal(msg.lane, exp.lane);
      const sig = msg.signal as { kind: string; description?: { sdp: string }; candidate?: { candidate: string } };
      assert.equal(sig.kind, exp.kind);
      assert.equal(sig.kind === 'sdp' ? sig.description?.sdp : sig.candidate?.candidate, exp.payload);
    }
    for (let i = 0; i < expectedSx.length; i++) {
      const msg = gotSx[i]!;
      const exp = expectedSx[i]!;
      assert.equal(msg.type, 'signal');
      assert.equal(msg.from, 'receiver');
      assert.equal(msg.lane, exp.lane);
      const sig = msg.signal as { kind: string; description?: { sdp: string }; candidate?: { candidate: string } };
      assert.equal(sig.kind, exp.kind);
      assert.equal(sig.kind === 'sdp' ? sig.description?.sdp : sig.candidate?.candidate, exp.payload);
    }
  });

  it('handles sender disconnect grace, sender-disconnected on receiver signal, hibernation resume-room, AUTH_FAILED eviction, and peer-left', async () => {
    const { hub, fake, sender, receiver } = createJoinedHub();

    await hub.webSocketMessage(sender as never, JSON.stringify({ type: 'create-room' }));
    const created = parseSent(sender).at(-1)!;
    const roomId = String(created.roomId);
    const reconnectToken = String(created.reconnectToken);

    await hub.webSocketMessage(receiver as never, JSON.stringify({ type: 'join-room', roomId }));

    // Unexpected close places sender into grace window and reciprocates close frame.
    await hub.webSocketClose(sender as never, 1006, '');
    assert.deepEqual(sender.closedWith, { code: 1000, reason: '' });
    assert.equal(parseSent(receiver).at(-1)?.type, 'sender-disconnected');

    // Receiver signaling during sender grace window gets sender-disconnected (not fatal PEER_NOT_CONNECTED).
    await hub.webSocketMessage(
      receiver as never,
      JSON.stringify({ type: 'auth-challenge', roomId, nonce: 'wait-nonce-1234' }),
    );
    assert.equal(parseSent(receiver).at(-1)?.type, 'sender-disconnected');

    // Simulate DO hibernation wakeup with a brand-new SignalHub instance reading SQLite snapshot.
    const wakeupFake = createFakeDurableObjectState();
    wakeupFake.setSnapshot(fake.getSnapshot());
    receiver.readyState = 1;
    wakeupFake.sockets.push(receiver);
    const resumedSender = createFakeSocket();
    resumedSender.serializeAttachment({ roomId: null, role: null, clientIp: '198.51.100.1' });
    wakeupFake.sockets.push(resumedSender);

    const wokenHub = new SignalHub(wakeupFake.state as never, { SIGNAL_HUB: {} as never });
    await Promise.resolve();
    await wokenHub.webSocketMessage(
      resumedSender as never,
      JSON.stringify({ type: 'resume-room', roomId, reconnectToken }),
    );
    assert.equal(parseSent(resumedSender).at(-1)?.type, 'resume-room');
    assert.equal(parseSent(resumedSender).at(-1)?.peerConnected, true);
    assert.equal(parseSent(receiver).at(-1)?.type, 'sender-reconnected');

    // AUTH_FAILED from sender evicts unverified receiver with 4003 while keeping room open.
    await wokenHub.webSocketMessage(
      resumedSender as never,
      JSON.stringify({ type: 'error', roomId, code: 'AUTH_FAILED', message: 'Bad MAC' }),
    );
    assert.equal(parseSent(receiver).at(-1)?.code, 'AUTH_FAILED');
    assert.deepEqual(receiver.closedWith, { code: 4003, reason: 'AUTH_FAILED' });

    // Re-join and verify explicit sender peer-left deletes room and notifies receiver.
    const receiver2 = createFakeSocket();
    receiver2.serializeAttachment({ roomId: null, role: null, clientIp: '198.51.100.3' });
    wakeupFake.sockets.push(receiver2);
    await wokenHub.webSocketMessage(receiver2 as never, JSON.stringify({ type: 'join-room', roomId }));
    await wokenHub.webSocketMessage(resumedSender as never, JSON.stringify({ type: 'peer-left', roomId }));
    assert.equal(parseSent(receiver2).at(-1)?.type, 'peer-left');
    assert.equal(parseSent(receiver2).at(-1)?.role, 'sender');
  });

  it('closes expired rooms with 4001 ROOM_EXPIRED in alarm(), clears stale room attachment, and enforces UTF-8 payload & INVALID_ROOM_ID limits', async () => {
    const { hub, fake, sender, receiver } = createJoinedHub({ MAX_PAYLOAD_BYTES: '128' });

    // UTF-8 multi-byte payload exceeding 128 bytes even though .length < 128.
    const multibytePayload = JSON.stringify({ type: 'error', code: 'AUTH_FAILED', message: '€'.repeat(45) });
    assert.ok(multibytePayload.length < 128);
    await hub.webSocketMessage(sender as never, multibytePayload);
    assert.equal(parseSent(sender).at(-1)?.code, 'PAYLOAD_TOO_LARGE');

    await hub.webSocketMessage(sender as never, JSON.stringify({ type: 'create-room' }));
    const roomId = String(parseSent(sender).at(-1)!.roomId);
    await hub.webSocketMessage(receiver as never, JSON.stringify({ type: 'join-room', roomId }));

    // Force snapshot expiry and trigger alarm().
    const expiredRecords = (JSON.parse(fake.getSnapshot()) as Array<Record<string, unknown>>).map((r) => ({
      ...r,
      expiresAt: Date.now() - 1000,
    }));
    fake.setSnapshot(JSON.stringify(expiredRecords));
    const wakeupHub = new SignalHub(fake.state as never, { SIGNAL_HUB: {} as never });
    // Directly run alarm on the original hub with an expired snapshot by re-loading via constructor -> get active room expired path.
    const staleSender = createFakeSocket();
    staleSender.serializeAttachment({ roomId, role: 'sender', clientIp: '198.51.100.9' });
    await wakeupHub.webSocketMessage(
      staleSender as never,
      JSON.stringify({ type: 'auth-challenge', roomId, nonce: 'stale-nonce-123' }),
    );
    assert.equal(parseSent(staleSender).at(-1)?.code, 'ROOM_NOT_FOUND');
    assert.equal((staleSender.attachment as { roomId: string | null }).roomId, null);

    // Rate-limit invalid room ID attempts to 5/min matching Node server.
    const attacker = createFakeSocket();
    attacker.serializeAttachment({ roomId: null, role: null, clientIp: '203.0.113.55' });
    fake.sockets.push(attacker);
    for (let i = 0; i < MAX_FAILED_JOINS_PER_MIN; i++) {
      await hub.webSocketMessage(attacker as never, JSON.stringify({ type: 'join-room', roomId: '000000' }));
      assert.equal(parseSent(attacker).at(-1)?.code, 'INVALID_ROOM_ID');
    }
    await hub.webSocketMessage(attacker as never, JSON.stringify({ type: 'join-room', roomId: 'ABCDEF' }));
    assert.equal(parseSent(attacker).at(-1)?.code, 'RATE_LIMITED');

    // Also verify alarm() closes expired active sockets with 4001 ROOM_EXPIRED and ROOM_NOT_FOUND error.
    const originalNow = Date.now;
    try {
      Date.now = () => originalNow() + DEFAULT_ROOM_TTL_MS + 1000;
      await hub.alarm();
    } finally {
      Date.now = originalNow;
    }
    assert.equal(parseSent(sender).at(-1)?.code, 'ROOM_NOT_FOUND');
    assert.equal(parseSent(receiver).at(-1)?.code, 'ROOM_NOT_FOUND');
    assert.deepEqual(sender.closedWith, { code: 4001, reason: 'ROOM_EXPIRED' });
    assert.deepEqual(receiver.closedWith, { code: 4001, reason: 'ROOM_EXPIRED' });
  });

  it('registers WebSocketRequestResponsePair ping/pong auto-response when available', () => {
    const fake = createFakeDurableObjectState();
    const origPair = (globalThis as Record<string, unknown>).WebSocketRequestResponsePair;
    class FakePair {
      constructor(
        public readonly req: string,
        public readonly res: string,
      ) {}
    }
    (globalThis as Record<string, unknown>).WebSocketRequestResponsePair = FakePair;
    try {
      new SignalHub(fake.state as never, { SIGNAL_HUB: {} as never });
      const pair = fake.getAutoResponsePair() as FakePair;
      assert.ok(pair instanceof FakePair);
      assert.equal(pair.req, 'ping');
      assert.equal(pair.res, 'pong');
    } finally {
      if (origPair === undefined) delete (globalThis as Record<string, unknown>).WebSocketRequestResponsePair;
      else (globalThis as Record<string, unknown>).WebSocketRequestResponsePair = origPair;
    }
  });

  it('sanitizes STUN URLs, enforces strict CORS headers, and avoids negative TURN caching in /api/ice-config', async () => {
    assert.deepEqual(
      parseStunUrls(' "stun://stun.cloudflare.com:3478", https://evil.example, stun:, bad/path, stun.l.google.com:19302, stun:stun.cloudflare.com:3478 '),
      ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'],
    );
    assert.deepEqual(parseStunUrls('https://bad.example, javascript:alert(1)'), [...DEFAULT_STUN_URLS]);

    const deniedCors = buildCorsHeaders(
      new Request('https://signal.example/health', { headers: { Origin: 'https://evil.example' } }),
      { ALLOWED_ORIGINS: 'https://app.example' },
    );
    assert.equal(deniedCors['Access-Control-Allow-Origin'], undefined);
    assert.equal(deniedCors['Vary'], 'Origin');

    const allowedCors = buildCorsHeaders(
      new Request('https://signal.example/health', { headers: { Origin: 'https://app.example' } }),
      { ALLOWED_ORIGINS: 'https://app.example' },
    );
    assert.equal(allowedCors['Access-Control-Allow-Origin'], 'https://app.example');
    assert.equal(allowedCors['Vary'], 'Origin');

    const emptyOriginCors = buildCorsHeaders(
      new Request('https://signal.example/health', { headers: { Origin: 'https://any.example' } }),
      { ALLOWED_ORIGINS: '   ' },
    );
    assert.equal(emptyOriginCors['Access-Control-Allow-Origin'], '*');

    const { hub } = createJoinedHub({
      ALLOWED_ORIGINS: 'https://app.example',
      STUN_URLS: 'stun:stun.cloudflare.com:3478, https://invalid.example',
      CLOUDFLARE_TURN_KEY_ID: 'turn-key',
      CLOUDFLARE_TURN_API_TOKEN: 'secret-token',
    });

    const healthRes = await hub.fetch(
      new Request('https://signal.example/health', { headers: { Origin: 'https://app.example' } }),
    );
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('Access-Control-Allow-Origin'), 'https://app.example');
    assert.equal(healthRes.headers.get('Vary'), 'Origin');
    const healthJson = (await healthRes.json()) as { maxLanes: number; cloudPipe: boolean; lanStream: boolean };
    assert.equal(healthJson.maxLanes, 16);
    assert.equal(healthJson.cloudPipe, false);
    assert.equal(healthJson.lanStream, false);

    const optRes = await hub.fetch(
      new Request('https://signal.example/api/ice-config', {
        method: 'OPTIONS',
        headers: { Origin: 'https://app.example' },
      }),
    );
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('Access-Control-Allow-Origin'), 'https://app.example');

    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('boom', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          iceServers: [
            {
              urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'https://ignored.example'],
              username: 'u1',
              credential: 'c1',
              extraSecret: 'must-strip',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
    try {
      const r1 = await hub.fetch(new Request('https://signal.example/api/ice-config'));
      const j1 = (await r1.json()) as { turnEnabled: boolean; ttlSeconds: number; iceServers: Array<Record<string, unknown>> };
      assert.equal(j1.turnEnabled, false);
      assert.equal(j1.ttlSeconds, 0);
      assert.deepEqual(j1.iceServers, [{ urls: ['stun:stun.cloudflare.com:3478'] }]);

      // Transient TURN failure MUST NOT be negatively cached.
      const r2 = await hub.fetch(new Request('https://signal.example/api/ice-config'));
      const j2 = (await r2.json()) as { turnEnabled: boolean; ttlSeconds: number; iceServers: Array<Record<string, unknown>> };
      assert.equal(calls, 2);
      assert.equal(j2.turnEnabled, true);
      assert.ok(j2.ttlSeconds > 1700 && j2.ttlSeconds <= 1800);
      assert.deepEqual(j2.iceServers[1], {
        urls: ['turn:turn.cloudflare.com:3478?transport=udp'],
        username: 'u1',
        credential: 'c1',
      });

      // Subsequent call hits the 30-min cache.
      const r3 = await hub.fetch(new Request('https://signal.example/api/ice-config'));
      assert.equal(r3.status, 200);
      assert.equal(calls, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
