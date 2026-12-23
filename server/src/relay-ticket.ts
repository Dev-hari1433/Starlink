import crypto from 'node:crypto';

/** Must stay in step with `relay/src/token.ts`, which verifies these tickets. */
export function mintRelayTicket(secret: string, roomId: string, expiresAtSec: number): string {
  const signature = crypto
    .createHmac('sha256', secret)
    .update(`relay-v1|${roomId}|${expiresAtSec}`)
    .digest('base64url');
  return `${expiresAtSec}.${signature}`;
}
