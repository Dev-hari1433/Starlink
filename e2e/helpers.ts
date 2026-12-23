import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  expect,
  type Browser,
  type BrowserContext,
  type ConsoleMessage,
  type Download,
  type Page,
} from '@playwright/test';

export const MB = 1024 * 1024;
export const TARGET_25MB = 25 * MB;
export const E2E_TARGET = process.env.E2E_TARGET === 'worker' ? 'worker' : 'node';

export function resolveScreenshotDir(): string {
  if (process.env.E2E_SCREENSHOT_DIR) {
    fs.mkdirSync(process.env.E2E_SCREENSHOT_DIR, { recursive: true });
    return process.env.E2E_SCREENSHOT_DIR;
  }
  const fallback = path.join(process.cwd(), 'test-results', 'screenshots');
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}

export interface FixtureFile {
  filePath: string;
  fileName: string;
  size: number;
  sha256: string;
}

const FIXTURES_DIR = path.join(process.cwd(), 'test-results', 'e2e-fixtures');

export function ensureRandomBinaryFixture(fileName: string, sizeBytes: number): FixtureFile {
  fs.mkdirSync(FIXTURES_DIR, { recursive: true });
  const filePath = path.join(FIXTURES_DIR, fileName);

  if (fs.existsSync(filePath)) {
    const stat = fs.statSync(filePath);
    if (stat.size === sizeBytes) {
      return {
        filePath,
        fileName,
        size: sizeBytes,
        sha256: hashFileSha256(filePath),
      };
    }
  }

  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'w');
  try {
    const blockSize = 1 * MB;
    let remaining = sizeBytes;
    while (remaining > 0) {
      const len = Math.min(blockSize, remaining);
      const buf = crypto.randomBytes(len);
      hash.update(buf);
      fs.writeSync(fd, buf);
      remaining -= len;
    }
  } finally {
    fs.closeSync(fd);
  }

  return {
    filePath,
    fileName,
    size: sizeBytes,
    sha256: hash.digest('hex'),
  };
}

function crc32(buf: Buffer): number {
  let crc = 0xffff_ffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      const mask = -(crc & 1);
      crc = (crc >>> 1) ^ (0xedb8_8320 & mask);
    }
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function ensureTestPngFixture(fileName: string, width = 64, height = 64): FixtureFile {
  fs.mkdirSync(FIXTURES_DIR, { recursive: true });
  const filePath = path.join(FIXTURES_DIR, fileName);

  const rawRows: Buffer[] = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 4);
    row[0] = 0; // no filter
    for (let x = 0; x < width; x += 1) {
      const off = 1 + x * 4;
      row[off] = Math.round((x / Math.max(1, width - 1)) * 255);
      row[off + 1] = Math.round((y / Math.max(1, height - 1)) * 180) + 40;
      row[off + 2] = 225;
      row[off + 3] = 255;
    }
    rawRows.push(row);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const compressed = zlib.deflateSync(Buffer.concat(rawRows));
  const pngBuffer = Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);

  fs.writeFileSync(filePath, pngBuffer);
  return {
    filePath,
    fileName,
    size: pngBuffer.length,
    sha256: crypto.createHash('sha256').update(pngBuffer).digest('hex'),
  };
}

export function hashFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(1 * MB);
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export interface ErrorCollector {
  consoleErrors: string[];
  pageErrors: string[];
  assertClean(label: string): void;
}

export function attachErrorCollector(
  page: Page,
  label: string,
  streamLanes?: Set<number>,
): ErrorCollector {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  let warnings = 0;

  page.on('console', (msg: ConsoleMessage) => {
    if (process.env.E2E_DEBUG || /Resuming from receiver BitSet/.test(msg.text())) {
      console.log(`[E2E DIAG][${label}] ${(performance.now() / 1000).toFixed(1)}s ${msg.text()}`);
    }
    if (msg.type() === 'error') {
      consoleErrors.push(`[${label} console.error] ${msg.text()}`);
    } else if (msg.type() === 'warning' && /starlink|fluxdrop/i.test(msg.text())) {
      warnings += 1;
      if (warnings > 12) return;
      console.log(`[E2E DIAG][${label} warn] ${msg.text()}`);
    }
  });
  page.on('websocket', (ws) => {
    const wsUrl = ws.url();
    const laneMatch = wsUrl.match(/\/(?:stream|lan-stream)\/[A-Za-z0-9]+\/(\d+)/);
    if (laneMatch && streamLanes) {
      streamLanes.add(Number.parseInt(laneMatch[1]!, 10));
    }
    ws.on('close', () => {
      console.log(`[E2E DIAG][${label} ws-close] ${wsUrl}`);
    });
    ws.on('socketerror', (err) => {
      console.log(`[E2E DIAG][${label} ws-error] ${wsUrl}: ${err}`);
    });
  });
  page.on('pageerror', (err: Error) => {
    pageErrors.push(`[${label} pageerror] ${err.message}`);
  });

  return {
    consoleErrors,
    pageErrors,
    assertClean(testLabel: string) {
      expect(
        consoleErrors,
        `Unexpected console errors in ${testLabel} (${label}):\n${consoleErrors.join('\n')}`,
      ).toEqual([]);
      expect(
        pageErrors,
        `Unexpected uncaught page errors in ${testLabel} (${label}):\n${pageErrors.join('\n')}`,
      ).toEqual([]);
    },
  };
}

