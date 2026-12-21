import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type WebSocketRoute } from '@playwright/test';
import {
  attachFileToSender,
  assertNoContradictoryStates,
  clickControlMidTransfer,
  createPeerPair,
  E2E_TARGET,
  ensureRandomBinaryFixture,
  ensureTestPngFixture,
  formatMetricLine,
  getOpfsStats,
  MB,
  monitorTransferUntilComplete,
  pairViaCodeWithSas,
  pairViaShareUrl,
  readDisplayedSpeedValue,
  readRoomCodeAndShareUrl,
  resolveScreenshotDir,
  selectMode,
  TARGET_25MB,
  verifyDownloadedFile,
  type FixtureFile,
} from './helpers.js';

let binary25Mb: FixtureFile;
let binary2Mb: FixtureFile;
let binary512Kb: FixtureFile;
let samplePng: FixtureFile;

test.beforeAll(() => {
  binary25Mb = ensureRandomBinaryFixture('random-25mb.bin', TARGET_25MB);
  binary2Mb = ensureRandomBinaryFixture('random-2mb.bin', 2 * MB);
  binary512Kb = ensureRandomBinaryFixture('mixed-sample.bin', 512 * 1024);
  samplePng = ensureTestPngFixture('screenshot-sample.png', 96, 96);
});

