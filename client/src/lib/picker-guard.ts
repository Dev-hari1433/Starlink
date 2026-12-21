/**
 * Global single-invocation locks for OS file pickers, directory pickers,
 * `<input type="file">`, and download URL triggers so rapid double-clicks,
 * event bubbling, reconnects, or chunk retries can never spam repeated OS dialogs.
 */

let osPickerInFlight = false;
let fileInputInFlight = false;
let fileInputUnlockTimer: number | null = null;
const triggeredDownloadIds = new Set<string>();

const FILE_INPUT_SAFETY_UNLOCK_MS = 10_000;

export function isPickerInFlight(): boolean {
  return osPickerInFlight || fileInputInFlight;
}

export function tryAcquirePickerLock(): boolean {
  if (osPickerInFlight) return false;
  osPickerInFlight = true;
  return true;
}

export function releasePickerLock(): void {
  osPickerInFlight = false;
}

export function tryAcquireFileInputLock(): boolean {
  if (fileInputInFlight || osPickerInFlight) return false;
  fileInputInFlight = true;
  if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
    if (fileInputUnlockTimer !== null) {
      window.clearTimeout(fileInputUnlockTimer);
    }
    fileInputUnlockTimer = window.setTimeout(() => {
      fileInputUnlockTimer = null;
      fileInputInFlight = false;
    }, FILE_INPUT_SAFETY_UNLOCK_MS);
  }
  return true;
}

export function releaseFileInputLock(): void {
  fileInputInFlight = false;
  if (fileInputUnlockTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(fileInputUnlockTimer);
    fileInputUnlockTimer = null;
  }
}

export function markDownloadTriggered(id: string): boolean {
  if (triggeredDownloadIds.has(id)) return false;
  triggeredDownloadIds.add(id);
  return true;
}

export function hasTriggeredDownload(id: string): boolean {
  return triggeredDownloadIds.has(id);
}

export function clearTriggeredDownload(id: string): void {
  triggeredDownloadIds.delete(id);
}

export function resetPickerAndDownloadLocks(): void {
  osPickerInFlight = false;
  releaseFileInputLock();
  triggeredDownloadIds.clear();
}
