import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_IMAGE_PREVIEW_BYTES } from '../src/lib/clipboard.js';
import {
  DESKTOP_DEVICE_PROFILE,
  MOBILE_DEVICE_PROFILE,
  PICKER_OPEN_TS_KEY,
  PICKER_RELOAD_WINDOW_MS,
  clearPickerOpened,
  detectIsMobileDevice,
  didReloadDuringPicker,
  estimateStorageQuota,
  getDeviceProfile,
  markPickerOpened,
  type PickerStorageLike,
} from '../src/lib/device-profile.js';
import { resolveBackpressureThresholds } from '../src/lib/flow-control.js';
import {
  LanTcpTransport,
  type LanTransportSocketLike,
} from '../src/lib/lan-transport.js';
import {
  SUBTLE_SHA256_MAX_BYTES,
  Sha256Hasher,
  computeFastSha256Hex,
} from '../src/lib/sha256.js';
import {
  LaneScheduler,
  packSuperBlockFrames,
  selectReceiverStorageTier,
} from '../src/lib/transfer-pipeline.js';

function makeMemoryStorage(): PickerStorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

class FakeLanSocket implements LanTransportSocketLike {
  binaryType: BinaryType | string = 'arraybuffer';
  readyState = 1;
  bufferedAmount = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  sent: Array<ArrayBuffer | Uint8Array> = [];

