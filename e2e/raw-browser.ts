import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import WebSocket from 'ws';

/**
 * A bare Chromium driver for throughput measurements.
 *
 * Playwright turns on DevTools network tracking for every worker, which copies
 * each WebSocket frame, base64-encoded, through the browser's main thread into
 * Node. On a stream pipe that overhead is several times the cost of the transfer
 * itself, so speeds are measured in the same browser build without it.
 */
export interface RawPage {
  evaluate<T>(expression: string): Promise<T>;
  setFile(selector: string, filePath: string): Promise<void>;
  goto(url: string): Promise<void>;
  /** Gives the page's WebRTC traffic a real link's delay and loss. Call before pairing. */
  shapeUplink(link: { latencyMs: number; lossPct?: number }): Promise<void>;
  /** Polls until the expression is truthy and returns its value. */
  waitFor<T>(expression: string, timeoutMs?: number): Promise<T>;
  readonly errors: string[];
  /** Console output, for explaining a failure. */
  readonly log: string[];
}

export interface RawBrowser {
  newPage(initScript?: string): Promise<RawPage>;
  close(): Promise<void>;
}

interface CdpReply {
  id?: number;
  sessionId?: string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message: string };
}

async function readDebuggerUrl(proc: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`Chromium did not start:\n${output}`)), 20_000);
    proc.stderr!.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      const match = /DevTools listening on (ws:\S+)/.exec(output);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]!);
      }
    });
    proc.once('exit', (code) => reject(new Error(`Chromium exited with ${code}:\n${output}`)));
  });
}

