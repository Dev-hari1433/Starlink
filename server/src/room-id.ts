import { randomBytes } from 'node:crypto';

/**
 * 32-character human-friendly alphabet excluding visually ambiguous
 * characters (0, O, o, 1, I, i, l). Because 32 is a power of 2,
 * masking each random byte with 0x1f avoids modulo bias.
 */
export const ROOM_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_ID_LENGTH = 6;

const ROOM_ID_PATTERN = new RegExp(`^[${ROOM_ID_ALPHABET}]{${ROOM_ID_LENGTH}}$`);

export function generateRoomId(
  randomBytesFn: (size: number) => Uint8Array = randomBytes,
): string {
  const bytes = randomBytesFn(ROOM_ID_LENGTH);
  let result = '';
  for (let i = 0; i < ROOM_ID_LENGTH; i++) {
    result += ROOM_ID_ALPHABET[bytes[i] & 0x1f];
  }
  return result;
}

export function normalizeRoomId(raw: string): string {
  return raw
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00A0]/g, '')
    .replace(/[\s\-_]+/g, '')
    .toUpperCase();
}

export function isValidRoomId(roomId: string): boolean {
  return ROOM_ID_PATTERN.test(roomId);
}
