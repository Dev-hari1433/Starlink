import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Sha256Hasher } from '../src/lib/sha256.js';

function nodeSha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

describe('Sha256Hasher', () => {
  it('matches NIST vectors for empty, short, and multi-block messages', () => {
    const cases = [
      '',
      'abc',
      'a'.repeat(55),
      'a'.repeat(56),
      'a'.repeat(63),
      'a'.repeat(64),
      'a'.repeat(65),
      'a'.repeat(128),
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
    ];
    for (const input of cases) {
      const bytes = new TextEncoder().encode(input);
      const hasher = new Sha256Hasher();
      hasher.update(bytes);
      assert.equal(hasher.digestHex(), nodeSha256(bytes), `mismatch for len=${bytes.length}`);
    }
  });

  it('streams arbitrary chunk splits identically to one-shot SHA-256', () => {
    const payload = new Uint8Array(200_013);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = (i * 31 + 17) & 0xff;
    }

    const hasher = new Sha256Hasher();
    const chunkSizes = [1, 7, 63, 64, 65, 1024, 65536, 13, 32768];
    let offset = 0;
    let step = 0;
    while (offset < payload.length) {
      const end = Math.min(offset + chunkSizes[step % chunkSizes.length], payload.length);
      hasher.update(payload.subarray(offset, end));
      offset = end;
      step += 1;
    }

    assert.equal(hasher.digestHex(), nodeSha256(payload));
  });

  it('supports checkpoint clone/restore without mutating saved snapshot', () => {
    const payload = new Uint8Array(10_000);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = (i * 19 + 3) & 0xff;
    }

    const hasher = new Sha256Hasher();
    hasher.update(payload.subarray(0, 4_123));
    const snapshot = hasher.snapshot();

    // Advance original down a divergent path
    hasher.update(new Uint8Array([99, 98, 97]));
    assert.notEqual(hasher.digestHex(), nodeSha256(payload));

    // Restore snapshot and finish true payload
    const restored = Sha256Hasher.fromSnapshot(snapshot);
    restored.update(payload.subarray(4_123, 7_777));
    restored.update(payload.subarray(7_777));
    assert.equal(restored.digestHex(), nodeSha256(payload));
  });

  it('allows digestHex without destroying internal state for further updates', () => {
    const a = new TextEncoder().encode('hello ');
    const b = new TextEncoder().encode('world');
    const combined = new TextEncoder().encode('hello world');

    const hasher = new Sha256Hasher();
    hasher.update(a);
    assert.equal(hasher.digestHex(), nodeSha256(a));

    hasher.update(b);
    assert.equal(hasher.digestHex(), nodeSha256(combined));
  });
});
