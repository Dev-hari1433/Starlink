import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { BlockAssembler } from '../src/lib/block-assembler.js';
import { AdaptiveSlabCompressor } from '../src/lib/compression.js';
import { DESKTOP_LANE_WINDOW, nextLaneWindow } from '../src/lib/lane-window.js';
import { computeBufferMerkleRootHex } from '../src/lib/merkle-hash.js';
import { planPipeResume } from '../src/lib/pipe-resume.js';
import { PacketDeframer, PipeSelector, buildLaneUrl } from '../src/lib/transport/pipe-socket.js';

const MB = 1024 * 1024;
const BLOCK = 64 * 1024;

function shuffled<T>(items: T[], seed: number): T[] {
  const out = [...items];
  let state = seed;
  for (let i = out.length - 1; i > 0; i -= 1) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function sliceUp(size: number, unit: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let at = 0; at < size; at += unit) out.push([at, Math.min(size, at + unit)]);
  return out;
}

describe('BlockAssembler', () => {
  const source = new Uint8Array(randomBytes(BLOCK * 9 + 1234));

  async function assemble(
    maxOpenBlocks: number,
    order: Array<[number, number]>,
    canReadWhileOpen = false,
  ) {
    const disk = new Uint8Array(source.length);
    const written = new Uint8Array(source.length);
    let writes = 0;
    let readBacks = 0;
    const assembler = new BlockAssembler(source.length, {
      blockSize: BLOCK,
      maxOpenBlocks,
      hash: true,
      write: (offset, bytes) => {
        writes += 1;
        disk.set(bytes, offset);
        for (let i = 0; i < bytes.length; i += 1) written[offset + i]! += 1;
      },
      ...(canReadWhileOpen
        ? { readWritten: (offset: number, length: number) => disk.slice(offset, offset + length) }
        : {}),
    });
    let peakOpen = 0;
    for (const [start, end] of order) {
      assembler.push(start, source.subarray(start, end));
      peakOpen = Math.max(peakOpen, assembler.openBlockCount);
    }
    assembler.flush();
    const root = await assembler.finalizeRootHex(async (offset, length) => {
      readBacks += 1;
      return disk.slice(offset, offset + length);
    });
    assert.equal(root, await computeBufferMerkleRootHex(source, BLOCK));
    assert.deepEqual(disk, source);
    assert.ok(written.every((n) => n === 1), 'every byte must be written exactly once');
    return { writes, readBacks, peakOpen };
  }

  it('writes one block at a time and never reads back when slices arrive nearly in order', async () => {
    const result = await assemble(4, sliceUp(source.length, 10_000));
    assert.equal(result.writes, 10);
    assert.equal(result.readBacks, 0);
  });

  it('stays correct and bounded when every slice arrives out of order', async () => {
    for (const seed of [1, 7, 42]) {
      const result = await assemble(3, shuffled(sliceUp(source.length, 7_777), seed));
      assert.ok(result.peakOpen <= 3);
      assert.ok(result.readBacks > 0, 'spilled blocks are verified from disk');
    }
  });

  it('hashes spilled blocks during the transfer when storage can be read while open', async () => {
    const order = shuffled(sliceUp(source.length, 7_777), 7);
    assert.equal((await assemble(3, order, true)).readBacks, 0);
  });

  it('refuses bytes past the end of the file', () => {
    const assembler = new BlockAssembler(100, { maxOpenBlocks: 1, hash: false, write: () => {} });
    assert.throws(() => assembler.push(90, new Uint8Array(11)), /past the end/);
  });
});

describe('planPipeResume', () => {
  const unit = 65_524;

  /** Bytes a plan would send, merged with what the receiver already had. */
  function covers(size: number, missing: Array<[number, number]>, unitBytes: number) {
    const has = new Uint8Array(size).fill(1);
    for (const [a, b] of missing) has.fill(0, a * unitBytes, Math.min(size, (b + 1) * unitBytes));
    const missingBytes = has.filter((x) => x === 0).length;
    const plan = planPipeResume(size, unitBytes, {
      nextChunkIndex: missing[0]?.[0] ?? 0,
      missingRanges: missing,
    });
    let sent = 0;
    for (const [start, end] of [...plan.gaps, [plan.startOffset, size] as [number, number]]) {
      has.fill(1, start, end);
      sent += end - start;
    }
    return { complete: has.every((x) => x === 1), sent, missingBytes, plan };
  }

  it('sends exactly the holes and the tail, and nothing already delivered', () => {
    const size = unit * 40 + 17;
    const result = covers(size, [[3, 3], [9, 11], [25, 40]], unit);
    assert.equal(result.complete, true);
    assert.equal(result.sent, result.missingBytes);
    assert.equal(result.plan.deliveredBytes, size - result.missingBytes);
    assert.equal(result.plan.startOffset, 25 * unit);
  });

  it('falls back to the first hole when the report was cut short', () => {
    const result = covers(unit * 40, [[3, 3], [9, 11]], unit);
    assert.equal(result.plan.startOffset, 3 * unit);
    assert.equal(result.complete, true);
  });

  it('starts from zero for a file the receiver has not seen, and skips a finished one', () => {
    assert.deepEqual(planPipeResume(500, 100, { nextChunkIndex: 0, missingRanges: [] }), {
      startOffset: 0,
      gaps: [],
      deliveredBytes: 0,
    });
    assert.equal(
      planPipeResume(500, 100, { nextChunkIndex: 5, missingRanges: [], completed: true })
        .deliveredBytes,
      500,
    );
  });
});

