/**
 * Smart on-the-fly streaming slab compression using native browser
 * CompressionStream('deflate-raw') / DecompressionStream('deflate-raw').
 *
 * Automatically bypasses already-compressed binary formats and disables
 * compression for the rest of a file if the first test slab shrinks by < 15%,
 * so CPU is never wasted on videos, photos, or ZIP archives.
 */

export const MIN_COMPRESSION_SAVINGS_RATIO = 0.15;

const BYPASS_EXTENSIONS = new Set([
  'mp4',
  'mkv',
  'mov',
  'avi',
  'webm',
  'm4v',
  'zip',
  '7z',
  'rar',
  'gz',
  'bz2',
  'xz',
  'zst',
  'jpg',
  'jpeg',
  'png',
  'webp',
  'heic',
  'heif',
  'avif',
  'gif',
  'mp3',
  'aac',
  'flac',
  'ogg',
  'opus',
  'm4a',
  'pdf',
  'woff',
  'woff2',
]);

const BYPASS_MIME_PREFIXES = [
  'video/',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'image/avif',
  'image/gif',
  'audio/mpeg',
  'audio/mp4',
  'audio/aac',
  'audio/ogg',
  'audio/opus',
  'audio/flac',
];

const BYPASS_MIME_EXACT = new Set([
  'application/zip',
  'application/x-zip-compressed',
  'application/x-7z-compressed',
  'application/x-rar-compressed',
  'application/vnd.rar',
  'application/gzip',
  'application/x-gzip',
  'application/x-bzip2',
  'application/x-xz',
  'application/pdf',
]);

export function shouldBypassCompression(filename: string, mimeType?: string): boolean {
  const cleanName = filename.trim().toLowerCase();
  const dot = cleanName.lastIndexOf('.');
  if (dot >= 0 && dot < cleanName.length - 1) {
    const ext = cleanName.slice(dot + 1);
    if (BYPASS_EXTENSIONS.has(ext)) return true;
  }
  const cleanMime = (mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (!cleanMime) return false;
  if (BYPASS_MIME_EXACT.has(cleanMime)) return true;
  return BYPASS_MIME_PREFIXES.some((prefix) => cleanMime.startsWith(prefix));
}

export function isCompressionStreamSupported(): boolean {
  return (
    typeof CompressionStream === 'function' &&
    typeof DecompressionStream === 'function'
  );
}

async function pipeBytesThroughTransform(
  bytes: Uint8Array,
  transform: TransformStream<Uint8Array, Uint8Array>,
): Promise<Uint8Array> {
  const writer = transform.writable.getWriter();
  const reader = transform.readable.getReader();

  const writePromise = (async () => {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    await writer.write(copy);
    await writer.close();
  })();

  const chunks: Uint8Array[] = [];
  let totalLen = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        totalLen += value.byteLength;
      }
    }
    await writePromise;
  } catch (err) {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel cleanup errors.
    }
    await writePromise.catch(() => {});
    throw err;
  }

  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const part of chunks) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export async function compressDeflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  if (!isCompressionStreamSupported() || bytes.byteLength === 0) {
    return bytes;
  }
  return pipeBytesThroughTransform(
    bytes,
    new CompressionStream('deflate-raw') as unknown as TransformStream<Uint8Array, Uint8Array>,
  );
}

export async function decompressDeflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  if (!isCompressionStreamSupported()) {
    throw new Error('DecompressionStream(deflate-raw) is not supported in this browser.');
  }
  if (bytes.byteLength === 0) {
    return new Uint8Array(0);
  }
  return pipeBytesThroughTransform(
    bytes,
    new DecompressionStream('deflate-raw') as unknown as TransformStream<Uint8Array, Uint8Array>,
  );
}

export interface AdaptiveCompressResult {
  compressed: boolean;
  bytes: Uint8Array;
  rawBytes: number;
  wireBytes: number;
}

/**
 * Per-file adaptive slab compressor.
 * - Immediately bypasses known compressed formats (video, images, archives, pdf).
 * - Tests the first slab; if savings < 15%, disables compression for the rest
 *   of the file so CPU is never wasted on incompressible data.
 */
export class AdaptiveSlabCompressor {
  private disabled: boolean;
  private decided = false;
  private readonly minSavingsRatio: number;
  private totalRaw = 0;
  private totalWire = 0;

  constructor(
    filename: string,
    mimeType?: string,
    enabled = true,
    minSavingsRatio = MIN_COMPRESSION_SAVINGS_RATIO,
  ) {
    this.minSavingsRatio = minSavingsRatio;
    this.disabled =
      !enabled || !isCompressionStreamSupported() || shouldBypassCompression(filename, mimeType);
    if (this.disabled) {
      this.decided = true;
    }
  }

  get isBypassed(): boolean {
    return this.disabled;
  }

  get rawBytes(): number {
    return this.totalRaw;
  }

  get wireBytes(): number {
    return this.totalWire;
  }

  get savingsBytes(): number {
    return Math.max(0, this.totalRaw - this.totalWire);
  }

  get isDecided(): boolean {
    return this.decided;
  }

  /**
   * Settles whether this file is worth compressing from one sample, so a
   * pipelined sender never deflates a whole window of incompressible slabs.
   */
  async probe(sample: Uint8Array): Promise<void> {
    if (this.decided) return;
    this.decided = true;
    try {
      const deflated = await compressDeflateRaw(sample);
      const saved = (sample.byteLength - deflated.byteLength) / Math.max(1, sample.byteLength);
      if (saved < this.minSavingsRatio) this.disabled = true;
    } catch {
      this.disabled = true;
    }
  }

  async compress(input: Uint8Array): Promise<AdaptiveCompressResult> {
    const rawLen = input.byteLength;
    if (this.disabled || rawLen < 256) {
      this.totalRaw += rawLen;
      this.totalWire += rawLen;
      return { compressed: false, bytes: input, rawBytes: rawLen, wireBytes: rawLen };
    }

    try {
      const deflated = await compressDeflateRaw(input);
      const savingsRatio = rawLen > 0 ? (rawLen - deflated.byteLength) / rawLen : 0;
      if (savingsRatio < this.minSavingsRatio) {
        if (!this.decided) {
          this.disabled = true;
          this.decided = true;
        }
        this.totalRaw += rawLen;
        this.totalWire += rawLen;
        return { compressed: false, bytes: input, rawBytes: rawLen, wireBytes: rawLen };
      }
      this.decided = true;
      this.totalRaw += rawLen;
      this.totalWire += deflated.byteLength;
      return {
        compressed: true,
        bytes: deflated,
        rawBytes: rawLen,
        wireBytes: deflated.byteLength,
      };
    } catch {
      this.disabled = true;
      this.decided = true;
      this.totalRaw += rawLen;
      this.totalWire += rawLen;
      return { compressed: false, bytes: input, rawBytes: rawLen, wireBytes: rawLen };
    }
  }
}
