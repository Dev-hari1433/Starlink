export type FileCategory =
  | 'image'
  | 'video'
  | 'audio'
  | 'archive'
  | 'document'
  | 'code'
  | 'other';

interface WebkitEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: WebkitEntry[]) => void,
      error?: (err: unknown) => void,
    ) => void;
  };
}

function readAllEntries(reader: NonNullable<WebkitEntry['createReader']> extends () => infer R ? R : never): Promise<WebkitEntry[]> {
  return new Promise((resolve) => {
    const collected: WebkitEntry[] = [];
    const readBatch = () => {
      reader.readEntries(
        (entries) => {
          if (entries.length === 0) {
            resolve(collected);
            return;
          }
          collected.push(...entries);
          readBatch();
        },
        () => resolve(collected),
      );
    };
    readBatch();
  });
}

async function traverseEntry(entry: WebkitEntry): Promise<File[]> {
  if (entry.isFile && entry.file) {
    return new Promise<File[]>((resolve) => {
      entry.file!(
        (file) => resolve([file]),
        () => resolve([]),
      );
    });
  }
  if (entry.isDirectory && entry.createReader) {
    const entries = await readAllEntries(entry.createReader());
    const nested = await Promise.all(entries.map((child) => traverseEntry(child)));
    return nested.flat();
  }
  return [];
}

/**
 * Extracts both regular files and files nested inside dragged folders
 * when supported by the browser's DataTransferItem API.
 */
export async function extractDroppedFiles(dataTransfer: DataTransfer): Promise<File[]> {
  const items = Array.from(dataTransfer.items ?? []);
  const entries: WebkitEntry[] = [];
  for (const item of items) {
    const raw = (
      item as DataTransferItem & { webkitGetAsEntry?: () => unknown }
    ).webkitGetAsEntry?.();
    if (raw && typeof raw === 'object') {
      entries.push(raw as WebkitEntry);
    }
  }

  if (entries.length === 0) {
    return Array.from(dataTransfer.files ?? []);
  }

  const results = await Promise.all(entries.map((entry) => traverseEntry(entry)));
  const files = results.flat();
  return files.length > 0 ? files : Array.from(dataTransfer.files ?? []);
}

export function getFileCategory(name: string, mimeType = ''): FileCategory {
  const lower = name.toLowerCase();
  const mime = mimeType.toLowerCase();

  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg|heic|avif|bmp|ico)$/.test(lower)) {
    return 'image';
  }
  if (mime.startsWith('video/') || /\.(mp4|mov|mkv|webm|avi|m4v)$/.test(lower)) {
    return 'video';
  }
  if (mime.startsWith('audio/') || /\.(mp3|wav|flac|aac|ogg|m4a)$/.test(lower)) {
    return 'audio';
  }
  if (/\.(zip|tar|gz|tgz|rar|7z|bz2|xz)$/.test(lower)) {
    return 'archive';
  }
  if (
    mime.startsWith('text/plain') ||
    mime === 'application/pdf' ||
    /\.(pdf|docx?|xlsx?|pptx?|txt|md|csv|rtf|pages|numbers|key)$/.test(lower)
  ) {
    return 'document';
  }
  if (/\.(ts|tsx|js|jsx|json|html|css|py|go|rs|java|cpp|c|h|sh|yml|yaml|toml|sql)$/.test(lower)) {
    return 'code';
  }
  return 'other';
}
