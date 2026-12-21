import { defineConfig } from '@playwright/test';

const target = process.env.E2E_TARGET === 'worker' ? 'worker' : 'node';
const isWorker = target === 'worker';
const baseURL = isWorker ? 'http://127.0.0.1:8787' : 'http://127.0.0.1:5173';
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
  webServer: isWorker
    ? {
        command: 'npx wrangler dev --local --ip 127.0.0.1 --port 8787 --show-interactive-dev-session=false',
        cwd: 'cloudflare',
        url: 'http://127.0.0.1:8787/health',
        reuseExistingServer: !process.env.CI,
        timeout: 90_000,
        stdout: 'pipe',
        stderr: 'pipe',
      }
    : [
        {
          command: 'npx tsx server/src/index.ts',
          url: 'http://127.0.0.1:3001/health',
          reuseExistingServer: !process.env.CI,
          timeout: 60_000,
          stdout: 'pipe',
          stderr: 'pipe',
          env: {
            ...process.env,
            PORT: '3001',
            HOST: '127.0.0.1',
            ALLOWED_ORIGINS: '*',
          },
        },
        {
          command: 'npm run dev --workspace=client -- --host 127.0.0.1 --port 5173 --strictPort',
          url: 'http://127.0.0.1:5173/',
          reuseExistingServer: !process.env.CI,
          timeout: 60_000,
          stdout: 'pipe',
          stderr: 'pipe',
        },
      ],
});
