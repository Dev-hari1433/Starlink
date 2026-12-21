import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ROOM_ID_ALPHABET,
  ROOM_ID_LENGTH,
  generateRoomId,
  isValidRoomId,
  normalizeRoomId,
} from '../src/room-id.js';

describe('room-id', () => {
  it('generates 6-character uppercase IDs excluding confusing characters', () => {
    const forbidden = ['0', 'O', 'o', '1', 'I', 'i', 'l'];
    for (let i = 0; i < 200; i++) {
      const id = generateRoomId();
      assert.equal(id.length, ROOM_ID_LENGTH);
      assert.equal(id, id.toUpperCase());
      assert.equal(isValidRoomId(id), true);
      for (const ch of forbidden) {
        assert.equal(id.includes(ch), false, `roomId ${id} must not contain ${ch}`);
      }
      for (const ch of id) {
        assert.equal(ROOM_ID_ALPHABET.includes(ch), true);
      }
    }
  });

  it('normalizes whitespace and casing', () => {
    assert.equal(normalizeRoomId('  ab2c9k  '), 'AB2C9K');
  });

  it('rejects malformed or ambiguous room IDs', () => {
    assert.equal(isValidRoomId(''), false);
    assert.equal(isValidRoomId('ABCDE'), false);
    assert.equal(isValidRoomId('ABCDEFG'), false);
    assert.equal(isValidRoomId('AB0DEF'), false);
    assert.equal(isValidRoomId('ABODEF'), false);
    assert.equal(isValidRoomId('AB1DEF'), false);
    assert.equal(isValidRoomId('ABIDEF'), false);
    assert.equal(isValidRoomId('ABlDEF'), false);
    assert.equal(isValidRoomId('abcdef'), false);
    assert.equal(isValidRoomId('AB-DEF'), false);
  });

  it('maps byte values deterministically without bias when rng is injected', () => {
    const id = generateRoomId((size) => new Uint8Array(Array.from({ length: size }, (_, i) => i)));
    assert.equal(id, ROOM_ID_ALPHABET.slice(0, ROOM_ID_LENGTH));
  });
});
