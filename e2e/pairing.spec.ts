import { expect, test } from '@playwright/test';
import {
  createPeerPair,
  pairViaCodeWithSas,
  pairViaShareUrl,
  readRoomCodeAndShareUrl,
  selectMode,
} from './helpers.js';

test.describe('Pairing', () => {
  test('9. Pairing: direct URL, pasted link, 6-char code + SAS, QR payload', async ({
    browser,
    baseURL,
  }) => {
    // 7a. Direct share URL
    {
      const pair = await createPeerPair(browser, { baseURL: baseURL! });
      try {
        await pairViaShareUrl(pair.senderPage, pair.receiverPage, 'wan');
        pair.assertAllClean('Pairing a (Direct share URL)');
      } finally {
        await pair.close();
      }
    }

    // 7b. Pasted link in Receive box
    {
      const pair = await createPeerPair(browser, { baseURL: baseURL! });
      try {
        await pair.senderPage.goto('/send');
        await selectMode(pair.senderPage, 'wan');
        await pair.senderPage.getByRole('button', { name: /Create Share Link & QR/i }).click();
        const { shareUrl } = await readRoomCodeAndShareUrl(pair.senderPage);

        await pair.receiverPage.goto('/receive');
        await pair.receiverPage.getByPlaceholder(/7WJLK9 or paste share link/i).fill(shareUrl);
        await expect(pair.receiverPage.getByText(/Connected — waiting for files/i)).toBeVisible({
          timeout: 25_000,
        });
        pair.assertAllClean('Pairing b (Pasted link)');
      } finally {
        await pair.close();
      }
    }

    // 7c. 6-char code + 4-digit SAS approval
    {
      const pair = await createPeerPair(browser, { baseURL: baseURL! });
      try {
        await pairViaCodeWithSas(pair.senderPage, pair.receiverPage, 'wan');
        pair.assertAllClean('Pairing c (6-char code + SAS)');
      } finally {
        await pair.close();
      }
    }

    // 7d. QR SVG payload format & QR scanner modal open/close fallback
    {
      const pair = await createPeerPair(browser, { baseURL: baseURL! });
      try {
        await pair.senderPage.goto('/send');
        await selectMode(pair.senderPage, 'wan');
        await pair.senderPage.getByRole('button', { name: /Create Share Link & QR/i }).click();
        const { roomId, shareUrl } = await readRoomCodeAndShareUrl(pair.senderPage);

        // Confirm QR code SVG is rendered with clean dimensions & high-contrast frame.
        const qrSvg = pair.senderPage.locator('svg[width="240"][height="240"]').first();
        await expect(qrSvg, 'QR SVG (240x240) must be visible').toBeVisible();
        const qrBox = await qrSvg.boundingBox();
        expect(qrBox, 'QR SVG boundingBox must exist').not.toBeNull();
        expect(qrBox!.width).toBeGreaterThanOrEqual(200);
        expect(qrBox!.height).toBeGreaterThanOrEqual(200);

        const parsedUrl = new URL(shareUrl);
        expect(parsedUrl.pathname).toBe(`/r/${roomId}`);
        expect(parsedUrl.searchParams.get('m')).toBe('w');
        expect(parsedUrl.hash.length).toBeGreaterThan(8);

        // Open QR scanner modal on receiver and cleanly return to code input.
        await pair.receiverPage.goto('/receive');
        await pair.receiverPage.getByRole('button', { name: /Scan QR Code/i }).click();
        await expect(pair.receiverPage.getByRole('dialog', { name: /Scan QR code/i })).toBeVisible();
        await pair.receiverPage
          .getByRole('button', { name: /Enter 6-character code instead/i })
          .click();
        await expect(pair.receiverPage.getByRole('dialog', { name: /Scan QR code/i })).toBeHidden();

        pair.assertAllClean('Pairing d (QR payload & modal)');
      } finally {
        await pair.close();
      }
    }
  });
});
