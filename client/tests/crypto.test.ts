import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  LEGACY_SECRET_BYTE_LENGTH,
  SECRET_BYTE_LENGTH,
  base64UrlToBytes,
  bytesToBase64Url,
  computeAuthMac,
  deriveEcdhSharedSecret,
  deriveSasCode,
  exportEcdhPublicKey,
  generateEcdhKeyPair,
  generateNonce,
  generateSessionSecret,
  isValidSessionSecret,
  verifyAuthMac,
} from '../src/lib/crypto.js';

describe('crypto', () => {
  it('generates compact 128-bit (22-char) URL-safe secrets and accepts legacy 256-bit (43-char) secrets', () => {
    const secret = generateSessionSecret();
    assert.equal(isValidSessionSecret(secret), true);
    assert.equal(secret.length, 22);
    assert.equal(base64UrlToBytes(secret).length, SECRET_BYTE_LENGTH);
    assert.equal(/[+/=]/.test(secret), false);
    assert.notEqual(generateSessionSecret(), secret);

    const legacy = bytesToBase64Url(new Uint8Array(LEGACY_SECRET_BYTE_LENGTH).fill(7));
    assert.equal(legacy.length, 43);
    assert.equal(isValidSessionSecret(legacy), true);
  });

  it('round-trips base64url encoding and rejects malformed input', () => {
    const raw = new Uint8Array([0, 1, 250, 251, 252, 253, 254, 255]);
    const encoded = bytesToBase64Url(raw);
    assert.deepEqual(base64UrlToBytes(encoded), raw);
    assert.throws(() => base64UrlToBytes('not+valid/base64='));
    assert.equal(isValidSessionSecret('short'), false);
    assert.equal(isValidSessionSecret('bad!chars'), false);
  });

  it('computes and verifies HMAC-SHA256 mutual challenge-response bound to roomId, role, and nonces', async () => {
    const secret = generateSessionSecret();
    const otherSecret = generateSessionSecret();
    const challengerNonce = generateNonce();
    const responderNonce = generateNonce();

    const params = {
      roomId: 'AB2C9K',
      role: 'receiver' as const,
      challengerNonce,
      responderNonce,
    };

    const mac = await computeAuthMac(secret, params);
    assert.equal(await verifyAuthMac(secret, params, mac), true);
    assert.equal(await verifyAuthMac(otherSecret, params, mac), false);
    assert.equal(
      await verifyAuthMac(secret, { ...params, roomId: 'XY2C9K' }, mac),
      false,
    );
    assert.equal(
      await verifyAuthMac(secret, { ...params, role: 'sender' }, mac),
      false,
    );
    assert.equal(
      await verifyAuthMac(secret, { ...params, challengerNonce: generateNonce() }, mac),
      false,
    );
    assert.equal(await verifyAuthMac(secret, params, 'invalid!mac'), false);
  });

  it('derives identical ECDH P-256 session keys and matching 4-digit SAS codes on both peers', async () => {
    const senderPair = await generateEcdhKeyPair();
    const receiverPair = await generateEcdhKeyPair();
    const senderPub = await exportEcdhPublicKey(senderPair.publicKey);
    const receiverPub = await exportEcdhPublicKey(receiverPair.publicKey);

    const senderSecret = await deriveEcdhSharedSecret(senderPair.privateKey, receiverPub, '7WJLK9');
    const receiverSecret = await deriveEcdhSharedSecret(receiverPair.privateKey, senderPub, '7WJLK9');
    const wrongRoomSecret = await deriveEcdhSharedSecret(receiverPair.privateKey, senderPub, 'AB2C9K');

    assert.equal(senderSecret, receiverSecret);
    assert.notEqual(senderSecret, wrongRoomSecret);
    assert.equal(isValidSessionSecret(senderSecret), true);

    const senderSas = await deriveSasCode(senderSecret, '7WJLK9');
    const receiverSas = await deriveSasCode(receiverSecret, '7WJLK9');
    assert.match(senderSas, /^\d{4}$/);
    assert.equal(senderSas, receiverSas);
  });
});