export interface PeerPair {
  senderContext: BrowserContext;
  receiverContext: BrowserContext;
  senderPage: Page;
  receiverPage: Page;
  senderErrors: ErrorCollector;
  receiverErrors: ErrorCollector;
  senderStreamLanes: Set<number>;
  receiverStreamLanes: Set<number>;
  close(): Promise<void>;
  assertAllClean(testLabel: string): void;
}

/**
 * Installs an init script that ONLY removes File System Access pickers so that
 * 100% of real OPFS disk streaming runs automatically without native OS dialogs.
 * Zero WebRTC/DataChannel/transfer mocking.
 */
async function disableNativeSavePickers(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const clearProp = (name: string) => {
      try {
        Object.defineProperty(window, name, {
          value: undefined,
          writable: true,
          configurable: true,
        });
      } catch {
        // Ignore non-configurable properties.
      }
      try {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete (window as unknown as Record<string, unknown>)[name];
      } catch {
        // Ignore if delete is disallowed.
      }
    };
    clearProp('showSaveFilePicker');
    clearProp('showDirectoryPicker');
  });
}

export async function createPeerPair(
  browser: Browser,
  options: {
    baseURL: string;
    viewport?: { width: number; height: number };
    colorScheme?: 'light' | 'dark';
    grantClipboard?: boolean;
  },
): Promise<PeerPair> {
  const ctxOpts = {
    baseURL: options.baseURL,
    viewport: options.viewport ?? { width: 1280, height: 800 },
    colorScheme: options.colorScheme ?? 'light',
    acceptDownloads: true,
  };

  const senderContext = await browser.newContext({
    ...ctxOpts,
    permissions: options.grantClipboard ? ['clipboard-read', 'clipboard-write'] : ['clipboard-write'],
  });
  const receiverContext = await browser.newContext({
    ...ctxOpts,
    permissions: options.grantClipboard ? ['clipboard-read', 'clipboard-write'] : ['clipboard-write'],
  });

  await disableNativeSavePickers(senderContext);
  await disableNativeSavePickers(receiverContext);

  // Also capture written clipboard URLs reliably in headless environments without altering app logic.
  await senderContext.addInitScript(() => {
    const origWriteText = navigator.clipboard?.writeText?.bind(navigator.clipboard);
    if (origWriteText) {
      Object.defineProperty(window, '__lastCopiedText', {
        value: '',
        writable: true,
        configurable: true,
      });
      navigator.clipboard.writeText = async (text: string) => {
        (window as unknown as { __lastCopiedText: string }).__lastCopiedText = text;
        return origWriteText(text);
      };
    }
  });

  const senderPage = await senderContext.newPage();
  const receiverPage = await receiverContext.newPage();

  const senderStreamLanes = new Set<number>();
  const receiverStreamLanes = new Set<number>();
  const senderErrors = attachErrorCollector(senderPage, 'sender', senderStreamLanes);
  const receiverErrors = attachErrorCollector(receiverPage, 'receiver', receiverStreamLanes);

  return {
    senderContext,
    receiverContext,
    senderPage,
    receiverPage,
    senderErrors,
    receiverErrors,
    senderStreamLanes,
    receiverStreamLanes,
    async close() {
      await Promise.allSettled([senderContext.close(), receiverContext.close()]);
    },
    assertAllClean(testLabel: string) {
      senderErrors.assertClean(testLabel);
      receiverErrors.assertClean(testLabel);
    },
  };
}

