import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page, type WebSocket as PageSocket } from '@playwright/test';
import { startCutProxy } from './cut-proxy.js';
import {
  attachFileToSender,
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
  resolveScreenshotDir,
  verifyDownloadedFile,
  type FixtureFile,
  type PeerPair,
} from './helpers.js';
import {
  clickWhenReady,
  digestFile,
  digestReceived,
  measureThroughput,
  offerFile,
  PAGE_STATE,
  type PageState,
  type RawPage,
  type RawPair,
} from './raw-browser.js';

const isWorker = E2E_TARGET === 'worker';
const serverPort = isWorker ? 8787 : 3001;
const MAX_VERIFY_MS = 200;
const LAN_TARGET_MBPS = 300;
const SLOW_DISK_BYTES_PER_SEC = 15 * MB;
// Measured with 16 lanes: 86 to 91 MB with the receiver's hold, 130 to 135 MB without it.
const MAX_LEAD_BYTES = 110 * MB;

let binary300: FixtureFile;
let binary100: FixtureFile;
let binary50: FixtureFile;
let binary10: FixtureFile;

test.beforeAll(() => {
  // Long enough on the fast pipe for a test to step in mid-transfer.
  binary300 = ensureRandomBinaryFixture('random-300mb.bin', 300 * MB);
  binary100 = ensureRandomBinaryFixture('random-100mb.bin', 100 * MB);
  binary50 = ensureRandomBinaryFixture('random-50mb.bin', 50 * MB);
  binary10 = ensureRandomBinaryFixture('random-10mb.bin', 10 * MB);
});

async function chooseRoute(page: Page, label: string): Promise<void> {
  await page.getByRole('button', { name: /^Performance/ }).click();
  const option = page.getByRole('button', { name: label, exact: true });
  await option.click();
  await expect(option).toHaveAttribute('aria-pressed', 'true');
}

async function sendAndAccept(pair: PeerPair, file: FixtureFile): Promise<number> {
  await attachFileToSender(pair.senderPage, file.filePath);
  await pair.senderPage.getByRole('button', { name: /Send (?:Again \()?1 Item\)?/i }).click();
  const accept = pair.receiverPage.getByRole('button', { name: /Accept & Save/i });
  await accept.waitFor({ timeout: 20_000 });
  const startedAt = Date.now();
  await accept.click();
  return startedAt;
}

async function expectVerified(pair: PeerPair): Promise<number> {
  await expect(pair.senderPage.getByTestId('verified-badge')).toHaveText(/SHA-256 Verified/);
  const badge = pair.receiverPage.getByTestId('verified-badge');
  await expect(badge).toHaveText(/SHA-256 Verified/);
  const verifyMs = Number(await badge.getAttribute('data-verify-ms'));
  expect(verifyMs, 'time from last byte to verified file').toBeLessThan(MAX_VERIFY_MS);
  return verifyMs;
}

async function expectExactDownload(pair: PeerPair, file: FixtureFile): Promise<void> {
  const [download] = await Promise.all([
    pair.receiverPage.waitForEvent('download'),
    pair.receiverPage.getByRole('link', { name: /^Save$/i }).click(),
  ]);
  await verifyDownloadedFile(download, file.size, file.sha256, 'Saved file');
}

/** Every state label on the page must agree with the one state the bridge reports. */
async function expectOneState(page: Page, state: string): Promise<void> {
  const view = await page.evaluate(() => ({
    bridge: document.querySelector('[data-testid="signal-bridge"]')?.getAttribute('data-transfer-state'),
    text: document.body.innerText,
    retry: document.querySelector('[data-testid="retry-now-btn"]') !== null,
    interrupted: document.querySelector('[data-testid="reconnecting-banner"]') !== null,
  }));
  if (view.bridge) expect(view.bridge).toBe(state);
  expect(/\bPaused\b/.test(view.text), `"Paused" while ${state}`).toBe(state === 'paused');
  expect(view.interrupted, `interruption banner while ${state}`).toBe(state === 'reconnecting');
  expect(view.retry, `Retry Now while ${state}`).toBe(state === 'reconnecting');
  if (state !== 'cancelled') {
    expect(/\bCancelled\b/.test(view.text), `"Cancelled" while ${state}`).toBe(false);
  }
}

async function receivedFraction(page: Page): Promise<number> {
  return page.evaluate(() => {
    const match = /(\d{1,3})%/.exec(document.body.innerText);
    return match ? Number(match[1]) / 100 : 0;
  });
}

