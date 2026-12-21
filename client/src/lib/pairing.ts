import type { NetworkMode } from '../types/protocol.js';
import { isValidSessionSecret } from './crypto.js';

export const ROOM_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_ID_LENGTH = 6;

const ROOM_ID_PATTERN = new RegExp(`^[${ROOM_ID_ALPHABET}]{${ROOM_ID_LENGTH}}$`);
const ROOM_ROUTE_PATTERN = /^\/r\/([^/]+)\/?$/;
const EMBEDDED_URL_PATTERN = /(https?:\/\/[^\s<>"'`\u201C\u201D\u2018\u2019]+)/i;
const INVISIBLE_CHARS_PATTERN = /[\u200B-\u200D\u2060\uFEFF\u00A0]/g;
const SMART_QUOTES_PATTERN = /[\u201C\u201D\u2018\u2019"'`]/g;

export interface ParsedPairing {
  roomId: string;
  mode: NetworkMode;
  secret: string | null;
  modeExplicit?: boolean;
}

export interface PairingTarget {
  roomId: string;
  secret?: string | null;
  mode?: NetworkMode;
}

function stripInvisibleAndQuotes(raw: string): string {
  return raw
    .replace(INVISIBLE_CHARS_PATTERN, '')
    .replace(SMART_QUOTES_PATTERN, '')
    .trim();
}

function stripSurroundingPunctuation(raw: string): string {
  return raw
    .replace(/^[<([{\s]+/, '')
    .replace(/[>)\]}.,;:!\s]+$/, '');
}

export function normalizeRoomId(raw: string): string {
  return stripInvisibleAndQuotes(raw)
    .replace(/[\s\-_]+/g, '')
    .toUpperCase();
}

export function isValidRoomId(roomId: string): boolean {
  return ROOM_ID_PATTERN.test(roomId);
}

export function isPlainHttpLocalhost(
  locationLike: { protocol: string; hostname: string } = window.location,
): boolean {
  const host = locationLike.hostname.trim().toLowerCase();
  return (
    locationLike.protocol === 'http:' &&
    (host === 'localhost' || host === '127.0.0.1' || host === '[::1]')
  );
}

/**
 * Only rewrites `localhost` / `127.0.0.1` to a detected LAN IP when running over
 * HTTPS so plain-HTTP local dev never mints insecure `http://192.168.x.x` links
 * that disable browser disk streaming and Web Crypto.
 */
export function resolveShareOrigin(
  currentOrigin: string,
  lanIp?: string | null,
): string {
  const cleanOrigin = currentOrigin.replace(/\/+$/g, '');
  if (!lanIp) return cleanOrigin;
  try {
    const parsed = new URL(cleanOrigin);
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    if (!isLoopback || parsed.protocol !== 'https:') {
      return cleanOrigin;
    }
    const cleanIp = lanIp.trim();
    if (!cleanIp || !/^[0-9.]+$/.test(cleanIp)) {
      return cleanOrigin;
    }
    const portSuffix = parsed.port ? `:${parsed.port}` : '';
    return `${parsed.protocol}//${cleanIp}${portSuffix}`;
  } catch {
    return cleanOrigin;
  }
}

/**
 * Generates a compact share URL using `?m=l|w` and a 128-bit `#secret` fragment
 * so QR codes stay low-density and easy to scan across laptop webcams & phones.
 */
export function buildShareUrl(
  origin: string,
  roomId: string,
  mode: NetworkMode,
  secret: string,
): string {
  const normalizedId = normalizeRoomId(roomId);
  if (!isValidRoomId(normalizedId)) {
    throw new Error('Cannot build share URL with an invalid room ID.');
  }
  if (!isValidSessionSecret(secret)) {
    throw new Error('Cannot build share URL with an invalid session secret.');
  }
  const cleanOrigin = origin.replace(/\/+$/g, '');
  const compactMode = mode === 'lan' ? 'l' : 'w';
  return `${cleanOrigin}/r/${normalizedId}?m=${compactMode}#${secret}`;
}

export function parsePairingLocation(
  pathname: string,
  search: string,
  hash: string,
): ParsedPairing | null {
  const match = ROOM_ROUTE_PATTERN.exec(pathname.trim());
  if (!match) return null;

  let decodedSegment = match[1]!;
  try {
    decodedSegment = decodeURIComponent(decodedSegment);
  } catch {
    // Keep raw segment if percent-decoding fails.
  }
  const roomId = normalizeRoomId(decodedSegment);
  if (!isValidRoomId(roomId)) return null;

  const params = new URLSearchParams(search);
  const compactMode = params.get('m')?.trim().toLowerCase();
  const legacyMode = params.get('mode')?.trim().toLowerCase();

  let mode: NetworkMode = 'wan';
  let modeExplicit = false;
  if (compactMode === 'l' || compactMode === 'lan' || legacyMode === 'lan') {
    mode = 'lan';
    modeExplicit = true;
  } else if (compactMode === 'w' || compactMode === 'wan' || legacyMode === 'wan') {
    mode = 'wan';
    modeExplicit = true;
  }

  const rawHash = stripSurroundingPunctuation(stripInvisibleAndQuotes(hash));
  const rawSecret = rawHash.startsWith('#') ? rawHash.slice(1).trim() : rawHash;
  const secret = rawSecret && isValidSessionSecret(rawSecret) ? rawSecret : null;

  return { roomId, mode, secret, modeExplicit };
}

/**
 * Parses any pairing entry format:
 *  - Full URL (compact `?m=w#...` or legacy `?mode=wan#...`), even inside pasted message text
 *  - Relative `/r/<roomId>...#<secret>` path
 *  - Standalone 6-character code (case-insensitive, ignoring spaces/dashes like `7WJ LK9` / `7WJ-LK9`)
 */
export function parsePairingInput(raw: string): ParsedPairing | null {
  const cleaned = stripSurroundingPunctuation(stripInvisibleAndQuotes(raw));
  if (!cleaned) return null;

  // 1. Direct relative path `/r/...`
  if (cleaned.startsWith('/r/')) {
    return parseRelativePairingPath(cleaned);
  }

  // 2. Full URL (possibly surrounded by share-sheet text or newlines)
  const candidates: string[] = [cleaned];
  const embedded = EMBEDDED_URL_PATTERN.exec(cleaned);
  if (embedded?.[1]) {
    candidates.push(stripSurroundingPunctuation(embedded[1]));
  }
  if (/^[a-z0-9.-]+\/r\//i.test(cleaned)) {
    candidates.push(`https://${cleaned}`);
  }

  for (const candidate of candidates) {
    try {
      const url = new URL(candidate);
      const parsed = parsePairingLocation(url.pathname, url.search, url.hash);
      if (parsed) return parsed;
    } catch {
      // Try next candidate.
    }
  }

  // 3. Bare 6-character room code (ignoring spaces/dashes/underscores/case)
  const maybeCode = normalizeRoomId(cleaned);
  if (isValidRoomId(maybeCode) && !cleaned.includes('/') && !cleaned.includes(':')) {
    return {
      roomId: maybeCode,
      mode: 'wan',
      secret: null,
      modeExplicit: false,
    };
  }

  return null;
}

function parseRelativePairingPath(path: string): ParsedPairing | null {
  const hashIdx = path.indexOf('#');
  const hash = hashIdx >= 0 ? path.slice(hashIdx) : '';
  const beforeHash = hashIdx >= 0 ? path.slice(0, hashIdx) : path;
  const queryIdx = beforeHash.indexOf('?');
  const pathname = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
  const search = queryIdx >= 0 ? beforeHash.slice(queryIdx) : '';
  return parsePairingLocation(pathname, search, hash);
}
