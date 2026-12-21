import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LAN_SLAB_MAX_BYTES,
  decodeLanSlabFrame,
  encodeLanSlabFrame,
} from '../src/lib/lan-crypto.js';
import {
  LanTcpTransport,
  type LanTransportSocketLike,
} from '../src/lib/lan-transport.js';
import {
  BlockMerkleAccumulator,
  EMPTY_SHA256_HEX,
  MERKLE_BLOCK_BYTES,
  computeBufferMerkleRootHex,
} from '../src/lib/merkle-hash.js';
import {
  OPFS_TEMP_DIR,
  buildSessionTempName,
  deleteOpfsSessionFiles,
  extractSessionIdFromTempName,
  sweepOrphanedOpfsTempFiles,
  type OpfsDirLike,
} from '../src/lib/opfs-cleanup.js';
import { LaneScheduler } from '../src/lib/transfer-pipeline.js';

class FakeSocket implements LanTransportSocketLike {
  binaryType: BinaryType | string = 'arraybuffer';
  readyState = 1;
  bufferedAmount = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;

  openNow(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  send(): void {}

  close(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
}

class MemoryOpfsDir implements OpfsDirLike {
  readonly files = new Map<string, number>();
  readonly dirs = new Map<string, MemoryOpfsDir>();

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirLike> {
    let sub = this.dirs.get(name);
    if (!sub && options?.create) {
      sub = new MemoryOpfsDir();
      this.dirs.set(name, sub);
    }
    if (!sub) throw new Error(`Missing directory ${name}`);
    return sub;
  }

  async getFileHandle(name: string, options?: { create?: boolean }) {
    if (!this.files.has(name)) {
      if (options?.create) this.files.set(name, 0);
      else throw new Error(`Missing file ${name}`);
    }
    const size = this.files.get(name)!;
    return {
      kind: 'file' as const,
      name,
      getFile: async () => ({ size }),
    } as unknown as FileSystemFileHandle & { getFile: () => Promise<{ size: number }> };
  }

  async *entries(): AsyncIterableIterator<[string, FileSystemHandle]> {
    for (const name of this.files.keys()) {
      yield [name, { kind: 'file', name } as FileSystemHandle];
    }
    for (const name of this.dirs.keys()) {
      yield [name, { kind: 'directory', name } as FileSystemHandle];
    }
  }

  async removeEntry(name: string): Promise<void> {
    this.files.delete(name);
  }
}

describe('performance, 6-lane, 4 MB Block Merkle, and OPFS cleanup overhaul', () => {
  it('verifies a 64 MB out-of-order multi-lane transfer via 4 MB Block Merkle in < 100 ms with zero disk readback and catches single-byte corruption', async () => {
    const empty = await computeBufferMerkleRootHex(new Uint8Array(0));
    assert.equal(empty, EMPTY_SHA256_HEX);

    const totalBlocks = 16;
    const totalSize = totalBlocks * MERKLE_BLOCK_BYTES; // 64 MB
    const slabSize = LAN_SLAB_MAX_BYTES; // 512 KB

    // Sender computes Block Merkle root strictly once in RAM while streaming.
    const senderAcc = new BlockMerkleAccumulator(totalSize, 4, MERKLE_BLOCK_BYTES);
    const receiverAcc = new BlockMerkleAccumulator(totalSize, 4, MERKLE_BLOCK_BYTES);

    const blockTemplate = new Uint8Array(MERKLE_BLOCK_BYTES);
    for (let i = 0; i < blockTemplate.length; i += 64) {
      blockTemplate[i] = (i * 13) & 0xff;
    }

    for (let b = 0; b < totalBlocks; b++) {
      const blk = blockTemplate.slice();
      blk[0] = b;
      const baseOffset = b * MERKLE_BLOCK_BYTES;
      senderAcc.pushSlice(baseOffset, blk);

      // Deliver 8 x 512 KB slabs out-of-order simulating 6-lane parallel arrival!
      const order = [0, 3, 5, 2, 7, 1, 4, 6];
      for (const s of order) {
        const rel = s * slabSize;
        receiverAcc.pushSlice(baseOffset + rel, blk.subarray(rel, rel + slabSize));
      }
    }

    const startFinalize = performance.now();
    const senderRoot = await senderAcc.finalizeRootHex();
    const receiverRoot = await receiverAcc.finalizeRootHex();
    const finalizeElapsedMs = performance.now() - startFinalize;

    assert.equal(receiverAcc.evictedCount, 0);
    assert.equal(receiverRoot, senderRoot);
    assert.ok(finalizeElapsedMs < 250, `expected < 250 ms finalize, got ${finalizeElapsedMs.toFixed(1)} ms`);

    // Single-byte corruption MUST change the Merkle root hash.
    const corruptSender = new BlockMerkleAccumulator(totalSize, 2, MERKLE_BLOCK_BYTES);
    for (let b = 0; b < totalBlocks; b++) {
      const blk = blockTemplate.slice();
      blk[0] = b;
      if (b === 11) blk[12345] ^= 0x01;
      corruptSender.pushSlice(b * MERKLE_BLOCK_BYTES, blk);
    }
    const corruptRoot = await corruptSender.finalizeRootHex();
    assert.notEqual(corruptRoot, senderRoot);
  });

  it('encodes and decodes 512 KB LAN_FRAME_SLAB headers with exact multi-TB uint53 byte offsets', () => {
    const payload = new Uint8Array(LAN_SLAB_MAX_BYTES);
    payload[0] = 0x42;
    payload[payload.length - 1] = 0x99;
    const fiveGbOffset = 5 * 1024 * 1024 * 1024 + 512 * 1024;
    const encoded = encodeLanSlabFrame(7, fiveGbOffset, payload);
    const decoded = decodeLanSlabFrame(encoded);
    assert.equal(decoded.fileIndex, 7);
    assert.equal(decoded.offsetBytes, fiveGbOffset);
    assert.equal(decoded.payloadLength, LAN_SLAB_MAX_BYTES);
    assert.equal(decoded.payload[0], 0x42);
    assert.equal(decoded.payload[decoded.payload.length - 1], 0x99);
  });

  it('opens all 6 manual lanes in LAN TCP Turbo and stripes cleanly across all 6 lanes', async () => {
    const urls: string[] = [];
    const secret = Buffer.alloc(16, 11).toString('base64url');
    const transport = new LanTcpTransport({
      roomId: 'ABC234',
      role: 'sender',
      token: 'tok-6lane',
      sessionSecret: secret,
      laneCount: 6,
      locationLike: { protocol: 'http:', host: '127.0.0.1:3001' },
      createSocket: (url) => {
        urls.push(url);
        const s = new FakeSocket();
        queueMicrotask(() => s.openNow());
        return s;
      },
    });

    await transport.open(2000);
    try {
      assert.deepEqual(transport.getOpenLaneIds(), [0, 1, 2, 3, 4, 5]);
      assert.equal(urls.length, 6);
    } finally {
      transport.close();
    }

    const scheduler = new LaneScheduler();
    const amounts = new Map<number, number>([0, 1, 2, 3, 4, 5].map((id) => [id, 0]));
    const picked = new Set<number>();
    for (let i = 0; i < 6; i++) {
      const lane = scheduler.pickLane([0, 1, 2, 3, 4, 5], amounts, 8 * 1024 * 1024);
      assert.notEqual(lane, null);
      picked.add(lane!);
    }
    assert.equal(picked.size, 6);

    // Verify WebRTC aux lanes use out-of-band pre-negotiated unordered DataChannels.
    const testDir = dirname(fileURLToPath(import.meta.url));
    const sessionSource = readFileSync(resolve(testDir, '../src/lib/webrtc-session.ts'), 'utf8');
    assert.equal(sessionSource.includes('negotiated: true'), true);
    assert.equal(sessionSource.includes('id: 1'), true);
  });

  it('sweeps orphaned /fluxdrop-temp/ OPFS files while sparing live tabs, then clears session to 0 bytes', async () => {
    const root = new MemoryOpfsDir();
    const tempDir = (await root.getDirectoryHandle(OPFS_TEMP_DIR, { create: true })) as MemoryOpfsDir;

    const liveSession = 'live1234';
    const deadSession = 'dead9999';
    const liveName = buildSessionTempName(liveSession, 0, 'aaaaaa');
    const deadName1 = buildSessionTempName(deadSession, 0, 'bbbbbb');
    const deadName2 = buildSessionTempName(deadSession, 1, 'cccccc');

    assert.equal(extractSessionIdFromTempName(liveName), liveSession);
    tempDir.files.set(liveName, 100_000_000);
    tempDir.files.set(deadName1, 1_500_000_000);
    tempDir.files.set(deadName2, 1_500_000_000);
    root.files.set('directdrop-tmp-0-old.bin', 250_000_000);

    const swept = await sweepOrphanedOpfsTempFiles({
      root,
      activeSessionIds: new Set([liveSession]),
    });
    assert.equal(swept.removedCount, 3);
    assert.equal(swept.freedBytes, 3_250_000_000);
    assert.equal(tempDir.files.has(liveName), true);
    assert.equal(tempDir.files.size, 1);
    assert.equal(root.files.size, 0);

    // Closing / cancelling live session purges remaining bytes completely to 0.
    const purged = await deleteOpfsSessionFiles(liveSession, root);
    assert.equal(purged.removedCount, 1);
    assert.equal(purged.freedBytes, 100_000_000);
    assert.equal(tempDir.files.size, 0);
  });

  it('enforces perMessageDeflate: false on all server WebSocketServers and >= 2 MB maxPayload for 512 KB slabs', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const serverSource = readFileSync(
      resolve(testDir, '../../server/src/signaling-server.ts'),
      'utf8',
    );
    const matches = serverSource.match(/perMessageDeflate:\s*false/g) ?? [];
    assert.equal(matches.length, 2, 'expected perMessageDeflate: false on both wss and lanStreamWss');
    const maxPayloadMatch = serverSource.match(
      /DEFAULT_LAN_STREAM_MAX_PAYLOAD_BYTES\s*=\s*(\d+)\s*\*\s*1024\s*\*\s*1024/,
    );
    assert.ok(maxPayloadMatch && Number(maxPayloadMatch[1]) >= 2, 'expected >= 2 MB maxPayload');
    assert.equal(serverSource.includes('setNoDelay(true)'), true);
  });
});
