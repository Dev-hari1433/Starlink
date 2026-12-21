import type { TransferItemKind } from '../types/protocol.js';

export const MAX_TEXT_PREVIEW_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGE_PREVIEW_BYTES = 10 * 1024 * 1024;

export interface ParsedClipboardEntry {
  file: File;
  kind: TransferItemKind;
  textContent?: string;
}

export interface TextPreviewMeta {
  chars: number;
  lines: number;
  isMultilineCode: boolean;
}

export interface OfferKindSummary {
  files: number;
  images: number;
  texts: number;
  label: string;
}

const IMAGE_EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
};

const CODE_HINT_PATTERN =
  /[{};]|=>|\b(?:const|let|var|function|import|export|class|return|def|SELECT|FROM|WHERE)\b|^\s{2,}\S/m;

export function inferItemKind(
  mimeType: string | undefined,
  name: string | undefined,
  explicitKind?: TransferItemKind,
): TransferItemKind {
  if (explicitKind === 'text' || explicitKind === 'image' || explicitKind === 'file') {
    return explicitKind;
  }
  const lowerMime = (mimeType ?? '').toLowerCase();
  const lowerName = (name ?? '').toLowerCase();
  if (lowerMime.startsWith('image/')) return 'image';
  if (/\.(png|jpe?g|webp|gif|avif|bmp)$/i.test(lowerName)) return 'image';
  return 'file';
}

/**
 * Returns the trimmed URL when the text contains exactly one valid http(s) URL,
 * or null otherwise (never matches javascript:, data:, or multi-line text).
 */
export function extractSingleHttpUrl(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function formatClipboardImageName(
  mimeType: string,
  now: Date = new Date(),
  sequence?: number,
): string {
  const ext = IMAGE_EXT_BY_MIME[mimeType.toLowerCase()] ?? 'png';
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const min = String(now.getMinutes()).padStart(2, '0');
  const suffix = sequence && sequence > 1 ? `-${sequence}` : '';
  return `clipboard-image-${yyyy}-${mm}-${dd}-${hh}${min}${suffix}.${ext}`;
}

export function formatClipboardTextName(index: number): string {
  return `clipboard-note-${Math.max(1, Math.floor(index))}.txt`;
}

export function createTextClipboardEntry(
  text: string,
  index: number,
): ParsedClipboardEntry {
  const name = formatClipboardTextName(index);
  const bytes = new TextEncoder().encode(text);
  const file = new File([bytes], name, {
    type: 'text/plain;charset=utf-8',
    lastModified: Date.now(),
  });
  return { file, kind: 'text', textContent: text };
}

export function createImageClipboardEntry(
  blob: Blob,
  now: Date = new Date(),
  sequence?: number,
): ParsedClipboardEntry {
  const mime = blob.type || 'image/png';
  const name = formatClipboardImageName(mime, now, sequence);
  const file = new File([blob], name, {
    type: mime,
    lastModified: now.getTime(),
  });
  return { file, kind: 'image' };
}

export function formatTextMeta(text: string): TextPreviewMeta {
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.length === 0 ? 0 : normalized.split('\n').length;
  const isMultilineCode = lines > 1 && CODE_HINT_PATTERN.test(normalized);
  return { chars: text.length, lines, isMultilineCode };
}

export function summarizeOfferByKind(
  items: Array<{ kind?: TransferItemKind; type?: string; name?: string }>,
): OfferKindSummary {
  let files = 0;
  let images = 0;
  let texts = 0;
  for (const item of items) {
    const kind = inferItemKind(item.type, item.name, item.kind);
    if (kind === 'text') texts += 1;
    else if (kind === 'image') images += 1;
    else files += 1;
  }
  const parts: string[] = [];
  if (files > 0) parts.push(`${files} file${files === 1 ? '' : 's'}`);
  if (images > 0) parts.push(`${images} screenshot${images === 1 ? '' : 's'}`);
  if (texts > 0) parts.push(`${texts} text note${texts === 1 ? '' : 's'}`);
  return {
    files,
    images,
    texts,
    label: parts.length > 0 ? parts.join(', ') : '0 items',
  };
}

/**
 * Extracts OS-copied files, pasted images/screenshots, and plain text from a
 * browser `ClipboardEvent.clipboardData` object.
 */
export function parseClipboardData(
  data: Pick<DataTransfer, 'files' | 'items' | 'getData'> | null,
  nextNoteIndex: number = 1,
  now: Date = new Date(),
): ParsedClipboardEntry[] {
  if (!data) return [];
  const entries: ParsedClipboardEntry[] = [];
  let imageSeq = 0;

  if (data.files && data.files.length > 0) {
    for (let i = 0; i < data.files.length; i++) {
      const f = data.files[i];
      if (!f) continue;
      const isGenericImage = f.type.startsWith('image/') && (!f.name || f.name === 'image.png');
      if (isGenericImage) {
        imageSeq += 1;
        entries.push(createImageClipboardEntry(f, now, imageSeq));
      } else {
        entries.push({
          file: f,
          kind: inferItemKind(f.type, f.name),
        });
      }
    }
    return entries;
  }

  if (data.items && data.items.length > 0) {
    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i];
      if (!item || item.kind !== 'file') continue;
      const blob = item.getAsFile();
      if (!blob) continue;
      if (blob.type.startsWith('image/') && (!blob.name || blob.name === 'image.png')) {
        imageSeq += 1;
        entries.push(createImageClipboardEntry(blob, now, imageSeq));
      } else {
        entries.push({
          file: blob,
          kind: inferItemKind(blob.type, blob.name),
        });
      }
    }
    if (entries.length > 0) return entries;
  }

  const plainText = data.getData?.('text/plain') ?? '';
  if (plainText.length > 0) {
    entries.push(createTextClipboardEntry(plainText, nextNoteIndex));
  }
  return entries;
}