describe('PacketDeframer', () => {
  it('rebuilds packets however QUIC cuts the stream', () => {
    const packets = [1, 5, 70_000, 3].map((n) => new Uint8Array(randomBytes(n)));
    const wire = Buffer.concat(
      packets.flatMap((p) => {
        const header = Buffer.alloc(4);
        header.writeUInt32BE(p.length);
        return [header, Buffer.from(p)];
      }),
    );
    for (const cut of [1, 3, 4096, wire.length]) {
      const got: Uint8Array[] = [];
      const deframer = new PacketDeframer();
      for (let at = 0; at < wire.length; at += cut) {
        deframer.push(new Uint8Array(wire.subarray(at, at + cut)), (p) => got.push(new Uint8Array(p)));
      }
      assert.deepEqual(got, packets);
    }
  });

  it('rejects an absurd length instead of allocating it', () => {
    assert.throws(
      () => new PacketDeframer().push(new Uint8Array([255, 255, 255, 255]), () => {}),
      /Invalid pipe packet length/,
    );
  });
});

describe('PipeSelector', () => {
  const run = (quicRate: number, tcpRate: number) => {
    const selector = new PipeSelector();
    const quic = { open: true, deliveredBytes: 0 };
    const tcp = { open: true, deliveredBytes: 0 };
    const picks: string[] = [];
    for (let now = 0; now <= 6000; now += 100) {
      const pick = selector.select(now, quic, tcp);
      picks.push(pick);
      if (pick === 'webtransport') quic.deliveredBytes += quicRate;
      else tcp.deliveredBytes += tcpRate;
    }
    return picks;
  };

  it('tries QUIC first, then keeps whichever pipe measured faster', () => {
    assert.equal(run(10, 5)[0], 'webtransport');
    assert.equal(run(10, 5).at(-1), 'webtransport');
    assert.equal(run(5, 50).at(-1), 'websocket');
  });

  it('abandons a pipe that stops delivering, but not one that was merely paused', () => {
    const selector = new PipeSelector();
    const quic = { open: true, deliveredBytes: 1 };
    const tcp = { open: true, deliveredBytes: 0 };
    let now = 0;
    for (; now < 1000; now += 100) assert.equal(selector.select(now, quic, tcp), 'webtransport');
    now += 60_000; // paused by the user
    selector.resumed();
    // The QUIC trial has run its time, so TCP's trial is next; nothing was abandoned.
    assert.equal(selector.select(now, quic, tcp), 'websocket');

    const stuck = new PipeSelector();
    const picks: string[] = [];
    for (let t = 0; t < 12_000; t += 100) picks.push(stuck.select(t, quic, tcp));
    assert.equal(picks[0], 'webtransport');
    assert.notEqual(picks[40], picks[80], 'keeps alternating until something moves');
  });

  it('uses the only open pipe without a trial', () => {
    const closed = { open: false, deliveredBytes: 0 };
    const open = { open: true, deliveredBytes: 0 };
    assert.equal(new PipeSelector().select(0, closed, open), 'websocket');
    assert.equal(new PipeSelector().select(0, open, closed), 'webtransport');
  });
});

describe('nextLaneWindow', () => {
  const limits = DESKTOP_LANE_WINDOW;
  const settle = (bytesPerSec: number): number => {
    let window = limits.startBytes;
    for (let i = 0; i < 50; i += 1) {
      const sample = { drainedDeltaBytes: bytesPerSec / 2, elapsedMs: 500, bufferedBytes: MB };
      window = nextLaneWindow(window, sample, limits);
    }
    return window;
  };

  it('gives a fast lane the full window', () => {
    assert.equal(settle(12 * MB), limits.maxBytes);
  });

  it('queues about a second and a half on a slow lane, however long its round trip', () => {
    assert.equal(settle(1 * MB), 1.5 * MB);
    assert.equal(settle(0.1 * MB), limits.minBytes);
  });

  it('keeps its size while the lane has nothing to send', () => {
    const idle = { drainedDeltaBytes: 0, elapsedMs: 500, bufferedBytes: 0 };
    assert.equal(nextLaneWindow(5 * MB, idle, limits), 5 * MB);
  });
});

describe('compression probe', () => {
  it('settles once per file so a full window is never deflated for nothing', async () => {
    const random = new AdaptiveSlabCompressor('data.bin', 'application/octet-stream');
    await random.probe(new Uint8Array(randomBytes(64 * 1024)));
    assert.equal(random.isBypassed, true);

    const text = new AdaptiveSlabCompressor('server.log', 'text/plain');
    await text.probe(new TextEncoder().encode('GET /index.html 200\n'.repeat(2000)));
    assert.equal(text.isDecided, true);
    assert.equal(text.isBypassed, false);
  });
});

describe('buildLaneUrl', () => {
  it('addresses one lane of a room on any origin', () => {
    assert.equal(
      buildLaneUrl({ base: 'wss://relay.example/stream', token: '17.a_b' }, 'AB23CD', 3, 'sender'),
      'wss://relay.example/stream/AB23CD/3?role=sender&token=17.a_b',
    );
  });
});
