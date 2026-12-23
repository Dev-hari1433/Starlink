import { defineConfig } from '@playwright/test';

const target = process.env.E2E_TARGET === 'worker' ? 'worker' : 'node';
const isWorker = target === 'worker';
const baseURL = isWorker ? 'http://127.0.0.1:8787' : 'http://127.0.0.1:3001';
const RELAY_PORT = 8790;
const RELAY_HTTP = `http://127.0.0.1:${RELAY_PORT}`;
const RELAY_URL = `ws://127.0.0.1:${RELAY_PORT}`;
// A throwaway key shared by the two local test servers; it protects nothing.
const RELAY_SECRET = 'local-e2e-relay-secret';
const browserExecutablePath = process.env.E2E_BROWSER_PATH?.trim() || undefined;

export default defineConfig({
  testDir: './e2e',
  testMatch: /.*\.spec\.ts$/,
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 120_000,
  expect: {
    timeout: 15_000,
  },
  reporter: [
    ['list'],
    ['html', { outputFolder: 'playwright-report', open: 'never' }],
  ],
  outputDir: 'test-results',
  use: {
    baseURL,
    headless: true,
    acceptDownloads: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    launchOptions: {
      ...(browserExecutablePath ? { executablePath: browserExecutablePath } : {}),
      args: [
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        '--disable-dev-shm-usage',
        // Chromium hides local addresses behind mDNS names. Windows often fails to resolve
        // those between two contexts on one machine, which delays pairing at random.
        '--disable-features=WebRtcHideLocalIpsWithMdns',
      ],
    },
  },
  projects: [
    {
      name: isWorker ? 'chromium-worker' : 'chromium-node',
      use: {
        browserName: 'chromium',
      },
    },
  ],
  // The suite serves the production build, exactly as users get it, from one origin.
  webServer: [
    {
      command: 'npx tsx relay/src/index.ts',
      url: `${RELAY_HTTP}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: 'ignore',
      stderr: 'pipe',
      env: { ...process.env, PORT: String(RELAY_PORT), HOST: '127.0.0.1', RELAY_SECRET },
    },
    isWorker
      ? {
          command: `npx wrangler dev --local --ip 127.0.0.1 --port 8787 --show-interactive-dev-session=false --var RELAY_URL:${RELAY_URL} --var RELAY_SECRET:${RELAY_SECRET}`,
          cwd: 'cloudflare',
          url: 'http://127.0.0.1:8787/health',
          reuseExistingServer: false,
          timeout: 90_000,
          stdout: 'ignore',
          stderr: 'pipe',
        }
      : {
          command: 'npx tsx server/src/index.ts',
          url: 'http://127.0.0.1:3001/health',
          reuseExistingServer: false,
          timeout: 30_000,
          stdout: 'ignore',
          stderr: 'pipe',
          env: {
            ...process.env,
            PORT: '3001',
            HOST: '127.0.0.1',
            ALLOWED_ORIGINS: '*',
            RELAY_URL,
            RELAY_SECRET,
          },
        },
  ],
});
