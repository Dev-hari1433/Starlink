import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_SIGNAL_LANE,
  generateRoomId,
  isValidRoomId,
  normalizeRoomId,
  parseClientMessage,
} from '../src/protocol.js';
import {
  DEFAULT_ROOM_TTL_MS,
  DEFAULT_SENDER_GRACE_MS,
  DurableRoomStore,
  MAX_FAILED_JOINS_PER_MIN,
} from '../src/room-store.js';
import { resolveSignalingHttpBase } from '../../client/src/lib/signaling-client.js';

describe('Cloudflare Worker signaling port', () => {
  it('generates valid 6-char room IDs and strictly enforces zero-knowledge message parsing', () => {
    const id = generateRoomId();
    assert.equal(id.length, 6);
    assert.equal(isValidRoomId(id), true);
    assert.equal(normalizeRoomId(' ab2-3cd '), 'AB23CD');
    assert.equal(MAX_SIGNAL_LANE, 7);

    const okLane7 = parseClientMessage(
      JSON.stringify({
        type: 'signal',
        roomId: 'AB23CD',
        lane: 7,
        signal: { kind: 'sdp', description: { type: 'offer', sdp: 'v=0\r\n' } },
      }),
    );
    assert.equal(okLane7.ok, true);

    const badLane8 = parseClientMessage(
      JSON.stringify({
        type: 'signal',
        roomId: 'AB23CD',
        lane: 8,
        signal: { kind: 'sdp', description: { type: 'offer', sdp: 'v=0\r\n' } },
      }),
    );
    assert.equal(badLane8.ok, false);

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
});
