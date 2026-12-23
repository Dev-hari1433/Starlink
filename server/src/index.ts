import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ROOM_TTL_MS } from './room-store.js';
import {
  DEFAULT_MAX_PAYLOAD_BYTES,
  createSignalingServer,
} from './signaling-server.js';

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const port = parsePositiveInt(process.env.PORT, 3001);
const host = process.env.HOST?.trim() || '0.0.0.0';
const roomTtlMs = parsePositiveInt(process.env.ROOM_TTL_MS, DEFAULT_ROOM_TTL_MS);
const maxPayloadBytes = parsePositiveInt(process.env.MAX_PAYLOAD_BYTES, DEFAULT_MAX_PAYLOAD_BYTES);
const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const enableCloudPipe = process.env.ENABLE_CLOUD_PIPE?.trim().toLowerCase() !== 'false';
const defaultStunUrls = (process.env.STUN_URLS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const cloudflareTurnKeyId = process.env.CLOUDFLARE_TURN_KEY_ID?.trim() || undefined;
const cloudflareTurnApiToken = process.env.CLOUDFLARE_TURN_API_TOKEN?.trim() || undefined;

const defaultClientDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../client/dist',
);
const staticDir = process.env.STATIC_DIR?.trim() || defaultClientDir;

const server = createSignalingServer({
  port,
  host,
  roomTtlMs,
  maxPayloadBytes,
  allowedOrigins,
  enableCloudPipe,
  relayUrl: process.env.RELAY_URL,
  relaySecret: process.env.RELAY_SECRET,
  ...(fs.existsSync(path.join(staticDir, 'index.html')) ? { staticDir } : {}),
  ...(defaultStunUrls.length > 0 ? { defaultStunUrls } : {}),
  cloudflareTurnKeyId,
  cloudflareTurnApiToken,
});

await server.start();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`[signaling] received ${signal}, shutting down...`);
  await server.close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