export async function selectMode(page: Page, mode: 'lan' | 'wan'): Promise<void> {
  const label = mode === 'lan' ? /Same Wi-Fi/i : /Anywhere \(Internet/i;
  await page.getByRole('button', { name: label }).click();
}

export async function attachFileToSender(page: Page, filePath: string | string[]): Promise<void> {
  const fileInput = page.locator('input[type="file"]:not([webkitdirectory])').first();
  await fileInput.setInputFiles(filePath);
}

export async function readRoomCodeAndShareUrl(senderPage: Page): Promise<{
  roomId: string;
  shareUrl: string;
}> {
  await expect(senderPage.getByText(/6-character room code/i)).toBeVisible();
  const codeText = await senderPage.evaluate(() => {
    const labels = Array.from(document.querySelectorAll('div, span'));
    const label = labels.find(
      (el) =>
        el.children.length === 0 &&
        /^6-character room code$/i.test(el.textContent?.trim() ?? ''),
    );
    const nextText = label?.nextElementSibling?.textContent?.trim() ?? '';
    if (/^[A-HJ-NP-Z2-9]{6}$/.test(nextText)) {
      return nextText;
    }
    const containerText = label?.parentElement?.textContent ?? '';
    const match = containerText.match(/([A-HJ-NP-Z2-9]{6})/);
    return match?.[1] ?? '';
  });
  expect(codeText, 'Expected a valid 6-character room code in PairingCard').toMatch(
    /^[A-HJ-NP-Z2-9]{6}$/,
  );

  await senderPage.getByRole('button', { name: /^Copy Link$/i }).click();
  await expect(senderPage.getByRole('button', { name: /Share Link Copied/i })).toBeVisible();

  const shareUrl = await senderPage.evaluate(async () => {
    const captured = (window as unknown as { __lastCopiedText?: string }).__lastCopiedText;
    if (captured && captured.includes('/r/')) return captured;
    try {
      return await navigator.clipboard.readText();
    } catch {
      return '';
    }
  });
  expect(shareUrl, 'Expected share URL containing /r/:roomId#secret').toMatch(
    /\/r\/[A-HJ-NP-Z2-9]{6}\?m=[lw]#[A-Za-z0-9_-]+/,
  );

  return { roomId: codeText, shareUrl };
}

export async function pairViaCodeWithSas(
  senderPage: Page,
  receiverPage: Page,
  mode: 'lan' | 'wan',
  options: { keepPage?: boolean } = {},
): Promise<{ roomId: string; sasCode: string }> {
  if (!options.keepPage) {
    await senderPage.goto('/send');
    await selectMode(senderPage, mode);
  }
  await senderPage.getByRole('button', { name: /Create Share Link & QR/i }).click();
  const { roomId } = await readRoomCodeAndShareUrl(senderPage);

  await receiverPage.goto('/receive');
  await selectMode(receiverPage, mode);
  await receiverPage.getByPlaceholder(/7WJLK9 or paste share link/i).fill(roomId);
  await receiverPage.getByRole('button', { name: /Connect to Sender/i }).click();

  // Wait for 4-digit SAS confirmation on both devices.
  await expect(senderPage.getByText(/Approve this device\?/i)).toBeVisible({ timeout: 20_000 });
  await expect(receiverPage.getByText(/Confirm code on sender screen/i)).toBeVisible({
    timeout: 20_000,
  });

  const senderSas = await senderPage.evaluate(() => {
    const nodes = Array.from(document.querySelectorAll('div, p, span'));
    const sasEl = nodes.find(
      (el) => el.children.length === 0 && /^\d{4}$/.test(el.textContent?.trim() ?? ''),
    );
    return sasEl?.textContent?.trim() ?? '';
  });
  const receiverSas = await receiverPage.evaluate(() => {
    const nodes = Array.from(document.querySelectorAll('div, p, span'));
    const sasEl = nodes.find(
      (el) => el.children.length === 0 && /^\d{4}$/.test(el.textContent?.trim() ?? ''),
    );
    return sasEl?.textContent?.trim() ?? '';
  });

  expect(senderSas, 'Sender SAS code must be 4 digits').toMatch(/^\d{4}$/);
  expect(receiverSas, 'Receiver SAS code must be 4 digits').toMatch(/^\d{4}$/);
  expect(senderSas, 'Sender and Receiver SAS codes must match').toBe(receiverSas);

  await senderPage.getByRole('button', { name: new RegExp(`Approve Connection.*${senderSas}`, 'i') }).click();
  await expect(receiverPage.getByText(/Connected — waiting for files/i)).toBeVisible({
    timeout: 25_000,
  });

  return { roomId, sasCode: senderSas };
}

export async function pairViaShareUrl(
  senderPage: Page,
  receiverPage: Page,
  mode: 'lan' | 'wan',
): Promise<{ roomId: string; shareUrl: string }> {
  await senderPage.goto('/send');
  await selectMode(senderPage, mode);
  await senderPage.getByRole('button', { name: /Create Share Link & QR/i }).click();
  const { roomId, shareUrl } = await readRoomCodeAndShareUrl(senderPage);

  await receiverPage.goto(shareUrl);
  await expect(receiverPage.getByText(/Connected — waiting for files/i)).toBeVisible({
    timeout: 25_000,
  });

  return { roomId, shareUrl };
}

export interface TransferSampleMetrics {
  routeLabel: string;
  maxActiveLanes: number;
  targetLanes: number;
  sawPositiveSpeed: boolean;
  elapsedMs: number;
  sustainedMBps: number;
  sustainedMbps: number;
  bytes: number;
  samples: number;
}

/**
 * Samples live Transfer stats telemetry while a transfer runs to completion.
 */
export async function monitorTransferUntilComplete(
  senderPage: Page,
  receiverPage: Page,
  options: {
    expectedFiles: number;
    totalBytes: number;
    startTimeMs: number;
    timeoutMs?: number;
    observedStreamLanes?: Set<number>;
  },
): Promise<TransferSampleMetrics> {
  const timeoutMs = options.timeoutMs ?? 90_000;
  let routeLabel = 'unknown';
  let maxActiveLanes = 0;
  let targetLanes = 0;
  let sawPositiveSpeed = false;
  let samples = 0;
  let drawerToggled = false;

  const deadline = Date.now() + timeoutMs;
  const senderDoneHeading = new RegExp(`${options.expectedFiles} file${options.expectedFiles === 1 ? '' : 's'} sent`, 'i');
  const receiverDoneHeading = new RegExp(`${options.expectedFiles} file${options.expectedFiles === 1 ? '' : 's'} received`, 'i');

  while (Date.now() < deadline) {
    const snap = await senderPage.evaluate(() => {
      const body = document.body.innerText;
      const lanesPillText =
        document.querySelector('[data-testid="telemetry-lanes-pill"]')?.textContent?.trim() ?? '';
      const routePillText =
        document.querySelector('[data-testid="telemetry-route-pill"]')?.textContent?.trim() ?? '';
      const speedBtnText =
        document.querySelector('[data-testid="telemetry-speed-btn"]')?.textContent?.trim() ?? '';
      const drawerToggleText =
        document.querySelector('[data-testid="transfer-stats-toggle"]')?.textContent?.trim() ?? '';

      const pillLaneMatch = lanesPillText.match(/(\d+)\s+lanes?\s+active/i);
      const toggleLaneMatch = drawerToggleText.match(/(\d+)\s*\/\s*(\d+)/);
      const activeMatch = body.match(/Active lanes\s*(\d+)\s*\/\s*(\d+)/i);
      const activeBadgeMatch = body.match(/(\d+)\s+lanes?\s+active/i);
      const routeMatch =
        routePillText ||
        body.match(
          /(Direct LAN · TCP Turbo|Direct LAN · WebRTC|Direct P2P · WebRTC|Encrypted Relay \(TURN\)|E2EE Turbo Relay \(Port 443\)|Negotiating route…)/i,
        )?.[1] ||
        'unknown';
      const speedSource = speedBtnText || body;
      const speedMatch = speedSource.match(/(\d+(?:\.\d+)?)\s*(B\/s|KB\/s|MB\/s|GB\/s|Mbps)/i);
      const speedVal = speedMatch ? Number.parseFloat(speedMatch[1]!) : 0;

      let active = 0;
      let target = 0;
      if (activeMatch) {
        active = Number.parseInt(activeMatch[1]!, 10);
        target = Number.parseInt(activeMatch[2]!, 10);
      } else if (pillLaneMatch) {
        active = Number.parseInt(pillLaneMatch[1]!, 10);
      } else if (activeBadgeMatch) {
        active = Number.parseInt(activeBadgeMatch[1]!, 10);
      }
      if (toggleLaneMatch) {
        const tActive = Number.parseInt(toggleLaneMatch[1]!, 10);
        const tTarget = Number.parseInt(toggleLaneMatch[2]!, 10);
        if (tActive > active) active = tActive;
        if (tTarget > target) target = tTarget;
      }

      const avgSpeedMatch = body.match(/Avg speed\s*(\d+(?:\.\d+)?)\s*(B\/s|KB\/s|MB\/s|GB\/s|Mbps)/i);
      const avgSpeedVal = avgSpeedMatch ? Number.parseFloat(avgSpeedMatch[1]!) : 0;

      return {
        body,
        active,
        target,
        route: routeMatch,
        speedVal,
        avgSpeedVal,
      };
    });

    samples += 1;
    const streamLaneCount = options.observedStreamLanes?.size ?? 0;
    if (snap.active > maxActiveLanes) maxActiveLanes = snap.active;
    if (streamLaneCount > maxActiveLanes) maxActiveLanes = streamLaneCount;
    if (snap.target > targetLanes) targetLanes = snap.target;
    if (streamLaneCount > targetLanes) targetLanes = streamLaneCount;
    if (snap.route !== 'unknown' && snap.route !== 'Negotiating route…') {
      routeLabel = snap.route;
    }
    if (snap.speedVal > 0 || snap.avgSpeedVal > 0) sawPositiveSpeed = true;

    const senderDone = senderDoneHeading.test(snap.body);
    const receiverDone = await receiverPage
      .getByRole('heading', { name: receiverDoneHeading })
      .isVisible()
      .catch(() => false);

    if (senderDone && receiverDone) {
      const elapsedMs = Math.max(1, Date.now() - options.startTimeMs);
      const sustainedMBps = options.totalBytes / MB / (elapsedMs / 1000);
      const sustainedMbps = (options.totalBytes * 8) / 1_000_000 / (elapsedMs / 1000);
      return {
        routeLabel,
        maxActiveLanes,
        targetLanes,
        sawPositiveSpeed,
        elapsedMs,
        sustainedMBps,
        sustainedMbps,
        bytes: options.totalBytes,
        samples,
      };
    }

    // Open Transfer stats drawer lazily after capturing the initial telemetry sample
    // so fast ~2s transfers never finish before activeLanes is sampled.
    if (!drawerToggled && !senderDone) {
      const statsBtn = senderPage.locator('[data-testid="transfer-stats-toggle"]');
      const expanded = await statsBtn.getAttribute('aria-expanded', { timeout: 250 }).catch(() => null);
      if (expanded !== null) {
        if (expanded === 'false') {
          await statsBtn.click({ timeout: 250 }).catch(() => {});
        }
        drawerToggled = true;
      }
    }

    await senderPage.waitForTimeout(50);
  }

  throw new Error(`Timed out after ${timeoutMs}ms waiting for transfer completion`);
}

/**
 * Clicks a button (`Pause` or `Cancel`) inside the page loop as soon as
 * transfer progress reaches [minPct, 85]% (falling back to immediate click
 * if progress jumps straight past minPct while still active).
 */
export async function clickControlMidTransfer(
  page: Page,
  buttonText: 'Pause' | 'Cancel',
  minPct = 15,
  timeoutMs = 30_000,
): Promise<{ clickedAtPct: number; clickedAtMs: number }> {
  const result = await page.evaluate(
    async ({ label, minPercent, timeout }) => {
      const start = Date.now();
      const targetRegex = new RegExp(`^${label}$`, 'i');
      while (Date.now() - start < timeout) {
        const buttons = Array.from(document.querySelectorAll('button'));
        const btn = buttons.find(
          (b) => targetRegex.test((b.textContent ?? '').trim()) && !b.disabled,
        );
        if (btn) {
          const text = document.body.innerText;
          const pctMatches = Array.from(text.matchAll(/(\d{1,3})%/g)).map((m) =>
            Number.parseInt(m[1]!, 10),
          );
          const pct = pctMatches.find((p) => p >= 0 && p <= 99) ?? 0;
          if (pct >= minPercent) {
            const clickedAtMs = performance.timeOrigin + performance.now();
            btn.click();
            return { ok: true, clickedAtPct: pct, clickedAtMs };
          }
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      return { ok: false, clickedAtPct: -1, clickedAtMs: 0 };
    },
    { label: buttonText, minPercent: minPct, timeout: timeoutMs },
  );

  expect(result.ok, `Could not click ${buttonText} mid-transfer (transfer may have finished too fast or never started)`).toBe(true);
  return { clickedAtPct: result.clickedAtPct, clickedAtMs: result.clickedAtMs };
}

export async function verifyDownloadedFile(
  download: Download,
  expectedSize: number,
  expectedSha256: string,
  label: string,
): Promise<void> {
  const savePath = path.join(
    os.tmpdir(),
    `starlink-e2e-${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${download.suggestedFilename()}`,
  );
  await download.saveAs(savePath);
  try {
    const stat = fs.statSync(savePath);
    expect(stat.size, `${label}: downloaded byte length mismatch`).toBe(expectedSize);
    const actualSha = hashFileSha256(savePath);
    expect(actualSha, `${label}: downloaded SHA-256 mismatch`).toBe(expectedSha256);
  } finally {
    fs.rmSync(savePath, { force: true });
  }
}

export async function getOpfsStats(
  page: Page,
): Promise<{ fileCount: number; totalBytes: number; files: string[] }> {
  return page.evaluate(async () => {
    if (!navigator.storage?.getDirectory) {
      return { fileCount: 0, totalBytes: 0, files: [] };
    }
    const root = await navigator.storage.getDirectory();
    let fileCount = 0;
    let totalBytes = 0;
    const files: string[] = [];

    const walk = async (dir: FileSystemDirectoryHandle, prefix: string) => {
      const entriesFn = (dir as unknown as {
        entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
      }).entries;
      if (typeof entriesFn !== 'function') return;
      for await (const [name, handle] of entriesFn.call(dir)) {
        if (handle.kind === 'directory') {
          await walk(handle as FileSystemDirectoryHandle, `${prefix}${name}/`);
        } else if (handle.kind === 'file') {
          const f = await (handle as FileSystemFileHandle).getFile();
          fileCount += 1;
          totalBytes += f.size;
          files.push(`${prefix}${name}`);
        }
      }
    };

    await walk(root, '');
    return { fileCount, totalBytes, files };
  });
}

export async function assertNoContradictoryStates(
  page: Page,
  expected: 'paused' | 'reconnecting' | 'ready' | 'transferring' | 'completed',
): Promise<void> {
  const body = await page.evaluate(() => document.body.innerText);
  const hasPaused = /\bPaused\b/.test(body);
  const hasInterrupted = /Connection interrupted/i.test(body);
  const hasRetryNow = /\bRetry Now\b/i.test(body);

  if (expected === 'paused') {
    expect(hasPaused, 'Expected Paused indicator').toBe(true);
    expect(hasInterrupted, 'Paused state must NOT show Connection interrupted').toBe(false);
    expect(hasRetryNow, 'Paused state must NOT show Retry Now').toBe(false);
    expect(/\bCancelled\b/.test(body), 'Paused state must NOT show Cancelled').toBe(false);
  } else if (expected === 'reconnecting') {
    expect(hasInterrupted, 'Expected Connection interrupted banner').toBe(true);
    expect(hasRetryNow, 'Expected Retry Now button').toBe(true);
    expect(hasPaused, 'Reconnecting state must NOT show Paused').toBe(false);
  } else if (expected === 'ready') {
    expect(hasPaused, 'Clean ready state must NOT retain Paused').toBe(false);
    expect(hasInterrupted, 'Clean ready state must NOT retain Connection interrupted').toBe(false);
    expect(hasRetryNow, 'Clean ready state must NOT retain Retry Now').toBe(false);
  }
}

export async function readDisplayedSpeedValue(page: Page): Promise<number> {
  return page.evaluate(() => {
    const matches = Array.from(document.body.innerText.matchAll(/(\d+(?:\.\d+)?)\s*(B\/s|KB\/s|MB\/s|GB\/s|Mbps)/gi));
    if (matches.length === 0) return 0;
    const primary = matches[0]!;
    return Number.parseFloat(primary[1]!);
  });
}

export function formatMetricLine(label: string, m: TransferSampleMetrics): string {
  const lanesStr = m.targetLanes > 0 ? `${m.maxActiveLanes} / ${m.targetLanes}` : `${m.maxActiveLanes}`;
  return (
    `[E2E METRIC][${E2E_TARGET}] ${label} | route="${m.routeLabel}" | lanes=${lanesStr} | ` +
    `elapsed=${m.elapsedMs}ms | sustained=${m.sustainedMBps.toFixed(2)} MB/s (${m.sustainedMbps.toFixed(1)} Mbps) | ` +
    `samples=${m.samples}`
  );
}
