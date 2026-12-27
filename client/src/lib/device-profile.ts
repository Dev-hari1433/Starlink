/**
 * Adaptive device memory profile, mobile file-picker reload guard, and
 * receiver storage quota estimator.
 *
 * Keeps desktop transfers at maximum throughput while capping mobile browser
 * tab allocations well under ~40 MB so multi-GB videos stream without OOM
 * reloads on Android Chrome and iOS Safari.
 */

export const PICKER_OPEN_TS_KEY = 'fluxdrop_picker_open_ts';
export const PICKER_RELOAD_WINDOW_MS = 2 * 60 * 1000;
export const LEGACY_CHUNK_PREF_KEYS = [
  'fluxdrop-chunk-pref',
  'fluxdrop-chunk-size',
  'directdrop-chunk-size',
] as const;

const FIREFOX_UA_PATTERN = /Firefox\/\d+/i;

export function isFirefoxBrowser(userAgent?: string): boolean {
  const ua = userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  return FIREFOX_UA_PATTERN.test(ua);
}

/**
 * Resets any stale persisted 256 KB WebRTC chunk size preference back to `'auto'`
 * (starting at 64 KB) so users never remain stuck on congestion-prone 256 KB frames.
 */
export function migrateStaleChunkSizePreference(
  storage?: PickerStorageLike | null,
): boolean {
  let target = storage;
  if (target === undefined) {
    try {
      target =
        typeof window !== 'undefined' && window.localStorage
          ? window.localStorage
          : null;
    } catch {
      target = null;
    }
  }
  if (!target) return false;
  let migrated = false;
  for (const key of LEGACY_CHUNK_PREF_KEYS) {
    try {
      const value = target.getItem(key);
      if (value && (value.trim() === '262144' || value.trim() === '131072')) {
        target.setItem(key, 'auto');
        migrated = true;
      }
    } catch {
      // Ignore storage privacy errors.
    }
  }
  return migrated;
}

export const DESKTOP_DEVICE_PROFILE: DeviceProfile = Object.freeze({
  kind: 'desktop',
  isMobile: false,
  readSlabBytes: 4 * 1024 * 1024,
  prefetchWindowBytes: 24 * 1024 * 1024,
  maxBatchBytes: 2 * 1024 * 1024,
  // Per pipe lane. Six lanes hold 12 MB: enough for 1 Gbps at 90 ms, yet Pause bites quickly.
  highWaterBytes: 2 * 1024 * 1024,
  lowWaterBytes: 1 * 1024 * 1024,
  defaultLanes: 6,
  autoMaxLanes: 6,
  maxLanes: 8,
  ramPoolBudgetBytes: 256 * 1024 * 1024,
  smallFileRamLimitBytes: 8 * 1024 * 1024,
  writeBufferBytes: 4 * 1024 * 1024,
  earlyArrivalMaxBytes: 128 * 1024 * 1024,
  opfsPeriodicFlushBytes: 16 * 1024 * 1024,
  maxInFlightEncryptsPerLane: 16,
  maxActiveMerkleBlocks: 4,
  lanSlabBytes: 512 * 1024,
});

export const MOBILE_DEVICE_PROFILE: DeviceProfile = Object.freeze({
  kind: 'mobile',
  isMobile: true,
  readSlabBytes: 1 * 1024 * 1024,
  prefetchWindowBytes: 6 * 1024 * 1024,
  maxBatchBytes: 1 * 1024 * 1024,
  highWaterBytes: 2 * 1024 * 1024,
  lowWaterBytes: 512 * 1024,
  defaultLanes: 4,
  autoMaxLanes: 4,
  maxLanes: 8,
  ramPoolBudgetBytes: 32 * 1024 * 1024,
  smallFileRamLimitBytes: 4 * 1024 * 1024,
  writeBufferBytes: 1 * 1024 * 1024,
  earlyArrivalMaxBytes: 48 * 1024 * 1024,
  opfsPeriodicFlushBytes: 16 * 1024 * 1024,
  maxInFlightEncryptsPerLane: 6,
  maxActiveMerkleBlocks: 2,
  lanSlabBytes: 512 * 1024,
});

export const CLOUD_PIPE_DEFAULT_LANES = 6;
export const CLOUD_PIPE_SLAB_BYTES = 512 * 1024;
export const CLOUD_PIPE_HIGH_WATER_BYTES = 2 * 1024 * 1024;
export const CLOUD_PIPE_LOW_WATER_BYTES = 1 * 1024 * 1024;