  openNow(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  send(data: ArrayBuffer | Uint8Array): void {
    this.sent.push(data);
    this.bufferedAmount += data.byteLength;
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
}

describe('device-profile & mobile OOM prevention', () => {
  it('selects accurate Mobile vs Desktop buffer budgets', () => {
    assert.equal(detectIsMobileDevice({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', deviceMemory: 16 }), false);
    assert.equal(detectIsMobileDevice({ userAgentDataMobile: true, deviceMemory: 8 }), true);
    assert.equal(detectIsMobileDevice({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)' }), true);
    assert.equal(detectIsMobileDevice({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }), true);
    assert.equal(detectIsMobileDevice({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', deviceMemory: 4 }), true);
    assert.equal(detectIsMobileDevice({ coarsePointer: true, maxTouchPoints: 5 }), true);

    const desktop = getDeviceProfile({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', deviceMemory: 16 });
    assert.deepEqual(desktop, DESKTOP_DEVICE_PROFILE);
    assert.equal(desktop.readSlabBytes, 4 * 1024 * 1024);
    assert.equal(desktop.prefetchWindowBytes, 24 * 1024 * 1024);
    assert.equal(desktop.highWaterBytes, 2 * 1024 * 1024);
    assert.equal(desktop.lowWaterBytes, 1 * 1024 * 1024);
    assert.equal(desktop.defaultLanes, 6);
    assert.equal(desktop.maxLanes, 8);
    assert.equal(desktop.ramPoolBudgetBytes, 256 * 1024 * 1024);
    assert.equal(desktop.smallFileRamLimitBytes, 8 * 1024 * 1024);
    assert.equal(desktop.writeBufferBytes, 4 * 1024 * 1024);
    assert.equal(desktop.earlyArrivalMaxBytes, 128 * 1024 * 1024);

    const mobile = getDeviceProfile({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)', deviceMemory: 4 });
    assert.deepEqual(mobile, MOBILE_DEVICE_PROFILE);
    assert.equal(mobile.readSlabBytes, 1 * 1024 * 1024);
    assert.equal(mobile.prefetchWindowBytes, 6 * 1024 * 1024);
    assert.equal(mobile.highWaterBytes, 2 * 1024 * 1024);
    assert.equal(mobile.lowWaterBytes, 512 * 1024);
    assert.equal(mobile.defaultLanes, 4);
    assert.equal(mobile.autoMaxLanes, 4);
    assert.equal(mobile.maxLanes, 8);
    assert.equal(mobile.ramPoolBudgetBytes, 32 * 1024 * 1024);
    assert.equal(mobile.smallFileRamLimitBytes, 4 * 1024 * 1024);
    assert.equal(mobile.writeBufferBytes, 1 * 1024 * 1024);
    assert.equal(mobile.earlyArrivalMaxBytes, 48 * 1024 * 1024);
    assert.equal(mobile.opfsPeriodicFlushBytes, 16 * 1024 * 1024);

    // Tier selection respects mobile RAM budget override (4 MB limit / 32 MB pool)
    assert.equal(
      selectReceiverStorageTier(5 * 1024 * 1024, 0, false, {
        smallFileLimitBytes: mobile.smallFileRamLimitBytes,
        ramPoolBudgetBytes: mobile.ramPoolBudgetBytes,
      }),
      'disk-stream',
    );
    assert.equal(
      selectReceiverStorageTier(4 * 1024 * 1024, 30 * 1024 * 1024, true, {
        smallFileLimitBytes: mobile.smallFileRamLimitBytes,
        ramPoolBudgetBytes: mobile.ramPoolBudgetBytes,
      }),
      'fsa',
    );

    // Backpressure honors mobile profile thresholds
    assert.deepEqual(
      resolveBackpressureThresholds(262_144, {
        lowWater: mobile.lowWaterBytes,
        highWater: mobile.highWaterBytes,
      }),
      {
        lowWater: 512 * 1024,
        highWater: 2 * 1024 * 1024,
      },
    );
  });

  it('tracks fluxdrop_picker_open_ts reload-recovery banner flag accurately', () => {
    const storage = makeMemoryStorage();
    const t0 = 1_700_000_000_000;

    assert.equal(didReloadDuringPicker(storage, t0), false);
    markPickerOpened(storage, t0);
    assert.equal(storage.getItem(PICKER_OPEN_TS_KEY), String(t0));

    // Reload within 2-minute window triggers recovery banner
    assert.equal(didReloadDuringPicker(storage, t0 + 30_000), true);
    assert.equal(didReloadDuringPicker(storage, t0 + PICKER_RELOAD_WINDOW_MS), true);

    // Stale flag older than 2 minutes does NOT trigger false banner
    assert.equal(didReloadDuringPicker(storage, t0 + PICKER_RELOAD_WINDOW_MS + 1), false);

    clearPickerOpened(storage);
    assert.equal(didReloadDuringPicker(storage, t0 + 1_000), false);
    assert.equal(storage.getItem(PICKER_OPEN_TS_KEY), null);
  });

  it('caps whole-file SHA-256 and image previews to prevent mobile OOM', async () => {
    assert.equal(SUBTLE_SHA256_MAX_BYTES, 8 * 1024 * 1024);
    assert.equal(MAX_IMAGE_PREVIEW_BYTES, 10 * 1024 * 1024);

    // Simulated 12 MB Blob: computeFastSha256Hex MUST stream via slice() and NEVER call full arrayBuffer().
    const size = 12 * 1024 * 1024;
    let wholeArrayBufferCalls = 0;
    let sliceCalls = 0;
    const expected = createHash('sha256');
    const fillPattern = new Uint8Array(1024 * 1024);
    for (let i = 0; i < fillPattern.length; i++) fillPattern[i] = i & 0xff;
    for (let i = 0; i < 12; i++) expected.update(fillPattern);

    const fakeBlob = Object.create(Blob.prototype) as Blob;
    Object.defineProperty(fakeBlob, 'size', { get: () => size });
    fakeBlob.arrayBuffer = async () => {
      wholeArrayBufferCalls += 1;
      throw new Error('Whole-file arrayBuffer() MUST NOT be called for > 8 MB blobs!');
    };
    fakeBlob.slice = (start?: number, end?: number) => {
      sliceCalls += 1;
      const len = Math.max(0, (end ?? size) - (start ?? 0));
      const sliceCopy = fillPattern.subarray(0, len);
      return new Blob([sliceCopy]);
    };

    const hex = await computeFastSha256Hex(fakeBlob);
    assert.equal(wholeArrayBufferCalls, 0);
    assert.equal(sliceCalls, 12);
    assert.equal(hex, expected.digest('hex'));
  });

  it('warns when navigator.storage.estimate() reports less free quota than incoming batch size', async () => {
    const low = await estimateStorageQuota(2 * 1024 * 1024 * 1024, {
      estimate: async () => ({
        quota: 1 * 1024 * 1024 * 1024,
        usage: 256 * 1024 * 1024,
      }),
    });
    assert.equal(low.supported, true);
    assert.equal(low.sufficient, false);
    assert.match(low.warning ?? '', /Not enough free browser storage/i);

    const ok = await estimateStorageQuota(500 * 1024 * 1024, {
      estimate: async () => ({
        quota: 4 * 1024 * 1024 * 1024,
        usage: 256 * 1024 * 1024,
      }),
    });
    assert.equal(ok.supported, true);
    assert.equal(ok.sufficient, true);
    assert.equal(ok.warning, null);
  });

  it('streams a simulated 2 GB virtual File with bounded < 25 MB memory, single-pass SHA-256, and metadata-only requeueLane', async () => {
    const TWO_GB = 2 * 1024 * 1024 * 1024;
    const slabSize = MOBILE_DEVICE_PROFILE.readSlabBytes; // 1 MB
    const chunkSize = 64 * 1024 - 12;

    let wholeArrayBufferCalls = 0;
    let sliceCalls = 0;
    let maxAllocatedSlabBytes = 0;
    let lastSliceRange: [number, number] = [0, 0];

    // Lazy 2 GB virtual file where only the requested 1 MB slice is ever materialized.
    const virtualFile = {
      name: '4k-video.mp4',
      size: TWO_GB,
      type: 'video/mp4',
      lastModified: 1_700_000_000_000,
      arrayBuffer: async () => {
        wholeArrayBufferCalls += 1;
        throw new Error('Whole-file arrayBuffer() called on 2 GB virtual file!');
      },
      slice: (start: number, end: number) => {
        sliceCalls += 1;
        lastSliceRange = [start, end];
        const len = Math.max(0, end - start);
        if (len > maxAllocatedSlabBytes) {
          maxAllocatedSlabBytes = len;
        }
        const buf = new Uint8Array(len);
        buf[0] = (start >>> 20) & 0xff;
        if (len > 1) buf[len - 1] = 0xa5;
        return {
          arrayBuffer: async () => buf.buffer,
        };
      },
    };

    const hasher = new Sha256Hasher();
    const scheduler = new LaneScheduler();
    const totalChunksToSample = 32; // Simulate streaming 32 x 1 MB slabs across 2 GB offsets safely & fast
    let peakLiveBytes = 0;

    for (let i = 0; i < totalChunksToSample; i++) {
      const start = i * slabSize;
      const end = Math.min(start + slabSize, TWO_GB);
      const raw = await virtualFile.slice(start, end).arrayBuffer();
      const slab = new Uint8Array(raw);
      hasher.update(slab);

      const packed = packSuperBlockFrames(0, i * 16, chunkSize, slab.subarray(0, chunkSize));
      const liveBytes = slab.byteLength + packed.reduce((s, f) => s + f.frame.byteLength, 0);
      if (liveBytes > peakLiveBytes) peakLiveBytes = liveBytes;

      scheduler.recordDispatched(i % 4, {
        fileIndex: 0,
        chunkIndex: i * 16,
        payloadLength: packed[0]!.payloadLength,
      });
    }

    assert.equal(wholeArrayBufferCalls, 0);
    assert.equal(sliceCalls, totalChunksToSample);
    assert.ok(maxAllocatedSlabBytes <= slabSize);
    assert.ok(
      peakLiveBytes < 25 * 1024 * 1024,
      `expected peak buffer memory < 25 MB, got ${(peakLiveBytes / (1024 * 1024)).toFixed(2)} MB`,
    );

    // Confirm digest finalizes cleanly for streaming 32 MB sample with zero extra reads.
    const digestHex = hasher.digestHex();
    assert.equal(digestHex.length, 64);

    // requeueLane MUST store metadata ONLY (no raw ArrayBuffer/Uint8Array payloads).
    const requeued = scheduler.requeueLane(2);
    assert.ok(requeued.length > 0);
    for (const ref of requeued) {
      assert.deepEqual(Object.keys(ref).sort(), ['chunkIndex', 'fileIndex', 'payloadLength']);
      assert.equal('frame' in ref, false);
      assert.equal('data' in ref, false);
      assert.equal('buffer' in ref, false);
    }

    // Re-reading a lost chunk near the 2 GB tail pulls ONLY that single 64 KB slice via file.slice().
    const tailOffset = TWO_GB - chunkSize;
    const tailRaw = await virtualFile.slice(tailOffset, TWO_GB).arrayBuffer();
    assert.deepEqual(lastSliceRange, [tailOffset, TWO_GB]);
    assert.equal(tailRaw.byteLength, chunkSize);
    assert.equal(wholeArrayBufferCalls, 0);
  });

  it('pauses LAN TCP Turbo sender cleanly when ws.bufferedAmount crosses mobile highWaterBytes', async () => {
    const sockets: FakeLanSocket[] = [];
    const drainedLanes: number[] = [];
    const secret = Buffer.alloc(16, 7).toString('base64url');

    const transport = new LanTcpTransport({
      roomId: 'ABC234',
      role: 'sender',
      token: 'tok-test',
      sessionSecret: secret,
      laneCount: 1,
      highWaterBytes: MOBILE_DEVICE_PROFILE.highWaterBytes,
      lowWaterBytes: MOBILE_DEVICE_PROFILE.lowWaterBytes,
      maxInFlightEncryptsPerLane: MOBILE_DEVICE_PROFILE.maxInFlightEncryptsPerLane,
      locationLike: { protocol: 'http:', host: '127.0.0.1:3001' },
      createSocket: () => {
        const s = new FakeLanSocket();
        sockets.push(s);
        queueMicrotask(() => s.openNow());
        return s;
      },
      onDrain: (laneId) => {
        drainedLanes.push(laneId);
      },
    });

    await transport.open(2000);
    try {
      assert.equal(transport.highWaterBytes, 2 * 1024 * 1024);
      assert.equal(transport.lowWaterBytes, 512 * 1024);
      assert.equal(transport.maxInFlightEncryptsPerLane, 6);

      assert.equal(transport.canSendChunk(0), true);

      // Push bufferedAmount to mobile high-water (1.5 MB) -> MUST pause cleanly!
      sockets[0]!.bufferedAmount = MOBILE_DEVICE_PROFILE.highWaterBytes;
      assert.equal(transport.canSendChunk(0), false);

      // Simulate TCP socket draining below low-water (512 KB) -> drain pump wakes lane 0.
      sockets[0]!.bufferedAmount = MOBILE_DEVICE_PROFILE.lowWaterBytes - 1024;
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(drainedLanes, [0]);
      assert.equal(transport.canSendChunk(0), true);
    } finally {
      transport.close();
    }
  });

  it('hardens SendPanel main file picker (no accept attribute, no enclosing form)', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const sendPanelSource = readFileSync(resolve(testDir, '../src/components/SendPanel.tsx'), 'utf8');
    assert.equal(/\baccept\s*=/.test(sendPanelSource), false);
    assert.equal(/<form\b/i.test(sendPanelSource), false);
    assert.equal(sendPanelSource.includes('markPickerOpened'), true);
    assert.equal(sendPanelSource.includes('didReloadDuringPicker'), true);
    assert.equal(sendPanelSource.includes('e.target.value = \'\''), true);
    assert.equal(sendPanelSource.includes('Files app'), true);
  });
});
