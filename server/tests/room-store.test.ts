import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryRoomStore } from '../src/room-store.js';

describe('InMemoryRoomStore', () => {
  it('creates rooms with a 10-minute default TTL and retrieves them', () => {
    let now = 1_000_000;
    const store = new InMemoryRoomStore<string>({ now: () => now });
    const room = store.create('sender-1');

    assert.equal(room.roomId.length, 6);
    assert.equal(room.sender, 'sender-1');
    assert.equal(room.receiver, null);
    assert.equal(room.expiresAt, now + 10 * 60 * 1000);
    assert.equal(store.size(), 1);
    assert.equal(store.get(room.roomId)?.sender, 'sender-1');
  });

  it('enforces max 2 peers per room', () => {
    const store = new InMemoryRoomStore<string>();
    const room = store.create('sender-1');

    const second = store.join(room.roomId, 'receiver-1');
    assert.equal(second.ok, true);

    const third = store.join(room.roomId, 'intruder-1');
    assert.deepEqual(third, { ok: false, reason: 'full' });
  });

  it('returns not_found for unknown or expired rooms', () => {
    let now = 10_000;
    const store = new InMemoryRoomStore<string>({ ttlMs: 5_000, now: () => now });
    const room = store.create('sender-1');

    assert.deepEqual(store.join('ZZZZZZ', 'r1'), { ok: false, reason: 'not_found' });

    now = 15_001;
    assert.equal(store.get(room.roomId), undefined);
    assert.deepEqual(store.join(room.roomId, 'r1'), { ok: false, reason: 'not_found' });
  });

  it('cleans up expired rooms and returns them', () => {
    let now = 1_000;
    const store = new InMemoryRoomStore<string>({ ttlMs: 1_000, now: () => now });
    const r1 = store.create('s1');
    now = 1_500;
    const r2 = store.create('s2');

    now = 2_000;
    const expired = store.cleanupExpired();
    assert.deepEqual(
      expired.map((r) => r.roomId),
      [r1.roomId],
    );
    assert.equal(store.size(), 1);
    assert.equal(store.get(r2.roomId)?.sender, 's2');
  });

  it('tracks mutual auth verification and resets when receiver is evicted or leaves', () => {
    const store = new InMemoryRoomStore<string>();
    const room = store.create('sender-1');
    store.join(room.roomId, 'receiver-1');

    assert.equal(store.isFullyVerified(room.roomId), false);
    assert.equal(store.markVerified(room.roomId, 'receiver'), true);
    assert.equal(store.isFullyVerified(room.roomId), false);
    assert.equal(store.markVerified(room.roomId, 'sender'), true);
    assert.equal(store.isFullyVerified(room.roomId), true);

    const evicted = store.evictReceiver(room.roomId);
    assert.equal(evicted, 'receiver-1');
    assert.equal(store.isFullyVerified(room.roomId), false);
    assert.equal(store.get(room.roomId)?.receiver, null);
  });

  it('deletes room when sender leaves and notifies remaining receiver', () => {
    const store = new InMemoryRoomStore<string>();
    const room = store.create('sender-1');
    store.join(room.roomId, 'receiver-1');

    const result = store.removePeer(room.roomId, 'sender-1');
    assert.deepEqual(result, {
      roomDeleted: true,
      remainingPeer: 'receiver-1',
      role: 'sender',
    });
    assert.equal(store.size(), 0);
  });

  it('keeps room alive when receiver leaves and resets verification flags', () => {
    const store = new InMemoryRoomStore<string>();
    const room = store.create('sender-1');
    store.join(room.roomId, 'receiver-1');
    store.markVerified(room.roomId, 'receiver');
    store.markVerified(room.roomId, 'sender');

    const result = store.removePeer(room.roomId, 'receiver-1');
    assert.deepEqual(result, {
      roomDeleted: false,
      remainingPeer: 'sender-1',
      role: 'receiver',
    });
    assert.equal(store.size(), 1);
    assert.equal(store.isFullyVerified(room.roomId), false);
  });

  it('retries ID generation on collision', () => {
    let calls = 0;
    const store = new InMemoryRoomStore<string>({
      generateId: () => {
        calls += 1;
        return calls <= 2 ? 'AAAAAA' : 'BBBBBB';
      },
    });
    const first = store.create('s1');
    const second = store.create('s2');
    assert.equal(first.roomId, 'AAAAAA');
    assert.equal(second.roomId, 'BBBBBB');
  });

  it('keeps room alive during 60s sender grace window and supports resumeSender with matching token', () => {
    let now = 100_000;
    const store = new InMemoryRoomStore<string>({ now: () => now, senderGraceMs: 60_000 });
    const room = store.create('sender-1');
    store.join(room.roomId, 'receiver-1');

    const away = store.markSenderDisconnected(room.roomId);
    assert.equal(away?.senderOnline, false);

    // Wrong token rejected; valid token resumes seamlessly within 60s
    now = 130_000;
    assert.deepEqual(store.resumeSender(room.roomId, 'bad-token', 'sender-2'), {
      ok: false,
      reason: 'invalid_token',
    });
    const resumed = store.resumeSender(room.roomId, room.reconnectToken, 'sender-2');
    assert.equal(resumed.ok, true);
    if (resumed.ok) {
      assert.equal(resumed.room.sender, 'sender-2');
      assert.equal(resumed.room.senderOnline, true);
      assert.equal(resumed.room.receiver, 'receiver-1');
    }

    // Drop again and let grace window expire
    store.markSenderDisconnected(room.roomId);
    now = 190_001;
    assert.equal(store.get(room.roomId), undefined);
  });

  it('requires sender SAS approval before marking ecdh rooms fully verified', () => {
    const store = new InMemoryRoomStore<string>();
    const room = store.create('sender-1');
    store.join(room.roomId, 'receiver-1', 'ecdh');
    store.markVerified(room.roomId, 'sender');
    store.markVerified(room.roomId, 'receiver');
    assert.equal(store.isFullyVerified(room.roomId), false);
    assert.equal(store.ensureStreamToken(room.roomId), null);

    store.markSasApproved(room.roomId);
    assert.equal(store.isFullyVerified(room.roomId), true);
    assert.ok(store.ensureStreamToken(room.roomId));
  });
});
