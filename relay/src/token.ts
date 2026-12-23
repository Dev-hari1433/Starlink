import crypto from 'node:crypto';

/**
 * Relay tickets are minted by the signaling server once both peers have proven
 * knowledge of the session secret, and verified here with a shared HMAC key.
 * Format: `<expiresAtUnixSeconds>.<base64url HMAC-SHA256("relay-v1|room|expiry")>`.
 * The relay never learns the session secret, so it can only see ciphertext.
 */
const TICKET_PATTERN = /^(\d{10})\.([A-Za-z0-9_-]{43})$/;

function sign(secret: string, roomId: string, expiresAtSec: number): Buffer {
  return crypto
    .createHmac('sha256', secret)
    .update(`relay-v1|${roomId}|${expiresAtSec}`)
    .digest();
}

export function mintRelayTicket(secret: string, roomId: string, expiresAtSec: number): string {
  return `${expiresAtSec}.${sign(secret, roomId, expiresAtSec).toString('base64url')}`;
}

export function verifyRelayTicket(
  secret: string,
  roomId: string,
  ticket: string,
  nowMs: number = Date.now(),
): boolean {
  const match = TICKET_PATTERN.exec(ticket);
  if (!match) return false;
  const expiresAtSec = Number.parseInt(match[1]!, 10);
  if (expiresAtSec * 1000 <= nowMs) return false;
  const given = Buffer.from(match[2]!, 'base64url');
  const expected = sign(secret, roomId, expiresAtSec);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}
