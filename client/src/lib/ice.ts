import type { NetworkMode } from '../types/protocol.js';
import { resolveSignalingHttpBase } from './signaling-client.js';

export const DEFAULT_STUN_URLS = [
  'stun:stun.cloudflare.com:3478',
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
] as const;

export interface ServerIceConfigResponse {
  iceServers: RTCIceServer[];
  turnEnabled: boolean;
  cloudPipeEnabled: boolean;
  maxLanes: number;
  ttlSeconds: number;
}

let cachedServerIceConfig: { data: ServerIceConfigResponse; expiresAt: number } | null = null;

export function clearCachedServerIceConfig(): void {
  cachedServerIceConfig = null;
}

const ICE_URL_SCHEME_PATTERN = /^(stun|stuns|turn|turns):/i;
const BARE_STUN_HOST_PATTERN = /^[A-Za-z0-9.-]+(?::\d+)?$/;

function sanitizeIceUrls(urls: string | string[], defaultScheme: 'stun' | 'turn' = 'stun'): string[] {
  const rawList = Array.isArray(urls) ? urls : [urls];
  const out: string[] = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (ICE_URL_SCHEME_PATTERN.test(trimmed)) {
      out.push(trimmed);
    } else if (BARE_STUN_HOST_PATTERN.test(trimmed)) {
      out.push(`${defaultScheme}:${trimmed}`);
    }
  }
  return out;
}

function sanitizeIceServers(servers: RTCIceServer[]): RTCIceServer[] {
  const out: RTCIceServer[] = [];
  for (const server of servers) {
    if (!server || !server.urls) continue;
    const defaultScheme: 'stun' | 'turn' = server.username || server.credential ? 'turn' : 'stun';
    const urls = sanitizeIceUrls(server.urls, defaultScheme);
    if (urls.length === 0) continue;
    out.push({ ...server, urls: urls.length === 1 ? urls[0]! : urls });
  }
  return out;
}

/**
 * Fetches dynamic STUN/TURN configuration (including optional short-lived
 * Cloudflare Calls TURN credentials) from `/api/ice-config` without ever
 * exposing TURN API tokens to browser code.
 */
