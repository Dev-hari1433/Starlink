/** Must stay in step with `relay/src/token.ts`, which verifies these tickets. */
export async function mintRelayTicket(
  secret: string,
  roomId: string,
  expiresAtSec: number,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, encoder.encode(`relay-v1|${roomId}|${expiresAtSec}`)),
  );
  const base64 = btoa(String.fromCharCode(...signature));
  const base64Url = base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${expiresAtSec}.${base64Url}`;
}
