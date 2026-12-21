import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import basicSsl from '@vitejs/plugin-basic-ssl';

export default defineConfig(({ mode }) => {
  const useHttps = process.env.VITE_HTTPS === 'true' || mode === 'https';

  return {
    plugins: [
      react(),
      tailwindcss(),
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
      port: 5173,
      proxy: {
        '/ws': {
          target: 'ws://127.0.0.1:3001',
          ws: true,
          secure: false,
          changeOrigin: true,
        },
        '/lan-stream': {
          target: 'ws://127.0.0.1:3001',
          ws: true,
          secure: false,
          changeOrigin: true,
        },
        '/stream': {
          target: 'ws://127.0.0.1:3001',
          ws: true,
          secure: false,
          changeOrigin: true,
        },
        '/api/ice-config': {
          target: 'http://127.0.0.1:3001',
          secure: false,
          changeOrigin: true,
        },
        '/api/lan-ip': {
          target: 'http://127.0.0.1:3001',
          secure: false,
          changeOrigin: true,
        },
        '/health': {
          target: 'http://127.0.0.1:3001',
          secure: false,
          changeOrigin: true,
        },
      },
    },
    preview: {
      host: true,
      allowedHosts: true,
      port: 4173,
      proxy: {
        '/ws': {
          target: 'ws://127.0.0.1:3001',
          ws: true,
          secure: false,
          changeOrigin: true,
        },
        '/lan-stream': {
          target: 'ws://127.0.0.1:3001',
          ws: true,
          secure: false,
          changeOrigin: true,
        },
        '/stream': {
          target: 'ws://127.0.0.1:3001',
          ws: true,
          secure: false,
          changeOrigin: true,
        },
        '/api/ice-config': {
          target: 'http://127.0.0.1:3001',
          secure: false,
          changeOrigin: true,
        },
        '/api/lan-ip': {
          target: 'http://127.0.0.1:3001',
          secure: false,
          changeOrigin: true,
        },
        '/health': {
          target: 'http://127.0.0.1:3001',
          secure: false,
          changeOrigin: true,
        },
      },
    },
  };
});
