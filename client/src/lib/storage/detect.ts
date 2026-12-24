import type { StorageBackendKind } from '../../types/transfer.js';

export const SAFE_MEMORY_LIMIT_BYTES = 500 * 1024 * 1024;

const OUT_OF_SPACE = /no space|quota|disk is full|not enough (disk )?space/i;

export function describeSaveFailureForSender(message: string): string {
  return OUT_OF_SPACE.test(message)
    ? 'the receiving device ran out of space.'
    : 'the receiving device could not save the files.';
}

/** Turns a browser's storage error into something the person receiving can act on. */
export function describeSaveFailure(message: string): string {
  if (OUT_OF_SPACE.test(message)) {
    return 'This device ran out of space for the files. Free up some space, then ask the sender to send them again.';
  }
  return `The files could not be saved: ${message}`;
}

export function isBrowserSecureContext(): boolean {
  if (typeof window === 'undefined') return false;
  return window.isSecureContext === true;
}

export function hasFileSystemAccessApi(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext === true &&
    typeof (window as Window & { showSaveFilePicker?: unknown }).showSaveFilePicker === 'function'
  );
}

export function hasDirectoryPickerApi(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext === true &&
    typeof (window as Window & { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function'
  );
}

export function hasOpfsApi(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.storage?.getDirectory === 'function' &&
    (typeof window === 'undefined' || window.isSecureContext === true)
  );
}

export function hasServiceWorkerStreamApi(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext === true &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof MessageChannel !== 'undefined' &&
    typeof ReadableStream !== 'undefined'
  );
}

export function detectStorageBackend(): StorageBackendKind {
  if (hasFileSystemAccessApi()) return 'fsa';
  if (hasOpfsApi()) return 'opfs';
  if (hasServiceWorkerStreamApi()) return 'sw-stream';
  return 'memory';
}

export function buildStorageUnavailableMessage(options: {
  isSecureContext: boolean;
  host?: string;
  opfsReason?: string | null;
}): string {
  if (!options.isSecureContext) {
    const target = options.host ? `http://${options.host}` : 'plain HTTP';
    return `This page is open over insecure HTTP (${target}), which disables browser disk streaming. Open the https:// link (via npm run dev:https or your HTTPS domain) to receive files over 500 MB.`;
  }
  if (options.opfsReason && /SecurityError/i.test(options.opfsReason)) {
    return 'Private/Incognito browsing or strict site-storage settings blocked browser temp storage.';
  }
  return options.opfsReason || 'Browser disk streaming is unavailable in this window.';
}

export function storageBackendLabel(kind: StorageBackendKind): string {
  switch (kind) {
    case 'fsa':
      return 'File System Access (Direct Disk)';
    case 'opfs':
      return 'OPFS Disk Stream';
    case 'sw-stream':
      return 'Direct Stream to Downloads';
    case 'memory':
      return 'In-Memory Fallback';
  }
}