test.describe('Starlink Real-Browser E2E Suite', () => {
  test('1. Anywhere Mode: real 25 MB random binary transfer via 6-char code + SAS', async ({
    browser,
    baseURL,
  }) => {
    const pair = await createPeerPair(browser, { baseURL: baseURL! });
    try {
      const { roomId, sasCode } = await pairViaCodeWithSas(
        pair.senderPage,
        pair.receiverPage,
        'wan',
      );
      console.log(`[E2E] Scenario 1 paired room=${roomId} sas=${sasCode} target=${E2E_TARGET}`);

      await attachFileToSender(pair.senderPage, binary25Mb.filePath);
      await expect(pair.senderPage.getByRole('button', { name: /Send 1 Item/i })).toBeEnabled();

      const startTimeMs = Date.now();
      await pair.senderPage.getByRole('button', { name: /Send 1 Item/i }).click();

      await expect(pair.receiverPage.getByRole('button', { name: /Accept & Save/i })).toBeVisible({
        timeout: 20_000,
      });
      await pair.receiverPage.getByRole('button', { name: /Accept & Save/i }).click();

      const metrics = await monitorTransferUntilComplete(pair.senderPage, pair.receiverPage, {
        expectedFiles: 1,
        totalBytes: binary25Mb.size,
        startTimeMs,
        timeoutMs: 90_000,
        observedStreamLanes: pair.senderStreamLanes,
      });

      console.log(formatMetricLine('Scenario 1 (Anywhere 25MB)', metrics));

      expect(metrics.sawPositiveSpeed, 'Expected live speed > 0 B/s during transfer').toBe(true);
      expect(metrics.maxActiveLanes, 'Expected >= 2 active parallel lanes').toBeGreaterThanOrEqual(2);

      // Verify SHA-256 / Merkle verification badge on both Sender and Receiver.
      await expect(pair.senderPage.getByText(/SHA-256 Verified/i).first()).toBeVisible();
      await expect(pair.receiverPage.getByText(/SHA-256 Verified/i).first()).toBeVisible();

      // Trigger real download from OPFS and verify exact byte length + SHA-256.
      const downloadPromise = pair.receiverPage.waitForEvent('download');
      await pair.receiverPage.getByRole('link', { name: /^Save$/i }).click();
      const download = await downloadPromise;
      await verifyDownloadedFile(download, binary25Mb.size, binary25Mb.sha256, 'Scenario 1');

      pair.assertAllClean('Scenario 1 (Anywhere 25 MB)');
    } finally {
      await pair.close();
    }
  });

  test('2. Real Pause & Resume mid-transfer (25 MB) with zero false disconnect', async ({
    browser,
    baseURL,
  }) => {
    const pair = await createPeerPair(browser, { baseURL: baseURL! });
    try {
      await pairViaShareUrl(pair.senderPage, pair.receiverPage, 'wan');
      await attachFileToSender(pair.senderPage, binary25Mb.filePath);

      const startTimeMs = Date.now();
      await pair.senderPage.getByRole('button', { name: /Send 1 Item/i }).click();
      await expect(pair.receiverPage.getByRole('button', { name: /Accept & Save/i })).toBeVisible();
      await pair.receiverPage.getByRole('button', { name: /Accept & Save/i }).click();

      const { clickedAtPct } = await clickControlMidTransfer(pair.senderPage, 'Pause', 15, 30_000);
      console.log(`[E2E] Scenario 2 paused at ~${clickedAtPct}%`);

      // Wait for remote peer pause sync.
      await expect(pair.senderPage.getByText(/\bPaused\b/).first()).toBeVisible({ timeout: 5_000 });
      await expect(pair.receiverPage.getByText(/\bPaused\b/).first()).toBeVisible({ timeout: 5_000 });

      await assertNoContradictoryStates(pair.senderPage, 'paused');
      await assertNoContradictoryStates(pair.receiverPage, 'paused');

      // Hold paused for 3 seconds: confirm speed drops to 0 and zero false disconnects occur.
      await pair.senderPage.waitForTimeout(3_100);
      await assertNoContradictoryStates(pair.senderPage, 'paused');
      await assertNoContradictoryStates(pair.receiverPage, 'paused');

      const pausedSpeed = await readDisplayedSpeedValue(pair.senderPage);
      expect(pausedSpeed, `Expected speed to drop to 0 while paused, saw ${pausedSpeed}`).toBe(0);

      // Resume and finish 100% SHA-256 verified.
      await pair.senderPage.getByRole('button', { name: /^Resume$/i }).click();
      const metrics = await monitorTransferUntilComplete(pair.senderPage, pair.receiverPage, {
        expectedFiles: 1,
        totalBytes: binary25Mb.size,
        startTimeMs,
        timeoutMs: 90_000,
        observedStreamLanes: pair.senderStreamLanes,
      });

      console.log(formatMetricLine('Scenario 2 (Pause/Resume 25MB incl. 3s pause)', metrics));
      await expect(pair.receiverPage.getByText(/SHA-256 Verified/i).first()).toBeVisible();

      const downloadPromise = pair.receiverPage.waitForEvent('download');
      await pair.receiverPage.getByRole('link', { name: /^Save$/i }).click();
      await verifyDownloadedFile(
        await downloadPromise,
        binary25Mb.size,
        binary25Mb.sha256,
        'Scenario 2',
      );

      pair.assertAllClean('Scenario 2 (Pause & Resume)');
    } finally {
      await pair.close();
    }
  });

  test('3. Real signaling interruption & Retry Now recovery (25 MB)', async ({
    browser,
    baseURL,
  }) => {
    const pair = await createPeerPair(browser, { baseURL: baseURL! });
    try {
      const activeSockets: WebSocketRoute[] = [];
      let blockReconnect = false;

      await pair.senderPage.routeWebSocket(/\/ws$/, (ws) => {
        if (blockReconnect) {
          ws.close({ code: 1006, reason: 'Simulated network drop' });
          return;
        }
        activeSockets.push(ws);
        const server = ws.connectToServer();
        ws.onMessage((msg) => server.send(msg));
        server.onMessage((msg) => ws.send(msg));
        server.onClose((code, reason) => ws.close({ code, reason }));
        ws.onClose((code, reason) => server.close({ code, reason }));
      });

      await pairViaShareUrl(pair.senderPage, pair.receiverPage, 'wan');
      await attachFileToSender(pair.senderPage, binary25Mb.filePath);

      const startTimeMs = Date.now();
      await pair.senderPage.getByRole('button', { name: /Send 1 Item/i }).click();
      await expect(pair.receiverPage.getByRole('button', { name: /Accept & Save/i })).toBeVisible();
      await pair.receiverPage.getByRole('button', { name: /Accept & Save/i }).click();

      // Trigger a real WS close + brief offline blip the instant Pause (active transfer) appears
      // so fast local transfers cannot finish before the interruption fires.
      await pair.senderPage.locator('[data-testid="pause-transfer-btn"]').waitFor({
        state: 'visible',
        timeout: 20_000,
      });

      blockReconnect = true;
      for (const sock of activeSockets) {
        sock.close({ code: 1006, reason: 'Simulated mid-transfer interruption' }).catch(() => {});
      }
      await pair.senderContext.setOffline(true);

      await expect(pair.senderPage.getByText(/Connection interrupted/i)).toBeVisible({
        timeout: 20_000,
      });
      await expect(pair.senderPage.getByRole('button', { name: /Retry Now/i })).toBeVisible();
      await assertNoContradictoryStates(pair.senderPage, 'reconnecting');

      // Restore network and trigger explicit Retry Now recovery (pause briefly before clicking if button detaches due to auto-reconnect).
      await pair.senderContext.setOffline(false);
      blockReconnect = false;
      const retryBtn = pair.senderPage.getByRole('button', { name: /Retry Now/i });
      if (await retryBtn.isVisible().catch(() => false)) {
        await retryBtn.click({ timeout: 5_000 }).catch((err) => {
          console.log(`[E2E] Scenario 3 Retry Now detached mid-click (auto-recovered): ${err?.message ?? err}`);
        });
      }

      const metrics = await monitorTransferUntilComplete(pair.senderPage, pair.receiverPage, {
        expectedFiles: 1,
        totalBytes: binary25Mb.size,
        startTimeMs,
        timeoutMs: 90_000,
        observedStreamLanes: pair.senderStreamLanes,
      });

      console.log(formatMetricLine('Scenario 3 (Interrupt + Retry Now 25MB)', metrics));
      await expect(pair.receiverPage.getByText(/SHA-256 Verified/i).first()).toBeVisible();

      const downloadPromise = pair.receiverPage.waitForEvent('download');
      await pair.receiverPage.getByRole('link', { name: /^Save$/i }).click();
      await verifyDownloadedFile(
        await downloadPromise,
        binary25Mb.size,
        binary25Mb.sha256,
        'Scenario 3',
      );

      pair.assertAllClean('Scenario 3 (Interruption & Retry Now)');
    } finally {
      await pair.close();
    }
  });

  test('4. Real Cancel mid-transfer & clean reset + immediate second send', async ({
    browser,
    baseURL,
  }) => {
    const pair = await createPeerPair(browser, { baseURL: baseURL! });
    try {
      await pairViaShareUrl(pair.senderPage, pair.receiverPage, 'wan');
      await attachFileToSender(pair.senderPage, binary25Mb.filePath);

      await pair.senderPage.getByRole('button', { name: /Send 1 Item/i }).click();
      await expect(pair.receiverPage.getByRole('button', { name: /Accept & Save/i })).toBeVisible();
      await pair.receiverPage.getByRole('button', { name: /Accept & Save/i }).click();

      const { clickedAtPct } = await clickControlMidTransfer(pair.senderPage, 'Cancel', 10, 30_000);
      console.log(`[E2E] Scenario 4 cancelled at ~${clickedAtPct}%`);

      // Both tabs must cleanly reset with zero leftover Paused / Connection interrupted / Retry Now.
      await expect(pair.receiverPage.getByText(/Connected — waiting for files/i)).toBeVisible({
        timeout: 10_000,
      });
      await assertNoContradictoryStates(pair.senderPage, 'ready');
      await assertNoContradictoryStates(pair.receiverPage, 'ready');

      // Immediately send a second file in the same connected session (no re-pairing!).
      await attachFileToSender(pair.senderPage, binary2Mb.filePath);
      const sendBtn = pair.senderPage.getByRole('button', { name: /Send (?:Again \()?1 Item\)?/i });
      await expect(sendBtn).toBeEnabled({ timeout: 10_000 });

      const startTimeMs = Date.now();
      await sendBtn.click();
      await expect(pair.receiverPage.getByRole('button', { name: /Accept & Save/i })).toBeVisible({
        timeout: 15_000,
      });
      await pair.receiverPage.getByRole('button', { name: /Accept & Save/i }).click();

      const metrics = await monitorTransferUntilComplete(pair.senderPage, pair.receiverPage, {
        expectedFiles: 1,
        totalBytes: binary2Mb.size,
        startTimeMs,
        timeoutMs: 45_000,
      });

      console.log(formatMetricLine('Scenario 4 (Post-Cancel 2nd send 2MB)', metrics));
      await expect(pair.receiverPage.getByText(/SHA-256 Verified/i).first()).toBeVisible();

      const downloadPromise = pair.receiverPage.waitForEvent('download');
      await pair.receiverPage.getByRole('link', { name: /^Save$/i }).click();
      await verifyDownloadedFile(
        await downloadPromise,
        binary2Mb.size,
        binary2Mb.sha256,
        'Scenario 4 (2nd file)',
      );

      pair.assertAllClean('Scenario 4 (Cancel & Clean Reset)');
    } finally {
      await pair.close();
    }
  });

  test('5. Same Wi-Fi (LAN) Mode: real 25 MB transfer + OPFS cleanup to 0 bytes', async ({
    browser,
    baseURL,
  }) => {
    const pair = await createPeerPair(browser, { baseURL: baseURL! });
    try {
      await pairViaShareUrl(pair.senderPage, pair.receiverPage, 'lan');
      await attachFileToSender(pair.senderPage, binary25Mb.filePath);

      const startTimeMs = Date.now();
      await pair.senderPage.getByRole('button', { name: /Send 1 Item/i }).click();
      await expect(pair.receiverPage.getByRole('button', { name: /Accept & Save/i })).toBeVisible();
      await pair.receiverPage.getByRole('button', { name: /Accept & Save/i }).click();

      const metrics = await monitorTransferUntilComplete(pair.senderPage, pair.receiverPage, {
        expectedFiles: 1,
        totalBytes: binary25Mb.size,
        startTimeMs,
        timeoutMs: 90_000,
        observedStreamLanes: pair.senderStreamLanes,
      });

      console.log(formatMetricLine('Scenario 5 (LAN 25MB)', metrics));
      await expect(pair.senderPage.getByText(/SHA-256 Verified/i).first()).toBeVisible();
      await expect(pair.receiverPage.getByText(/SHA-256 Verified/i).first()).toBeVisible();

      // Save and verify exact 25 MB content.
      const downloadPromise = pair.receiverPage.waitForEvent('download');
      await pair.receiverPage.getByRole('link', { name: /^Save$/i }).click();
      await verifyDownloadedFile(
        await downloadPromise,
        binary25Mb.size,
        binary25Mb.sha256,
        'Scenario 5 (LAN 25MB)',
      );

      // Delete item if still present in list, then verify OPFS cleanup to 0 bytes.
      const deleteBtn = pair.receiverPage.getByRole('button', {
        name: /Delete received item|Remove from list/i,
      });
      if (await deleteBtn.first().isVisible().catch(() => false)) {
        await deleteBtn.first().click();
      }

      await expect
        .poll(
          async () => {
            const stats = await getOpfsStats(pair.receiverPage);
            return stats.totalBytes;
          },
          { timeout: 10_000, message: 'Expected OPFS temp storage to be cleaned to 0 bytes' },
        )
        .toBe(0);

      pair.assertAllClean('Scenario 5 (LAN Mode & OPFS Cleanup)');
    } finally {
      await pair.close();
    }
  });

  test('6. Multi-file + UTF-8 clipboard text note + PNG image (Save / Copy / Delete)', async ({
    browser,
    baseURL,
  }) => {
    const utf8Note = 'Starlink E2E UTF-8 test — café 你好 🚀\nLine 2: verified intact!';
    const pair = await createPeerPair(browser, { baseURL: baseURL!, grantClipboard: true });
    try {
      await pairViaShareUrl(pair.senderPage, pair.receiverPage, 'wan');

      // 1) Attach binary file + PNG image
      await attachFileToSender(pair.senderPage, [binary512Kb.filePath, samplePng.filePath]);

      // 2) Add UTF-8 text note via composer
      await pair.senderPage.getByRole('button', { name: /Type \/ Paste Text/i }).click();
      await pair.senderPage.getByPlaceholder(/Type or paste a URL/i).fill(utf8Note);
      await pair.senderPage.getByRole('button', { name: /Add to Queue/i }).click();

      await expect(pair.senderPage.getByRole('button', { name: /Send 3 Items/i })).toBeEnabled();

      const startTimeMs = Date.now();
      await pair.senderPage.getByRole('button', { name: /Send 3 Items/i }).click();
      await expect(pair.receiverPage.getByRole('button', { name: /Accept & Save/i })).toBeVisible();
      await pair.receiverPage.getByRole('button', { name: /Accept & Save/i }).click();

      const totalBytes = binary512Kb.size + samplePng.size + Buffer.byteLength(utf8Note, 'utf8');
      const metrics = await monitorTransferUntilComplete(pair.senderPage, pair.receiverPage, {
        expectedFiles: 3,
        totalBytes,
        startTimeMs,
        timeoutMs: 45_000,
      });
      console.log(formatMetricLine('Scenario 6 (Mixed 3 items)', metrics));

      // Verify UTF-8 note text & Copy Text button.
      await expect(pair.receiverPage.getByText(/café 你好 🚀/)).toBeVisible();
      await pair.receiverPage.getByRole('button', { name: /^Copy Text$/i }).click();
      await expect(pair.receiverPage.getByRole('button', { name: /^Copied!$/i })).toBeVisible();
      const copiedText = await pair.receiverPage.evaluate(() => navigator.clipboard.readText());
      expect(copiedText.replace(/\r\n/g, '\n')).toBe(utf8Note);

      // Verify Copy Image button if supported in this Chromium build.
      const copyImgBtn = pair.receiverPage.getByRole('button', { name: /^Copy Image$/i });
      if (await copyImgBtn.isVisible().catch(() => false)) {
        await copyImgBtn.click();
        await expect(pair.receiverPage.getByRole('button', { name: /^Copied$/i })).toBeVisible();
      }

      // Verify Save links on all 3 items (Save .txt + Save binary + Save PNG).
      const saveTxtPromise = pair.receiverPage.waitForEvent('download');
      await pair.receiverPage.getByRole('link', { name: /^Save \.txt$/i }).click();
      const savedTxt = await saveTxtPromise;
      const txtPath = await savedTxt.path();
      expect(txtPath).toBeTruthy();
      expect(fs.readFileSync(txtPath!, 'utf8')).toBe(utf8Note);

      const saveLinks = pair.receiverPage.getByRole('link', { name: /^Save$/i });
      await expect(saveLinks).toHaveCount(2);

      // Verify Delete buttons remove every item cleanly.
      const deleteButtons = pair.receiverPage.getByRole('button', {
        name: /Delete received item|Remove from list/i,
      });
      const initialDeleteCount = await deleteButtons.count();
      expect(initialDeleteCount).toBe(3);

      for (let i = 0; i < 3; i += 1) {
        await deleteButtons.first().click();
      }
      await expect(pair.receiverPage.getByText(/All received items cleared/i)).toBeVisible();

      pair.assertAllClean('Scenario 6 (Mixed Batch & Actions)');
    } finally {
      await pair.close();
    }
  });

  test('7. All 4 pairing flows: direct URL, pasted link, 6-char code + SAS, QR payload', async ({
    browser,
    baseURL,
  }) => {
    // 7a. Direct share URL
    {
      const pair = await createPeerPair(browser, { baseURL: baseURL! });
      try {
        await pairViaShareUrl(pair.senderPage, pair.receiverPage, 'wan');
        pair.assertAllClean('Scenario 7a (Direct share URL)');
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
        pair.assertAllClean('Scenario 7b (Pasted link)');
      } finally {
        await pair.close();
      }
    }

    // 7c. 6-char code + 4-digit SAS approval
    {
      const pair = await createPeerPair(browser, { baseURL: baseURL! });
      try {
        await pairViaCodeWithSas(pair.senderPage, pair.receiverPage, 'wan');
        pair.assertAllClean('Scenario 7c (6-char code + SAS)');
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

        pair.assertAllClean('Scenario 7d (QR payload & modal)');
      } finally {
        await pair.close();
      }
    }
  });

  test('8. Visual & responsive layout integrity (Desktop/Mobile × Light/Dark)', async ({
    browser,
    baseURL,
  }) => {
    const screenshotDir = resolveScreenshotDir();
    const cases: Array<{
      name: string;
      viewport: { width: number; height: number };
      theme: 'light' | 'dark';
    }> = [
      { name: 'desktop-light', viewport: { width: 1280, height: 800 }, theme: 'light' },
      { name: 'desktop-dark', viewport: { width: 1280, height: 800 }, theme: 'dark' },
      { name: 'mobile-light', viewport: { width: 390, height: 844 }, theme: 'light' },
      { name: 'mobile-dark', viewport: { width: 390, height: 844 }, theme: 'dark' },
    ];

    const pair = await createPeerPair(browser, {
      baseURL: baseURL!,
      viewport: { width: 1280, height: 800 },
    });
    try {
      await pairViaShareUrl(pair.senderPage, pair.receiverPage, 'wan');
      await attachFileToSender(pair.senderPage, binary25Mb.filePath);

      await pair.senderPage.getByRole('button', { name: /Send 1 Item/i }).click();
      await expect(pair.receiverPage.getByRole('button', { name: /Accept & Save/i })).toBeVisible();
      await pair.receiverPage.getByRole('button', { name: /Accept & Save/i }).click();

      // Pause so SignalBridge displays its Paused status pill cleanly during layout inspection.
      await clickControlMidTransfer(pair.senderPage, 'Pause', 10, 30_000);
      await expect(pair.senderPage.getByText(/\bPaused\b/).first()).toBeVisible({ timeout: 5_000 });

      for (const c of cases) {
        await pair.senderPage.setViewportSize(c.viewport);
        await pair.senderPage.evaluate((theme) => {
          document.documentElement.classList.toggle('dark', theme === 'dark');
          try {
            localStorage.setItem('starlink-theme', theme);
          } catch {
            // Ignore storage errors.
          }
          window.scrollTo({ top: 0, behavior: 'instant' });
        }, c.theme);
        await pair.senderPage.waitForTimeout(250);

        const metrics = await pair.senderPage.evaluate(() => {
          const header =
            document.querySelector('[data-testid="app-header"]') ??
            document.querySelector('header');
          const bridgeBadge =
            document.querySelector('[data-testid="signal-bridge-pill"]') ??
            Array.from(document.querySelectorAll('span')).find((el) =>
              /^(Paused|Delivered intact|Direct LAN|Direct P2P|Encrypted Relay|E2EE Cloud Pipe|Negotiating route)/i.test(
                el.textContent?.trim() ?? '',
              ),
            );
          const navBox = header?.getBoundingClientRect() ?? null;
          const bridgeBox = bridgeBadge?.getBoundingClientRect() ?? null;
          const scrollWidth = document.documentElement.scrollWidth;
          const innerWidth = window.innerWidth;

          let hitTopBlocked = false;
          if (bridgeBox && bridgeBox.width > 0 && bridgeBox.height > 0) {
            const cx = bridgeBox.left + bridgeBox.width / 2;
            const cy = bridgeBox.top + bridgeBox.height / 2;
            const hit = document.elementFromPoint(cx, cy);
            if (hit && header && header.contains(hit)) {
              hitTopBlocked = true;
            }
          }

          // Confirm enabled primary buttons and SVG icons remain visible (opacity > 0.5, non-zero size).
          const invisibleButtons: string[] = [];
          for (const btn of Array.from(document.querySelectorAll('button'))) {
            if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
            const rect = btn.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;
            const style = window.getComputedStyle(btn);
            if (Number.parseFloat(style.opacity) < 0.5) {
              invisibleButtons.push(btn.textContent?.trim() || btn.getAttribute('aria-label') || 'btn');
            }
          }

          return {
            navBottom: navBox?.bottom ?? 0,
            bridgeTop: bridgeBox?.top ?? -1,
            bridgeText: bridgeBadge?.textContent?.trim() ?? '',
            hitTopBlocked,
            scrollWidth,
            innerWidth,
            invisibleButtons,
          };
        });

        expect(metrics.bridgeTop, `${c.name}: SignalBridge badge must be present`).toBeGreaterThan(0);
        expect(
          metrics.bridgeTop,
          `${c.name}: SignalBridge "${metrics.bridgeText}" top (${metrics.bridgeTop.toFixed(1)}) clipped under navbar bottom (${metrics.navBottom.toFixed(1)})`,
        ).toBeGreaterThanOrEqual(metrics.navBottom - 0.5);
        expect(metrics.hitTopBlocked, `${c.name}: SignalBridge badge occluded by sticky header`).toBe(
          false,
        );
        expect(
          metrics.scrollWidth,
          `${c.name}: Horizontal overflow detected (${metrics.scrollWidth}px > ${metrics.innerWidth}px)`,
        ).toBeLessThanOrEqual(metrics.innerWidth + 1);
        expect(
          metrics.invisibleButtons,
          `${c.name}: Found low-opacity/invisible buttons: ${metrics.invisibleButtons.join(', ')}`,
        ).toEqual([]);

        const shotPath = path.join(screenshotDir, `e2e-${E2E_TARGET}-${c.name}.png`);
        await pair.senderPage.screenshot({ path: shotPath, fullPage: true });
        console.log(`Screenshot: ${shotPath} | ${c.name} (${E2E_TARGET}) SignalBridge layout check`);
      }

      // Cancel cleanly before teardown.
      await pair.senderPage.getByRole('button', { name: /^Cancel$/i }).click();
      pair.assertAllClean('Scenario 8 (Visual & Responsive Layout)');
    } finally {
      await pair.close();
    }
  });
});
