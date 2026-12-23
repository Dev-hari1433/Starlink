import { expect, test } from '@playwright/test';
import {
  attachFileToSender,
  createPeerPair,
  ensureRandomBinaryFixture,
  MB,
  pairViaCodeWithSas,
} from './helpers.js';

// Opt-in: BENCH=1 npx playwright test speed.bench. Prints end-to-end app throughput.
test.skip(!process.env.BENCH, 'set BENCH=1 to run the speed benchmark');

const SIZE_MB = Number(process.env.BENCH_MB ?? 100);

for (const mode of ['wan', 'lan'] as const) {
  test(`app throughput (${mode})`, async ({ browser, baseURL }) => {
    test.setTimeout(120_000);
    const file = ensureRandomBinaryFixture(`bench-${SIZE_MB}mb.bin`, SIZE_MB * MB);
    const pair = await createPeerPair(browser, { baseURL: baseURL! });
    try {
      await pairViaCodeWithSas(pair.senderPage, pair.receiverPage, mode);
      await attachFileToSender(pair.senderPage, file.filePath);
      await pair.senderPage.getByRole('button', { name: /Send 1 Item/i }).click();
      const accept = pair.receiverPage.getByRole('button', { name: /Accept & Save/i });
      await accept.waitFor({ timeout: 30_000 });
      const start = Date.now();
      await accept.click();
      await expect(pair.receiverPage.getByText(/SHA-256 Verified/i).first()).toBeVisible({
        timeout: 90_000,
      });
      const seconds = (Date.now() - start) / 1000;
      console.log(
        `[BENCH] ${mode}: ${((file.size * 8) / seconds / 1e6).toFixed(0)} Mbps (${seconds.toFixed(1)} s, ${SIZE_MB} MB)`,
      );
    } finally {
      await pair.close();
    }
  });
}