export const DESKTOP_WAN_DEVICE_PROFILE: DeviceProfile = Object.freeze({
  ...DESKTOP_DEVICE_PROFILE,
  readSlabBytes: 4 * 1024 * 1024,
  prefetchWindowBytes: 24 * 1024 * 1024,
  maxBatchBytes: 4 * 1024 * 1024,
  // Shown before a transfer. lane-scaling.ts picks the real number from the link.
  defaultLanes: 4,
  autoMaxLanes: 16,
  maxLanes: 16,
  writeBufferBytes: 4 * 1024 * 1024,
  earlyArrivalMaxBytes: 128 * 1024 * 1024,
  maxInFlightEncryptsPerLane: 16,
  maxActiveMerkleBlocks: 8,
});

export const MOBILE_WAN_DEVICE_PROFILE: DeviceProfile = Object.freeze({
  ...MOBILE_DEVICE_PROFILE,
  readSlabBytes: 1 * 1024 * 1024,
  prefetchWindowBytes: 12 * 1024 * 1024,
  maxBatchBytes: 2 * 1024 * 1024,
  defaultLanes: 4,
  autoMaxLanes: 8,
  maxLanes: 16,
  writeBufferBytes: 2 * 1024 * 1024,
  earlyArrivalMaxBytes: 48 * 1024 * 1024,
  maxInFlightEncryptsPerLane: 8,
  maxActiveMerkleBlocks: 4,
});

export interface DeviceProfile {
  readonly kind: 'desktop' | 'mobile';
  readonly isMobile: boolean;
  readonly readSlabBytes: number;
  readonly prefetchWindowBytes: number;
  readonly maxBatchBytes: number;
  readonly highWaterBytes: number;
  readonly lowWaterBytes: number;
  readonly defaultLanes: number;
  readonly autoMaxLanes: number;
  readonly maxLanes: number;
  readonly ramPoolBudgetBytes: number;
  readonly smallFileRamLimitBytes: number;
  readonly writeBufferBytes: number;
  readonly earlyArrivalMaxBytes: number;
  readonly opfsPeriodicFlushBytes: number;
  readonly maxInFlightEncryptsPerLane: number;
  readonly maxActiveMerkleBlocks: number;
  readonly lanSlabBytes: number;
}

export interface DeviceEnvironmentHint {
  userAgent?: string;
  userAgentDataMobile?: boolean;
  deviceMemory?: number;
  coarsePointer?: boolean;
  maxTouchPoints?: number;
}

export interface PickerStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface StorageQuotaCheck {
  supported: boolean;
  sufficient: boolean;
  availableBytes: number | null;
  quotaBytes: number | null;
  usageBytes: number | null;
  warning: string | null;
}

const MOBILE_UA_PATTERN = /Android|iPhone|iPad|iPod|Mobile|Windows Phone|BlackBerry|IEMobile|Opera Mini/i;

function readRuntimeEnvironment(): DeviceEnvironmentHint {
  if (typeof navigator === 'undefined') {
    return {};
  }
  const nav = navigator as Navigator & {
    userAgentData?: { mobile?: boolean };
    deviceMemory?: number;
  };
  let coarsePointer = false;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      coarsePointer = window.matchMedia('(pointer: coarse)').matches;
    } catch {
      coarsePointer = false;
    }
  }
  return {
    userAgent: nav.userAgent ?? '',
    userAgentDataMobile: nav.userAgentData?.mobile,
    deviceMemory: typeof nav.deviceMemory === 'number' ? nav.deviceMemory : undefined,
    coarsePointer,
    maxTouchPoints: typeof nav.maxTouchPoints === 'number' ? nav.maxTouchPoints : 0,
  };
}

/**
 * Detects mobile or low-RAM browsers (<= 4 GB reported deviceMemory,
 * userAgentData.mobile, mobile UA, or coarse touch pointer).
 */
export function detectIsMobileDevice(env: DeviceEnvironmentHint = readRuntimeEnvironment()): boolean {
  if (env.userAgentDataMobile === true) return true;
  if (typeof env.deviceMemory === 'number' && Number.isFinite(env.deviceMemory) && env.deviceMemory <= 4) {
    return true;
  }
  if (env.userAgent && MOBILE_UA_PATTERN.test(env.userAgent)) return true;
  if (env.coarsePointer && (env.maxTouchPoints ?? 0) > 0) return true;
  return false;
}

export function getDeviceProfile(env?: DeviceEnvironmentHint): DeviceProfile {
  return detectIsMobileDevice(env) ? MOBILE_DEVICE_PROFILE : DESKTOP_DEVICE_PROFILE;
}

/**
 * Returns an uncapped high-BDP profile specifically for Anywhere (`mode === 'wan'`)
 * cross-network transfers while preserving base desktop/mobile LAN profiles.
 */
