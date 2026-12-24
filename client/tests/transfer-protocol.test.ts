import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BENCHMARK_FILE_INDEX,
  BENCHMARK_TOTAL_BYTES,
  CHUNK_SIZE_OPTIONS,
  DEFAULT_CHUNK_SIZE,
  DEFAULT_PREFERRED_CHUNK_SIZE,
  DEFAULT_SPEED_LANES,
  FALLBACK_CHUNK_SIZE,
  MAX_CHUNK_SIZE,
  MAX_TURBO_LANES,
  WEBRTC_MAX_LANES,
  SPEED_LANE_OPTIONS,
  computeTotalChunks,
  parseControlMessage,
  resolveChunkSize,
  resolveFramedChunkSize,
  sanitizeFilename,
} from '../src/lib/transfer-protocol.js';
import { CHUNK_HEADER_BYTES } from '../src/lib/chunk-frame.js';

describe('transfer-protocol', () => {
  it('exports expected lane, chunk-size, and benchmark constants', () => {
    assert.equal(MAX_CHUNK_SIZE, 256 * 1024 - CHUNK_HEADER_BYTES);
    assert.equal(MAX_CHUNK_SIZE, 262_132);
    assert.equal(DEFAULT_CHUNK_SIZE, 64 * 1024);
    assert.equal(DEFAULT_PREFERRED_CHUNK_SIZE, 65_536);
    assert.deepEqual([...CHUNK_SIZE_OPTIONS], [16_384, 32_768, 65_536, 131_072, 262_144]);
    assert.equal(FALLBACK_CHUNK_SIZE, 16 * 1024);
    assert.equal(BENCHMARK_FILE_INDEX, 0xffff_fffe);
    assert.equal(BENCHMARK_TOTAL_BYTES, 256 * 1024 * 1024);
    assert.equal(MAX_TURBO_LANES, 8);
    assert.equal(WEBRTC_MAX_LANES, 16);
    assert.equal(DEFAULT_SPEED_LANES, 6);
    assert.deepEqual([...SPEED_LANE_OPTIONS], [1, 2, 4, 6, 8]);
  });

  it('keeps resolveChunkSize returning 64 KB default and clamping lower peer limits', () => {
    assert.equal(resolveChunkSize(undefined), DEFAULT_CHUNK_SIZE);
    assert.equal(resolveChunkSize(262_144), DEFAULT_CHUNK_SIZE);
    assert.equal(resolveChunkSize(65_536), DEFAULT_CHUNK_SIZE);
    assert.equal(resolveChunkSize(32_768), FALLBACK_CHUNK_SIZE);
    assert.equal(resolveChunkSize(16_384), FALLBACK_CHUNK_SIZE);
    assert.equal(resolveChunkSize(8_192), 8_192);
  });

  it('negotiates framed chunk sizes for 16 KB, 32 KB, and 64 KB (default) preferences across both peers', () => {
    // No valid peer sizes and no explicit preference -> DEFAULT_CHUNK_SIZE (64 KB)
    assert.equal(resolveFramedChunkSize(undefined), DEFAULT_CHUNK_SIZE);
    assert.equal(resolveFramedChunkSize(null, undefined), DEFAULT_CHUNK_SIZE);
    assert.equal(resolveFramedChunkSize(0, -1), DEFAULT_CHUNK_SIZE);

    // No valid peer sizes with explicit preference -> preferred - 12
    assert.equal(resolveFramedChunkSize(undefined, undefined, 16_384), 16_384 - CHUNK_HEADER_BYTES);
    assert.equal(resolveFramedChunkSize(undefined, undefined, 32_768), 32_768 - CHUNK_HEADER_BYTES);
    assert.equal(resolveFramedChunkSize(undefined, undefined, 65_536), 65_536 - CHUNK_HEADER_BYTES);

    // Default preferred (omitted) caps at 64 KB - 12 when peers allow >= 64 KB
    assert.equal(resolveFramedChunkSize(262_144), DEFAULT_PREFERRED_CHUNK_SIZE - CHUNK_HEADER_BYTES);
    assert.equal(
      resolveFramedChunkSize(262_144, 262_144),
      DEFAULT_PREFERRED_CHUNK_SIZE - CHUNK_HEADER_BYTES,
    );

    // Explicit 16 KB / 32 KB / 64 KB options when peers support >= 64 KB
    assert.equal(resolveFramedChunkSize(262_144, 262_144, 16_384), 16_384 - CHUNK_HEADER_BYTES);
    assert.equal(resolveFramedChunkSize(262_144, 262_144, 32_768), 32_768 - CHUNK_HEADER_BYTES);
    assert.equal(resolveFramedChunkSize(262_144, 262_144, 65_536), 65_536 - CHUNK_HEADER_BYTES);
    assert.equal(resolveFramedChunkSize(524_288, 262_144, 262_144), MAX_CHUNK_SIZE);

    // Clamps cleanly when either peer advertises lower than preferred
    assert.equal(resolveFramedChunkSize(262_144, 32_768, 65_536), 32_768 - CHUNK_HEADER_BYTES);
    assert.equal(resolveFramedChunkSize(65_536, 262_144, 262_144), 65_536 - CHUNK_HEADER_BYTES);
    assert.equal(resolveFramedChunkSize(262_144, 16_384, 65_536), 16_384 - CHUNK_HEADER_BYTES);
    assert.equal(resolveFramedChunkSize(65_536, 16_384, 262_144), 16_384 - CHUNK_HEADER_BYTES);
    assert.equal(resolveFramedChunkSize(16_384), 16_384 - CHUNK_HEADER_BYTES);

    assert.equal(resolveFramedChunkSize(512, 262_144, 65_536), 1024);
  });

  it('computes total chunks including zero-byte files', () => {
    assert.equal(computeTotalChunks(0, DEFAULT_CHUNK_SIZE), 0);
    assert.equal(computeTotalChunks(1, DEFAULT_CHUNK_SIZE), 1);
    assert.equal(computeTotalChunks(DEFAULT_CHUNK_SIZE, DEFAULT_CHUNK_SIZE), 1);
    assert.equal(computeTotalChunks(DEFAULT_CHUNK_SIZE + 1, DEFAULT_CHUNK_SIZE), 2);
    assert.equal(computeTotalChunks(MAX_CHUNK_SIZE + 1, MAX_CHUNK_SIZE), 2);
  });

  it('sanitizes filenames against path traversal and control characters', () => {
    assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd');
    assert.equal(sanitizeFilename('C:\\Users\\test\\report.pdf'), 'report.pdf');
    assert.equal(sanitizeFilename('  '), 'file');
    assert.equal(sanitizeFilename('photo\u0000name.png'), 'photoname.png');
  });

  it('validates manifest with up to 6 lanes, 256 KB chunks, verifyIntegrity, preferredChunkSize, and sctpMaxMessageSize', () => {
    const manifest = parseControlMessage(
      JSON.stringify({
        type: 'manifest',
        batchId: 'b1',
        turboLanes: 6,
        verifyIntegrity: false,
        preferredChunkSize: 65_536,
        sctpMaxMessageSize: 262_144,
        files: [
          {
            id: 'f1',
            name: 'archive.bin',
            size: MAX_CHUNK_SIZE * 2,
            type: 'application/octet-stream',
            totalChunks: 2,
            chunkSize: MAX_CHUNK_SIZE,
          },
        ],
      }),
    );
    assert.equal(manifest?.type, 'manifest');
    if (manifest?.type === 'manifest') {
      assert.equal(manifest.turboLanes, 6);
      assert.equal(manifest.verifyIntegrity, false);
      assert.equal(manifest.preferredChunkSize, 65_536);
      assert.equal(manifest.sctpMaxMessageSize, 262_144);
      assert.equal(manifest.files[0].chunkSize, MAX_CHUNK_SIZE);
    }

    // Reject invalid preferredChunkSize (< 1024 or > 262144)
    for (const invalidPreferred of [0, 512, 262_145]) {
      assert.equal(
        parseControlMessage(
          JSON.stringify({
            type: 'manifest',
            batchId: 'b1',
            preferredChunkSize: invalidPreferred,
            files: [
              {
                id: 'f1',
                name: 'notes.txt',
                size: 100,
                type: 'text/plain',
                totalChunks: 1,
                chunkSize: 65536,
              },
            ],
          }),
        ),
        null,
      );
    }

    // Reject turboLanes > 8 or < 1
    for (const invalidLanes of [0, 9, 10]) {
      assert.equal(
        parseControlMessage(
          JSON.stringify({
            type: 'manifest',
            batchId: 'b1',
            turboLanes: invalidLanes,
            files: [
              {
                id: 'f1',
                name: 'notes.txt',
                size: 100,
                type: 'text/plain',
                totalChunks: 1,
                chunkSize: 65536,
              },
            ],
          }),
        ),
        null,
      );
    }

    // Reject chunkSize above MAX_CHUNK_SIZE
    assert.equal(
      parseControlMessage(
        JSON.stringify({
          type: 'manifest',
          batchId: 'b1',
          files: [
            {
              id: 'f1',
              name: 'too-big.bin',
              size: MAX_CHUNK_SIZE + 1,
              type: 'application/octet-stream',
              totalChunks: 1,
              chunkSize: MAX_CHUNK_SIZE + 1,
            },
          ],
        }),
      ),
      null,
    );

    // Reject mismatched totalChunks
    assert.equal(
      parseControlMessage(
        JSON.stringify({
          type: 'manifest',
          batchId: 'b1',
          files: [
            {
              id: 'f1',
              name: 'bad.bin',
              size: 100,
              type: 'application/octet-stream',
              totalChunks: 99,
              chunkSize: 65536,
            },
          ],
        }),
      ),
      null,
    );

    // Reject invalid sctpMaxMessageSize (> 16 MiB or <= 0)
    for (const invalidMax of [0, -100, 16_777_217]) {
      assert.equal(
        parseControlMessage(
          JSON.stringify({
            type: 'manifest',
            batchId: 'b1',
            sctpMaxMessageSize: invalidMax,
            files: [
              {
                id: 'f1',
                name: 'notes.txt',
                size: 100,
                type: 'text/plain',
                totalChunks: 1,
                chunkSize: 65536,
              },
            ],
          }),
        ),
        null,
      );
    }
  });

  it('validates accept, file-start, file-hash, file-received, sync, and resume-from messages', () => {
    assert.deepEqual(parseControlMessage(JSON.stringify({ type: 'accept', batchId: 'b1' })), {
      type: 'accept',
      batchId: 'b1',
    });
    assert.deepEqual(
      parseControlMessage(
        JSON.stringify({
          type: 'accept',
          batchId: 'b1',
          sctpMaxMessageSize: 262_144,
          negotiatedChunkSize: MAX_CHUNK_SIZE,
        }),
      ),
      {
        type: 'accept',
        batchId: 'b1',
        sctpMaxMessageSize: 262_144,
        negotiatedChunkSize: MAX_CHUNK_SIZE,
      },
    );
    assert.equal(
      parseControlMessage(
        JSON.stringify({
          type: 'accept',
          batchId: 'b1',
          negotiatedChunkSize: MAX_CHUNK_SIZE + 1,
        }),
      ),
      null,
    );
    assert.equal(
      parseControlMessage(
        JSON.stringify({
          type: 'accept',
          batchId: 'b1',
          sctpMaxMessageSize: 16_777_217,
        }),
      ),
      null,
    );

    assert.deepEqual(
      parseControlMessage(
        JSON.stringify({
          type: 'file-start',
          batchId: 'b1',
          fileId: 'f1',
          fileIndex: 0,
          chunkSize: MAX_CHUNK_SIZE,
          totalChunks: 4,
        }),
      ),
      {
        type: 'file-start',
        batchId: 'b1',
        fileId: 'f1',
        fileIndex: 0,
        chunkSize: MAX_CHUNK_SIZE,
        totalChunks: 4,
      },
    );

    const hash = 'a'.repeat(64);
    assert.deepEqual(
      parseControlMessage(
        JSON.stringify({ type: 'file-hash', batchId: 'b1', fileId: 'f1', fileIndex: 0, sha256: hash }),
      ),
      { type: 'file-hash', batchId: 'b1', fileId: 'f1', fileIndex: 0, sha256: hash },
    );
    assert.equal(
      parseControlMessage(
        JSON.stringify({ type: 'file-hash', batchId: 'b1', fileId: 'f1', fileIndex: 0, sha256: 'bad' }),
      ),
      null,
    );

    // file-received: verified SHA-256 and skipped: true with empty sha256
    assert.deepEqual(
      parseControlMessage(
        JSON.stringify({
          type: 'file-received',
          batchId: 'b1',
          fileId: 'f1',
          fileIndex: 0,
          sha256: hash,
          verified: true,
        }),
      ),
      {
        type: 'file-received',
        batchId: 'b1',
        fileId: 'f1',
        fileIndex: 0,
        sha256: hash,
        verified: true,
      },
    );
    assert.deepEqual(
      parseControlMessage(
        JSON.stringify({
          type: 'file-received',
          batchId: 'b1',
          fileId: 'f1',
          fileIndex: 0,
          sha256: '',
          verified: false,
          skipped: true,
        }),
      ),
      {
        type: 'file-received',
        batchId: 'b1',
        fileId: 'f1',
        fileIndex: 0,
        sha256: '',
        verified: false,
        skipped: true,
      },
    );
    // Non-skipped file-received with empty sha256 must be rejected
    assert.equal(
      parseControlMessage(
        JSON.stringify({
          type: 'file-received',
          batchId: 'b1',
          fileId: 'f1',
          fileIndex: 0,
          sha256: '',
          verified: false,
        }),
      ),
      null,
    );

    // sync-request and sync-status
    assert.deepEqual(
      parseControlMessage(JSON.stringify({ type: 'sync-request', batchId: 'b1', fileIndex: 2 })),
      { type: 'sync-request', batchId: 'b1', fileIndex: 2 },
    );
    assert.deepEqual(
      parseControlMessage(
        JSON.stringify({
          type: 'sync-status',
          batchId: 'b1',
          fileIndex: 2,
          nextChunkIndex: 10,
          missingRanges: [
            [10, 12],
            [18, 18],
          ],
          completed: false,
        }),
      ),
      {
        type: 'sync-status',
        batchId: 'b1',
        fileIndex: 2,
        nextChunkIndex: 10,
        missingRanges: [
          [10, 12],
          [18, 18],
        ],
        completed: false,
      },
    );
    const tooManyRanges = Array.from({ length: 513 }, (_, i) => [i * 2, i * 2]);
    for (const badRanges of [
      [[5, 2]],
      [[-1, 2]],
      [[1.5, 2]],
      [[1, 2, 3]],
      'not-an-array',
      tooManyRanges,
    ]) {
      assert.equal(
        parseControlMessage(
          JSON.stringify({
            type: 'sync-status',
            batchId: 'b1',
            fileIndex: 2,
            nextChunkIndex: 0,
            missingRanges: badRanges,
          }),
        ),
        null,
      );
    }

    // resume-from with and without missingRanges
    assert.deepEqual(
      parseControlMessage(
        JSON.stringify({ type: 'resume-from', fileIndex: 2, nextChunkIndex: 42 }),
      ),
      { type: 'resume-from', fileIndex: 2, nextChunkIndex: 42 },
    );
    assert.deepEqual(
      parseControlMessage(
        JSON.stringify({
          type: 'resume-from',
          fileIndex: 2,
          nextChunkIndex: 42,
          missingRanges: [
            [42, 50],
            [60, 65],
          ],
        }),
      ),
      {
        type: 'resume-from',
        fileIndex: 2,
        nextChunkIndex: 42,
        missingRanges: [
          [42, 50],
          [60, 65],
        ],
      },
    );
    assert.equal(
      parseControlMessage(
        JSON.stringify({
          type: 'resume-from',
          fileIndex: 2,
          nextChunkIndex: 42,
          missingRanges: [[10, 5]],
        }),
      ),
      null,
    );

    assert.deepEqual(
      parseControlMessage(JSON.stringify({ type: 'pause', batchId: 'b1' })),
      { type: 'pause', batchId: 'b1' },
    );
    assert.deepEqual(
      parseControlMessage(JSON.stringify({ type: 'resume', batchId: 'b1' })),
      { type: 'resume', batchId: 'b1' },
    );
    assert.equal(parseControlMessage('not-json'), null);
    assert.equal(parseControlMessage(JSON.stringify({ type: 'unknown' })), null);
  });

  it('validates benchmark-start, benchmark-ready, benchmark-done, and benchmark-cancel messages', () => {
    assert.deepEqual(
      parseControlMessage(
        JSON.stringify({
          type: 'benchmark-start',
          batchId: 'bench-1',
          totalBytes: BENCHMARK_TOTAL_BYTES,
          chunkSize: 65_524,
        }),
      ),
      {
        type: 'benchmark-start',
        batchId: 'bench-1',
        totalBytes: BENCHMARK_TOTAL_BYTES,
        chunkSize: 65_524,
      },
    );
    assert.equal(
      parseControlMessage(
        JSON.stringify({
          type: 'benchmark-start',
          batchId: 'bench-1',
          totalBytes: 0,
          chunkSize: 65_524,
        }),
      ),
      null,
    );
    assert.equal(
      parseControlMessage(
        JSON.stringify({
          type: 'benchmark-start',
          batchId: 'bench-1',
          totalBytes: BENCHMARK_TOTAL_BYTES,
          chunkSize: MAX_CHUNK_SIZE + 1,
        }),
      ),
      null,
    );

    assert.deepEqual(
      parseControlMessage(JSON.stringify({ type: 'benchmark-ready', batchId: 'bench-1' })),
      { type: 'benchmark-ready', batchId: 'bench-1' },
    );
    assert.equal(
      parseControlMessage(JSON.stringify({ type: 'benchmark-ready', batchId: '' })),
      null,
    );

    assert.deepEqual(
      parseControlMessage(
        JSON.stringify({
          type: 'benchmark-done',
          batchId: 'bench-1',
          bytesReceived: BENCHMARK_TOTAL_BYTES,
          elapsedMs: 2450.5,
        }),
      ),
      {
        type: 'benchmark-done',
        batchId: 'bench-1',
        bytesReceived: BENCHMARK_TOTAL_BYTES,
        elapsedMs: 2450.5,
      },
    );
    assert.equal(
      parseControlMessage(
        JSON.stringify({
          type: 'benchmark-done',
          batchId: 'bench-1',
          bytesReceived: -1,
          elapsedMs: 100,
        }),
      ),
      null,
    );
    assert.equal(
      parseControlMessage(
        JSON.stringify({
          type: 'benchmark-done',
          batchId: 'bench-1',
          bytesReceived: 100,
          elapsedMs: -5,
        }),
      ),
      null,
    );

    assert.deepEqual(
      parseControlMessage(JSON.stringify({ type: 'benchmark-cancel', batchId: 'bench-1' })),
      { type: 'benchmark-cancel', batchId: 'bench-1' },
    );
    assert.equal(
      parseControlMessage(JSON.stringify({ type: 'benchmark-cancel', batchId: '' })),
      null,
    );
  });

  it('validates manifest.orderedChannels, batch control frames, and rx-stats', () => {
    const manifest = parseControlMessage(
      JSON.stringify({
        type: 'manifest',
        batchId: 'b-ord',
        orderedChannels: true,
        files: [
          {
            id: 'f1',
            name: 'test.bin',
            size: 100,
            type: 'application/octet-stream',
            totalChunks: 1,
            chunkSize: 16_372,
          },
        ],
      }),
    );
    assert.equal(manifest?.type, 'manifest');
    if (manifest?.type === 'manifest') {
      assert.equal(manifest.orderedChannels, true);
    }

    const startBatch = parseControlMessage(
      JSON.stringify({
        type: 'file-start-batch',
        batchId: 'b1',
        items: [
          { fileId: 'f0', fileIndex: 0, chunkSize: 16_372, totalChunks: 2 },
          { fileId: 'f1', fileIndex: 1, chunkSize: 16_372, totalChunks: 0 },
        ],
      }),
    );
    assert.equal(startBatch?.type, 'file-start-batch');
    if (startBatch?.type === 'file-start-batch') {
      assert.equal(startBatch.items.length, 2);
    }

    const hash = 'b'.repeat(64);
    const hashBatch = parseControlMessage(
      JSON.stringify({
        type: 'file-hash-batch',
        batchId: 'b1',
        items: [{ fileId: 'f0', fileIndex: 0, sha256: hash }],
      }),
    );
    assert.equal(hashBatch?.type, 'file-hash-batch');

    const receivedBatch = parseControlMessage(
      JSON.stringify({
        type: 'file-received-batch',
        batchId: 'b1',
        items: [
          { fileId: 'f0', fileIndex: 0, sha256: hash, verified: true },
          { fileId: 'f1', fileIndex: 1, sha256: '', verified: false, skipped: true },
        ],
      }),
    );
    assert.equal(receivedBatch?.type, 'file-received-batch');

    // Reject oversized batch (> 256 items)
    const tooMany = Array.from({ length: 257 }, (_, i) => ({
      fileId: `f${i}`,
      fileIndex: i,
      chunkSize: 16_372,
      totalChunks: 1,
    }));
    assert.equal(
      parseControlMessage(
        JSON.stringify({ type: 'file-start-batch', batchId: 'b1', items: tooMany }),
      ),
      null,
    );

    // Valid & invalid rx-stats
    assert.deepEqual(
      parseControlMessage(
        JSON.stringify({
          type: 'rx-stats',
          batchId: 'b1',
          bytesPerSec: 12_500_000,
          mbps: 100,
        }),
      ),
      {
        type: 'rx-stats',
        batchId: 'b1',
        bytesPerSec: 12_500_000,
        mbps: 100,
      },
    );
    assert.equal(
      parseControlMessage(
        JSON.stringify({ type: 'rx-stats', batchId: 'b1', bytesPerSec: -5, mbps: 1 }),
      ),
      null,
    );
  });

  it('keeps turboLanes within the pipe limit and caps webrtcLanes at the WebRTC limit', () => {
    const files = [{ id: 'f1', name: 'a.bin', size: 1, type: '', totalChunks: 1, chunkSize: 65_536 }];
    const parse = (extra: Record<string, unknown>) =>
      parseControlMessage(JSON.stringify({ type: 'manifest', batchId: 'b1', files, ...extra }));

    const lanes = (extra: Record<string, unknown>) => {
      const message = parse(extra);
      assert.ok(message?.type === 'manifest', JSON.stringify(extra));
      return [message.turboLanes, message.webrtcLanes];
    };
    assert.deepEqual(lanes({ turboLanes: MAX_TURBO_LANES, webrtcLanes: 16 }), [8, 16]);
    assert.deepEqual(lanes({ webrtcLanes: 40 }), [undefined, WEBRTC_MAX_LANES]);
    assert.equal(parse({ turboLanes: MAX_TURBO_LANES + 1 }), null);
    for (const webrtcLanes of [0, -1, 2.5, '16']) {
      assert.equal(parse({ webrtcLanes }), null, `webrtcLanes: ${webrtcLanes}`);
    }
  });

  it('carries the receiver hold in rx-stats only when it was sent, and rejects a non-boolean', () => {
    const stats = { type: 'rx-stats', batchId: 'b1', bytesPerSec: 8_000_000, mbps: 64 };
    const parse = (extra: Record<string, unknown>) =>
      parseControlMessage(JSON.stringify({ ...stats, ...extra }));

    assert.deepEqual(parse({ hold: true }), { ...stats, hold: true });
    assert.deepEqual(parse({ hold: false }), { ...stats, hold: false });

    const absent = parse({});
    assert.deepEqual(absent, stats);
    assert.equal(absent !== null && 'hold' in absent, false);

    for (const hold of [1, 0, 'true', '', null, {}, []]) {
      assert.equal(parse({ hold }), null, `hold: ${JSON.stringify(hold)}`);
    }
  });
});
