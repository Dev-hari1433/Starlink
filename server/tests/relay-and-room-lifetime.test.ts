import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseClientMessage as parseWorker } from '../../cloudflare/src/protocol.js';
import { mintRelayTicket as mintInWorker } from '../../cloudflare/src/relay-ticket.js';
import {
  DurableRoomStore,
  PAIRED_ROOM_TTL_MS as WORKER_PAIRED_TTL,
} from '../../cloudflare/src/room-store.js';
import { verifyRelayTicket } from '../../relay/src/token.js';
import { parseClientMessage as parseNode } from '../src/protocol.js';
import { mintRelayTicket } from '../src/relay-ticket.js';
import { DEFAULT_ROOM_TTL_MS, InMemoryRoomStore, PAIRED_ROOM_TTL_MS } from '../src/room-store.js';
import { createSignalingServer } from '../src/signaling-server.js';

describe('relay tickets across packages', () => {
  it('are accepted by the relay whichever signaling server minted them', async () => {
    const secret = 'shared-secret-for-relay';
    const expiry = Math.floor(Date.now() / 1000) + 600;
    const fromNode = mintRelayTicket(secret, 'AB23CD', expiry);
    assert.equal(await mintInWorker(secret, 'AB23CD', expiry), fromNode);
    assert.equal(verifyRelayTicket(secret, 'AB23CD', fromNode), true);
  });
});

describe('room lifetime', () => {
  it('keeps a verified pair alive past the invitation TTL, then restores the short TTL', () => {
    let now = 1_000_000;
    const store = new InMemoryRoomStore<string>({ now: () => now });
    const { roomId } = store.create('sender');
    store.join(roomId, 'receiver');
    store.markVerified(roomId, 'sender');
    store.markVerified(roomId, 'receiver');
    now += DEFAULT_ROOM_TTL_MS * 6;
    assert.deepEqual(store.cleanupExpired(), []);
    assert.equal(store.isFullyVerified(roomId), true);

    store.removePeer(roomId, 'receiver');
    now += DEFAULT_ROOM_TTL_MS + 1;
    assert.equal(store.get(roomId), undefined);
  });

  it('still expires an invitation nobody verified', () => {
    let now = 1_000_000;
    const store = new InMemoryRoomStore<string>({ now: () => now });
    const { roomId } = store.create('sender');
    store.join(roomId, 'receiver');
    store.markVerified(roomId, 'sender');
    now += DEFAULT_ROOM_TTL_MS + 1;
    assert.equal(store.get(roomId), undefined);
  });

  it('applies the same rule on Cloudflare', () => {
    let now = 1_000_000;
    const store = new DurableRoomStore({ now: () => now });
    const { roomId } = store.create();
    store.join(roomId, 'ecdh');
    store.markVerified(roomId, 'sender');
    store.markVerified(roomId, 'receiver');
    assert.equal(store.get(roomId)!.expiresAt, now + DEFAULT_ROOM_TTL_MS, 'SAS not approved yet');
    store.markSasApproved(roomId);
    now += DEFAULT_ROOM_TTL_MS * 6;
    assert.ok(store.get(roomId));
    assert.equal(WORKER_PAIRED_TTL, PAIRED_ROOM_TTL_MS);
  });
});

describe('single-port LAN server', () => {
  it('serves the built app with SPA fallback and never leaves the client directory', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'starlink-static-'));
    const dist = path.join(root, 'dist');
    fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(dist, 'index.html'), '<title>app</title>');
    fs.writeFileSync(path.join(dist, 'assets', 'a.js'), 'export {};');
    fs.writeFileSync(path.join(root, 'secret.txt'), 'private');
    const server = createSignalingServer({ port: 0, host: '127.0.0.1', staticDir: dist });
    const { port } = await server.start();
    const base = `http://127.0.0.1:${port}`;
    try {
      const page = await fetch(`${base}/r/AB23CD?m=l`);
      assert.equal(await page.text(), '<title>app</title>');
      const script = await fetch(`${base}/assets/a.js`);
      assert.match(script.headers.get('content-type') ?? '', /javascript/);
      assert.equal((await fetch(`${base}/assets/missing.js`)).status, 404);
      const escaped = await fetch(`${base}/..%2fsecret.txt`);
      assert.notEqual(await escaped.text(), 'private');
      const health = (await (await fetch(`${base}/health`)).json()) as { status: string };
      assert.equal(health.status, 'ok');
    } finally {
      await server.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('transport signals', () => {
  const parse = (signal: unknown) =>
    [parseNode, parseWorker].map(
      (fn) => fn(JSON.stringify({ type: 'signal', roomId: 'AB23CD', signal })).ok,
    );

  it('relay only the known steps, on both signaling servers', () => {
    const kind = 'transport';
    assert.deepEqual(parse({ kind, action: 'use-relay' }), [true, true]);
    assert.deepEqual(parse({ kind, action: 'restart-ice' }), [true, true]);
    assert.deepEqual(parse({ kind, action: 'cancel', batchId: '0123456789abcdef' }), [true, true]);
    assert.deepEqual(parse({ kind, action: 'cancel', batchId: 'holiday-photos' }), [false, false]);
    const batchId = '0123456789abcdef';
    for (const action of ['pause', 'resume']) {
      assert.deepEqual(parse({ kind, action, batchId, seq: 1 }), [true, true]);
      assert.deepEqual(parse({ kind, action, batchId }), [false, false]);
      assert.deepEqual(parse({ kind, action, batchId, seq: 0 }), [false, false]);
      assert.deepEqual(parse({ kind, action, batchId: 'holiday-photos', seq: 1 }), [false, false]);
    }
    assert.deepEqual(parse({ kind, action: 'use-relay', note: 'x' }), [false, false]);
    assert.deepEqual(parse({ kind, action: 'anything' }), [false, false]);
  });
});