export async function fetchServerIceConfig(
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<ServerIceConfigResponse | null> {
  const now = Date.now();
  if (cachedServerIceConfig && cachedServerIceConfig.expiresAt > now) {
    return cachedServerIceConfig.data;
  }
  if (typeof fetchImpl !== 'function') return null;
  try {
    const res = await fetchImpl(`${resolveSignalingHttpBase()}/api/ice-config`, {
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const json = (await res.json()) as Partial<ServerIceConfigResponse>;
    if (!Array.isArray(json.iceServers)) return null;
    const iceServers = sanitizeIceServers(json.iceServers);
    if (iceServers.length === 0) return null;
    const data: ServerIceConfigResponse = {
      iceServers,
      turnEnabled: json.turnEnabled === true,
      cloudPipeEnabled: json.cloudPipeEnabled !== false,
      maxLanes: typeof json.maxLanes === 'number' && json.maxLanes > 0 ? json.maxLanes : 8,
      ttlSeconds: typeof json.ttlSeconds === 'number' && json.ttlSeconds >= 0 ? json.ttlSeconds : 0,
    };
    const cacheMs = Math.max(60_000, Math.min(data.ttlSeconds * 1000 || 300_000, 25 * 60 * 1000));
    cachedServerIceConfig = { data, expiresAt: now + cacheMs };
    return data;
  } catch {
    return null;
  }
}

export interface IceEnvConfig {
  stunUrls?: string;
  turnUrl?: string;
  turnUsername?: string;
  turnCredential?: string;
}

const CANDIDATE_TYPE_PATTERN = /\btyp\s+(host|srflx|prflx|relay)\b/i;

function splitUrls(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function readIceEnv(): IceEnvConfig {
  const env = import.meta.env ?? {};
  return {
    stunUrls: env.VITE_STUN_URLS,
    turnUrl: env.VITE_TURN_URL,
    turnUsername: env.VITE_TURN_USERNAME,
    turnCredential: env.VITE_TURN_CREDENTIAL,
  };
}

export function buildRtcConfiguration(
  mode: NetworkMode,
  env: IceEnvConfig = readIceEnv(),
  serverIceServers?: RTCIceServer[] | null,
  isAuxiliary = false,
): RTCConfiguration {
  const poolSize = isAuxiliary ? 2 : 4;
  if (mode === 'lan') {
    return {
      iceServers: [],
      iceTransportPolicy: 'all',
      iceCandidatePoolSize: poolSize,
    };
  }

  const configuredStun = splitUrls(env.stunUrls);
  const iceServers: RTCIceServer[] = [];

  if (serverIceServers && serverIceServers.length > 0) {
    iceServers.push(...sanitizeIceServers(serverIceServers));
  }
  if (iceServers.length === 0) {
    const stunUrls = configuredStun.length > 0 ? sanitizeIceUrls(configuredStun, 'stun') : [...DEFAULT_STUN_URLS];
    iceServers.push({ urls: stunUrls.length > 0 ? stunUrls : [...DEFAULT_STUN_URLS] });
  }

  const turnUrls = sanitizeIceUrls(splitUrls(env.turnUrl), 'turn');
  if (turnUrls.length > 0) {
    const turnServer: RTCIceServer = { urls: turnUrls };
    if (env.turnUsername?.trim()) {
      turnServer.username = env.turnUsername.trim();
    }
    if (env.turnCredential?.trim()) {
      turnServer.credential = env.turnCredential.trim();
    }
    iceServers.push(turnServer);
  }

  return {
    iceServers,
    iceTransportPolicy: 'all',
    iceCandidatePoolSize: poolSize,
  };
}

let answererCertificate: RTCCertificate | null = null;
let answererCertificatePending = false;

/**
 * One certificate for every connection this device answers. Without it each connection makes its
 * own in the background, and when many open at once Chromium sometimes answers before that one is
 * in place ("Fingerprint provided but no identity available"), which breaks the connection for good.
 * Returns null until the first one is ready. Only the answering side may share a certificate:
 * the receiver tells a rebuilt connection from an old one by the certificate in the offer.
 */
export function getAnswererCertificate(): RTCCertificate | null {
  if (answererCertificate && answererCertificate.expires > Date.now() + 86_400_000) {
    return answererCertificate;
  }
  if (!answererCertificatePending && typeof RTCPeerConnection !== 'undefined' &&
    typeof RTCPeerConnection.generateCertificate === 'function') {
    answererCertificatePending = true;
    RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' } as EcKeyGenParams)
      .then((certificate) => {
        answererCertificate = certificate;
      })
      .catch(() => {
        // Each connection then makes its own.
      })
      .finally(() => {
        answererCertificatePending = false;
      });
  }
  return null;
}

export function extractCandidateType(
  candidateStr: string,
  explicitType?: RTCIceCandidateType | null,
): RTCIceCandidateType | null {
  if (explicitType) return explicitType;
  if (!candidateStr) return null;
  const match = CANDIDATE_TYPE_PATTERN.exec(candidateStr);
  return match ? (match[1].toLowerCase() as RTCIceCandidateType) : null;
}

export function isAllowedCandidate(
  mode: NetworkMode,
  candidate: { candidate: string; type?: RTCIceCandidateType | null },
): boolean {
  const type = extractCandidateType(candidate.candidate, candidate.type);
  if (!type) return false;
  if (mode === 'lan') {
    return type === 'host';
  }
  return true;
}

/**
 * Defense-in-depth for LAN mode: removes any non-host a=candidate lines
 * that a browser may have bundled directly into the SDP string.
 */
export function filterSdpCandidates(mode: NetworkMode, sdp: string): string {
  if (mode === 'wan') return sdp;
  const lineEnding = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);
  const filtered = lines.filter((line) => {
    if (!line.startsWith('a=candidate:')) return true;
    return extractCandidateType(line) === 'host';
  });
  return filtered.join(lineEnding);
}
