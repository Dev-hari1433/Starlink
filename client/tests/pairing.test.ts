import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildShareUrl,
  isValidRoomId,
  normalizeRoomId,
  parsePairingInput,
  parsePairingLocation,
} from '../src/lib/pairing.js';
import { bytesToBase64Url, generateSessionSecret, LEGACY_SECRET_BYTE_LENGTH } from '../src/lib/crypto.js';

describe('pairing', () => {
  it('builds compact share URLs (<= 95 chars on typical trycloudflare.com origin) with secret only in hash', () => {
    const secret = generateSessionSecret();
    assert.equal(secret.length, 22);
    const url = buildShareUrl('https://fast-blue-otter.trycloudflare.com', '7wjlk9', 'wan', secret);
    assert.equal(url, `https://fast-blue-otter.trycloudflare.com/r/7WJLK9?m=w#${secret}`);
    assert.ok(url.length <= 95, `expected compact QR URL <= 95 chars, got ${url.length}`);

    const lanUrl = buildShareUrl('https://drop.example.com', 'ab2c9k', 'lan', secret);
    assert.equal(lanUrl, `https://drop.example.com/r/AB2C9K?m=l#${secret}`);

    const parsed = new URL(lanUrl);
    assert.equal(parsed.pathname, '/r/AB2C9K');
    assert.equal(parsed.searchParams.get('m'), 'l');
    assert.equal(parsed.search.includes(secret), false);
    assert.equal(parsed.hash, `#${secret}`);
  });

  it('parses both compact (?m=w|l) and legacy (?mode=wan|lan) deep links and secrets', () => {
    const compactSecret = generateSessionSecret();
    const legacySecret = bytesToBase64Url(new Uint8Array(LEGACY_SECRET_BYTE_LENGTH).fill(42));

    assert.deepEqual(parsePairingLocation('/r/7wjlk9', '?m=w', `#${compactSecret}`), {
      roomId: '7WJLK9',
      mode: 'wan',
      secret: compactSecret,
      modeExplicit: true,
    });
    assert.deepEqual(parsePairingLocation('/r/ab2c9k', '?mode=lan', `#${legacySecret}`), {
      roomId: 'AB2C9K',
      mode: 'lan',
      secret: legacySecret,
      modeExplicit: true,
    });
  });

  it('defaults mode to wan with modeExplicit: false when query parameter is absent or unknown', () => {
    const secret = generateSessionSecret();
    const missing = parsePairingLocation('/r/AB2C9K', '', `#${secret}`);
    assert.equal(missing?.mode, 'wan');
    assert.equal(missing?.modeExplicit, false);

    const unknown = parsePairingLocation('/r/AB2C9K', '?mode=other', `#${secret}`);
    assert.equal(unknown?.mode, 'wan');
    assert.equal(unknown?.modeExplicit, false);
  });

  it('returns null secret when hash fragment is absent or invalid', () => {
    assert.deepEqual(parsePairingLocation('/r/AB2C9K', '?m=l', ''), {
      roomId: 'AB2C9K',
      mode: 'lan',
      secret: null,
      modeExplicit: true,
    });
    assert.deepEqual(parsePairingLocation('/r/AB2C9K', '?mode=lan', '#too-short'), {
      roomId: 'AB2C9K',
      mode: 'lan',
      secret: null,
      modeExplicit: true,
    });
  });

  it('returns null for non-pairing routes or invalid room IDs', () => {
    assert.equal(parsePairingLocation('/', '', ''), null);
    assert.equal(parsePairingLocation('/r/000OOO', '', ''), null);
    assert.equal(isValidRoomId(normalizeRoomId('  k2m 9pq ')), true);
  });

  it('unifies compact QR links, legacy pasted links with whitespace/smart quotes, and bare 6-char codes', () => {
    const secret = generateSessionSecret();
    const legacySecret = bytesToBase64Url(new Uint8Array(LEGACY_SECRET_BYTE_LENGTH).fill(9));

    // Compact QR URL
    assert.deepEqual(
      parsePairingInput(`https://fluxdrop.app/r/7wjlk9?m=w#${secret}`),
      { roomId: '7WJLK9', mode: 'wan', secret, modeExplicit: true },
    );
    // Legacy pasted link with leading/trailing spaces, invisible zero-width char, and smart quotes
    assert.deepEqual(
      parsePairingInput(`  \u201C\u200Bhttps://fluxdrop.app/r/7WJLK9?mode=wan#${legacySecret}\u201D \n`),
      { roomId: '7WJLK9', mode: 'wan', secret: legacySecret, modeExplicit: true },
    );
    // Embedded inside chat text
    assert.deepEqual(
      parsePairingInput(`Open this: https://fluxdrop.app/r/7WJLK9?m=l#${secret}.`),
      { roomId: '7WJLK9', mode: 'lan', secret, modeExplicit: true },
    );
    // Relative path
    assert.deepEqual(
      parsePairingInput(`/r/AB2C9K?mode=wan#${secret}`),
      { roomId: 'AB2C9K', mode: 'wan', secret, modeExplicit: true },
    );
    // Standalone 6-character code (raw, spaced, dashed, lowercase)
    for (const rawCode of ['7WJLK9', '7wjlk9', '7WJ LK9', ' 7wj-lk9 ']) {
      assert.deepEqual(parsePairingInput(rawCode), {
        roomId: '7WJLK9',
        mode: 'wan',
        secret: null,
        modeExplicit: false,
      });
    }

    assert.equal(parsePairingInput('https://example.com/hello'), null);
    assert.equal(parsePairingInput('not a link'), null);
  });
});
