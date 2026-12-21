import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_STUN_URLS,
  buildRtcConfiguration,
  extractCandidateType,
  filterSdpCandidates,
  isAllowedCandidate,
} from '../src/lib/ice.js';
import { WebRTCSession } from '../src/lib/webrtc-session.js';

describe('ice', () => {
  it('configures empty iceServers in LAN mode', () => {
    const cfg = buildRtcConfiguration('lan', {
      stunUrls: 'stun:stun.example.com:3478',
      turnUrl: 'turn:turn.example.com:3478',
      turnUsername: 'u',
      turnCredential: 'p',
    });
    assert.deepEqual(cfg.iceServers, []);
  });

  it('configures STUN defaults and optional TURN in WAN mode', () => {
    const stunOnly = buildRtcConfiguration('wan', {});
    assert.deepEqual(stunOnly.iceServers, [{ urls: [...DEFAULT_STUN_URLS] }]);

    const withTurn = buildRtcConfiguration('wan', {
      stunUrls: 'stun:a.example:3478, stun:b.example:3478',
      turnUrl: 'turn:turn.example:3478,turns:turn.example:5349',
      turnUsername: 'alice',
      turnCredential: 'secret',
    });
    assert.deepEqual(withTurn.iceServers, [
      { urls: ['stun:a.example:3478', 'stun:b.example:3478'] },
      {
        urls: ['turn:turn.example:3478', 'turns:turn.example:5349'],
        username: 'alice',
        credential: 'secret',
      },
    ]);
  });

  it('filters ICE candidates strictly to host in LAN mode', () => {
    const host = 'candidate:1 1 UDP 2122260223 192.168.1.5 54321 typ host generation 0';
    const srflx = 'candidate:2 1 UDP 1686052607 203.0.113.10 54321 typ srflx raddr 192.168.1.5 rport 54321';
    const relay = 'candidate:3 1 UDP 41885439 198.51.100.7 3478 typ relay raddr 203.0.113.10 rport 54321';

    assert.equal(extractCandidateType(host), 'host');
    assert.equal(extractCandidateType(srflx), 'srflx');
    assert.equal(extractCandidateType(relay), 'relay');

    assert.equal(isAllowedCandidate('lan', { candidate: host }), true);
    assert.equal(isAllowedCandidate('lan', { candidate: srflx }), false);
    assert.equal(isAllowedCandidate('lan', { candidate: relay }), false);
    assert.equal(isAllowedCandidate('lan', { candidate: '' }), false);

    assert.equal(isAllowedCandidate('wan', { candidate: host }), true);
    assert.equal(isAllowedCandidate('wan', { candidate: srflx }), true);
    assert.equal(isAllowedCandidate('wan', { candidate: relay }), true);
  });

  it('strips non-host candidate lines from SDP in LAN mode and preserves them in WAN mode', () => {
    const sdp = [
      'v=0',
      'a=candidate:1 1 UDP 2122260223 192.168.1.5 5000 typ host',
      'a=candidate:2 1 UDP 1686052607 203.0.113.10 5001 typ srflx',
      'a=candidate:3 1 UDP 41885439 198.51.100.7 3478 typ relay',
      'a=end-of-candidates',
      '',
    ].join('\r\n');

    const lanSdp = filterSdpCandidates('lan', sdp);
    assert.equal(lanSdp.includes('typ host'), true);
    assert.equal(lanSdp.includes('typ srflx'), false);
    assert.equal(lanSdp.includes('typ relay'), false);
    assert.equal(lanSdp.includes('a=end-of-candidates'), true);

    assert.equal(filterSdpCandidates('wan', sdp), sdp);
  });

  it('queues early ICE candidates per auxiliary lane (1..3) until setRemoteDescription resolves, then flushes them in order', async () => {
    const session = new WebRTCSession(() => {});
    const sentSignals: unknown[] = [];
    const internal = session as unknown as {
      sessionEpoch: number;
      state: { mode: 'lan' | 'wan'; role: 'sender' | 'receiver'; roomId: string };
      lanes: Map<number, unknown>;
      signaling: { isOpen: boolean; send: (msg: unknown) => void };
      processLaneSignal: (lane: unknown, signal: unknown, epoch: number) => Promise<void>;
    };
    internal.state.mode = 'lan';
    internal.state.role = 'receiver';
    internal.state.roomId = 'TEST23';
    internal.signaling = { isOpen: true, send: (msg) => sentSignals.push(msg) };

    const records = [1, 2, 3].map((laneId) => {
      const events: string[] = [];
      let remoteDesc: RTCSessionDescriptionInit | null = null;
      const pc = {
        get remoteDescription() {
          return remoteDesc;
        },
        get localDescription() {
          return { type: 'answer', sdp: 'v=0\r\na=candidate:9 1 UDP 2122260223 192.168.1.9 5009 typ host\r\n' };
        },
        async setRemoteDescription(desc: RTCSessionDescriptionInit) {
          events.push(`setRemote:${desc.type}`);
          remoteDesc = desc;
        },
        async addIceCandidate(cand: RTCIceCandidateInit) {
          events.push(`addIce:${cand.candidate}`);
        },
        async createAnswer() {
          return { type: 'answer', sdp: 'v=0\r\n' };
        },
        async setLocalDescription() {
          events.push('setLocal:answer');
        },
        close() {},
      };
      const lane = {
        laneId,
        pc,
        controlChannel: null,
        dataChannel: null,
        pendingIce: [] as RTCIceCandidateInit[],
        signalChain: Promise.resolve(),
        waitingForDrain: false,
        cancelDrain: null,
        connectTimer: null,
        disconnectTimer: null,
        enqueuedBytes: 0,
        drainedBytes: 0,
        bytesReceived: 0,
        statsBytesSent: 0,
        statsBytesBaseline: 0,
        localHostCandidates: 0,
        remoteCandidates: 0,
        receivedRemoteSdp: false,
      };
      internal.lanes.set(laneId, lane);
      return { laneId, lane, events };
    });

    // Deliver two early host ICE candidates + one disallowed srflx candidate before SDP offer
    for (const { laneId, lane, events } of records) {
      await internal.processLaneSignal(
        lane,
        {
          kind: 'ice',
          candidate: { candidate: `candidate:${laneId}1 1 UDP 2122260223 192.168.1.${laneId} 5001 typ host` },
        },
        internal.sessionEpoch,
      );
      await internal.processLaneSignal(
        lane,
        {
          kind: 'ice',
          candidate: { candidate: `candidate:${laneId}2 1 UDP 1686052607 203.0.113.${laneId} 5002 typ srflx` },
        },
        internal.sessionEpoch,
      );
      await internal.processLaneSignal(
        lane,
        {
          kind: 'ice',
          candidate: { candidate: `candidate:${laneId}3 1 UDP 2122260223 192.168.1.${laneId} 5003 typ host` },
        },
        internal.sessionEpoch,
      );
      assert.equal(events.length, 0, 'must not call addIceCandidate before setRemoteDescription');
      assert.equal(lane.pendingIce.length, 2, 'must queue only allowed host candidates in LAN mode');
    }

    // Now deliver SDP offer -> must apply remoteDescription, flush queued host ICE in order, and send answer
    for (const { laneId, lane, events } of records) {
      await internal.processLaneSignal(
        lane,
        {
          kind: 'sdp',
          description: {
            type: 'offer',
            sdp: 'v=0\r\na=candidate:1 1 UDP 2122260223 192.168.1.5 5000 typ host\r\n',
          },
        },
        internal.sessionEpoch,
      );
      assert.equal(lane.receivedRemoteSdp, true);
      assert.equal(lane.pendingIce.length, 0);
      assert.deepEqual(events, [
        'setRemote:offer',
        `addIce:candidate:${laneId}1 1 UDP 2122260223 192.168.1.${laneId} 5001 typ host`,
        `addIce:candidate:${laneId}3 1 UDP 2122260223 192.168.1.${laneId} 5003 typ host`,
        'setLocal:answer',
      ]);
    }

    assert.equal(sentSignals.length, 3);
    for (let i = 0; i < 3; i++) {
      const msg = sentSignals[i] as { lane: number; signal: { kind: string; description: { type: string } } };
      assert.equal(msg.lane, i + 1);
      assert.equal(msg.signal.kind, 'sdp');
      assert.equal(msg.signal.description.type, 'answer');
    }
  });

  it('normalizes bare STUN/TURN hostnames missing scheme prefix and drops invalid entries', () => {
    const cfg = buildRtcConfiguration(
      'wan',
      {
        stunUrls: 'stun:stun.cloudflare.com:3478, stun1.l.google.com:19302, http://bad.example',
      },
      [
        {
          urls: [
            'stun:stun.cloudflare.com:3478',
            'stun1.l.google.com:19302',
            'invalid url with spaces',
          ],
        },
      ],
    );
    assert.deepEqual(cfg.iceServers, [
      {
        urls: ['stun:stun.cloudflare.com:3478', 'stun:stun1.l.google.com:19302'],
      },
    ]);
  });
});