export function getEffectiveTransferProfile(
  mode: 'lan' | 'wan',
  baseProfile: DeviceProfile = getDeviceProfile(),
): DeviceProfile {
  if (mode !== 'wan') return baseProfile;
  return baseProfile.isMobile ? MOBILE_WAN_DEVICE_PROFILE : DESKTOP_WAN_DEVICE_PROFILE;
}

function getDefaultSessionStorage(): PickerStorageLike | null {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return null;
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function markPickerOpened(
  storage: PickerStorageLike | null = getDefaultSessionStorage(),
  nowMs: number = Date.now(),
): void {
  if (!storage) return;
  try {
    storage.setItem(PICKER_OPEN_TS_KEY, String(Math.floor(nowMs)));
  } catch {
    // Ignore storage quota/privacy failures.
  }
}

export function clearPickerOpened(
  storage: PickerStorageLike | null = getDefaultSessionStorage(),
): void {
  if (!storage) return;
  try {
    storage.removeItem(PICKER_OPEN_TS_KEY);
  } catch {
    // Ignore storage failures.
  }
}

/**
 * Returns true if the page booted within 2 minutes of opening the native file
 * picker (indicating the OS evicted/reloaded the tab during file selection).
 */
export function didReloadDuringPicker(
  storage: PickerStorageLike | null = getDefaultSessionStorage(),
  nowMs: number = Date.now(),
): boolean {
  if (!storage) return false;
  try {
    const raw = storage.getItem(PICKER_OPEN_TS_KEY);
    if (!raw) return false;
    const openedAt = Number(raw);
    if (!Number.isFinite(openedAt) || openedAt <= 0) return false;
    const ageMs = nowMs - openedAt;
    return ageMs >= 0 && ageMs <= PICKER_RELOAD_WINDOW_MS;
  } catch {
    return false;
  }
}

function formatRoughSize(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(gb >= 10 ? 0 : 1)} GB`;
  const mb = Math.max(1, Math.round(bytes / (1024 * 1024)));
  return `${mb} MB`;
}

/**
 * Checks available browser storage via `navigator.storage.estimate()` before
 * accepting a large incoming batch. Returns a clear warning when available
 * quota is smaller than the incoming batch size.
 */
export async function estimateStorageQuota(
  requiredBytes: number,
  storageManager?: { estimate?: () => Promise<{ quota?: number; usage?: number }> },
): Promise<StorageQuotaCheck> {
  const manager =
    storageManager ??
    (typeof navigator !== 'undefined' ? navigator.storage : undefined);

  if (!manager || typeof manager.estimate !== 'function') {
    return {
      supported: false,
      sufficient: true,
      availableBytes: null,
      quotaBytes: null,
      usageBytes: null,
      warning: null,
    };
  }

  try {
    const estimate = await manager.estimate();
    const quotaBytes =
      typeof estimate.quota === 'number' && Number.isFinite(estimate.quota)
        ? estimate.quota
        : null;
    const usageBytes =
      typeof estimate.usage === 'number' && Number.isFinite(estimate.usage)
        ? estimate.usage
        : 0;
    if (quotaBytes === null) {
      return {
        supported: false,
        sufficient: true,
        availableBytes: null,
        quotaBytes: null,
        usageBytes,
        warning: null,
      };
    }

    const availableBytes = Math.max(0, quotaBytes - usageBytes);
    const sufficient = requiredBytes <= availableBytes;
    const warning = sufficient
      ? null
      : `Not enough free browser storage on this device for a ${formatRoughSize(requiredBytes)} file (${formatRoughSize(availableBytes)} available). Free up space or save directly to a folder on desktop.`;

    return {
      supported: true,
      sufficient,
      availableBytes,
      quotaBytes,
      usageBytes,
      warning,
    };
  } catch {
    return {
      supported: false,
      sufficient: true,
      availableBytes: null,
      quotaBytes: null,
      usageBytes: null,
      warning: null,
    };
  }
}

/**
 * Whether browser storage really takes a file this large. Private windows keep it in memory and
 * refuse large files, yet report the same free space as a normal window.
 */
export async function canReserveBrowserStorage(bytes: number): Promise<boolean> {
  try {
    const dir = await navigator.storage.getDirectory();
    const name = `space-probe-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const handle = await dir.getFileHandle(name, { create: true });
    try {
      if (typeof handle.createWritable !== 'function') return true;
      const writable = await handle.createWritable();
      try {
        await writable.truncate(Math.ceil(bytes));
        return true;
      } finally {
        await writable.abort().catch(() => {});
      }
    } finally {
      await dir.removeEntry(name).catch(() => {});
    }
  } catch (err) {
    return (err as { name?: string } | null)?.name !== 'QuotaExceededError';
  }
}