export type ReadClipboardResult =
  | { ok: true; entries: ParsedClipboardEntry[] }
  | { ok: false; reason: 'empty' | 'blocked' };

/**
 * Reads images or text via Async Clipboard API with fallback to `readText()`.
 * Returns `reason: 'blocked'` on mobile/insecure browsers so UI can open the
 * inline paste fallback box gracefully.
 */
export async function readSystemClipboard(
  nextNoteIndex: number = 1,
): Promise<ReadClipboardResult> {
  if (typeof navigator === 'undefined' || !navigator.clipboard) {
    return { ok: false, reason: 'blocked' };
  }

  if (typeof navigator.clipboard.read === 'function') {
    try {
      const items = await navigator.clipboard.read();
      const entries: ParsedClipboardEntry[] = [];
      let imageSeq = 0;
      let noteIdx = nextNoteIndex;
      for (const item of items) {
        const imageType = item.types.find((t) => t.startsWith('image/'));
        if (imageType) {
          const blob = await item.getType(imageType);
          imageSeq += 1;
          entries.push(createImageClipboardEntry(blob, new Date(), imageSeq));
          continue;
        }
        if (item.types.includes('text/plain')) {
          const blob = await item.getType('text/plain');
          const text = await blob.text();
          if (text.length > 0) {
            entries.push(createTextClipboardEntry(text, noteIdx));
            noteIdx += 1;
          }
        }
      }
      if (entries.length > 0) {
        return { ok: true, entries };
      }
      return { ok: false, reason: 'empty' };
    } catch {
      // Fall through to readText() when read() is unavailable or denied.
    }
  }

  if (typeof navigator.clipboard.readText === 'function') {
    try {
      const text = await navigator.clipboard.readText();
      if (text.length > 0) {
        return {
          ok: true,
          entries: [createTextClipboardEntry(text, nextNoteIndex)],
        };
      }
      return { ok: false, reason: 'empty' };
    } catch {
      return { ok: false, reason: 'blocked' };
    }
  }

  return { ok: false, reason: 'blocked' };
}

export async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to textarea selection fallback.
    }
  }

  if (typeof document === 'undefined') return false;
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-9999px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.focus();
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

async function convertBlobToPng(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((out) => {
      if (out) resolve(out);
      else reject(new Error('PNG conversion failed'));
    }, 'image/png');
  });
}

export function canCopyImageToClipboard(): boolean {
  return (
    typeof ClipboardItem !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.clipboard?.write === 'function'
  );
}

export async function copyImageBlob(blob: Blob): Promise<boolean> {
  if (!canCopyImageToClipboard()) return false;
  try {
    const pngBlob = await convertBlobToPng(blob);
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    return true;
  } catch {
    return false;
  }
}
