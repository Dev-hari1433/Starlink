/**
 * Zero-dependency, streaming PKZIP STORE-mode (compression method 0) builder.
 *
 * Streams each input Blob in 4 MB slices only to compute IEEE 802.3 CRC-32,
 * then assembles the archive Blob directly from lightweight header buffers
 * and the original entry Blobs without duplicating full file payloads in RAM.
 */

import { getDeviceProfile } from './device-profile.js';

export interface ZipEntryInput {
  name: string;
  blob: Blob;
  lastModified?: number;
}

const MAX_ZIP32_SIZE = 0xffff_ffff;
const MAX_ZIP32_ENTRIES = 0xffff;
const MAX_ZIP_NAME_BYTES = 0xffff;
import { markDownloadTriggered, clearTriggeredDownload } from './picker-guard.js';

const ZIP_URL_REVOKE_DELAY_MS = 60_000;

const PKZIP_LOCAL_HEADER_SIG = 0x04034b50;
const PKZIP_CENTRAL_HEADER_SIG = 0x02014b50;
const PKZIP_EOCD_SIG = 0x06054b50;
const PKZIP_VERSION_NEEDED = 20;
const PKZIP_VERSION_MADE_BY = 20;
const PKZIP_FLAG_UTF8 = 0x0800;
const PKZIP_METHOD_STORE = 0;

const LOCAL_HEADER_FIXED_SIZE = 30;
const CENTRAL_HEADER_FIXED_SIZE = 46;
const EOCD_SIZE = 22;

const DEFAULT_ZIP_FILENAME = 'starlink-files.zip';

const textEncoder = new TextEncoder();

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let bit = 0; bit < 8; bit++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

/**
 * Computes an IEEE 802.3 CRC-32 checksum using polynomial 0xedb88320.
 * Pass the previous return value as `seed` to hash chunked streams incrementally.
 */
export function crc32(bytes: Uint8Array, seed = 0): number {
  let crc = (~seed) >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (~crc) >>> 0;
}

/**
 * Strips path traversal segments, drive prefixes, control characters, and
 * filesystem-unsafe characters, then deduplicates collisions case-insensitively
 * using the `file (1).ext` pattern.
 */
