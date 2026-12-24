import { sanitizeFilename } from '../transfer-protocol.js';

export const FLUXDROP_SW_URL = '/fluxdrop-sw.js';
export const FLUXDROP_STREAM_PATH_PREFIX = '/fluxdrop-stream-download/';
export const SW_STREAM_WINDOW_BYTES = 12 * 1024 * 1024;
export const SW_STREAM_CREDIT_STEP_BYTES = 2 * 1024 * 1024;
export const SW_KEEPALIVE_INTERVAL_MS = 10_000;
export const DEFAULT_SW_REORDER_CAP_BYTES = 32 * 1024 * 1024;
export const DEFAULT_SW_INITIAL_CREDITS = 8;

const triggeredStreamIds = new Set<string>();

export function hasTriggeredStreamId(streamId: string): boolean {
  return triggeredStreamIds.has(streamId);
}

export function resetTriggeredStreamIds(): void {
  triggeredStreamIds.clear();
}

export interface StreamDownloadHeaderOptions {
  filename: string;
  size: number;
  mimeType?: string;
}

export function buildStreamDownloadHeaders(
  options: StreamDownloadHeaderOptions,
): Record<string, string> {
  const safe = sanitizeFilename(options.filename);
  const asciiFallback = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(safe).replace(
    /['()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
  const headers: Record<string, string> = {
    'Content-Type': options.mimeType?.trim() || 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  };
  if (Number.isFinite(options.size) && options.size >= 0) {
    headers['Content-Length'] = String(Math.floor(options.size));
  }
  return headers;
}

export interface StreamSink {
  sendChunk(bytes: Uint8Array<ArrayBuffer>): void;
  sendEnd(): void;
  sendAbort(reason: string): void;
}

export interface SwStreamWriterOptions {
  totalSize: number;
  maxBufferedBytes?: number;
  initialCredits?: number;
  creditStepBytes?: number;
  onAdvance?: (nextContiguousOffset: number) => void;
  onMissingGap?: (missingFromOffset: number) => void;
}

/**
 * Bounded sliding-window reorder writer that feeds potentially out-of-order
 * chunks/slabs strictly sequentially into a Service Worker `ReadableStream`
 * via `MessagePort` with receiver-driven `stream-credit` flow control.
 *
 * Never throws a fatal error on temporary jitter: if an out-of-order chunk
 * arrives past the defensive reorder cap, it is dropped and `onMissingGap`
 * triggers a targeted resend from `nextExpectedOffset`.
 */
export class SwStreamWriter {
  readonly totalSize: number;
  readonly maxBufferedBytes: number;
  private readonly sink: StreamSink;
  private readonly creditStepBytes: number;
  private readonly onAdvance?: (nextContiguousOffset: number) => void;
  private readonly onMissingGap?: (missingFromOffset: number) => void;
  private readonly pending = new Map<number, Uint8Array<ArrayBuffer>>();
  private nextExpectedOffset = 0;
  private lastReportedAdvanceOffset = 0;
  private bufferedBytes = 0;
  private peakBufferedBytes = 0;
  private readyToFlush = false;
  private endRequested = false;
  private finished = false;
  private aborted = false;
  private credits: number;
  private droppedAheadCount = 0;

  constructor(sink: StreamSink, options: SwStreamWriterOptions) {
    this.sink = sink;
    this.totalSize = Math.max(0, Math.floor(options.totalSize));
    this.maxBufferedBytes = Math.max(
      1024 * 1024,
      Math.floor(options.maxBufferedBytes ?? DEFAULT_SW_REORDER_CAP_BYTES),
    );
    this.creditStepBytes = Math.max(
      256 * 1024,
      Math.floor(options.creditStepBytes ?? SW_STREAM_CREDIT_STEP_BYTES),
    );
    this.onAdvance = options.onAdvance;
    this.onMissingGap = options.onMissingGap;
    this.credits = Math.max(1, Math.floor(options.initialCredits ?? DEFAULT_SW_INITIAL_CREDITS));
  }

  get bytesFlushed(): number {
    return this.nextExpectedOffset;
  }

  get pendingBytes(): number {
    return this.bufferedBytes;
  }

  get peakPendingBytes(): number {
    return this.peakBufferedBytes;
  }

  get droppedOutOfWindowChunks(): number {
    return this.droppedAheadCount;
  }

  get isFinished(): boolean {
    return this.finished;
  }

  markReady(): void {
    if (this.aborted || this.finished) return;
    this.readyToFlush = true;
    this.flushContiguous();
  }

  grantCredit(count = 1): void {
    if (this.aborted || this.finished) return;
    this.credits += Math.max(1, Math.floor(count));
    this.flushContiguous();
  }

  push(offsetBytes: number, data: Uint8Array): boolean {
    if (this.aborted || this.finished || data.byteLength === 0) return false;
    if (offsetBytes < this.nextExpectedOffset || this.pending.has(offsetBytes)) {
      return true;
    }

    // Never throw a fatal error on temporary jitter: if an ahead-of-window chunk
    // would push bufferedBytes beyond our defensive cap, drop it cleanly and request
    // missing chunks starting at nextExpectedOffset.
    if (
      offsetBytes > this.nextExpectedOffset &&
      this.bufferedBytes + data.byteLength > this.maxBufferedBytes
    ) {
      this.droppedAheadCount += 1;
      this.onMissingGap?.(this.nextExpectedOffset);
      return false;
    }

    const owned = new Uint8Array(data.byteLength);
    owned.set(data);
    this.pending.set(offsetBytes, owned);
    this.bufferedBytes += owned.byteLength;
    if (this.bufferedBytes > this.peakBufferedBytes) {
      this.peakBufferedBytes = this.bufferedBytes;
    }

    this.flushContiguous();

    if (this.bufferedBytes > this.maxBufferedBytes) {
      // Defensive trim: drop the furthest-ahead buffered entries so memory stays bounded.
      const offsetsDesc = Array.from(this.pending.keys()).sort((a, b) => b - a);
      for (const off of offsetsDesc) {
        if (off === this.nextExpectedOffset || this.bufferedBytes <= this.maxBufferedBytes) {
          break;
        }
        const entry = this.pending.get(off);
        if (entry) {
          this.pending.delete(off);
          this.bufferedBytes = Math.max(0, this.bufferedBytes - entry.byteLength);
          this.droppedAheadCount += 1;
        }
      }
      this.onMissingGap?.(this.nextExpectedOffset);
    }

    return true;
  }

  finish(): void {
    if (this.aborted || this.finished) return;
    this.endRequested = true;
    this.flushContiguous();
  }

  abort(reason: string): void {
    if (this.aborted || this.finished) return;
    this.aborted = true;
    this.pending.clear();
    this.bufferedBytes = 0;
    this.sink.sendAbort(reason);
  }

  private flushContiguous(): void {
    if (!this.readyToFlush || this.aborted || this.finished) return;

    while (this.credits > 0) {
      const next = this.pending.get(this.nextExpectedOffset);
      if (!next) break;
      this.pending.delete(this.nextExpectedOffset);
      this.bufferedBytes = Math.max(0, this.bufferedBytes - next.byteLength);
      this.nextExpectedOffset += next.byteLength;
      this.credits -= 1;
      this.sink.sendChunk(next);
    }

    if (
      this.nextExpectedOffset - this.lastReportedAdvanceOffset >= this.creditStepBytes ||
      (this.totalSize > 0 &&
        this.nextExpectedOffset >= this.totalSize &&
        this.lastReportedAdvanceOffset < this.nextExpectedOffset)
    ) {
      this.lastReportedAdvanceOffset = this.nextExpectedOffset;
      this.onAdvance?.(this.nextExpectedOffset);
    }

    if (
      (this.endRequested || (this.totalSize === 0 && this.readyToFlush)) &&
      this.nextExpectedOffset >= this.totalSize &&
      this.pending.size === 0 &&
      !this.finished
    ) {
      this.finished = true;
      this.sink.sendEnd();
    }
  }
}

export function isSwStreamApiSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext === true &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof MessageChannel !== 'undefined' &&
    typeof ReadableStream !== 'undefined'
  );
}

let cachedSwRegistrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;

export function registerFluxDropServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!isSwStreamApiSupported()) {
    return Promise.resolve(null);
  }
  if (!cachedSwRegistrationPromise) {
    cachedSwRegistrationPromise = navigator.serviceWorker
      .register(FLUXDROP_SW_URL, { scope: '/' })
      .catch((err) => {
        console.warn('[FluxDrop][SW] Service Worker registration failed:', err);
        cachedSwRegistrationPromise = null;
        return null;
      });
  }
  return cachedSwRegistrationPromise;
}

async function getActiveSwWorker(): Promise<ServiceWorker | null> {
  if (!isSwStreamApiSupported()) return null;
  if (navigator.serviceWorker.controller) {
    return navigator.serviceWorker.controller;
  }
  const reg = await Promise.race([
    registerFluxDropServiceWorker(),
    new Promise<null>((resolve) => globalThis.setTimeout(() => resolve(null), 5000)),
  ]);
  if (!reg) return null;
  if (reg.active) return reg.active;
  try {
    const readyReg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 2500)),
    ]);
    return readyReg?.active ?? navigator.serviceWorker.controller ?? null;
  } catch {
    return null;
  }
}

export interface ActiveSwDownloadStream {
  streamId: string;
  writer: SwStreamWriter;
  close(): void;
}

