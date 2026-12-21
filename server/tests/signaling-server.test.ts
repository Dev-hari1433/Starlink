import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket, { type RawData } from 'ws';
import { createSignalingServer, type SignalingServerInstance } from '../src/signaling-server.js';
import type { ServerMessage } from '../src/protocol.js';

interface TestClient {
  ws: WebSocket;
  nextMessage: () => Promise<ServerMessage>;
  waitForClose: () => Promise<{ code: number; reason: string }>;
  send: (data: unknown) => void;
  close: () => Promise<void>;
}

async function connectClient(url: string): Promise<TestClient> {
  const ws = new WebSocket(url);
  const queue: ServerMessage[] = [];
  const waiters: Array<(msg: ServerMessage) => void> = [];

  ws.on('message', (raw) => {
    const parsed = JSON.parse(raw.toString()) as ServerMessage;
    const waiter = waiters.shift();
    if (waiter) {
      waiter(parsed);
    } else {
      queue.push(parsed);
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  return {
    ws,
    nextMessage: () => {
      const queued = queue.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise<ServerMessage>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for WS message')), 3000);
        waiters.push((msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
    },
    waitForClose: () =>
      new Promise((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve({ code: 1000, reason: '' });
          return;
        }
        ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
      }),
    send: (data) => ws.send(JSON.stringify(data)),
    close: () =>
      new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        ws.once('close', () => resolve());
        ws.close();
      }),
  };
}

describe('signaling-server', () => {
  let server: SignalingServerInstance | null = null;
  const openClients: TestClient[] = [];

  afterEach(async () => {
    await Promise.all(openClients.splice(0).map((c) => c.close()));
    if (server) {
      await server.close();
      server = null;
    }
  });

  async function startServer() {
    server = createSignalingServer({ port: 0, host: '127.0.0.1', cleanupIntervalMs: 60_000 });
    const addr = await server.start();
    return {
      httpBase: `http://127.0.0.1:${addr.port}`,
      wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
    };
  }

  it('serves /health with status ok, room count, and lanStream enabled', async () => {
    const { httpBase } = await startServer();
    const res = await fetch(`${httpBase}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { status: string; rooms: number; lanStream: boolean };
    assert.equal(body.status, 'ok');
    assert.equal(body.rooms, 0);
    assert.equal(body.lanStream, true);
  });

  it('pairs sender and receiver and enforces max 2 peers per room', async () => {
    const { wsUrl } = await startServer();
    const sender = await connectClient(wsUrl);
    const receiver = await connectClient(wsUrl);
    const intruder = await connectClient(wsUrl);
    openClients.push(sender, receiver, intruder);

    sender.send({ type: 'create-room' });
    const created = await sender.nextMessage();
    assert.equal(created.type, 'create-room');
    assert.equal(created.role, 'sender');
    const roomId = created.roomId;

    receiver.send({ type: 'join-room', roomId });
    const joined = await receiver.nextMessage();
    const senderNotified = await sender.nextMessage();
    assert.equal(joined.type, 'join-room');
    assert.equal(joined.role, 'receiver');
    assert.equal(senderNotified.type, 'join-room');
    assert.equal(senderNotified.peerJoined, true);

    intruder.send({ type: 'join-room', roomId });
    const err = await intruder.nextMessage();
    assert.equal(err.type, 'error');
    assert.equal(err.code, 'ROOM_FULL');
  });

  it('returns ROOM_NOT_FOUND when joining unknown room', async () => {
    const { wsUrl } = await startServer();
    const receiver = await connectClient(wsUrl);
    openClients.push(receiver);

    receiver.send({ type: 'join-room', roomId: 'ABCDEF' });
    const err = await receiver.nextMessage();
    assert.equal(err.type, 'error');
    assert.equal(err.code, 'ROOM_NOT_FOUND');
  });

  it('blocks WebRTC signal relay until mutual auth-response verified flags are sent', async () => {
    const { wsUrl } = await startServer();
    const sender = await connectClient(wsUrl);
    const receiver = await connectClient(wsUrl);
    openClients.push(sender, receiver);

    sender.send({ type: 'create-room' });
    const created = await sender.nextMessage();
    assert.equal(created.type, 'create-room');
    const roomId = created.roomId;

    receiver.send({ type: 'join-room', roomId });
    await receiver.nextMessage();
    await sender.nextMessage();

    // Attempt premature SDP offer before auth completes
    sender.send({
      type: 'signal',
      roomId,
      signal: { kind: 'sdp', description: { type: 'offer', sdp: 'v=0' } },
    });
    const blocked = await sender.nextMessage();
    assert.equal(blocked.type, 'error');
    assert.equal(blocked.code, 'UNAUTHORIZED');

    // Relay mutual challenges & MAC responses
    sender.send({ type: 'auth-challenge', roomId, nonce: 's-nonce-1234567890' });
    const rxChallenge = await receiver.nextMessage();
    assert.equal(rxChallenge.type, 'auth-challenge');
    assert.equal(rxChallenge.from, 'sender');

    receiver.send({ type: 'auth-challenge', roomId, nonce: 'r-nonce-1234567890' });
    const sxChallenge = await sender.nextMessage();
    assert.equal(sxChallenge.type, 'auth-challenge');
    assert.equal(sxChallenge.from, 'receiver');

    receiver.send({ type: 'auth-response', roomId, mac: 'mac-from-receiver' });
    const rxMac = await sender.nextMessage();
    assert.equal(rxMac.type, 'auth-response');
    assert.equal(rxMac.from, 'receiver');

    sender.send({ type: 'auth-response', roomId, mac: 'mac-from-sender' });
    const sxMac = await receiver.nextMessage();
    assert.equal(sxMac.type, 'auth-response');
    assert.equal(sxMac.from, 'sender');

    // Both confirm peer verification (server then emits lan-stream-token to both)
    sender.send({ type: 'auth-response', roomId, verified: true });
    const sxVerified = await receiver.nextMessage();
    assert.equal(sxVerified.type, 'auth-response');
    receiver.send({ type: 'auth-response', roomId, verified: true });
    const rxVerified = await sender.nextMessage();
    assert.equal(rxVerified.type, 'auth-response');
    const receiverTokenMsg = await receiver.nextMessage();
    const senderTokenMsg = await sender.nextMessage();
    assert.equal(receiverTokenMsg.type, 'lan-stream-token');
    assert.equal(senderTokenMsg.type, 'lan-stream-token');
    assert.equal(receiverTokenMsg.token, senderTokenMsg.token);

    // Now SDP offer & ICE relay succeed
    sender.send({
      type: 'signal',
      roomId,
      signal: { kind: 'sdp', description: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1' } },
    });
    const relayedOffer = await receiver.nextMessage();
    assert.equal(relayedOffer.type, 'signal');
    assert.equal(relayedOffer.from, 'sender');
    assert.equal(relayedOffer.signal.kind, 'sdp');

    receiver.send({
      type: 'signal',
      roomId,
      signal: {
        kind: 'ice',
        candidate: { candidate: 'candidate:1 1 UDP 2122260223 192.168.1.2 50000 typ host' },
      },
    });
    const relayedIce = await sender.nextMessage();
    assert.equal(relayedIce.type, 'signal');
    assert.equal(relayedIce.from, 'receiver');
    assert.equal(relayedIce.signal.kind, 'ice');
  });

  it('evicts unauthorized receiver on sender AUTH_FAILED while keeping sender room open', async () => {
    const { wsUrl } = await startServer();
    const sender = await connectClient(wsUrl);
    const badReceiver = await connectClient(wsUrl);
    const goodReceiver = await connectClient(wsUrl);
    openClients.push(sender, badReceiver, goodReceiver);

    sender.send({ type: 'create-room' });
    const created = await sender.nextMessage();
    assert.equal(created.type, 'create-room');
    const roomId = created.roomId;

    badReceiver.send({ type: 'join-room', roomId });
    await badReceiver.nextMessage();
    await sender.nextMessage();

    sender.send({ type: 'error', roomId, code: 'AUTH_FAILED', message: 'Invalid HMAC.' });
    const badErr = await badReceiver.nextMessage();
    assert.equal(badErr.type, 'error');
    assert.equal(badErr.code, 'AUTH_FAILED');
    await badReceiver.waitForClose();

    // Legitimate receiver can now join the same room
    goodReceiver.send({ type: 'join-room', roomId });
    const joined = await goodReceiver.nextMessage();
    assert.equal(joined.type, 'join-room');
    assert.equal(joined.role, 'receiver');
  });

  it('emits peer-left to sender on receiver disconnect and preserves room for 60s on sender WS drop (resume-room)', async () => {
    server = createSignalingServer({
      port: 0,
      host: '127.0.0.1',
      senderGraceMs: 5_000,
      cleanupIntervalMs: 60_000,
    });
    const addr = await server.start();
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
    const sender = await connectClient(wsUrl);
    const receiver = await connectClient(wsUrl);
    openClients.push(sender, receiver);

    sender.send({ type: 'create-room' });
    const created = await sender.nextMessage();
    assert.equal(created.type, 'create-room');
    const roomId = created.roomId;
    const reconnectToken = created.reconnectToken;
    assert.ok(reconnectToken.length >= 16);

    receiver.send({ type: 'join-room', roomId });
    await receiver.nextMessage();
    await sender.nextMessage();

    await receiver.close();
    const leftMsg = await sender.nextMessage();
    assert.equal(leftMsg.type, 'peer-left');
    assert.equal(leftMsg.role, 'receiver');
    assert.equal(server?.roomStore.size(), 1);

    // Re-join receiver, then drop sender WS unexpectedly -> room stays alive & receiver notified!
    const receiver2 = await connectClient(wsUrl);
    openClients.push(receiver2);
    receiver2.send({ type: 'join-room', roomId });
    await receiver2.nextMessage();
    await sender.nextMessage();

    await sender.close();
    const awayMsg = await receiver2.nextMessage();
    assert.equal(awayMsg.type, 'sender-disconnected');
    assert.equal(server?.roomStore.size(), 1);

    // Sender wakes up and resumes room seamlessly without losing receiver2
    const senderResumed = await connectClient(wsUrl);
    openClients.push(senderResumed);
    senderResumed.send({ type: 'resume-room', roomId, reconnectToken });
    const resumedAck = await senderResumed.nextMessage();
    const backMsg = await receiver2.nextMessage();
    assert.equal(resumedAck.type, 'resume-room');
    if (resumedAck.type === 'resume-room') {
      assert.equal(resumedAck.peerConnected, true);
    }
    assert.equal(backMsg.type, 'sender-reconnected');

    // Explicit peer-left deletes room immediately
    senderResumed.send({ type: 'peer-left', roomId });
    const explicitLeft = await receiver2.nextMessage();
    assert.equal(explicitLeft.type, 'peer-left');
    assert.equal(server?.roomStore.size(), 0);
  });

  it('rejects malformed JSON and disallowed extra fields inside signal messages', async () => {
    const { wsUrl } = await startServer();
    const sender = await connectClient(wsUrl);
    const receiver = await connectClient(wsUrl);
    openClients.push(sender, receiver);

    sender.ws.send('{not valid json');
    const parseErr = await sender.nextMessage();
    assert.equal(parseErr.type, 'error');
    assert.equal(parseErr.code, 'INVALID_MESSAGE');

    sender.send({ type: 'create-room' });
    const created = await sender.nextMessage();
    assert.equal(created.type, 'create-room');
    const roomId = created.roomId;

    receiver.send({ type: 'join-room', roomId });
    await receiver.nextMessage();
    await sender.nextMessage();

    sender.send({ type: 'auth-response', roomId, verified: true });
    await receiver.nextMessage();
    receiver.send({ type: 'auth-response', roomId, verified: true });
    await sender.nextMessage();
    await receiver.nextMessage(); // lan-stream-token
    await sender.nextMessage(); // lan-stream-token

    // Attempt to smuggle fileName through signal payload
    sender.send({
      type: 'signal',
      roomId,
      signal: {
        kind: 'sdp',
        description: { type: 'offer', sdp: 'v=0' },
        fileName: 'secret.pdf',
      },
    });
    const smuggleErr = await sender.nextMessage();
    assert.equal(smuggleErr.type, 'error');
    assert.equal(smuggleErr.code, 'INVALID_MESSAGE');
  });

  it('rejects payloads larger than maxPayloadBytes', async () => {
    server = createSignalingServer({
      port: 0,
      host: '127.0.0.1',
      maxPayloadBytes: 1024,
      cleanupIntervalMs: 60_000,
    });
    const addr = await server.start();
    const client = await connectClient(`ws://127.0.0.1:${addr.port}/ws`);
    openClients.push(client);

    client.ws.send('x'.repeat(2048));
    const closeInfo = await client.waitForClose();
    assert.equal(closeInfo.code, 1009);
  });

  it('relays optional Turbo Mode lane indices 0..7 and rejects invalid lanes', async () => {
    const { wsUrl } = await startServer();
    const sender = await connectClient(wsUrl);
    const receiver = await connectClient(wsUrl);
    openClients.push(sender, receiver);

    sender.send({ type: 'create-room' });
    const created = await sender.nextMessage();
    assert.equal(created.type, 'create-room');
    const roomId = created.roomId;

    receiver.send({ type: 'join-room', roomId });
    await receiver.nextMessage();
    await sender.nextMessage();

    sender.send({ type: 'auth-response', roomId, verified: true });
    await receiver.nextMessage();
    receiver.send({ type: 'auth-response', roomId, verified: true });
    await sender.nextMessage();
    await receiver.nextMessage(); // lan-stream-token
    await sender.nextMessage(); // lan-stream-token

    for (const lane of [0, 1, 2, 3, 4, 5, 6, 7]) {
      sender.send({
        type: 'signal',
        roomId,
        lane,
        signal: { kind: 'sdp', description: { type: 'offer', sdp: 'v=0' } },
      });
      const relayed = await receiver.nextMessage();
      assert.equal(relayed.type, 'signal');
      assert.equal(relayed.lane, lane);
    }

    for (const invalidLane of [8, -1]) {
      sender.send({
        type: 'signal',
        roomId,
        lane: invalidLane,
        signal: { kind: 'sdp', description: { type: 'offer', sdp: 'v=0' } },
      });
      const err = await sender.nextMessage();
      assert.equal(err.type, 'error');
      assert.equal(err.code, 'INVALID_MESSAGE');
    }
  });

  it('rejects unverified or invalid-token /lan-stream upgrades and relays opaque encrypted frames across lanes 0..3', async () => {
    const { wsUrl } = await startServer();
    const base = wsUrl.replace(/\/ws$/, '');
    const sender = await connectClient(wsUrl);
    const receiver = await connectClient(wsUrl);
    openClients.push(sender, receiver);

    sender.send({ type: 'create-room' });
    const created = await sender.nextMessage();
    assert.equal(created.type, 'create-room');
    const roomId = created.roomId;

    receiver.send({ type: 'join-room', roomId });
    await receiver.nextMessage();
    await sender.nextMessage();

    const expectUpgradeRejected = async (url: string, expectedStatus: number) => {
      await new Promise<void>((resolve, reject) => {
        const socket = new WebSocket(url);
        let settled = false;
        socket.once('open', () => {
          settled = true;
          socket.close();
          reject(new Error(`Expected upgrade rejection ${expectedStatus} for ${url}`));
        });
        socket.once('unexpected-response', (_req, res) => {
          settled = true;
          res.resume();
          try {
            assert.equal(res.statusCode, expectedStatus);
            resolve();
          } catch (err) {
            reject(err);
          }
        });
        socket.once('error', (err) => {
          if (!settled) reject(err);
        });
      });
    };

    // Before mutual verification: rejected with 403
    await expectUpgradeRejected(`${base}/lan-stream/${roomId}/0?role=sender&token=fake`, 403);

    // Complete mutual verification to receive ephemeral stream token
    sender.send({ type: 'auth-response', roomId, verified: true });
    await receiver.nextMessage();
    receiver.send({ type: 'auth-response', roomId, verified: true });
    await sender.nextMessage();
    const rxTokenMsg = await receiver.nextMessage();
    const sxTokenMsg = await sender.nextMessage();
    assert.equal(rxTokenMsg.type, 'lan-stream-token');
    assert.equal(sxTokenMsg.type, 'lan-stream-token');
    const token = sxTokenMsg.token;

    // Wrong token rejected with 403; invalid lane rejected with 400
    await expectUpgradeRejected(`${base}/lan-stream/${roomId}/0?role=sender&token=wrong`, 403);
    await expectUpgradeRejected(`${base}/lan-stream/${roomId}/9?role=sender&token=${token}`, 400);

    // Open 4 parallel lanes (0..3) and relay AES-256-GCM encrypted binary frames without exposing plaintext
    const { webcrypto } = await import('node:crypto');
    const secretBytes = webcrypto.getRandomValues(new Uint8Array(32));
    const key = await webcrypto.subtle.importKey(
      'raw',
      secretBytes,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
    const secretNeedle = Buffer.from('TOP-SECRET-FILE-PAYLOAD-XYZ');

    const extraSockets: WebSocket[] = [];
    try {
      const openBinary = (url: string, onFirstMessage?: (data: RawData, isBinary: boolean) => void) =>
        new Promise<WebSocket>((resolve, reject) => {
          const ws = new WebSocket(url);
          ws.binaryType = 'nodebuffer';
          extraSockets.push(ws);
          if (onFirstMessage) {
            ws.once('message', onFirstMessage);
          }
          ws.once('open', () => resolve(ws));
          ws.once('error', reject);
        });

      const lanePairs = await Promise.all(
        [0, 1, 2, 3].map(async (laneId) => {
          const sx = await openBinary(
            `${base}/lan-stream/${roomId}/${laneId}?role=sender&token=${token}`,
          );
          const received = new Promise<Buffer>((resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error(`Timed out waiting for lane ${laneId} binary frame`)),
              5000,
            );
            // Delay receiver slightly for lane 0 to exercise lossless pending-frame holdback.
            setTimeout(() => {
              void openBinary(
                `${base}/lan-stream/${roomId}/${laneId}?role=receiver&token=${token}`,
                (data, isBinary) => {
                  clearTimeout(timer);
                  try {
                    assert.equal(isBinary, true);
                    resolve(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
                  } catch (err) {
                    reject(err);
                  }
                },
              ).catch((err) => {
                clearTimeout(timer);
                reject(err);
              });
            }, laneId === 0 ? 40 : 0);
          });
          return { laneId, sx, received };
        }),
      );

      for (const { laneId, sx } of lanePairs) {
        const iv = new Uint8Array(12);
        iv[0] = laneId + 1;
        const plain = Buffer.concat([secretNeedle, Buffer.from(`-lane-${laneId}`)]);
        const ct = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
        const wirePacket = Buffer.concat([Buffer.from(iv), Buffer.from(ct)]);
        assert.equal(wirePacket.includes(secretNeedle), false);
        sx.send(wirePacket, { binary: true });
      }

      for (const { laneId, received } of lanePairs) {
        const wirePacket = await received;
        assert.equal(wirePacket.includes(secretNeedle), false);
        const iv = wirePacket.subarray(0, 12);
        const ct = wirePacket.subarray(12);
        const decrypted = Buffer.from(
          await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct),
        );
        assert.equal(
          decrypted.toString('utf8'),
          `${secretNeedle.toString('utf8')}-lane-${laneId}`,
        );
      }

      // Text frames are forbidden on the binary pipe
      const lane0Sender = lanePairs[0]!.sx;
      const closeCode = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for close 1003')), 5000);
        lane0Sender.once('close', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
        lane0Sender.send('plaintext-not-allowed');
      });
      assert.equal(closeCode, 1003);
    } finally {
      for (const ws of extraSockets) {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.terminate();
        }
      }
    }
  });

  it('supports ECDH code-only joins and blocks WebRTC signals until sender sends sas-approve', async () => {
    const { wsUrl } = await startServer();
    const sender = await connectClient(wsUrl);
    const receiver = await connectClient(wsUrl);
    openClients.push(sender, receiver);

    sender.send({ type: 'create-room' });
    const created = await sender.nextMessage();
    assert.equal(created.type, 'create-room');
    const roomId = created.roomId;

    receiver.send({ type: 'join-room', roomId, authMode: 'ecdh' });
    const joined = await receiver.nextMessage();
    const peerJoined = await sender.nextMessage();
    assert.equal(joined.type, 'join-room');
    assert.equal(joined.authMode, 'ecdh');
    assert.equal(peerJoined.type, 'join-room');
    assert.equal(peerJoined.authMode, 'ecdh');

    // Relay opaque ECDH public keys (87 base64url chars)
    const fakePubA = 'B'.repeat(87);
    const fakePubB = 'C'.repeat(87);
    sender.send({ type: 'ecdh-public-key', roomId, publicKey: fakePubA });
    const gotA = await receiver.nextMessage();
    assert.equal(gotA.type, 'ecdh-public-key');
    receiver.send({ type: 'ecdh-public-key', roomId, publicKey: fakePubB });
    const gotB = await sender.nextMessage();
    assert.equal(gotB.type, 'ecdh-public-key');

    // Even with HMAC verified flags, signal relay MUST remain blocked until sas-approve
    sender.send({ type: 'auth-response', roomId, verified: true });
    await receiver.nextMessage();
    receiver.send({ type: 'auth-response', roomId, verified: true });
    await sender.nextMessage();

    receiver.send({
      type: 'signal',
      roomId,
      signal: { kind: 'sdp', description: { type: 'offer', sdp: 'v=0' } },
    });
    const blocked = await receiver.nextMessage();
    assert.equal(blocked.type, 'error');
    assert.equal(blocked.code, 'UNAUTHORIZED');

    // Sender approves SAS code -> unblocks token & signal relay
    sender.send({ type: 'sas-approve', roomId });
    const sasMsg = await receiver.nextMessage();
    assert.equal(sasMsg.type, 'sas-approve');
    const rxTok = await receiver.nextMessage();
    const sxTok = await sender.nextMessage();
    assert.equal(rxTok.type, 'lan-stream-token');
    assert.equal(sxTok.type, 'lan-stream-token');
  });

  it('rate-limits invalid room join attempts to max 5 failures per IP per minute', async () => {
    const { wsUrl } = await startServer();
    const client = await connectClient(wsUrl);
    openClients.push(client);

    for (let i = 0; i < 5; i++) {
      client.send({ type: 'join-room', roomId: 'ZZZZZZ' });
      const err = await client.nextMessage();
      assert.equal(err.type, 'error');
      assert.equal(err.code, 'ROOM_NOT_FOUND');
    }

    client.send({ type: 'join-room', roomId: 'ZZZZZZ' });
    const limited = await client.nextMessage();
    assert.equal(limited.type, 'error');
    assert.equal(limited.code, 'RATE_LIMITED');
  });

  it('pauses /lan-stream sender socket and bounds pending bytes when receiver has not joined yet', async () => {
    const { wsUrl } = await startServer();
    const base = wsUrl.replace(/\/ws$/, '');
    const sender = await connectClient(wsUrl);
    const receiver = await connectClient(wsUrl);
    openClients.push(sender, receiver);

    sender.send({ type: 'create-room' });
    const created = await sender.nextMessage();
    const roomId = created.roomId;

    receiver.send({ type: 'join-room', roomId });
    await receiver.nextMessage();
    await sender.nextMessage();

    sender.send({ type: 'auth-response', roomId, verified: true });
    await receiver.nextMessage();
    receiver.send({ type: 'auth-response', roomId, verified: true });
    await sender.nextMessage();

    const sxTok = await sender.nextMessage();
    const rxTok = await receiver.nextMessage();
    assert.equal(sxTok.type, 'lan-stream-token');
    assert.equal(rxTok.type, 'lan-stream-token');

    // Connect ONLY the sender lane; send > 4 MB to trigger high-water pause & cap.
    const lanSender = new WebSocket(
      `${base}/lan-stream/${roomId}/0?role=sender&token=${encodeURIComponent(sxTok.token)}`,
    );
    lanSender.binaryType = 'arraybuffer';
    openClients.push({
      ws: lanSender,
      send: () => {},
      nextMessage: async () => {
        throw new Error('unused');
      },
      close: () => lanSender.close(),
    });
    await new Promise<void>((resolve, reject) => {
      lanSender.once('open', () => resolve());
      lanSender.once('error', reject);
    });

    const chunk = Buffer.alloc(256 * 1024, 0xab);
    for (let i = 0; i < 20; i++) {
      lanSender.send(chunk);
    }

    // Give server a moment to read up to high-water (4 MB) and pause sender reads.
    await new Promise((r) => setTimeout(r, 80));

    // Attach receiver and confirm frames arrive cleanly without crashing or dropping lane.
    const lanReceiver = new WebSocket(
      `${base}/lan-stream/${roomId}/0?role=receiver&token=${encodeURIComponent(rxTok.token)}`,
    );
    lanReceiver.binaryType = 'arraybuffer';
    openClients.push({
      ws: lanReceiver,
      send: () => {},
      nextMessage: async () => {
        throw new Error('unused');
      },
      close: () => lanReceiver.close(),
    });
    let receivedBytes = 0;
    const gotFirst = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Receiver did not get paused frame')), 2000);
      lanReceiver.on('message', (data: RawData) => {
        const len = Array.isArray(data)
          ? data.reduce((s, b) => s + b.byteLength, 0)
          : data.byteLength;
        receivedBytes += len;
        if (receivedBytes >= 256 * 1024) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });
    await gotFirst;
    assert.ok(receivedBytes > 0);
    assert.ok(receivedBytes <= 4 * 1024 * 1024);

    // Send another 512 KB after receiver connects to confirm server resumed sender cleanly.
    const postResumeTarget = receivedBytes + 512 * 1024;
    const gotResumed = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Sender did not resume after receiver joined')), 2000);
      const onMsg = () => {
        if (receivedBytes >= postResumeTarget) {
          clearTimeout(timeout);
          lanReceiver.off('message', onMsg);
          resolve();
        }
      };
      lanReceiver.on('message', onMsg);
      lanSender.send(Buffer.alloc(256 * 1024, 0xcd));
      lanSender.send(Buffer.alloc(256 * 1024, 0xef));
    });
    await gotResumed;
    assert.ok(receivedBytes >= postResumeTarget);
  });
});
