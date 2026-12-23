import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  BUFFERED_AMOUNT_LOW_THRESHOLD,
  BUFFER_POLL_INTERVAL_MS,
  MAX_BUFFERED_AMOUNT,
  attachDrainWatcher,
  attachEventDrainWatcher,
  resolveBackpressureThresholds,
  waitForBufferDrain,
  type FlowControlChannel,
} from '../src/lib/flow-control.js';

class MockDataChannel implements FlowControlChannel {
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  readyState: RTCDataChannelState = 'open';
  private listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, listener: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  emit(type: string): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener();
    }
  }
}

describe('flow-control', () => {
  it('uses 1 MB low-water, 4 MB high-water, and 25 ms poll interval', () => {
    assert.equal(BUFFERED_AMOUNT_LOW_THRESHOLD, 1 * 1024 * 1024);
    assert.equal(MAX_BUFFERED_AMOUNT, 4 * 1024 * 1024);
    assert.equal(BUFFER_POLL_INTERVAL_MS, 25);
    assert.deepEqual(resolveBackpressureThresholds(262_144), {
      lowWater: 1 * 1024 * 1024,
      highWater: 4 * 1024 * 1024,
    });
  });

  it('scales thresholds down when maxMessageSize is restricted', () => {
    const scaled = resolveBackpressureThresholds(16 * 1024);
    assert.ok(scaled.lowWater <= 1 * 1024 * 1024);
    assert.ok(scaled.highWater <= 4 * 1024 * 1024);
    assert.ok(scaled.lowWater < scaled.highWater);
  });

  it('returns immediately when bufferedAmount is below 4 MB', async () => {
    const channel = new MockDataChannel();
    channel.bufferedAmount = MAX_BUFFERED_AMOUNT - 1;
    await waitForBufferDrain(channel);
    assert.equal(channel.bufferedAmountLowThreshold, BUFFERED_AMOUNT_LOW_THRESHOLD);
  });

  it('pauses at or above 4 MB and resumes on bufferedamountlow at 1 MB', async () => {
    const channel = new MockDataChannel();
    channel.bufferedAmount = MAX_BUFFERED_AMOUNT;
    let resolved = false;

    const promise = waitForBufferDrain(channel).then(() => {
      resolved = true;
    });

    await Promise.resolve();
    assert.equal(resolved, false);

    channel.bufferedAmount = BUFFERED_AMOUNT_LOW_THRESHOLD;
    channel.emit('bufferedamountlow');
    await promise;
    assert.equal(resolved, true);
  });

  it('recovers immediately when bufferedAmount is already below low-water (small file < 512 KB)', async () => {
    const channel = new MockDataChannel();
    channel.bufferedAmount = 338 * 1024;
    let drained = false;
    const cancel = attachDrainWatcher(channel, BUFFERED_AMOUNT_LOW_THRESHOLD, () => {
      drained = true;
    });
    assert.equal(drained, true);
    assert.equal(channel.listenerCount('bufferedamountlow'), 0);
    cancel();
  });

  it('attachEventDrainWatcher fires synchronously or on bufferedamountlow with ZERO timers', () => {
    const origSetTimeout = globalThis.setTimeout;
    const origSetInterval = globalThis.setInterval;
    let timeoutCalls = 0;
    let intervalCalls = 0;

    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      timeoutCalls += 1;
      return origSetTimeout(...args);
    }) as typeof setTimeout;
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      intervalCalls += 1;
      return origSetInterval(...args);
    }) as typeof setInterval;

    try {
      // Case 1: already <= lowWater -> fires synchronously, zero listeners, zero timers
      const fastChannel = new MockDataChannel();
      fastChannel.bufferedAmount = BUFFERED_AMOUNT_LOW_THRESHOLD;
      let fastDrained = 0;
      const cancelFast = attachEventDrainWatcher(fastChannel, BUFFERED_AMOUNT_LOW_THRESHOLD, () => {
        fastDrained += 1;
      });
      assert.equal(fastDrained, 1);
      assert.equal(fastChannel.listenerCount('bufferedamountlow'), 0);
      cancelFast();

      // Case 2: above lowWater -> waits strictly for bufferedamountlow, zero timers
      const waitChannel = new MockDataChannel();
      waitChannel.bufferedAmount = MAX_BUFFERED_AMOUNT;
      let waitDrained = 0;
      const cancelWait = attachEventDrainWatcher(waitChannel, BUFFERED_AMOUNT_LOW_THRESHOLD, () => {
        waitDrained += 1;
      });
      assert.equal(waitDrained, 0);
      assert.equal(waitChannel.listenerCount('bufferedamountlow'), 1);

      waitChannel.bufferedAmount = BUFFERED_AMOUNT_LOW_THRESHOLD - 1024;
      waitChannel.emit('bufferedamountlow');
      assert.equal(waitDrained, 1);
      assert.equal(waitChannel.listenerCount('bufferedamountlow'), 0);
      cancelWait();

      // Case 3: cancelling removes listener without firing
      const cancelChannel = new MockDataChannel();
      cancelChannel.bufferedAmount = MAX_BUFFERED_AMOUNT;
      let cancelDrained = 0;
      const cancel = attachEventDrainWatcher(cancelChannel, BUFFERED_AMOUNT_LOW_THRESHOLD, () => {
        cancelDrained += 1;
      });
      assert.equal(cancelChannel.listenerCount('bufferedamountlow'), 1);
      cancel();
      assert.equal(cancelChannel.listenerCount('bufferedamountlow'), 0);
      cancelChannel.emit('bufferedamountlow');
      assert.equal(cancelDrained, 0);

      assert.equal(timeoutCalls, 0);
      assert.equal(intervalCalls, 0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.setInterval = origSetInterval;
    }
  });

  // Page timers are throttled to 1 Hz in background tabs; dedicated worker timers are not.
  // A WebSocket has no drain event, so the one allowed poll lives in the sender worker and
  // runs only while every lane is full. The receive path must stay purely event driven.
  it('keeps the receiver worker free of timers and the sender poll limited to back-pressure', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const read = (name: string) =>
      readFileSync(resolve(testDir, '../src/workers', name), 'utf8').replace(
        /\/\*[\s\S]*?\*\/|\/\/.*$/gm,
        '',
      );
    assert.equal(/\b(?:setTimeout|setInterval)\(/.test(read('receiver.worker.ts')), false);
    const sender = read('sender.worker.ts');
    assert.equal(sender.match(/\bsetInterval\(/g)?.length, 1);
    assert.match(sender, /if \(waiting\) \{\s*lanDrainTimer \?\?= setInterval\(wakeLanPump/);
    const session = readFileSync(resolve(testDir, '../src/lib/webrtc-session.ts'), 'utf8');
    assert.equal(/setInterval\([^)]*lan-drain-tick/.test(session), false);
  });

  it('recovers via default 25 ms safety poll when bufferedamountlow event is missed', async () => {
    const channel = new MockDataChannel();
    channel.bufferedAmount = MAX_BUFFERED_AMOUNT;
    let drainedCount = 0;

    const cancel = attachDrainWatcher(channel, BUFFERED_AMOUNT_LOW_THRESHOLD, () => {
      drainedCount += 1;
    });

    // Drain silently WITHOUT firing bufferedamountlow (simulates browser race).
    channel.bufferedAmount = 0;
    await new Promise((resolve) => setTimeout(resolve, 65));

    assert.equal(drainedCount, 1);
    assert.equal(channel.listenerCount('bufferedamountlow'), 0);
    cancel();
  });

  it('rejects immediately if channel closes while waiting for drain', async () => {
    const channel = new MockDataChannel();
    channel.bufferedAmount = MAX_BUFFERED_AMOUNT + 1024;
    const promise = waitForBufferDrain(channel);

    channel.readyState = 'closed';
    channel.emit('close');

    await assert.rejects(() => promise, /DataChannel closed/);
  });

  it('rejects immediately when aborted', async () => {
    const channel = new MockDataChannel();
    channel.bufferedAmount = MAX_BUFFERED_AMOUNT + 1024;
    const controller = new AbortController();
    const promise = waitForBufferDrain(channel, { signal: controller.signal });

    controller.abort();
    await assert.rejects(() => promise, /aborted/i);
  });
});
