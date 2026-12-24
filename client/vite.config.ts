import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import basicSsl from '@vitejs/plugin-basic-ssl';
import { createSignalingServer, type UpgradeTarget } from '../server/src/signaling-server.js';

/**
 * Runs the signaling and LAN stream server inside Vite. Proxying it from a second
 * process cost half of the LAN throughput, and sharing one origin also lets phones
 * reuse the certificate exception they already accepted.
 */
function starlinkServer(): Plugin {
  const mount = (server: {
    httpServer: unknown;
    middlewares: {
      use(fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void): unknown;
    };
  }): void => {
    if (!server.httpServer) return;
    const signaling = createSignalingServer({
      relayUrl: process.env.RELAY_URL,
      relaySecret: process.env.RELAY_SECRET,
    });
    signaling.attach(server.httpServer as UpgradeTarget);
    server.middlewares.use((req, res, next) => {
      if (signaling.ownsPath((req.url ?? '/').split('?')[0]!)) signaling.handleRequest(req, res);
      else next();
    });
  };
  return { name: 'starlink-server', configureServer: mount, configurePreviewServer: mount };
}

export default defineConfig(({ mode }) => {
  const useHttps = process.env.VITE_HTTPS === 'true' || mode === 'https';

  return {
    plugins: [
      react(),
      tailwindcss(),
      starlinkServer(),
      ...(useHttps ? [basicSsl()] : []),
    ],
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined;
            if (id.includes('react-dom') || id.includes('/react/') || id.includes('\\react\\')) {
              return 'react-vendor';
            }
            if (id.includes('motion') || id.includes('framer-motion')) {
              return 'motion-vendor';
            }
            if (id.includes('lucide-react')) {
              return 'icons-vendor';
            }
            return undefined;
          },
        },
      },
    },
    server: {
      host: true,
      allowedHosts: true,
      port: Number(process.env.PORT) || 5173,
    },
    preview: {
      host: true,
      allowedHosts: true,
      port: 4173,
    },
  };
});
