import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildShareUrl,
  isPlainHttpLocalhost,
  resolveShareOrigin,
} from '../src/lib/pairing.js';
import {
  SAFE_MEMORY_LIMIT_BYTES,
  buildStorageUnavailableMessage,
  describeSaveFailure,
  detectStorageBackend,
} from '../src/lib/storage/detect.js';
import {
  SwStreamWriter,
  buildStreamDownloadHeaders,
} from '../src/lib/storage/sw-stream-adapter.js';
import { WebRTCSession } from '../src/lib/webrtc-session.js';
import type { SessionSnapshot } from '../src/types/transfer.js';

const CLIENT_ROOT = path.resolve(import.meta.dirname, '..');

function makeFakeWindow(overrides: Record<string, unknown> = {}) {
  return {
    isSecureContext: true,
    location: {
      protocol: 'https:',
      hostname: 'localhost',
      host: 'localhost:5173',
      origin: 'https://localhost:5173',
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    ...overrides,
  };
}

describe('multi-GB disk streaming across desktop Chromium, Firefox Private, and LAN HTTPS', () => {
  it('never rewrites plain http://localhost to insecure http://192.168.x.x and allows HTTPS rewrite', () => {
    assert.equal(isPlainHttpLocalhost({ protocol: 'http:', hostname: 'localhost' }), true);
    assert.equal(isPlainHttpLocalhost({ protocol: 'http:', hostname: '127.0.0.1' }), true);
    assert.equal(isPlainHttpLocalhost({ protocol: 'https:', hostname: 'localhost' }), false);

    assert.equal(
      resolveShareOrigin('http://localhost:5173', '192.168.0.100'),
      'http://localhost:5173',
    );
    assert.equal(
      resolveShareOrigin('http://127.0.0.1:5173', '192.168.0.100'),
      'http://127.0.0.1:5173',
    );
    assert.equal(
      resolveShareOrigin('https://localhost:5173', '192.168.0.100'),
      'https://192.168.0.100:5173',
    );

    const url = buildShareUrl(
      resolveShareOrigin('http://localhost:5173', '192.168.0.100'),
      '7WJLK9',
      'lan',
      'aaaaaaaaaaaaaaaaaaaaaa',
    );
    assert.ok(url.startsWith('http://localhost:5173/r/7WJLK9?m=l#'));
  });

  it('keeps Accept & Save enabled when OPFS throws SecurityError and showSaveFilePicker OR SW stream exists', async () => {
    const origWindow = (globalThis as unknown as { window?: unknown }).window;
    const origNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const origBroadcastChannel = (globalThis as unknown as { BroadcastChannel?: unknown }).BroadcastChannel;
    const origMessageChannel = (globalThis as unknown as { MessageChannel?: unknown }).MessageChannel;
    const origReadableStream = (globalThis as unknown as { ReadableStream?: unknown }).ReadableStream;

    (globalThis as unknown as { BroadcastChannel?: unknown }).BroadcastChannel = undefined;

    try {
      // Case A: Desktop Chromium with showSaveFilePicker works even when OPFS throws SecurityError.
      const fakeHandle = {
        kind: 'file',
        name: 'movie.mp4',
        createWritable: async () => ({
          write: async () => {},
          close: async () => {},
          abort: async () => {},
        }),
      };
      (globalThis as unknown as { window?: unknown }).window = makeFakeWindow({
        showSaveFilePicker: async () => fakeHandle,
      });
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0',
          storage: {
            getDirectory: () =>
              Promise.reject(Object.assign(new Error('Security error when calling GetDirectory'), { name: 'SecurityError' })),
          },
        },
      });
      assert.equal(detectStorageBackend(), 'fsa');

      let latest: SessionSnapshot | null = null;
      const sessionFsa = new WebRTCSession((snap) => {
        latest = snap;
      });
      const intFsa = sessionFsa as unknown as {
        state: SessionSnapshot;
        opfsSessionReg: { release: () => void } | null;
        ensureReceiverWorker: () => void;
        sendControl: () => void;
        startStallWatchdog: () => void;
      };
      try {
        intFsa.ensureReceiverWorker = () => {};
        intFsa.sendControl = () => {};
        intFsa.startStallWatchdog = () => {};
        intFsa.state.role = 'receiver';
        intFsa.state.pendingOffer = {
          batchId: 'b-fsa-ok',
          files: [
            {
              id: 'f0',
              name: 'movie.mp4',
              size: 3_000_000_000,
              type: 'video/mp4',
              totalChunks: 45782,
              chunkSize: 65_524,
            },
          ],
          totalSize: 3_000_000_000,
          turboLanes: 4,
          verifyIntegrity: true,
        };
        await sessionFsa.acceptOffer();
        assert.equal(latest!.batchActive, true, 'Accept & Save must succeed via FSA even if OPFS throws SecurityError');
        assert.equal(latest!.storageBackend, 'fsa');
        assert.equal(latest!.error, null);
      } finally {
        intFsa.opfsSessionReg?.release();
      }

      // Case B: Firefox Private Window (no showSaveFilePicker, OPFS throws SecurityError, SW stream active).
      (globalThis as unknown as { MessageChannel?: unknown }).MessageChannel = class {};
      (globalThis as unknown as { ReadableStream?: unknown }).ReadableStream = class {};
      (globalThis as unknown as { window?: unknown }).window = makeFakeWindow({
        location: {
          protocol: 'https:',
          hostname: '192.168.0.100',
          host: '192.168.0.100:5173',
          origin: 'https://192.168.0.100:5173',
        },
      });
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
          storage: {
            getDirectory: () =>
              Promise.reject(Object.assign(new Error('Security error when calling GetDirectory'), { name: 'SecurityError' })),
          },
          serviceWorker: {
            controller: { postMessage: () => {} },
            register: async () => ({ active: { postMessage: () => {} } }),
            ready: Promise.resolve({ active: { postMessage: () => {} } }),
          },
        },
      });

      const sessionSw = new WebRTCSession((snap) => {
        latest = snap;
      });
      const intSw = sessionSw as unknown as {
        state: SessionSnapshot;
        opfsSessionReg: { release: () => void } | null;
        ensureReceiverWorker: () => void;
        sendControl: () => void;
        startStallWatchdog: () => void;
      };
      try {
        intSw.ensureReceiverWorker = () => {};
        intSw.sendControl = () => {};
        intSw.startStallWatchdog = () => {};
        intSw.state.role = 'receiver';
        intSw.state.pendingOffer = {
          batchId: 'b-sw-ok',
          files: [
            {
              id: 'f1',
              name: 'video-3gb.mkv',
              size: 3_000_000_000,
              type: 'video/x-matroska',
              totalChunks: 45782,
              chunkSize: 65_524,
            },
          ],
          totalSize: 3_000_000_000,
          turboLanes: 4,
          verifyIntegrity: true,
        };
        await sessionSw.acceptOffer();
        assert.equal(latest!.batchActive, true, 'Accept & Save must fall back to SW stream when OPFS throws SecurityError');
        assert.equal(latest!.storageBackend, 'sw-stream');
        assert.equal(latest!.error, null);
        assert.ok(
          latest!.telemetry.storageFallbackReason?.includes('Private/Incognito'),
          'diagnostic reason must explain private browsing / strict site-storage settings',
        );
      } finally {
        intSw.opfsSessionReg?.release();
      }
    } finally {
      (globalThis as unknown as { window?: unknown }).window = origWindow;
      (globalThis as unknown as { BroadcastChannel?: unknown }).BroadcastChannel = origBroadcastChannel;
      (globalThis as unknown as { MessageChannel?: unknown }).MessageChannel = origMessageChannel;
      (globalThis as unknown as { ReadableStream?: unknown }).ReadableStream = origReadableStream;
      if (origNavigator) {
        Object.defineProperty(globalThis, 'navigator', origNavigator);
      }
    }
  });

  it('shows exact insecure HTTP guidance once with no duplicate Connection issue banner', async () => {
    const origWindow = (globalThis as unknown as { window?: unknown }).window;
    const origNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const origBroadcastChannel = (globalThis as unknown as { BroadcastChannel?: unknown }).BroadcastChannel;
    (globalThis as unknown as { BroadcastChannel?: unknown }).BroadcastChannel = undefined;

    try {
      const msg = buildStorageUnavailableMessage({
        isSecureContext: false,
        host: '192.168.0.100:5173',
      });
      assert.ok(msg.includes('http://192.168.0.100:5173'));
      assert.ok(msg.includes('npm run dev:https'));

      const privMsg = buildStorageUnavailableMessage({
        isSecureContext: true,
        host: 'localhost:5173',
        opfsReason: 'OPFS access failed (SecurityError: Security error when calling GetDirectory).',
      });
      assert.ok(privMsg.includes('Private/Incognito'));

      (globalThis as unknown as { window?: unknown }).window = makeFakeWindow({
        isSecureContext: false,
        location: {
          protocol: 'http:',
          hostname: '192.168.0.100',
          host: '192.168.0.100:5173',
          origin: 'http://192.168.0.100:5173',
        },
      });
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { userAgent: 'Mozilla/5.0' },
      });

      let latest: SessionSnapshot | null = null;
      const session = new WebRTCSession((snap) => {
        latest = snap;
      });
      const internal = session as unknown as {
        state: SessionSnapshot;
        opfsSessionReg: { release: () => void } | null;
      };
      try {
        internal.state.role = 'receiver';
        internal.state.transferState = 'offering';
        internal.state.pendingOffer = {
          batchId: 'b-insecure',
          files: [
            {
              id: 'f0',
              name: 'large.iso',
              size: SAFE_MEMORY_LIMIT_BYTES + 100,
              type: 'application/octet-stream',
              totalChunks: 9000,
              chunkSize: 65_524,
            },
          ],
          totalSize: SAFE_MEMORY_LIMIT_BYTES + 100,
          turboLanes: 4,
          verifyIntegrity: true,
        };
        await session.acceptOffer();
        assert.equal(latest!.batchActive, false);
        assert.equal(latest!.error, null, 'must NOT populate duplicate ErrorBanner error alongside storageBlockedReason');
        assert.equal(latest!.pendingOffer?.storageBlockedReason, msg);
      } finally {
        internal.opfsSessionReg?.release();
      }

      const receivePanelSrc = fs.readFileSync(path.join(CLIENT_ROOT, 'src/components/ReceivePanel.tsx'), 'utf8');
      assert.ok(receivePanelSrc.includes('!hideDuplicateErrorBanner'));
    } finally {
      (globalThis as unknown as { window?: unknown }).window = origWindow;
      (globalThis as unknown as { BroadcastChannel?: unknown }).BroadcastChannel = origBroadcastChannel;
      if (origNavigator) {
        Object.defineProperty(globalThis, 'navigator', origNavigator);
      }
    }
  });

  it('SwStreamWriter feeds out-of-order chunks sequentially with bounded memory and valid download headers', () => {
    const headers = buildStreamDownloadHeaders({
      filename: 'vacation "2026" 4K?.mp4',
      size: 3_000_000_000,
      mimeType: 'video/mp4',
    });
    assert.equal(headers['Content-Type'], 'video/mp4');
    assert.equal(headers['Content-Length'], '3000000000');
    assert.ok(headers['Content-Disposition'].startsWith('attachment; filename='));
    assert.ok(headers['Content-Disposition'].includes("filename*=UTF-8''"));
    assert.equal(headers['X-Content-Type-Options'], 'nosniff');

    const sent: number[] = [];
    let ended = false;
    let abortedReason: string | null = null;

    const writer = new SwStreamWriter(
      {
        sendChunk(bytes) {
          sent.push(...Array.from(bytes));
        },
        sendEnd() {
          ended = true;
        },
        sendAbort(reason) {
          abortedReason = reason;
        },
      },
      { totalSize: 9, maxBufferedBytes: 2 * 1024 * 1024, initialCredits: 2 },
    );

    writer.markReady();
    // Push out-of-order: [6..9), [3..6), then [0..3).
    writer.push(6, new Uint8Array([6, 7, 8]));
    writer.push(3, new Uint8Array([3, 4, 5]));
    assert.deepEqual(sent, [], 'must wait for offset 0 before flushing');
    assert.equal(writer.pendingBytes, 6);

    writer.push(0, new Uint8Array([0, 1, 2]));
    // Only 2 credits granted initially -> [0..3) and [3..6) flush; [6..9) waits for pull credit!
    assert.deepEqual(sent, [0, 1, 2, 3, 4, 5]);
    assert.equal(writer.pendingBytes, 3);
    assert.equal(ended, false);

    writer.finish();
    assert.equal(ended, false, 'must wait for final chunk credit before closing stream');
    writer.grantCredit(1);
    assert.deepEqual(sent, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(writer.pendingBytes, 0);
    assert.equal(ended, true);
    assert.equal(abortedReason, null);
  });

  it('hosts signaling and LAN streams inside Vite on the page origin and ships /fluxdrop-sw.js', () => {
    const viteSrc = fs.readFileSync(path.join(CLIENT_ROOT, 'vite.config.ts'), 'utf8');
    assert.match(viteSrc, /configureServer: mount, configurePreviewServer: mount/);
    assert.equal(viteSrc.includes('proxy:'), false, 'a proxy hop halves LAN throughput');

    const swSrc = fs.readFileSync(path.join(CLIENT_ROOT, 'public/fluxdrop-sw.js'), 'utf8');
    assert.ok(swSrc.includes('/fluxdrop-stream-download/'));
    assert.ok(swSrc.includes('Content-Disposition'));
    assert.ok(swSrc.includes('Content-Length'));
    assert.ok(swSrc.includes('ReadableStream'));
  });
});

describe('describeSaveFailure', () => {
  it('tells the receiver to free up space when the device or browser storage is full', () => {
    for (const message of [
      "Failed to execute 'write' on 'FileSystemSyncAccessHandle': No space available for this operation",
      'QuotaExceededError: The operation would exceed the storage quota.',
      'The disk is full.',
      'Not enough disk space to save the file.',
    ]) {
      const text = describeSaveFailure(message);
      assert.match(text, /ran out of space/, message);
      assert.match(text, /send them again/, message);
      assert.equal(text.includes(message), false, 'the raw browser error is not shown');
    }
  });

  it('keeps the reason for any other save error', () => {
    const message = 'OPFS short write at offset 4096: expected 65536 bytes, wrote 0.';
    const text = describeSaveFailure(message);
    assert.equal(text, `The files could not be saved: ${message}`);
    assert.doesNotMatch(text, /ran out of space/);
  });
});