export async function launchRawBrowser(): Promise<RawBrowser> {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'starlink-raw-'));
  const proc = spawn(
    process.env.E2E_BROWSER_PATH || chromium.executablePath(),
    [
      '--headless',
      // Chromium refuses to start its sandbox as root, as in most CI containers. Playwright
      // passes the same flag, and these pages only ever load the local test server.
      ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--disable-features=WebRtcHideLocalIpsWithMdns',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const socket = new WebSocket(await readDebuggerUrl(proc), { maxPayload: 64 * 1024 * 1024 });
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });

  let nextId = 0;
  const waiting = new Map<number, (reply: CdpReply) => void>();
  const listeners = new Map<string, (reply: CdpReply) => void>();
  socket.on('message', (raw) => {
    const reply = JSON.parse(raw.toString()) as CdpReply;
    if (reply.id !== undefined) {
      waiting.get(reply.id)?.(reply);
      waiting.delete(reply.id);
    } else if (reply.sessionId) {
      listeners.get(reply.sessionId)?.(reply);
    }
  });
  const send = (
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      waiting.set(id, (reply) => {
        if (reply.error) reject(new Error(`${method}: ${reply.error.message}`));
        else resolve(reply.result ?? {});
      });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });

  return {
    async newPage(initScript) {
      const { browserContextId } = await send('Target.createBrowserContext');
      const { targetId } = await send('Target.createTarget', {
        url: 'about:blank',
        browserContextId,
        width: 1280,
        height: 800,
      });
      const attached = await send('Target.attachToTarget', { targetId, flatten: true });
      const sessionId = attached.sessionId as string;
      const errors: string[] = [];
      const log: string[] = [];
      listeners.set(sessionId, ({ method, params }) => {
        if (method === 'Runtime.exceptionThrown') errors.push(JSON.stringify(params));
        if (method === 'Runtime.consoleAPICalled') {
          const args = params?.args as Array<{ value?: unknown; preview?: unknown }>;
          const text = args.map((a) => String(a.value ?? JSON.stringify(a.preview))).join(' ');
          if (params?.type === 'error') errors.push(text);
          log.push(`${(performance.now() / 1000).toFixed(1)}s ${text}`);
        }
      });
      await send('Runtime.enable', {}, sessionId);
      await send('Page.enable', {}, sessionId);
      if (initScript) {
        await send('Page.addScriptToEvaluateOnNewDocument', { source: initScript }, sessionId);
      }

      const evaluate = async <T>(expression: string): Promise<T> => {
        const reply = await send(
          'Runtime.evaluate',
          { expression, awaitPromise: true, returnByValue: true, userGesture: true },
          sessionId,
        );
        if (reply.exceptionDetails) throw new Error(JSON.stringify(reply.exceptionDetails));
        return (reply.result as { value: T }).value;
      };
      const page: RawPage = {
        errors,
        log,
        evaluate,
        async goto(url) {
          await send('Page.navigate', { url }, sessionId);
          await new Promise((r) => setTimeout(r, 300));
          await page.waitFor(`document.readyState === 'complete'`);
        },
        async shapeUplink({ latencyMs, lossPct = 0 }) {
          await send('Network.enable', {}, sessionId);
          await send(
            'Network.emulateNetworkConditions',
            {
              offline: false,
              latency: latencyMs,
              downloadThroughput: -1,
              uploadThroughput: -1,
              packetLoss: lossPct,
              packetQueueLength: 200_000,
            },
            sessionId,
          );
        },
        async setFile(selector, filePath) {
          const { result } = await send(
            'Runtime.evaluate',
            { expression: `document.querySelector(${JSON.stringify(selector)})` },
            sessionId,
          );
          const { objectId } = result as { objectId: string };
          await send('DOM.setFileInputFiles', { files: [filePath], objectId }, sessionId);
        },
        async waitFor<T>(expression: string, timeoutMs = 30_000) {
          const deadline = Date.now() + timeoutMs;
          for (;;) {
            const value = await evaluate<T>(expression).catch(() => undefined);
            if (value) return value as T;
            if (Date.now() > deadline) {
              const text = await evaluate<string>('document.body.innerText').catch(() => '');
              throw new Error(`Timed out waiting for ${expression}\n${text.slice(0, 1500)}`);
            }
            await new Promise((r) => setTimeout(r, 100));
          }
        },
      };
      return page;
    },
    async close() {
      const exited = new Promise((resolve) => proc.once('exit', resolve));
      await Promise.race([send('Browser.close').catch(() => {}), exited]);
      await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
      proc.kill();
      socket.terminate();
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

const HIDE_PICKERS = `
  delete window.showSaveFilePicker; delete window.showDirectoryPicker;
  Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true });
  Object.defineProperty(window, 'showDirectoryPicker', { value: undefined, configurable: true });
`;

const button = (pattern: string): string =>
  `[...document.querySelectorAll('button')].find((b) => !b.disabled && ${pattern}.test(b.textContent.trim()))`;
export const clickWhenReady = (page: RawPage, pattern: string): Promise<boolean> =>
  page.waitFor<boolean>(`(() => { const b = ${button(pattern)}; if (b) b.click(); return !!b; })()`);

export interface RawPair {
  browser: RawBrowser;
  sender: RawPage;
  receiver: RawPage;
}

/** Pairs two isolated contexts by share link and leaves one file waiting to be accepted. */
export async function offerFile(options: {
  baseURL: string;
  mode: 'lan' | 'wan';
  filePath: string;
  engine?: RegExp;
  /** Picks a Speed Lanes button instead of the default. */
  lanes?: number;
  uplink?: { latencyMs: number; lossPct?: number };
}): Promise<RawPair> {
  const browser = await launchRawBrowser();
  try {
    const sender = await browser.newPage(HIDE_PICKERS);
    const receiver = await browser.newPage(HIDE_PICKERS);
    if (options.uplink) await sender.shapeUplink(options.uplink);
    await sender.goto(`${options.baseURL}/send`);
    await clickWhenReady(
      sender,
      options.mode === 'lan' ? '/Same Wi-Fi/i' : '/Anywhere \\(Internet/i',
    );
    if (options.engine) {
      await clickWhenReady(sender, '/^Performance/');
      await clickWhenReady(sender, options.engine.toString());
      if (options.lanes) await clickWhenReady(sender, `/^(Auto \\()?${options.lanes}\\)?$/`);
    }
    await sender.evaluate(`navigator.clipboard.writeText = async (t) => { window.__link = t; }`);
    await clickWhenReady(sender, '/Create Share Link/i');
    await clickWhenReady(sender, '/^Copy Link$/i');
    await receiver.goto(await sender.waitFor<string>('window.__link'));
    await receiver.waitFor(`/Connected — waiting for files/i.test(document.body.innerText)`);
    await sender.setFile('input[type=file]:not([webkitdirectory])', options.filePath);
    await clickWhenReady(sender, '/Send 1 Item/i');
    await receiver.waitFor(`!!${button('/Accept & Save/i')}`);
    return { browser, sender, receiver };
  } catch (err) {
    await browser.close();
    throw err;
  }
}

export interface ThroughputResult {
  mbps: number;
  peakLanes: number;
  route: string;
  transferMs: number;
  verifyMs: number;
  errors: string[];
}

/** Times one file from the receiver accepting to the receiver showing the verified result. */
export async function measureThroughput(options: {
  baseURL: string;
  mode: 'lan' | 'wan';
  filePath: string;
  size: number;
  engine?: RegExp;
  lanes?: number;
  uplink?: { latencyMs: number; lossPct?: number };
}): Promise<ThroughputResult> {
  const { browser, sender, receiver } = await offerFile(options);
  try {
    await sender.evaluate(`(() => {
      window.__lanes = 0; window.__route = '';
      setInterval(() => {
        const lanes = document.querySelector('[data-testid="telemetry-lanes-pill"]')?.textContent ?? '';
        window.__lanes = Math.max(window.__lanes, Number(/\\d+/.exec(lanes)?.[0] ?? 0));
        window.__route = document.querySelector('[data-testid="telemetry-route-pill"]')?.textContent || window.__route;
      }, 100);
    })()`);
    const timing = await receiver.evaluate<{ total: number; verify: string }>(`new Promise((resolve, reject) => {
      const start = performance.now();
      ${button('/Accept & Save/i')}.click();
      const timer = setInterval(() => {
        const badge = document.querySelector('[data-testid="verified-badge"]');
        if (badge) {
          clearInterval(timer);
          resolve({ total: performance.now() - start, verify: badge.dataset.verifyMs ?? '-1' });
        } else if (performance.now() - start > 40000) {
          clearInterval(timer);
          reject(new Error(document.body.innerText.slice(0, 800)));
        }
      }, 10);
    })`);
    const [peakLanes, route] = await sender.evaluate<[number, string]>(
      '[window.__lanes, window.__route]',
    );
    return {
      mbps: (options.size * 8) / 1000 / timing.total,
      transferMs: timing.total,
      verifyMs: Number(timing.verify),
      peakLanes,
      route: route.trim(),
      errors: [...sender.errors, ...receiver.errors],
    };
  } catch (err) {
    const tail = (page: RawPage) => page.log.slice(-20).join('\n');
    throw new Error(`${String(err)}\n--- sender\n${tail(sender)}\n--- receiver\n${tail(receiver)}`);
  } finally {
    await browser.close();
  }
}

/** What a page currently claims, for checking that every label tells the same story. */
export const PAGE_STATE = `({
  state: document.querySelector('[data-testid="signal-bridge"]')?.dataset.transferState ?? null,
  speed: document.querySelector('[data-testid="telemetry-speed-btn"]')?.innerText.trim() ?? null,
  paused: /\\bPaused\\b/.test(document.body.innerText),
  cancelled: /\\bCancelled\\b/.test(document.body.innerText),
  interrupted: !!document.querySelector('[data-testid="reconnecting-banner"]'),
  retry: !!document.querySelector('[data-testid="retry-now-btn"]'),
  progress: Number(/(\\d{1,3})%/.exec(document.body.innerText)?.[1] ?? 0),
  verifyMs: Number(document.querySelector('[data-testid="verified-badge"]')?.dataset.verifyMs ?? -1),
})`;

export interface PageState {
  state: string | null;
  speed: string | null;
  paused: boolean;
  cancelled: boolean;
  interrupted: boolean;
  retry: boolean;
  progress: number;
  verifyMs: number;
}

const DIGEST_PART = 8 * 1024 * 1024;

/** SHA-256 over the SHA-256 of each 8 MB part, so a large file never sits in RAM whole. */
export function digestFile(filePath: string): string {
  const parts: Buffer[] = [];
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(DIGEST_PART);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      parts.push(crypto.createHash('sha256').update(buffer.subarray(0, read)).digest());
    }
  } finally {
    fs.closeSync(fd);
  }
  return crypto.createHash('sha256').update(Buffer.concat(parts)).digest('hex');
}

/** The same digest over the file behind the receiver's Save link. */
export function digestReceived(page: RawPage): Promise<string> {
  return page.evaluate<string>(`(async () => {
    const blob = await (await fetch(document.querySelector('a[download]').href)).blob();
    const parts = [];
    for (let at = 0; at < blob.size; at += ${DIGEST_PART}) {
      const bytes = await blob.slice(at, at + ${DIGEST_PART}).arrayBuffer();
      parts.push(...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    }
    const root = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(parts)));
    return [...root].map((b) => b.toString(16).padStart(2, '0')).join('');
  })()`);
}
