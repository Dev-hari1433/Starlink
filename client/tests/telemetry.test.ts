import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SpeedTracker,
  classifyRouteKind,
  computeEtaSeconds,
  formatEta,
  formatMbps,
  formatRouteLabel,
  isLocalNetworkIpOrHost,
} from '../src/lib/telemetry.js';

describe('telemetry', () => {
  it('computes 2-second sliding-window speed in MB/s and Mbps', () => {
    const tracker = new SpeedTracker({ windowMs: 2000, stallThresholdMs: 2000 });
    tracker.record(0, 0);
    tracker.record(5_000_000, 1000);
    const s1 = tracker.getSnapshot(1000);
    assert.equal(Math.round(s1.bytesPerSec), 5_000_000);
    assert.equal(Math.round(s1.mbps), 40);
    assert.equal(s1.isStalled, false);

    tracker.record(10_000_000, 2000);
    const s2 = tracker.getSnapshot(2000);
    assert.ok(s2.bytesPerSec > 4_000_000 && s2.bytesPerSec < 6_000_000);
    assert.equal(formatMbps(s2.mbps).endsWith('Mbps'), true);
  });

  it('measures honest drained-byte wire speed without fake enqueue spikes', () => {
    const tracker = new SpeedTracker({ windowMs: 2000, stallThresholdMs: 2000 });
    const drained = (totalEnqueued: number, totalBuffered: number) =>
      Math.max(0, totalEnqueued - totalBuffered);

    tracker.record(drained(0, 0), 0);
    // 8 MB enqueued instantaneously while all 8 MB sits in bufferedAmount -> 0 drained!
    tracker.record(drained(8_000_000, 8_000_000), 100);
    const spike = tracker.getSnapshot(100);
    assert.equal(spike.bytesPerSec, 0);
    assert.equal(spike.mbps, 0);

    // 4 MB actually drains off the socket over the next 1.0 s
    tracker.record(drained(8_000_000, 4_000_000), 1100);
    const real = tracker.getSnapshot(1100);
    assert.ok(real.bytesPerSec > 3_600_000 && real.bytesPerSec < 4_400_000);
    // Over exact 1.0 s window from 100 ms to 1100 ms starting at drained=0:
    const cleanTracker = new SpeedTracker({ windowMs: 2000, stallThresholdMs: 2000 });
    cleanTracker.record(drained(8_000_000, 8_000_000), 100);
    cleanTracker.record(drained(8_000_000, 4_000_000), 1100);
    const exact = cleanTracker.getSnapshot(1100);
    assert.equal(Math.round(exact.bytesPerSec), 4_000_000);
    assert.equal(Math.round(exact.mbps), 32);
    assert.equal(exact.isStalled, false);
  });

  it('drops cleanly to 0 B/s instead of decaying to 2 B/s during a >= 2s stall', () => {
    const tracker = new SpeedTracker({ windowMs: 2000, stallThresholdMs: 2000 });
    tracker.record(0, 0);
    tracker.record(338 * 1024, 200);

    // Confirm non-zero right after File 1 completes
    assert.ok(tracker.getSnapshot(300).bytesPerSec > 0);

    // Simulate 10 seconds with NO new payload bytes (File 2 stalled at 0%)
    for (let t = 700; t <= 10_000; t += 500) {
      tracker.record(338 * 1024, t);
    }

    const stalled = tracker.getSnapshot(10_000);
    assert.equal(stalled.bytesPerSec, 0);
    assert.equal(stalled.mbps, 0);
    assert.equal(stalled.isStalled, true);

    // ETA must never explode to "319h 31m"
    const eta = computeEtaSeconds(1_500_000, 338 * 1024, stalled.bytesPerSec);
    assert.equal(eta, null);
    assert.equal(formatEta(eta, { calculating: true }), 'Calculating…');
  });

  it('computes ETA cleanly and handles zero speed / completion', () => {
    assert.equal(computeEtaSeconds(100, 100, 10), 0);
    assert.equal(computeEtaSeconds(100, 50, 10), 5);
    assert.equal(computeEtaSeconds(100, 50, 0), null);
    assert.equal(formatEta(null), 'Calculating…');
    assert.equal(formatEta(12), '12s');
    assert.equal(formatEta(135), '2m 15s');
    assert.equal(formatEta(3665), '1h 1m');
  });

  it('detects RFC1918, loopback, link-local, and mDNS addresses accurately', () => {
    for (const local of [
      '10.0.0.1',
      '10.255.255.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.42',
      '127.0.0.1',
      '::1',
      '169.254.12.34',
      'fe80::1',
      'fe80::abcd:1234%eth0',
      'laptop.local',
      'phone.LOCAL.',
    ]) {
      assert.equal(isLocalNetworkIpOrHost(local), true, `expected local: ${local}`);
    }

    for (const nonLocal of [
      '172.15.255.255',
      '172.32.0.1',
      '203.0.113.5',
      '8.8.8.8',
      '2001:db8::1',
      '',
      null,
      undefined,
    ]) {
      assert.equal(isLocalNetworkIpOrHost(nonLocal), false, `expected non-local: ${String(nonLocal)}`);
    }
  });

  it('classifies route kind consistently for both Direct LAN and WAN peers', () => {
    assert.equal(classifyRouteKind('host', 'host'), 'lan-direct');
    assert.equal(classifyRouteKind('prflx', 'prflx', '192.168.1.10', '192.168.1.25'), 'lan-direct');
    assert.equal(classifyRouteKind('prflx', 'host', '10.0.0.5', '10.0.0.8'), 'lan-direct');
    assert.equal(classifyRouteKind('srflx', 'srflx', '172.16.5.4', '172.20.1.9'), 'lan-direct');
    assert.equal(classifyRouteKind('prflx', 'prflx', 'phone.local', 'desktop.local'), 'lan-direct');
    assert.equal(classifyRouteKind('prflx', 'prflx', '127.0.0.1', '::1'), 'lan-direct');
    assert.equal(classifyRouteKind('prflx', 'prflx', 'fe80::1', 'fe80::2'), 'lan-direct');

    assert.equal(classifyRouteKind('srflx', 'host'), 'p2p-direct');
    assert.equal(classifyRouteKind('host', 'prflx'), 'p2p-direct');
    assert.equal(classifyRouteKind('srflx', 'prflx', '203.0.113.10', '198.51.100.20'), 'p2p-direct');

    assert.equal(classifyRouteKind('relay', 'srflx'), 'turn-relay');
    assert.equal(classifyRouteKind('relay', 'srflx', '192.168.1.10', '192.168.1.25'), 'turn-relay');
    assert.equal(classifyRouteKind('host', 'relay'), 'turn-relay');
    assert.equal(classifyRouteKind(null, null), 'unknown');
  });

  it('formats route labels accurately for LAN TCP Turbo, WebRTC LAN, Direct P2P, and Relay', () => {
    assert.equal(formatRouteLabel('lan-direct', 'lan-tcp'), 'Direct LAN · TCP Turbo');
    assert.equal(formatRouteLabel('lan-direct', 'webrtc'), 'Direct LAN · WebRTC');
    assert.equal(formatRouteLabel('lan-direct'), 'Direct LAN · WebRTC');
    assert.equal(formatRouteLabel('p2p-direct', 'webrtc'), 'Direct P2P · WebRTC');
    assert.equal(formatRouteLabel('turn-relay', 'webrtc'), 'Encrypted Relay (TURN)');
    assert.equal(formatRouteLabel('unknown', 'webrtc'), 'Negotiating route…');
  });
});