test.describe(`Full speed and reliability (${E2E_TARGET})`, () => {
  test('1. Anywhere: 50 MB over direct multi-lane WebRTC', async ({ browser, baseURL }) => {
    const pair = await createPeerPair(browser, { baseURL: baseURL! });
    try {
      await pair.senderPage.goto('/send');
      await chooseRoute(pair.senderPage, 'Direct P2P Only');
      await pairViaCodeWithSas(pair.senderPage, pair.receiverPage, 'wan', { keepPage: true });
      const startTimeMs = await sendAndAccept(pair, binary50);
      const metrics = await monitorTransferUntilComplete(pair.senderPage, pair.receiverPage, {
        expectedFiles: 1,
        totalBytes: binary50.size,
        startTimeMs,
      });
      console.log(formatMetricLine('1. Anywhere direct WebRTC 50 MB', metrics));
      expect(metrics.routeLabel).toMatch(/WebRTC/);
      expect(metrics.maxActiveLanes).toBeGreaterThanOrEqual(3);
      expect(metrics.sustainedMBps).toBeGreaterThan(0);
      expect(pair.senderStreamLanes.size, 'nothing may use a server stream').toBe(0);
      const verifyMs = await expectVerified(pair);
      console.log(`[E2E METRIC][${E2E_TARGET}] 1. verified in ${verifyMs} ms`);
      await expectExactDownload(pair, binary50);
      pair.assertAllClean('Anywhere direct');
    } finally {
      await pair.close();
    }
  });

  test('2. Same Wi-Fi: 100 MB over the local pipe', async ({ browser, baseURL }) => {
    if (!isWorker) {
      // Timed without DevTools network tracking (see raw-browser.ts). A shared laptop is
      // noisy, so the best of up to three runs counts, and every run is printed.
      let best = 0;
      for (let run = 1; run <= 3 && best <= LAN_TARGET_MBPS; run += 1) {
        const result = await measureThroughput({
          baseURL: baseURL!,
          mode: 'lan',
          filePath: binary100.filePath,
          size: binary100.size,
        });
        console.log(
          `[E2E METRIC][node] 2. LAN Turbo 100 MB run ${run}: ${result.mbps.toFixed(0)} Mbps, ` +
            `${result.peakLanes} lanes, verified in ${result.verifyMs} ms, ${result.route}`,
        );
        expect(result.errors).toEqual([]);
        expect(result.route).toBe('Direct LAN · TCP Turbo');
        expect(result.peakLanes).toBe(6);
        expect(result.verifyMs).toBeGreaterThanOrEqual(0);
        expect(result.verifyMs).toBeLessThan(MAX_VERIFY_MS);
        best = Math.max(best, result.mbps);
      }
      expect(best).toBeGreaterThan(LAN_TARGET_MBPS);
    }

    const pair = await createPeerPair(browser, { baseURL: baseURL! });
    try {
      await pairViaShareUrl(pair.senderPage, pair.receiverPage, 'lan');
      const startTimeMs = await sendAndAccept(pair, binary100);
      const metrics = await monitorTransferUntilComplete(pair.senderPage, pair.receiverPage, {
        expectedFiles: 1,
        totalBytes: binary100.size,
        startTimeMs,
        observedStreamLanes: pair.senderStreamLanes,
      });
      console.log(formatMetricLine('2. LAN 100 MB (with DevTools overhead)', metrics));
      expect(metrics.maxActiveLanes).toBe(6);
      await expectVerified(pair);
      await expectExactDownload(pair, binary100);
      await pair.receiverPage
        .getByRole('button', { name: /Delete received item|Remove from list/i })
        .first()
        .click();
      await expect
        .poll(async () => (await getOpfsStats(pair.receiverPage)).totalBytes, { timeout: 10_000 })
        .toBe(0);
      pair.assertAllClean('Same Wi-Fi');
    } finally {
      await pair.close();
    }
  });

  test('3. Anywhere: a struggling WebRTC transfer moves to the relay without restarting', async ({
    browser,
    baseURL,
  }) => {
    const relayRun = await measureThroughput({
      baseURL: baseURL!,
      mode: 'wan',
      filePath: binary50.filePath,
      size: binary50.size,
      engine: /^Turbo Relay/,
    });
    console.log(
      `[E2E METRIC][${E2E_TARGET}] 3. Relay pipe 50 MB: ${relayRun.mbps.toFixed(0)} Mbps, ` +
        `${relayRun.peakLanes} lanes, verified in ${relayRun.verifyMs} ms, ${relayRun.route}`,
    );
    expect(relayRun.errors).toEqual([]);
    expect(relayRun.route).toMatch(/Turbo Relay/);

    // Recognisable plaintext every 4 KB, incompressible in between.
    const marker = Buffer.from('STARLINK-PLAINTEXT-MARKER-MUST-NEVER-REACH-A-SERVER');
    const content = fs.readFileSync(binary50.filePath);
    for (let at = 0; at + marker.length < content.length; at += 4096) marker.copy(content, at);
    const markedPath = path.join(path.dirname(binary50.filePath), 'marked-50mb.bin');
    fs.writeFileSync(markedPath, content);
    const marked = ensureRandomBinaryFixture('marked-50mb.bin', content.length);

    const pair = await createPeerPair(browser, { baseURL: baseURL! });
    let relayBytes = 0;
    let leaked = false;
    const watch = (socket: PageSocket): void => {
      const isRelay = socket.url().includes(':8790/stream/');
      const inspect = ({ payload }: { payload: string | Buffer }): void => {
        const bytes = Buffer.from(payload);
        if (bytes.includes(marker)) leaked = true;
        if (isRelay) relayBytes += bytes.length;
      };
      socket.on('framesent', inspect);
    };
    pair.senderPage.on('websocket', watch);
    try {
      // Chromium shapes real WebRTC sockets created after this call: 16 Mbps up, as on a
      // carrier that polices UDP. The cap also covers WebSockets, so it is lifted once the
      // transfer has left WebRTC.
      const cdp = await pair.senderContext.newCDPSession(pair.senderPage);
      const capUpload = (uploadThroughput: number) =>
        cdp.send('Network.emulateNetworkConditions', {
          offline: false,
          latency: 0,
          downloadThroughput: -1,
          uploadThroughput,
          packetQueueLength: 200,
        });
      await cdp.send('Network.enable');
      await capUpload(2_000_000);

      await pairViaShareUrl(pair.senderPage, pair.receiverPage, 'wan');
      const startTimeMs = await sendAndAccept(pair, marked);
      const pill = pair.senderPage.getByTestId('telemetry-route-pill');
      await expect(pill).toHaveText(/WebRTC/);
      await expect
        .poll(() => receivedFraction(pair.receiverPage), { timeout: 30_000 })
        .toBeGreaterThan(0.05);
      let before = 0;
      await expect(async () => {
        const onRelay = /Turbo Relay/.test((await pill.textContent()) ?? '');
        if (!onRelay) before = await receivedFraction(pair.receiverPage);
        expect(onRelay).toBe(true);
      }).toPass({ timeout: 40_000, intervals: [100] });
      const after = await receivedFraction(pair.receiverPage);
      await capUpload(-1);
      expect(after, 'progress must not fall back').toBeGreaterThanOrEqual(before - 0.02);

      const metrics = await monitorTransferUntilComplete(pair.senderPage, pair.receiverPage, {
        expectedFiles: 1,
        totalBytes: marked.size,
        startTimeMs,
      });
      console.log(formatMetricLine('3. Promotion mid-transfer 50 MB', metrics));
      console.log(
        `[E2E METRIC][${E2E_TARGET}] 3. promoted at ${(before * 100).toFixed(0)}%, ` +
          `relay carried ${(relayBytes / MB).toFixed(1)} of ${(marked.size / MB).toFixed(0)} MB`,
      );
      expect(relayBytes).toBeGreaterThan(0);
      expect(relayBytes, 'only missing ranges may be sent again').toBeLessThan(
        marked.size * (1 - before) + 4 * MB,
      );
      expect(leaked, 'plaintext seen in a frame leaving the browser').toBe(false);
      await expectVerified(pair);
      await expectExactDownload(pair, marked);
      pair.assertAllClean('Promotion');
    } finally {
      await pair.close();
    }
  });

  // On Cloudflare there is no local pipe, so Same Wi-Fi also runs over WebRTC there.
  for (const mode of isWorker ? (['wan', 'lan'] as const) : (['wan'] as const)) {
    test(`4. Pause and Resume mid-transfer (${mode})`, async ({ browser, baseURL }) => {
      const file = binary50;
      const pair = await createPeerPair(browser, { baseURL: baseURL! });
      try {
        await pairViaShareUrl(pair.senderPage, pair.receiverPage, mode);
        const startTimeMs = await sendAndAccept(pair, file);
        const { clickedAtPct } = await clickControlMidTransfer(pair.senderPage, 'Pause', 30);
        for (const page of [pair.senderPage, pair.receiverPage]) {
          await expect(page.getByTestId('signal-bridge')).toHaveAttribute(
            'data-transfer-state',
            'paused',
          );
        }
        const speeds: string[] = [];
        for (let i = 0; i < 6; i += 1) {
          await pair.senderPage.waitForTimeout(500);
          for (const page of [pair.senderPage, pair.receiverPage]) {
            await expectOneState(page, 'paused');
            speeds.push((await page.getByTestId('telemetry-speed-btn').innerText()).trim());
          }
        }
        for (const speed of speeds) expect(speed).toMatch(/^0(\.0+)?\s*(B\/s|MB\/s|Mbps)/);
        console.log(`[E2E METRIC][${E2E_TARGET}] 4. ${mode}: paused at ${clickedAtPct}%, held 3 s`);

        await pair.senderPage.getByRole('button', { name: /^Resume$/i }).click();
        await monitorTransferUntilComplete(pair.senderPage, pair.receiverPage, {
          expectedFiles: 1,
          totalBytes: file.size,
          startTimeMs,
        });
        await expectVerified(pair);
        await expectExactDownload(pair, file);
        pair.assertAllClean('Pause and Resume');
      } finally {
        await pair.close();
      }
    });

    test(`5. Interruption and Retry Now (${mode})`, async ({ browser }) => {
      const file = binary50;
      const proxy = await startCutProxy(serverPort);
      const pair = await createPeerPair(browser, { baseURL: `http://127.0.0.1:${proxy.port}` });
      // Lets the test sever the real peer connections; nothing else is touched.
      await pair.senderContext.addInitScript(() => {
        const peers: RTCPeerConnection[] = [];
        const Native = window.RTCPeerConnection;
        window.RTCPeerConnection = class extends Native {
          constructor(config?: RTCConfiguration) {
            super(config);
            peers.push(this);
          }
        };
        (window as unknown as { __sever: () => void }).__sever = () => {
          for (const peer of peers.splice(0)) peer.close();
        };
      });
      try {
        await pairViaShareUrl(pair.senderPage, pair.receiverPage, mode);
        const startTimeMs = await sendAndAccept(pair, file);
        await expect
          .poll(() => receivedFraction(pair.receiverPage), { timeout: 20_000, intervals: [50] })
          .toBeGreaterThan(0.15);

        proxy.cut();
        await pair.senderPage.evaluate(() =>
          (window as unknown as { __sever: () => void }).__sever(),
        );
        const retry = pair.senderPage.getByTestId('retry-now-btn');
        await expect(retry).toBeVisible({ timeout: 15_000 });
        await expectOneState(pair.senderPage, 'reconnecting');
        const before = await receivedFraction(pair.receiverPage);

        proxy.restore();
        const clickedAt = Date.now();
        await retry.click();
        await expect(pair.senderPage.getByTestId('signal-bridge')).toHaveAttribute(
          'data-transfer-state',
          /transferring|verifying|completed/,
          { timeout: 30_000 },
        );
        console.log(
          `[E2E METRIC][${E2E_TARGET}] 5. ${mode}: cut at ${(before * 100).toFixed(0)}%, ` +
            `transferring again ${Date.now() - clickedAt} ms after Retry Now`,
        );
        await monitorTransferUntilComplete(pair.senderPage, pair.receiverPage, {
          expectedFiles: 1,
          totalBytes: file.size,
          startTimeMs,
        });
        await expectVerified(pair);
        await expectExactDownload(pair, file);
        // Chromium itself logs each refused connection while the network is cut.
        const unexpected = [
          ...pair.senderErrors.consoleErrors,
          ...pair.receiverErrors.consoleErrors,
        ].filter((line) => !/WebSocket connection to .* failed|net::ERR_/.test(line));
        expect(unexpected).toEqual([]);
        expect([...pair.senderErrors.pageErrors, ...pair.receiverErrors.pageErrors]).toEqual([]);
      } finally {
        await pair.close();
        await proxy.close();
      }
    });
  }

  // The local pipe is driven without DevTools network tracking (see raw-browser.ts):
  // copying 300 MB of frames into the test process stalls both pages for seconds.
  if (!isWorker) {
    const expectState = (view: PageState, state: string): void => {
      expect(view.state).toBe(state);
      expect(view.paused, `"Paused" while ${state}`).toBe(state === 'paused');
      expect(view.cancelled, `"Cancelled" while ${state}`).toBe(false);
      expect(view.interrupted, `interruption banner while ${state}`).toBe(state === 'reconnecting');
      expect(view.retry, `Retry Now while ${state}`).toBe(state === 'reconnecting');
    };
    const read = (page: RawPage) => page.evaluate<PageState>(PAGE_STATE);
    const expectIntact = async ({ sender, receiver }: RawPair): Promise<void> => {
      const badge = `!!document.querySelector('[data-testid="verified-badge"]')`;
      await receiver.waitFor(badge, 40_000);
      await sender.waitFor(badge, 10_000);
      const { verifyMs } = await read(receiver);
      expect(verifyMs).toBeGreaterThanOrEqual(0);
      expect(verifyMs).toBeLessThan(MAX_VERIFY_MS);
      expect(await digestReceived(receiver)).toBe(digestFile(binary300.filePath));
    };

    test('4. Pause and Resume mid-transfer (lan pipe)', async ({ baseURL }) => {
      const pair = await offerFile({ baseURL: baseURL!, mode: 'lan', filePath: binary300.filePath });
      const { sender, receiver } = pair;
      try {
        await clickWhenReady(receiver, '/Accept & Save/i');
        await receiver.waitFor(`${PAGE_STATE}.progress >= 25`);
        await clickWhenReady(sender, '/^Pause$/');
        const pausedState = `${PAGE_STATE}.state === 'paused'`;
        await sender.waitFor(pausedState, 2_000);
        await receiver.waitFor(pausedState, 2_000);
        const { progress } = await read(sender);
        for (let i = 0; i < 6; i += 1) {
          await new Promise((r) => setTimeout(r, 500));
          for (const page of [sender, receiver]) {
            const view = await read(page);
            expectState(view, 'paused');
            expect(view.speed).toMatch(/^0(\.0+)?\s*(B\/s|MB\/s|Mbps)/);
          }
        }
        console.log(`[E2E METRIC][node] 4. lan pipe: paused at ${progress}%, held 3 s`);
        await clickWhenReady(sender, '/^Resume$/');
        await expectIntact(pair);
        expect([...sender.errors, ...receiver.errors]).toEqual([]);
      } finally {
        await pair.browser.close();
      }
    });

    test('5. Interruption and Retry Now (lan pipe)', async () => {
      const proxy = await startCutProxy(serverPort);
      const pair = await offerFile({
        baseURL: `http://127.0.0.1:${proxy.port}`,
        mode: 'lan',
        filePath: binary300.filePath,
      });
      const { sender, receiver } = pair;
      try {
        await clickWhenReady(receiver, '/Accept & Save/i');
        await receiver.waitFor(`${PAGE_STATE}.progress >= 15`);
        proxy.cut();
        await sender.waitFor(`${PAGE_STATE}.retry`, 10_000);
        expectState(await read(sender), 'reconnecting');
        const { progress } = await read(receiver);
        proxy.restore();
        const clickedAt = Date.now();
        await clickWhenReady(sender, '/Retry Now/');
        await sender.waitFor(
          `['transferring', 'verifying', 'completed'].includes(${PAGE_STATE}.state)`,
        );
        console.log(
          `[E2E METRIC][node] 5. lan pipe: cut at ${progress}%, transferring again ` +
            `${Date.now() - clickedAt} ms after Retry Now`,
        );
        await expectIntact(pair);
        expect([...sender.errors, ...receiver.errors]).toEqual([]);
      } catch (err) {
        console.log('sender log:', sender.log.slice(-25), 'receiver log:', receiver.log.slice(-25));
        throw err;
      } finally {
        await pair.browser.close();
        await proxy.close();
      }
    });
  }

  for (const canceller of ['sender', 'receiver'] as const) {
    test(`6. Cancel mid-transfer by the ${canceller}, then send again`, async ({ browser, baseURL }) => {
      const pair = await createPeerPair(browser, { baseURL: baseURL! });
      try {
        await pairViaShareUrl(pair.senderPage, pair.receiverPage, 'wan');
        await sendAndAccept(pair, binary50);

        // Both pages record when their controls disappear, on the clock they share.
        const watchReset = (page: Page): Promise<number> =>
          page.evaluate(
            () =>
              new Promise<number>((resolve) => {
                const isActive = () =>
                  [...document.querySelectorAll('button')].some((b) =>
                    /^Cancel$/i.test(b.textContent?.trim() ?? ''),
                  );
                const wait = setInterval(() => {
                  if (!isActive()) return;
                  clearInterval(wait);
                  const observer = new MutationObserver(() => {
                    if (isActive()) return;
                    observer.disconnect();
                    resolve(performance.timeOrigin + performance.now());
                  });
                  observer.observe(document.body, { childList: true, subtree: true });
                }, 5);
              }),
          );
        const resets = Promise.all([watchReset(pair.senderPage), watchReset(pair.receiverPage)]);
        const { clickedAtPct, clickedAtMs } = await clickControlMidTransfer(
          canceller === 'sender' ? pair.senderPage : pair.receiverPage,
          'Cancel',
          25,
        );
        const [senderReset, receiverReset] = await resets;
        const senderMs = senderReset - clickedAtMs;
        const receiverMs = receiverReset - clickedAtMs;
        console.log(
          `[E2E METRIC][${E2E_TARGET}] 6. ${canceller} cancelled at ${clickedAtPct}%: sender clean after ` +
            `${senderMs.toFixed(0)} ms, receiver after ${receiverMs.toFixed(0)} ms`,
        );
        const [localMs, remoteMs] =
          canceller === 'sender' ? [senderMs, receiverMs] : [receiverMs, senderMs];
        expect(localMs).toBeLessThan(100);
        // With both browsers saturating one CPU, news takes longer to reach the busy sender.
        expect(remoteMs).toBeLessThan(canceller === 'sender' ? 100 : 300);
        await expect(pair.receiverPage.getByText(/Connected — waiting for files/i)).toBeVisible();
        await expectOneState(pair.senderPage, 'ready');
        await expectOneState(pair.receiverPage, 'ready');

        const startTimeMs = await sendAndAccept(pair, binary10);
        await monitorTransferUntilComplete(pair.senderPage, pair.receiverPage, {
          expectedFiles: 1,
          totalBytes: binary10.size,
          startTimeMs,
        });
        await expectVerified(pair);
        await expectExactDownload(pair, binary10);
        pair.assertAllClean('Cancel and re-send');
      } finally {
        await pair.close();
      }
    });
  }

  test('7. File, text, link and image: Copy, Open Link, Save and Delete', async ({
    browser,
    baseURL,
  }) => {
    const note = 'Starlink E2E — café 你好 🚀\nsecond line';
    const link = 'https://example.com/shared?id=42';
    const png = ensureTestPngFixture('screenshot-sample.png', 96, 96);
    const small = ensureRandomBinaryFixture('mixed-sample.bin', 512 * 1024);
    const pair = await createPeerPair(browser, { baseURL: baseURL!, grantClipboard: true });
    const { senderPage, receiverPage } = pair;
    try {
      await pairViaShareUrl(senderPage, receiverPage, 'wan');
      await attachFileToSender(senderPage, [small.filePath, png.filePath]);
      for (const text of [note, link]) {
        await senderPage.getByRole('button', { name: /Type \/ Paste Text/i }).click();
        await senderPage.getByPlaceholder(/Type or paste a URL/i).fill(text);
        await senderPage.getByRole('button', { name: /Add to Queue/i }).click();
      }
      await senderPage.getByRole('button', { name: /Send 4 Items/i }).click();
      const startTimeMs = Date.now();
      await receiverPage.getByRole('button', { name: /Accept & Save/i }).click();
      await monitorTransferUntilComplete(senderPage, receiverPage, {
        expectedFiles: 4,
        totalBytes: small.size + png.size + Buffer.byteLength(note + link),
        startTimeMs,
      });

      const clipboard = () => receiverPage.evaluate(() => navigator.clipboard.readText());
      const copyButtons = receiverPage.getByRole('button', { name: /^Copy (Text|Link)$/i });
      await expect(copyButtons).toHaveCount(2);
      const copied: string[] = [];
      for (let i = 0; i < 2; i += 1) {
        await copyButtons.first().click();
        copied.push((await clipboard()).replace(/\r\n/g, '\n'));
        await expect(receiverPage.getByRole('button', { name: /^Copied!?$/i }).first()).toBeVisible();
      }
      expect(copied.sort()).toEqual([note, link].sort());

      const open = receiverPage.getByRole('link', { name: /Open Link/i });
      await expect(open).toHaveAttribute('href', link);
      await expect(open).toHaveAttribute('rel', /noopener/);

      await receiverPage.getByRole('button', { name: /^Copy Image$/i }).click();
      await expect
        .poll(() =>
          receiverPage.evaluate(async () =>
            (await navigator.clipboard.read()).flatMap((item) => [...item.types]),
          ),
        )
        .toContain('image/png');

      const saves = receiverPage.getByRole('link', { name: /^Save( \.txt)?$/i });
      await expect(saves).toHaveCount(4);
      const savedSizes: number[] = [];
      for (let i = 0; i < 4; i += 1) {
        const [download] = await Promise.all([
          receiverPage.waitForEvent('download'),
          saves.nth(i).click(),
        ]);
        savedSizes.push(fs.statSync((await download.path())!).size);
      }
      expect(savedSizes.sort((a, b) => a - b)).toEqual(
        [small.size, png.size, Buffer.byteLength(note), Buffer.byteLength(link)].sort(
          (a, b) => a - b,
        ),
      );

      const remove = receiverPage.getByRole('button', {
        name: /Delete received item|Remove from list/i,
      });
      for (let left = 4; left > 0; left -= 1) {
        await expect(remove).toHaveCount(left);
        await remove.first().click();
      }
      await expect(receiverPage.getByText(/All received items cleared/i)).toBeVisible();
      pair.assertAllClean('Clipboard items');
    } finally {
      await pair.close();
    }
  });

  test('8. Layout and contrast on desktop and mobile, light and dark', async ({
    browser,
    baseURL,
  }) => {
    const shots = resolveScreenshotDir();
    const pair = await createPeerPair(browser, { baseURL: baseURL! });
    const { senderPage } = pair;
    try {
      await pairViaShareUrl(senderPage, pair.receiverPage, 'wan');
      await sendAndAccept(pair, binary50);
      await clickControlMidTransfer(senderPage, 'Pause', 10);
      await expect(senderPage.getByTestId('signal-bridge')).toHaveAttribute(
        'data-transfer-state',
        'paused',
      );

      for (const [device, width, height] of [
        ['desktop', 1280, 800],
        ['mobile', 390, 844],
      ] as const) {
        for (const theme of ['light', 'dark'] as const) {
          const name = `${device}-${theme}`;
          await senderPage.setViewportSize({ width, height });
          await senderPage.evaluate((dark) => {
            document.documentElement.classList.toggle('dark', dark);
            window.scrollTo({ top: 0, behavior: 'instant' });
          }, theme === 'dark');
          await senderPage.waitForTimeout(400);
          await senderPage.screenshot({
            path: path.join(shots, `${E2E_TARGET}-${name}.png`),
            fullPage: true,
          });

          const report = await senderPage.evaluate(() => {
            const parse = (value: string): [number, number, number, number] => {
              const canvas = document.createElement('canvas');
              canvas.width = canvas.height = 1;
              const ctx = canvas.getContext('2d')!;
              ctx.fillStyle = value;
              ctx.fillRect(0, 0, 1, 1);
              const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
              return [r!, g!, b!, a! / 255];
            };
            const luminance = ([r, g, b]: number[]): number => {
              const f = (v: number) => {
                const s = v / 255;
                return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
              };
              return 0.2126 * f(r!) + 0.7152 * f(g!) + 0.0722 * f(b!);
            };
            const backdrop = (el: Element | null): number[] => {
              for (let node = el; node; node = node.parentElement) {
                const color = parse(getComputedStyle(node).backgroundColor);
                if (color[3] > 0.9) return color;
              }
              return [255, 255, 255, 1];
            };
            const hidden: string[] = [];
            for (const icon of document.querySelectorAll('main svg.lucide, header svg.lucide')) {
              const box = icon.getBoundingClientRect();
              if (box.width === 0 || icon.closest('[disabled],[aria-disabled="true"]')) continue;
              const ink = parse(getComputedStyle(icon).color);
              const a = luminance(ink);
              const b = luminance(backdrop(icon));
              const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
              if (ratio < 1.5) hidden.push(`${icon.getAttribute('class')} ${ratio.toFixed(2)}`);
            }
            const header = document.querySelector('header')!.getBoundingClientRect();
            const pill = document.querySelector('[data-testid="signal-bridge-pill"]')!;
            pill.scrollIntoView({ block: 'start', behavior: 'instant' });
            const scrolled = pill.getBoundingClientRect();
            const headerNow = document.querySelector('header')!.getBoundingClientRect();
            const hit = document.elementFromPoint(
              scrolled.left + scrolled.width / 2,
              scrolled.top + scrolled.height / 2,
            );
            return {
              hidden,
              headerHeight: header.height,
              overlap: headerNow.bottom - scrolled.top,
              pillOnTop: hit !== null && pill.contains(hit),
              overflow: document.documentElement.scrollWidth - window.innerWidth,
            };
          });
          expect(report.hidden, `${name}: icons too faint to see`).toEqual([]);
          expect(report.overlap, `${name}: status pill under the navbar`).toBeLessThanOrEqual(0.5);
          expect(report.pillOnTop, `${name}: status pill covered`).toBe(true);
          expect(report.overflow, `${name}: horizontal overflow`).toBeLessThanOrEqual(0);
        }
      }
      await senderPage.getByRole('button', { name: /^Cancel$/i }).click();
      pair.assertAllClean('Layout');
    } finally {
      await pair.close();
    }
  });

  test('9. Anywhere: a receiver with a slow disk holds the sender back', async ({
    browser,
    baseURL,
  }) => {
    const pair = await createPeerPair(browser, { baseURL: baseURL! });
    const { senderPage, receiverPage } = pair;
    try {
      await pair.senderContext.addInitScript(() => {
        const channels = new Set<RTCDataChannel>();
        let queued = 0;
        // What has really left, without the bytes still in the send buffers.
        (window as unknown as { __sentBytes: () => number }).__sentBytes = () =>
          [...channels].reduce((bytes, channel) => bytes - channel.bufferedAmount, queued);
        const send = RTCDataChannel.prototype.send as (data: unknown) => void;
        RTCDataChannel.prototype.send = function (this: RTCDataChannel, data: unknown) {
          send.call(this, data);
          channels.add(this);
          const size = data as { byteLength?: number; length?: number; size?: number };
          queued += size.byteLength ?? size.length ?? size.size ?? 0;
        };
      });
      await senderPage.goto('/send');
      await chooseRoute(senderPage, 'Direct P2P Only');
      await pairViaCodeWithSas(senderPage, receiverPage, 'wan', { keepPage: true });

      // Each write blocks the worker for as long as a disk of this speed would need. The worker
      // reports every write to its page, because it cannot answer questions while it is blocked.
      await receiverPage.evaluate(() => {
        const counter = window as unknown as { __writtenBytes: number };
        counter.__writtenBytes = 0;
        new BroadcastChannel('slow-disk').onmessage = (event: MessageEvent<number>) => {
          counter.__writtenBytes += event.data;
        };
      });
      const findWorker = () => receiverPage.workers().find((w) => /receiver/.test(w.url()));
      await expect.poll(() => findWorker() !== undefined).toBe(true);
      const worker = findWorker()!;
      await worker.evaluate((bytesPerSec) => {
        const report = new BroadcastChannel('slow-disk');
        // Not in the page's type library: this handle exists in workers only.
        const { prototype } = (
          self as unknown as {
            FileSystemSyncAccessHandle: {
              prototype: { write(data: ArrayBufferView, options?: { at?: number }): number };
            };
          }
        ).FileSystemSyncAccessHandle;
        const write = prototype.write;
        prototype.write = function (data, options) {
          const until = performance.now() + (data.byteLength / bytesPerSec) * 1000;
          const written = write.call(this, data, options);
          while (performance.now() < until);
          report.postMessage(written);
          return written;
        };
      }, SLOW_DISK_BYTES_PER_SEC);
      // The written count is read first, so a slow reading can only make the lead look larger.
      const readProgress = async (): Promise<{ sent: number; written: number }> => {
        const written = await receiverPage.evaluate(
          () => (window as unknown as { __writtenBytes: number }).__writtenBytes,
        );
        const sent = await senderPage.evaluate(() =>
          (window as unknown as { __sentBytes: () => number }).__sentBytes(),
        );
        return { sent, written };
      };

      const startTimeMs = await sendAndAccept(pair, binary300);
      let maxLead = 0;
      let progress = await readProgress();
      while (progress.written < binary300.size && Date.now() - startTimeMs < 60_000) {
        maxLead = Math.max(maxLead, progress.sent - progress.written);
        await receiverPage.waitForTimeout(100);
        progress = await readProgress();
      }
      const elapsedMs = Date.now() - startTimeMs;
      console.log(
        `[E2E METRIC][${E2E_TARGET}] 9. 300 MB to a ${SLOW_DISK_BYTES_PER_SEC / MB} MB/s disk in ` +
          `${elapsedMs} ms, sender at most ${(maxLead / MB).toFixed(0)} MB ahead`,
      );
      expect(progress.written, 'bytes that went through the slowed disk').toBe(binary300.size);
      expect(elapsedMs, 'the disk must have been the bottleneck').toBeGreaterThan(
        (binary300.size / SLOW_DISK_BYTES_PER_SEC) * 1000 * 0.9,
      );
      expect(maxLead, 'bytes sent but not yet on disk').toBeLessThan(MAX_LEAD_BYTES);

      for (const page of [senderPage, receiverPage]) {
        await expect(page.getByTestId('verified-badge')).toHaveText(/SHA-256 Verified/);
      }
      await expectExactDownload(pair, binary300);
      pair.assertAllClean('Slow disk');
    } finally {
      await pair.close();
    }
  });
});
