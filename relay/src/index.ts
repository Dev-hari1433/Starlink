import fs from 'node:fs';
import { createRelayServer } from './relay-server.js';

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const env = process.env;
const certFile = env.WEBTRANSPORT_CERT_FILE?.trim();
const keyFile = env.WEBTRANSPORT_KEY_FILE?.trim();

const relay = createRelayServer({
  port: positiveInt(env.PORT, 8790),
  host: env.HOST?.trim() || '0.0.0.0',
  secret: env.RELAY_SECRET?.trim() ?? '',
  allowedOrigins: (env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()),
  maxRooms: positiveInt(env.MAX_ROOMS, 500),
  ...(env.ENABLE_WEBTRANSPORT?.trim().toLowerCase() === 'true'
    ? {
        webTransport: {
          port: positiveInt(env.WEBTRANSPORT_PORT, 4433),
          ...(env.WEBTRANSPORT_PUBLIC_HOST?.trim()
            ? { publicHost: env.WEBTRANSPORT_PUBLIC_HOST.trim() }
            : {}),
          ...(certFile && keyFile
            ? {
                certPem: fs.readFileSync(certFile, 'utf8'),
                keyPem: fs.readFileSync(keyFile, 'utf8'),
              }
            : {}),
        },
      }
    : {}),
});

await relay.start();

const stop = (): void => {
  void relay.close().then(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
