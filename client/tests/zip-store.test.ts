import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { crc32, createStoreZipBlob, sanitizeZipEntryName } from '../src/lib/zip-store.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeBytes(size: number, seed: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) {
    bytes[i] = (i * 31 + seed * 19 + (i >>> 8)) & 0xff;
  }
  return bytes;
}

describe('zip-store', () => {
  it('computes standard IEEE 802.3 CRC-32 matching the known test vector', () => {
    const vector = encoder.encode('123456789');
    assert.equal(crc32(vector) >>> 0, 0xcbf43926);

    const part1 = vector.subarray(0, 4);
    const part2 = vector.subarray(4);
    const chained = crc32(part2, crc32(part1)) >>> 0;
    assert.equal(chained, 0xcbf43926);
    assert.equal(crc32(new Uint8Array(0)) >>> 0, 0x00000000);
  });

  it('sanitizes zip entry names against traversal, control chars, and case-insensitive collisions', () => {
    const used = new Set<string>();
    assert.equal(sanitizeZipEntryName('../../etc/passwd', used), 'etc/passwd');
    assert.equal(sanitizeZipEntryName('C:\\Users\\bob\\Photo.JPG', used), 'Users/bob/Photo.JPG');
    assert.equal(sanitizeZipEntryName('C:\\Users\\bob\\photo.jpg', used), 'Users/bob/photo (1).jpg');
    assert.equal(sanitizeZipEntryName('C:\\Users\\bob\\PHOTO.JPG', used), 'Users/bob/PHOTO (2).JPG');
    assert.equal(sanitizeZipEntryName('bad\u0000name.txt', used), 'badname.txt');
  });

  it('builds a valid PKZIP STORE archive matching exact headers, CRCs, UTF-8 names, and bytes', async () => {
    const rawEntries = [
      { name: 'empty.txt', bytes: new Uint8Array(0) },
      { name: 'hello.txt', bytes: encoder.encode('Hello FluxDrop!') },
      { name: 'café-日本語.txt', bytes: encoder.encode('UTF-8 filename and payload: 🚀') },
      { name: 'dup.bin', bytes: makeBytes(1024, 1) },
      { name: 'DUP.bin', bytes: makeBytes(2048, 2) },
      { name: '../nested/path/report.pdf', bytes: makeBytes(4096, 3) },
      { name: 'binary-a.dat', bytes: makeBytes(65_537, 4) },
      { name: 'binary-b.dat', bytes: makeBytes(128_000, 5) },
    ];

    const used = new Set<string>();
    const expectedNames = rawEntries.map((entry) => sanitizeZipEntryName(entry.name, used));

    const zipBlob = await createStoreZipBlob(
      rawEntries.map((entry) => ({
        name: entry.name,
        blob: new Blob([entry.bytes]),
        lastModified: Date.UTC(2026, 0, 15, 12, 30, 0),
      })),
    );
    assert.equal(zipBlob.type, 'application/zip');

    const archive = new Uint8Array(await zipBlob.arrayBuffer());
    const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);

    // End of Central Directory (no archive comment, so exact 22-byte tail)
    const eocdOffset = archive.byteLength - 22;
    assert.equal(view.getUint32(eocdOffset, true), 0x06054b50);
    const totalEntriesOnDisk = view.getUint16(eocdOffset + 8, true);
    const totalEntries = view.getUint16(eocdOffset + 10, true);
    const cdSize = view.getUint32(eocdOffset + 12, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);
    assert.equal(totalEntriesOnDisk, rawEntries.length);
    assert.equal(totalEntries, rawEntries.length);
    assert.equal(cdOffset + cdSize, eocdOffset);

    let cursor = cdOffset;
    for (let i = 0; i < rawEntries.length; i += 1) {
      const expected = rawEntries[i]!;
      const expectedName = expectedNames[i]!;
      const expectedCrc = crc32(expected.bytes) >>> 0;

      // Central Directory header (0x02014b50)
      assert.equal(view.getUint32(cursor, true), 0x02014b50);
      const cdFlags = view.getUint16(cursor + 8, true);
      const cdMethod = view.getUint16(cursor + 10, true);
      const cdCrc = view.getUint32(cursor + 16, true);
      const cdCompressed = view.getUint32(cursor + 20, true);
      const cdUncompressed = view.getUint32(cursor + 24, true);
      const cdNameLen = view.getUint16(cursor + 28, true);
      const cdExtraLen = view.getUint16(cursor + 30, true);
      const cdCommentLen = view.getUint16(cursor + 32, true);
      const localOffset = view.getUint32(cursor + 42, true);
      const cdName = decoder.decode(archive.subarray(cursor + 46, cursor + 46 + cdNameLen));

      assert.equal(cdFlags & 0x0800, 0x0800, 'UTF-8 flag must be set');
      assert.equal(cdMethod, 0, 'STORE compression method must be 0');
      assert.equal(cdCrc, expectedCrc);
      assert.equal(cdCompressed, expected.bytes.byteLength);
      assert.equal(cdUncompressed, expected.bytes.byteLength);
      assert.equal(cdName, expectedName);

      // Local File Header (0x04034b50)
      assert.equal(view.getUint32(localOffset, true), 0x04034b50);
      const lfFlags = view.getUint16(localOffset + 6, true);
      const lfMethod = view.getUint16(localOffset + 8, true);
      const lfCrc = view.getUint32(localOffset + 14, true);
      const lfCompressed = view.getUint32(localOffset + 18, true);
      const lfUncompressed = view.getUint32(localOffset + 22, true);
      const lfNameLen = view.getUint16(localOffset + 26, true);
      const lfExtraLen = view.getUint16(localOffset + 28, true);
      const lfName = decoder.decode(archive.subarray(localOffset + 30, localOffset + 30 + lfNameLen));
      const dataStart = localOffset + 30 + lfNameLen + lfExtraLen;
      const payload = archive.subarray(dataStart, dataStart + lfUncompressed);

      assert.equal(lfFlags & 0x0800, 0x0800);
      assert.equal(lfMethod, 0);
      assert.equal(lfCrc, expectedCrc);
      assert.equal(lfCompressed, expected.bytes.byteLength);
      assert.equal(lfUncompressed, expected.bytes.byteLength);
      assert.equal(lfName, expectedName);
      assert.deepEqual(payload, expected.bytes);

      cursor += 46 + cdNameLen + cdExtraLen + cdCommentLen;
    }

    assert.equal(cursor, eocdOffset);
  });
});
