import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import { createSelfSignedCert } from '../src/dev-cert.js';
import {
  createRelayServer,
  type RelayServer,
} from '../src/relay-server.js';
import { mintRelayTicket, verifyRelayTicket } from '../src/token.js';

const SECRET = 'test-secret-with-enough-length';
const ROOM = 'AB23CD';
const quiet = { info() {}, warn() {}, error() {} };
const inOneHour = (): number => Math.floor(Date.now() / 1000) + 3600;

function open(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function refusedStatus(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.on('error', () => {});
    ws.once('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.once('open', () => reject(new Error('upgrade should have been refused')));
  });
}

async function until(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('relay tickets', () => {
  it('accepts a fresh ticket only for its own room and key', () => {
    const ticket = mintRelayTicket(SECRET, ROOM, inOneHour());
    assert.equal(verifyRelayTicket(SECRET, ROOM, ticket), true);
    assert.equal(verifyRelayTicket(SECRET, 'ZZ99ZZ', ticket), false);
    assert.equal(verifyRelayTicket('another-secret-entirely', ROOM, ticket), false);
    assert.equal(verifyRelayTicket(SECRET, ROOM, ''), false);
  });

  it('refuses an expired ticket and one with an extended expiry', () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = mintRelayTicket(SECRET, ROOM, now - 1);
    assert.equal(verifyRelayTicket(SECRET, ROOM, expired), false);
    const forged = expired.replace(/^\d+/, String(now + 3600));
    assert.equal(verifyRelayTicket(SECRET, ROOM, forged), false);
  });
});

describe('self-signed WebTransport certificate', () => {
  it('is a valid P-256 certificate within the 14 day browser limit', () => {
    const made = createSelfSignedCert(['localhost', '127.0.0.1']);
    const cert = new crypto.X509Certificate(made.certPem);
    assert.equal(cert.checkPrivateKey(crypto.createPrivateKey(made.keyPem)), true);
    assert.equal(cert.verify(cert.publicKey), true);
    assert.equal(cert.checkIP('127.0.0.1'), '127.0.0.1');
    assert.equal(cert.checkHost('localhost'), 'localhost');
    const days = (Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / 86_400_000;
    assert.ok(days <= 14, `validity was ${days} days`);
    assert.equal(
      Buffer.from(cert.fingerprint256.replaceAll(':', ''), 'hex').toString('base64'),
      made.sha256Base64,
    );
  });
});

describe('relay WebSocket pipe', () => {
  let relay: RelayServer;
  let base = '';
  const token = mintRelayTicket(SECRET, ROOM, inOneHour());
  const url = (role: string, lane = 0): string =>
    `${base}/stream/${ROOM}/${lane}?role=${role}&token=${token}`;

  before(async () => {
    relay = createRelayServer({ port: 0, host: '127.0.0.1', secret: SECRET, logger: quiet });
    const { port } = await relay.start();
    base = `ws://127.0.0.1:${port}`;
  });
  after(() => relay.close());

  it('refuses to start without a real shared secret', () => {
    assert.throws(() => createRelayServer({ secret: '' }), /RELAY_SECRET/);
  });

  it('refuses bad tickets, roles, rooms and lanes', async () => {
    assert.equal(await refusedStatus(`${base}/stream/${ROOM}/0?role=sender&token=nope`), 403);
    assert.equal(await refusedStatus(`${base}/stream/${ROOM}/0?role=spy&token=${token}`), 400);
    assert.equal(await refusedStatus(`${base}/stream/${ROOM}/8?role=sender&token=${token}`), 404);
    assert.equal(await refusedStatus(`${base}/stream/OOPS/0?role=sender&token=${token}`), 404);
  });

  it('delivers frames in both directions byte for byte, including ones sent before the peer joins', async () => {
    const sender = await open(url('sender', 1));
    const first = crypto.randomBytes(512 * 1024);
    sender.send(first);
    const receiver = await new Promise<{ ws: WebSocket; got: Buffer[] }>((resolve) => {
      const got: Buffer[] = [];
      const ws = new WebSocket(url('receiver', 1));
      ws.on('message', (d) => got.push(d as Buffer));
      ws.once('open', () => resolve({ ws, got }));
    });
    const second = crypto.randomBytes(100_000);
    sender.send(second);
    await until(() => receiver.got.length === 2, 'two frames');
    assert.deepEqual(receiver.got[0], first);
    assert.deepEqual(receiver.got[1], second);

    const reply = new Promise<Buffer>((r) => sender.once('message', (d) => r(d as Buffer)));
    receiver.ws.send(Buffer.from('ack'));
    assert.equal((await reply).toString(), 'ack');
    sender.close();
    receiver.ws.close();
  });

  it('holds a bounded amount in RAM while the receiver is not reading, then drains in order', async () => {
    const receiver = await open(url('receiver', 2));
    const sender = await open(url('sender', 2));
    receiver.pause();
    const before = relay.stats().bytesRelayed;
    const total = 160;
    for (let i = 0; i < total; i += 1) {
      const frame = Buffer.alloc(512 * 1024);
      frame.writeUInt32BE(i, 0);
      sender.send(frame);
    }
    // Settled means no progress for 300 ms: the relay has stopped reading the sender.
    let last = -1;
    let lastChange = Date.now();
    await until(() => {
      const now = relay.stats().bytesRelayed - before;
      if (now !== last) {
        last = now;
        lastChange = Date.now();
      }
      return now > 0 && Date.now() - lastChange > 300;
    }, 'relay to apply back-pressure');
    assert.ok(last < total * 512 * 1024, 'relay must not swallow the whole transfer');
    const seen: number[] = [];
    receiver.on('message', (d) => seen.push((d as Buffer).readUInt32BE(0)));
    receiver.resume();
    await until(() => seen.length === total, 'all frames');
    assert.deepEqual(seen, Array.from({ length: total }, (_, i) => i));
    sender.close();
    receiver.close();
  });

  it('lets a reconnecting peer take over its lane at once', async () => {
    const receiver = await open(url('receiver', 3));
    const stale = await open(url('sender', 3));
    const staleClosed = new Promise<number>((r) => stale.once('close', (code) => r(code)));
    const fresh = await open(url('sender', 3));
    assert.equal(await staleClosed, 4009);
    const got = new Promise<Buffer>((r) => receiver.once('message', (d) => r(d as Buffer)));
    fresh.send(Buffer.from('after reconnect'));
    assert.equal((await got).toString(), 'after reconnect');
    fresh.close();
    receiver.close();
    await until(() => relay.stats().rooms === 0, 'room to be released');
  });
});