export function sanitizeZipEntryName(name: string, used: Set<string>): string {
  const withoutControls = name.replace(/[\u0000-\u001f\u007f]/g, '');
  const rawSegments = withoutControls.replace(/\\/g, '/').split('/');
  const cleanSegments: string[] = [];

  for (let i = 0; i < rawSegments.length; i++) {
    const raw = rawSegments[i];
    if (raw === '' || raw === '.' || raw === '..') {
      continue;
    }
    if (i === 0 && /^[a-zA-Z]:$/.test(raw)) {
      continue;
    }
    const sanitized = raw
      .replace(/[<>:"|?*]/g, '_')
      .trim()
      .replace(/[. ]+$/, '');
    if (sanitized === '' || sanitized === '.' || sanitized === '..') {
      continue;
    }
    cleanSegments.push(sanitized);
  }

  const basePath = cleanSegments.length > 0 ? cleanSegments.join('/') : 'file';
  const baseKey = basePath.toLowerCase();
  if (!used.has(baseKey)) {
    used.add(baseKey);
    return basePath;
  }

  const slashIdx = basePath.lastIndexOf('/');
  const dir = slashIdx >= 0 ? basePath.slice(0, slashIdx + 1) : '';
  const fileName = slashIdx >= 0 ? basePath.slice(slashIdx + 1) : basePath;
  const dotIdx = fileName.lastIndexOf('.');
  const stem = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;
  const ext = dotIdx > 0 ? fileName.slice(dotIdx) : '';

  let counter = 1;
  let candidate = `${dir}${stem} (${counter})${ext}`;
  while (used.has(candidate.toLowerCase())) {
    counter++;
    candidate = `${dir}${stem} (${counter})${ext}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function toDosDateTime(lastModified?: number): { dosTime: number; dosDate: number } {
  const timestamp =
    typeof lastModified === 'number' && Number.isFinite(lastModified)
      ? lastModified
      : Date.now();
  const date = new Date(timestamp);
  const year = date.getFullYear();

  if (Number.isNaN(year) || year < 1980) {
    return { dosTime: 0, dosDate: (1 << 5) | 1 };
  }
  if (year > 2107) {
    return {
      dosTime: (23 << 11) | (59 << 5) | 29,
      dosDate: (127 << 9) | (12 << 5) | 31,
    };
  }

  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    (Math.floor(date.getSeconds() / 2) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);

  return { dosTime, dosDate };
}

async function computeBlobCrc32(blob: Blob): Promise<number> {
  const sliceBytes = getDeviceProfile().readSlabBytes;
  let crc = 0;
  for (let offset = 0; offset < blob.size; offset += sliceBytes) {
    const end = Math.min(offset + sliceBytes, blob.size);
    const buffer = await blob.slice(offset, end).arrayBuffer();
    crc = crc32(new Uint8Array(buffer), crc);
  }
  return crc >>> 0;
}

function buildLocalFileHeader(
  nameBytes: Uint8Array,
  entryCrc: number,
  entrySize: number,
  dosTime: number,
  dosDate: number,
): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array(new ArrayBuffer(LOCAL_HEADER_FIXED_SIZE + nameBytes.byteLength));
  const view = new DataView(header.buffer);

  view.setUint32(0, PKZIP_LOCAL_HEADER_SIG, true);
  view.setUint16(4, PKZIP_VERSION_NEEDED, true);
  view.setUint16(6, PKZIP_FLAG_UTF8, true);
  view.setUint16(8, PKZIP_METHOD_STORE, true);
  view.setUint16(10, dosTime, true);
  view.setUint16(12, dosDate, true);
  view.setUint32(14, entryCrc >>> 0, true);
  view.setUint32(18, entrySize >>> 0, true);
  view.setUint32(22, entrySize >>> 0, true);
  view.setUint16(26, nameBytes.byteLength, true);
  view.setUint16(28, 0, true);
  header.set(nameBytes, LOCAL_HEADER_FIXED_SIZE);

  return header;
}

function buildCentralDirectoryHeader(
  nameBytes: Uint8Array,
  entryCrc: number,
  entrySize: number,
  dosTime: number,
  dosDate: number,
  localHeaderOffset: number,
): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array(new ArrayBuffer(CENTRAL_HEADER_FIXED_SIZE + nameBytes.byteLength));
  const view = new DataView(header.buffer);

  view.setUint32(0, PKZIP_CENTRAL_HEADER_SIG, true);
  view.setUint16(4, PKZIP_VERSION_MADE_BY, true);
  view.setUint16(6, PKZIP_VERSION_NEEDED, true);
  view.setUint16(8, PKZIP_FLAG_UTF8, true);
  view.setUint16(10, PKZIP_METHOD_STORE, true);
  view.setUint16(12, dosTime, true);
  view.setUint16(14, dosDate, true);
  view.setUint32(16, entryCrc >>> 0, true);
  view.setUint32(20, entrySize >>> 0, true);
  view.setUint32(24, entrySize >>> 0, true);
  view.setUint16(28, nameBytes.byteLength, true);
  view.setUint16(30, 0, true);
  view.setUint16(32, 0, true);
  view.setUint16(34, 0, true);
  view.setUint16(36, 0, true);
  view.setUint32(38, 0, true);
  view.setUint32(42, localHeaderOffset >>> 0, true);
  header.set(nameBytes, CENTRAL_HEADER_FIXED_SIZE);

  return header;
}

function buildEndOfCentralDirectory(
  entryCount: number,
  centralDirSize: number,
  centralDirOffset: number,
): Uint8Array<ArrayBuffer> {
  const eocd = new Uint8Array(new ArrayBuffer(EOCD_SIZE));
  const view = new DataView(eocd.buffer);

  view.setUint32(0, PKZIP_EOCD_SIG, true);
  view.setUint16(4, 0, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, entryCount, true);
  view.setUint16(10, entryCount, true);
  view.setUint32(12, centralDirSize >>> 0, true);
  view.setUint32(16, centralDirOffset >>> 0, true);
  view.setUint16(20, 0, true);

  return eocd;
}

function assertArchiveSizeWithinLimit(totalBytes: number): void {
  if (totalBytes > MAX_ZIP32_SIZE) {
    throw new Error(
      `ZIP archive exceeds the 32-bit ZIP limit of 4 GB (${totalBytes} bytes > ${MAX_ZIP32_SIZE} bytes).`,
    );
  }
}

/**
 * Builds an uncompressed (STORE, method 0) PKZIP archive Blob without
 * copying full entry payloads into memory. Throws if entry count exceeds
 * 65,535 or total archive size exceeds the 32-bit ZIP limit (0xffffffff bytes).
 */
export async function createStoreZipBlob(entries: ZipEntryInput[]): Promise<Blob> {
  if (entries.length > MAX_ZIP32_ENTRIES) {
    throw new Error(
      `ZIP archive cannot exceed ${MAX_ZIP32_ENTRIES} entries (got ${entries.length}).`,
    );
  }

  // Fail fast before reading any slices if payload sizes alone overflow ZIP32.
  let minArchiveBytes = EOCD_SIZE;
  for (const entry of entries) {
    if (entry.blob.size > MAX_ZIP32_SIZE) {
      throw new Error(
        `ZIP entry "${entry.name}" exceeds the 32-bit ZIP limit of 4 GB (${entry.blob.size} bytes).`,
      );
    }
    minArchiveBytes += LOCAL_HEADER_FIXED_SIZE + CENTRAL_HEADER_FIXED_SIZE + entry.blob.size;
    assertArchiveSizeWithinLimit(minArchiveBytes);
  }

  const parts: BlobPart[] = [];
  const centralDirParts: Uint8Array<ArrayBuffer>[] = [];
  const usedNames = new Set<string>();

  let localOffset = 0;
  let centralDirSize = 0;

  for (const entry of entries) {
    const safeName = sanitizeZipEntryName(entry.name, usedNames);
    const nameBytes = textEncoder.encode(safeName);
    if (nameBytes.byteLength > MAX_ZIP_NAME_BYTES) {
      throw new Error(
        `ZIP entry name "${safeName}" exceeds maximum UTF-8 length of ${MAX_ZIP_NAME_BYTES} bytes.`,
      );
    }

    const entrySize = entry.blob.size;
    const nextLocalOffset = localOffset + LOCAL_HEADER_FIXED_SIZE + nameBytes.byteLength + entrySize;
    const nextCentralDirSize = centralDirSize + CENTRAL_HEADER_FIXED_SIZE + nameBytes.byteLength;
    assertArchiveSizeWithinLimit(nextLocalOffset + nextCentralDirSize + EOCD_SIZE);

    const entryCrc = await computeBlobCrc32(entry.blob);
    const { dosTime, dosDate } = toDosDateTime(entry.lastModified);

    parts.push(buildLocalFileHeader(nameBytes, entryCrc, entrySize, dosTime, dosDate));
    parts.push(entry.blob);

    centralDirParts.push(
      buildCentralDirectoryHeader(nameBytes, entryCrc, entrySize, dosTime, dosDate, localOffset),
    );

    localOffset = nextLocalOffset;
    centralDirSize = nextCentralDirSize;
  }

  for (const part of centralDirParts) {
    parts.push(part);
  }
  parts.push(buildEndOfCentralDirectory(entries.length, centralDirSize, localOffset));

  return new Blob(parts, { type: 'application/zip' });
}

/**
 * Triggers a browser download for a generated ZIP Blob and revokes the
 * temporary object URL after 60 seconds so streaming downloads can finish.
 */
export function triggerZipDownload(blob: Blob, filename = DEFAULT_ZIP_FILENAME): void {
  const safeFilename =
    filename.replace(/[\u0000-\u001f\u007f/\\]+/g, '_').trim() || DEFAULT_ZIP_FILENAME;
  const dedupKey = `zip:${safeFilename}:${blob.size}`;
  if (!markDownloadTriggered(dedupKey)) return;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = safeFilename;
  link.rel = 'noopener';
  link.style.display = 'none';

  document.body.appendChild(link);
  let clicked = false;
  try {
    link.click();
    clicked = true;
  } finally {
    link.remove();
    if (!clicked) {
      URL.revokeObjectURL(url);
      clearTriggeredDownload(dedupKey);
    }
  }

  window.setTimeout(() => {
    URL.revokeObjectURL(url);
    clearTriggeredDownload(dedupKey);
  }, ZIP_URL_REVOKE_DELAY_MS);
}
