export const BUFFERED_AMOUNT_LOW_THRESHOLD = 1 * 1024 * 1024;
export const MAX_BUFFERED_AMOUNT = 4 * 1024 * 1024;
export const BUFFER_POLL_INTERVAL_MS = 25;

export interface BackpressureThresholds {
  lowWater: number;
  highWater: number;
}

export interface FlowControlChannel {
  bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  readyState: RTCDataChannelState;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface WaitForBufferDrainOptions {
  lowThreshold?: number;
  maxBuffered?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

/**
 * Returns SCTP backpressure thresholds (default 1 MB low-water, 4 MB high-water,
 * or device-profile budgets such as 512 KB / 1.5 MB on mobile), scaling down
 * safely when a peer advertises a restricted maxMessageSize.
 */
export function resolveBackpressureThresholds(
  maxMessageSize?: number | null,
  base?: BackpressureThresholds,
): BackpressureThresholds {
  const baseLow = base?.lowWater ?? BUFFERED_AMOUNT_LOW_THRESHOLD;
  const baseHigh = base?.highWater ?? MAX_BUFFERED_AMOUNT;
  if (
    typeof maxMessageSize === 'number' &&
    Number.isFinite(maxMessageSize) &&
    maxMessageSize > 0 &&
    maxMessageSize < 64 * 1024
  ) {
    const scale = Math.max(0.125, maxMessageSize / (64 * 1024));
    const lowWater = Math.max(128 * 1024, Math.floor(baseLow * scale));
    const highWater = Math.max(512 * 1024, Math.floor(baseHigh * scale));
    return { lowWater, highWater };
  }
  return {
    lowWater: baseLow,
    highWater: baseHigh,
  };
}

/**
 * Attaches an event-only drain watcher driven strictly by native
 * `bufferedamountlow` plus an immediate post-attach re-check, with zero
 * `setTimeout` / `setInterval` timers (safe for background-tab hot paths).
 */
export function attachEventDrainWatcher(
  channel: FlowControlChannel,
  lowWater: number,
  onDrain: () => void,
): () => void {
  channel.bufferedAmountLowThreshold = lowWater;

  let done = false;

  const cancel = () => {
    if (done) return;
    done = true;
    channel.removeEventListener('bufferedamountlow', fire);
  };

  const fire = () => {
    if (done) return;
    cancel();
    onDrain();
  };

  channel.addEventListener('bufferedamountlow', fire);

  // Guard against synchronous drain between the caller's check and listener attach.
  if (channel.bufferedAmount <= lowWater || channel.readyState !== 'open') {
    fire();
  }

  return cancel;
}

/**
 * Attaches a deadlock-proof drain watcher combining:
 *  1) native `bufferedamountlow` event
 *  2) immediate post-attach `bufferedAmount <= lowWater` re-check
 *  3) lightweight 25 ms safety poll in case a browser drops the event
 *
 * Returns a cancel function that tears down both the listener and timer.
 */
export function attachDrainWatcher(
  channel: FlowControlChannel,
  lowWater: number,
  onDrain: () => void,
  pollIntervalMs: number = BUFFER_POLL_INTERVAL_MS,
): () => void {
  channel.bufferedAmountLowThreshold = lowWater;

  let done = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const cancel = () => {
    if (done) return;
    done = true;
    channel.removeEventListener('bufferedamountlow', fire);
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const fire = () => {
    if (done) return;
    cancel();
    onDrain();
  };

  channel.addEventListener('bufferedamountlow', fire);

  // Guard against synchronous drain between the caller's check and listener attach.
  if (channel.bufferedAmount <= lowWater || channel.readyState !== 'open') {
    fire();
    return cancel;
  }

  timer = setInterval(() => {
    if (channel.bufferedAmount <= lowWater || channel.readyState !== 'open') {
      fire();
    }
  }, pollIntervalMs);

  return cancel;
}

/**
 * Configures bufferedAmountLowThreshold (1 MB) and pauses sending whenever
 * bufferedAmount reaches maxBuffered (4 MB) until drained (or safety poll fires).
 */
export async function waitForBufferDrain(
  channel: FlowControlChannel,
  options: WaitForBufferDrainOptions = {},
): Promise<void> {
  const lowThreshold = options.lowThreshold ?? BUFFERED_AMOUNT_LOW_THRESHOLD;
  const maxBuffered = options.maxBuffered ?? MAX_BUFFERED_AMOUNT;
  const pollIntervalMs = options.pollIntervalMs ?? BUFFER_POLL_INTERVAL_MS;
  const { signal } = options;

  channel.bufferedAmountLowThreshold = lowThreshold;

  if (signal?.aborted) {
    throw new Error('Transfer aborted.');
  }
  if (channel.readyState !== 'open') {
    throw new Error('DataChannel closed.');
  }
  if (channel.bufferedAmount < maxBuffered) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    let cancelDrain = () => {};

    const cleanup = () => {
      cancelDrain();
      channel.removeEventListener('close', onClose);
      channel.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };

    const onClose = () => {
      cleanup();
      reject(new Error('DataChannel closed during transfer.'));
    };

    const onError = () => {
      cleanup();
      reject(new Error('DataChannel error during transfer.'));
    };

    const onAbort = () => {
      cleanup();
      reject(new Error('Transfer aborted.'));
    };

    channel.addEventListener('close', onClose);
    channel.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });

    cancelDrain = attachDrainWatcher(
      channel,
      lowThreshold,
      () => {
        if (channel.readyState !== 'open') {
          onClose();
          return;
        }
        cleanup();
        resolve();
      },
      pollIntervalMs,
    );
  });
}
