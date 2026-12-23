import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { SignalingClient } from '../src/lib/signaling-client.js';

class FakeSocket extends EventTarget {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  constructor(readonly url: string) {
    super();
    FakeSocket.all.push(this);
  }
  open(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }
  fail(): void {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
  close(): void {
    this.readyState = 3;
  }
}

describe('SignalingClient.connect', () => {
  const native = globalThis.WebSocket;
  beforeEach(() => {
    FakeSocket.all = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    mock.timers.enable({ apis: ['setTimeout'] });
  });
  afterEach(() => {
    mock.timers.reset();
    globalThis.WebSocket = native;
  });

  it('starts a second attempt when the first hangs, and keeps only the first to open', async () => {
    const client = new SignalingClient('ws://test/ws');
    const connected = client.connect();
    mock.timers.tick(2999);
    assert.equal(FakeSocket.all.length, 1);
    mock.timers.tick(1);
    const [slow, second] = FakeSocket.all;
    second!.open();
    await connected;
    assert.equal(client.isOpen, true);
    slow!.open();
    assert.equal(slow!.readyState, 3, 'a late duplicate must be closed');
    mock.timers.tick(10_000);
    assert.equal(FakeSocket.all.length, 2);
  });

  it('retries a refused connection and reports failure only after the last attempt', async () => {
    const client = new SignalingClient('ws://test/ws');
    const connected = client.connect();
    for (let i = 0; i < 3; i += 1) {
      FakeSocket.all[i]!.fail();
      mock.timers.tick(500);
    }
    await assert.rejects(connected, /Unable to connect/);
    assert.equal(FakeSocket.all.length, 3);
  });

  it('stops trying once closed', async () => {
    const client = new SignalingClient('ws://test/ws');
    const connected = client.connect();
    client.close();
    mock.timers.tick(3000);
    await assert.rejects(connected, /closed before opening/);
    assert.equal(FakeSocket.all.length, 1);
  });
});