export async function isSwStreamReady(): Promise<boolean> {
  const worker = await getActiveSwWorker();
  return Boolean(worker);
}

export async function sendSwKeepalive(): Promise<boolean> {
  const worker = await getActiveSwWorker();
  if (!worker) return false;
  try {
    const channel = new MessageChannel();
    const acked = await new Promise<boolean>((resolve) => {
      const timer = window.setTimeout(() => {
        try {
          channel.port1.close();
        } catch {
          // Ignore.
        }
        resolve(false);
      }, 2000);
      channel.port1.onmessage = () => {
        window.clearTimeout(timer);
        try {
          channel.port1.close();
        } catch {
          // Ignore.
        }
        resolve(true);
      };
      channel.port1.start();
      worker.postMessage({ type: 'sw-keepalive' }, [channel.port2]);
    });
    return acked;
  } catch {
    return false;
  }
}

export async function openSwDownloadStream(options: {
  streamKey?: string;
  filename: string;
  size: number;
  mimeType?: string;
  onAdvance?: (nextContiguousOffset: number) => void;
  onMissingGap?: (missingFromOffset: number) => void;
}): Promise<ActiveSwDownloadStream> {
  const worker = await getActiveSwWorker();
  if (!worker) {
    throw new Error('Streaming download Service Worker is unavailable.');
  }

  const streamId =
    options.streamKey?.trim() ||
    (typeof crypto?.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

  if (triggeredStreamIds.has(streamId)) {
    throw new Error(`Streaming download "${streamId}" was already triggered.`);
  }

  const channel = new MessageChannel();
  const writer = new SwStreamWriter(
    {
      sendChunk(bytes) {
        channel.port1.postMessage({ type: 'chunk', bytes: bytes.buffer }, [bytes.buffer]);
      },
      sendEnd() {
        channel.port1.postMessage({ type: 'end' });
        channel.port1.close();
      },
      sendAbort(reason) {
        channel.port1.postMessage({ type: 'abort', reason });
        channel.port1.close();
      },
    },
    {
      totalSize: options.size,
      onAdvance: options.onAdvance,
      onMissingGap: options.onMissingGap,
    },
  );

  const ackPromise = new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new Error('Streaming download Service Worker timed out acknowledging stream.'));
    }, 3000);

    channel.port1.onmessage = (event) => {
      const msg = event.data as { type?: string } | null;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ack') {
        window.clearTimeout(timer);
        resolve();
      } else if (msg.type === 'pull') {
        writer.grantCredit(1);
      } else if (msg.type === 'cancel') {
        writer.abort('Download cancelled by browser.');
      }
    };
    channel.port1.start();
  });

  worker.postMessage(
    {
      type: 'fluxdrop-stream-register',
      streamId,
      filename: sanitizeFilename(options.filename),
      size: options.size,
      mimeType: options.mimeType || 'application/octet-stream',
    },
    [channel.port2],
  );

  await ackPromise;

  // Hard single-invocation lock: never navigate the same streamId twice.
  if (triggeredStreamIds.has(streamId)) {
    writer.abort('Duplicate download stream suppressed.');
    throw new Error(`Streaming download "${streamId}" was already triggered.`);
  }
  triggeredStreamIds.add(streamId);

  const iframe = document.createElement('iframe');
  iframe.style.display = 'none';
  iframe.setAttribute('aria-hidden', 'true');
  iframe.src = `${FLUXDROP_STREAM_PATH_PREFIX}${encodeURIComponent(streamId)}`;
  document.body.appendChild(iframe);

  writer.markReady();

  return {
    streamId,
    writer,
    close() {
      iframe.remove();
    },
  };
}
