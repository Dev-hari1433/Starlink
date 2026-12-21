/* FluxDrop Zero-RAM Streaming Download Service Worker */
const STREAM_PATH_PREFIX = '/fluxdrop-stream-download/';
const activeStreams = new Map();

function sanitizeDownloadName(raw) {
  const cleaned = String(raw || 'download.bin')
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, '')
    .replace(/[\\/]+/g, '_')
    .trim();
  return cleaned || 'download.bin';
}

function buildContentDisposition(filename) {
  const safe = sanitizeDownloadName(filename);
  const asciiFallback = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (c) =>
    '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'fluxdrop-stream-ping') {
    if (event.ports && event.ports[0]) {
      event.ports[0].postMessage({ type: 'fluxdrop-stream-pong', version: 2 });
    }
    return;
  }

  if (data.type === 'sw-keepalive') {
    const reply = { type: 'sw-keepalive-ack', activeStreams: activeStreams.size };
    if (event.ports && event.ports[0]) {
      try {
        event.ports[0].postMessage(reply);
      } catch {
        // Ignore closed port.
      }
    } else if (event.source && typeof event.source.postMessage === 'function') {
      try {
        event.source.postMessage(reply);
      } catch {
        // Ignore detached client.
      }
    }
    return;
  }

  if (data.type === 'fluxdrop-stream-register') {
    const streamId = typeof data.streamId === 'string' ? data.streamId : '';
    const port = event.ports && event.ports[0];
    if (!streamId || !port) return;

    if (activeStreams.has(streamId)) {
      try {
        port.postMessage({ type: 'ack', streamId, duplicate: true });
      } catch {
        // Ignore closed port.
      }
      return;
    }

    activeStreams.set(streamId, {
      port,
      filename: sanitizeDownloadName(data.filename),
      size: typeof data.size === 'number' && Number.isFinite(data.size) && data.size >= 0
        ? Math.floor(data.size)
        : null,
      mimeType: typeof data.mimeType === 'string' && data.mimeType.trim()
        ? data.mimeType.trim()
        : 'application/octet-stream',
    });

    port.postMessage({ type: 'ack', streamId });
  }
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith(STREAM_PATH_PREFIX)) return;

  const streamId = decodeURIComponent(url.pathname.slice(STREAM_PATH_PREFIX.length));
  const entry = activeStreams.get(streamId);
  if (!entry) {
    event.respondWith(
      new Response('Download stream expired or not found.', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      }),
    );
    return;
  }

  activeStreams.delete(streamId);
  const { port, filename, size, mimeType } = entry;

  const headers = new Headers();
  headers.set('Content-Type', mimeType);
  headers.set('Content-Disposition', buildContentDisposition(filename));
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Cache-Control', 'no-store');
  if (size !== null) {
    headers.set('Content-Length', String(size));
  }

  const stream = new ReadableStream(
    {
      start(controller) {
        let closed = false;
        const finishClose = () => {
          if (closed) return;
          closed = true;
          try {
            port.close();
          } catch {
            // Ignore close errors.
          }
        };

        port.onmessage = (msgEvent) => {
          const msg = msgEvent.data;
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'chunk') {
            if (closed) return;
            const bytes = msg.bytes instanceof ArrayBuffer
              ? new Uint8Array(msg.bytes)
              : msg.bytes instanceof Uint8Array
                ? msg.bytes
                : null;
            if (!bytes) return;
            try {
              controller.enqueue(bytes);
            } catch {
              finishClose();
            }
          } else if (msg.type === 'end') {
            if (closed) return;
            try {
              controller.close();
            } catch {
              // Stream may already be cancelled.
            }
            finishClose();
          } else if (msg.type === 'abort') {
            if (closed) return;
            try {
              controller.error(new Error(msg.reason || 'Transfer aborted.'));
            } catch {
              // Stream may already be cancelled.
            }
            finishClose();
          }
        };

        if (typeof port.start === 'function') {
          port.start();
        }
      },
      pull() {
        try {
          port.postMessage({ type: 'pull' });
        } catch {
          // Port may already be closed.
        }
      },
      cancel() {
        activeStreams.delete(streamId);
        try {
          port.postMessage({ type: 'cancel' });
          port.close();
        } catch {
          // Ignore close errors.
        }
      },
    },
    { highWaterMark: 4 },
  );

  event.respondWith(new Response(stream, { status: 200, headers }));
});
