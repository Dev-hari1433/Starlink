import type { PeerRole } from '../types/protocol.js';

export const SECRET_BYTE_LENGTH = 16; // 128-bit compact secret (22 base64url chars)
export const LEGACY_SECRET_BYTE_LENGTH = 32; // 256-bit legacy secret (43 base64url chars)
export const NONCE_BYTE_LENGTH = 32;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const ECDH_DERIVE_DOMAIN = new TextEncoder().encode('fluxdrop-ecdh-session-v1');
const SAS_DOMAIN = new TextEncoder().encode('fluxdrop-sas-v1|');
const textEncoder = new TextEncoder();

function getCrypto(): Crypto {
  if (!globalThis.crypto || !globalThis.crypto.subtle) {
    throw new Error(
      'Web Crypto API is unavailable. Open this app on HTTPS or localhost.',
    );
  }
  return globalThis.crypto;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(value: string): Uint8Array {
  if (!value || !BASE64URL_PATTERN.test(value)) {
    throw new Error('Invalid base64url string.');
  }
  const paddedLength = value.length + ((4 - (value.length % 4)) % 4);
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(paddedLength, '=');
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function generateSessionSecret(): string {
  const bytes = new Uint8Array(SECRET_BYTE_LENGTH);
  getCrypto().getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function generateNonce(): string {
  const bytes = new Uint8Array(NONCE_BYTE_LENGTH);
  getCrypto().getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function isValidSessionSecret(secret: string): boolean {
  try {
    const len = base64UrlToBytes(secret).length;
    return len === SECRET_BYTE_LENGTH || len === LEGACY_SECRET_BYTE_LENGTH;
  } catch {
    return false;
  }
}

export interface AuthTranscriptParams {
  roomId: string;
  role: PeerRole;
  challengerNonce: string;
  responderNonce: string;
}

export function buildAuthTranscript(params: AuthTranscriptParams): Uint8Array {
  const canonical = `p2p-share-v1|${params.role}|${params.roomId}|${params.challengerNonce}|${params.responderNonce}`;
  return textEncoder.encode(canonical);
}

async function importHmacKey(secretBase64Url: string, usages: KeyUsage[]): Promise<CryptoKey> {
  const keyBytes = base64UrlToBytes(secretBase64Url);
  if (keyBytes.length !== SECRET_BYTE_LENGTH && keyBytes.length !== LEGACY_SECRET_BYTE_LENGTH) {
    throw new Error('Session secret must be 128 or 256 bits.');
  }
  return getCrypto().subtle.importKey(
    'raw',
    toArrayBuffer(keyBytes),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usages,
  );
}

export async function computeAuthMac(
  secretBase64Url: string,
  params: AuthTranscriptParams,
): Promise<string> {
  const key = await importHmacKey(secretBase64Url, ['sign']);
  const signature = await getCrypto().subtle.sign(
    'HMAC',
    key,
    toArrayBuffer(buildAuthTranscript(params)),
  );
  return bytesToBase64Url(new Uint8Array(signature));
}

/**
 * Uses Web Crypto subtle.verify so MAC comparison runs in constant time.
 */
export async function verifyAuthMac(
  secretBase64Url: string,
  params: AuthTranscriptParams,
  macBase64Url: string,
): Promise<boolean> {
  try {
    const signature = base64UrlToBytes(macBase64Url);
    if (signature.length !== 32) return false;
    const key = await importHmacKey(secretBase64Url, ['verify']);
    return await getCrypto().subtle.verify(
      'HMAC',
      key,
      toArrayBuffer(signature),
      toArrayBuffer(buildAuthTranscript(params)),
    );
  } catch {
    return false;
  }
}

/**
 * Generates an ephemeral ECDH P-256 keypair for zero-knowledge 6-character code joins.
 */
export async function generateEcdhKeyPair(): Promise<CryptoKeyPair> {
  return getCrypto().subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits'],
  );
}

export async function exportEcdhPublicKey(publicKey: CryptoKey): Promise<string> {
  const raw = await getCrypto().subtle.exportKey('raw', publicKey);
  return bytesToBase64Url(new Uint8Array(raw));
}

/**
 * Derives a fresh 256-bit base64url session secret bound to the roomId via SHA-256
 * so the signaling server never knows the agreed key.
 */
export async function deriveEcdhSharedSecret(
  privateKey: CryptoKey,
  peerPublicKeyB64: string,
  roomId: string,
): Promise<string> {
  const peerRaw = base64UrlToBytes(peerPublicKeyB64);
  if (peerRaw.length !== 65 || peerRaw[0] !== 0x04) {
    throw new Error('Invalid ECDH P-256 public key.');
  }
  const peerPublicKey = await getCrypto().subtle.importKey(
    'raw',
    toArrayBuffer(peerRaw),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const sharedBits = await getCrypto().subtle.deriveBits(
    { name: 'ECDH', public: peerPublicKey },
    privateKey,
    256,
  );
  const roomBytes = textEncoder.encode(`|${roomId}`);
  const material = new Uint8Array(
    sharedBits.byteLength + ECDH_DERIVE_DOMAIN.byteLength + roomBytes.byteLength,
  );
  material.set(new Uint8Array(sharedBits), 0);
  material.set(ECDH_DERIVE_DOMAIN, sharedBits.byteLength);
  material.set(roomBytes, sharedBits.byteLength + ECDH_DERIVE_DOMAIN.byteLength);
  const digest = await getCrypto().subtle.digest('SHA-256', toArrayBuffer(material));
  return bytesToBase64Url(new Uint8Array(digest));
}

/**
 * Computes a human-readable 4-digit Short Authentication String (SAS) code
 * bound to the derived ECDH session secret and roomId for visual peer approval.
 */
export async function deriveSasCode(
  secretBase64Url: string,
  roomId: string,
): Promise<string> {
  const secretBytes = base64UrlToBytes(secretBase64Url);
  const roomBytes = textEncoder.encode(roomId);
  const input = new Uint8Array(SAS_DOMAIN.byteLength + roomBytes.byteLength + secretBytes.byteLength);
  input.set(SAS_DOMAIN, 0);
  input.set(roomBytes, SAS_DOMAIN.byteLength);
  input.set(secretBytes, SAS_DOMAIN.byteLength + roomBytes.byteLength);
  const digest = new Uint8Array(
    await getCrypto().subtle.digest('SHA-256', toArrayBuffer(input)),
  );
  const value = ((digest[0]! << 24) | (digest[1]! << 16) | (digest[2]! << 8) | digest[3]!) >>> 0;
  return String(value % 10_000).padStart(4, '0');
}
