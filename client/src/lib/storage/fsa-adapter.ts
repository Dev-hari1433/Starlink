import type { FileManifestItem } from '../../types/protocol.js';
import { releasePickerLock, tryAcquirePickerLock } from '../picker-guard.js';
import { sanitizeFilename } from '../transfer-protocol.js';

interface FileSystemPickerWindow extends Window {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    excludeAcceptAllOption?: boolean;
  }) => Promise<FileSystemFileHandle>;
  showDirectoryPicker?: (options?: {
    mode?: 'read' | 'readwrite';
  }) => Promise<FileSystemDirectoryHandle>;
}

function isLikelyMobileDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent ?? '';
  return /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
}

function makeUniqueFilename(name: string, used: Set<string>): string {
  const clean = sanitizeFilename(name);
  if (!used.has(clean.toLowerCase())) {
    used.add(clean.toLowerCase());
    return clean;
  }
  const dot = clean.lastIndexOf('.');
  const stem = dot > 0 ? clean.slice(0, dot) : clean;
  const ext = dot > 0 ? clean.slice(dot) : '';
  let counter = 1;
  while (counter < 10_000) {
    const candidate = `${stem} (${counter})${ext}`;
    if (!used.has(candidate.toLowerCase())) {
      used.add(candidate.toLowerCase());
      return candidate;
    }
    counter += 1;
  }
  return `${stem}-${Date.now()}${ext}`;
}

/**
 * Obtains ALL disk file handles UP FRONT inside the single user-gesture click
 * on "Accept & Save". Never invokes showSaveFilePicker() per file mid-batch.
 *
 * - Mobile (Android/iOS): always returns `unavailable` so every file streams
 *   smoothly into OPFS / blob storage without browser popup throttling.
 * - Desktop Chromium multi-file: obtains one `showDirectoryPicker()` handle once.
 * - Desktop Chromium single-file: obtains one `showSaveFilePicker()` handle once.
 */
export async function pickFsaHandlesForOffer(
  files: FileManifestItem[],
): Promise<
  | { status: 'picked'; handles: FileSystemFileHandle[] }
  | { status: 'cancelled' }
  | { status: 'unavailable' }
> {
  if (isLikelyMobileDevice()) {
    return { status: 'unavailable' };
  }

  const win = window as FileSystemPickerWindow;
  if (files.length === 1 && typeof win.showSaveFilePicker === 'function') {
    if (!tryAcquirePickerLock()) {
      return { status: 'cancelled' };
    }
    try {
      const handle = await win.showSaveFilePicker({ suggestedName: files[0].name });
      return { status: 'picked', handles: [handle] };
    } catch (err) {
      if ((err as DOMException)?.name === 'AbortError') {
        return { status: 'cancelled' };
      }
      return { status: 'unavailable' };
    } finally {
      releasePickerLock();
    }
  }

  if (files.length > 1 && typeof win.showDirectoryPicker === 'function') {
    if (!tryAcquirePickerLock()) {
      return { status: 'cancelled' };
    }
    try {
      const dir = await win.showDirectoryPicker({ mode: 'readwrite' });
      const used = new Set<string>();
      const handles: FileSystemFileHandle[] = [];
      for (const file of files) {
        const uniqueName = makeUniqueFilename(file.name, used);
        handles.push(await dir.getFileHandle(uniqueName, { create: true }));
      }
      return { status: 'picked', handles };
    } catch (err) {
      if ((err as DOMException)?.name === 'AbortError') {
        return { status: 'cancelled' };
      }
      return { status: 'unavailable' };
    } finally {
      releasePickerLock();
    }
  }

  return { status: 'unavailable' };
}
