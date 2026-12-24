/**
 * Dedicated `/fluxdrop-temp/` OPFS directory management, session-scoped temp
 * file tracking, and cross-tab-safe orphan cleanup (`BroadcastChannel` +
 * `navigator.locks`).
 *
 * Ensures interrupted, refreshed, or crashed tabs never leave multi-GB files
 * stranded inside browser storage.
 */

export const OPFS_TEMP_DIR = 'fluxdrop-temp';
export const OPFS_TEMP_PREFIX = 'fd-';
export const LEGACY_OPFS_TEMP_PREFIX = 'directdrop-tmp-';
export const OPFS_CHANNEL_NAME = 'fluxdrop-opfs-sessions';
const SESSION_LOCK_PREFIX = 'fluxdrop-session-';

export interface OpfsFileMetaLike {
  getFile?: () => Promise<{ size: number }>;
}

export interface OpfsDirLike {
  getDirectoryHandle?(name: string, options?: { create?: boolean }): Promise<OpfsDirLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileMetaLike & FileSystemFileHandle>;
  entries?(): AsyncIterableIterator<[string, FileSystemHandle]>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
}

export interface SweepResult {
  removedCount: number;
  freedBytes: number;
}

const SESSION_TEMP_PATTERN = /^fd-([a-z0-9]+)-(\d+)-([a-z0-9]+)\.bin$/i;

export function buildSessionTempName(
  sessionId: string,
  fileIndex: number,
  suffix: string,
): string {
  const safeSession = sessionId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 24) || 's0';
  const safeSuffix = suffix.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16) || '000000';
  return `${OPFS_TEMP_PREFIX}${safeSession}-${Math.max(0, Math.floor(fileIndex))}-${safeSuffix}.bin`;
}

export function extractSessionIdFromTempName(tempName: string): string | null {
  const match = SESSION_TEMP_PATTERN.exec(tempName);
  return match ? match[1]!.toLowerCase() : null;
}

export interface OpfsDirResult {
  dir: OpfsDirLike | null;
  reason: string | null;
}

function formatOpfsError(err: unknown): string {
  if (err && typeof err === 'object') {
    const name = 'name' in err && typeof err.name === 'string' ? err.name : '';
    const message = 'message' in err && typeof err.message === 'string' ? err.message : '';
    if (name && message) return `${name}: ${message}`;
    if (message) return message;
    if (name) return name;
  }
  return String(err || 'Unknown OPFS error');
}

export async function getFluxDropTempDirWithReason(
  rootOverride?: OpfsDirLike | null,
  create = true,
): Promise<OpfsDirResult> {
  let root: OpfsDirLike | null = rootOverride ?? null;
  if (!root) {
    if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') {
      return {
        dir: null,
        reason: 'OPFS unavailable (requires HTTPS or localhost).',
      };
    }
    try {
      root = (await navigator.storage.getDirectory()) as OpfsDirLike;
    } catch (err) {
      return {
        dir: null,
        reason: `OPFS access failed (${formatOpfsError(err)}).`,
      };
    }
  }
  if (!root || typeof root.getDirectoryHandle !== 'function') {
    return { dir: root, reason: null };
  }
  try {
    const dir = await root.getDirectoryHandle(OPFS_TEMP_DIR, { create });
    return { dir, reason: null };
  } catch (err) {
    return {
      dir: null,
      reason: `Unable to open /${OPFS_TEMP_DIR}/ (${formatOpfsError(err)}).`,
    };
  }
}

export async function getFluxDropTempDir(
  rootOverride?: OpfsDirLike | null,
  create = true,
): Promise<OpfsDirLike | null> {
  const { dir } = await getFluxDropTempDirWithReason(rootOverride, create);
  return dir;
}

/**
 * Deletes every orphaned file inside `/fluxdrop-temp/` (and legacy root
 * `directdrop-tmp-*` files) whose session ID is NOT in `activeSessionIds`.
 */
export async function sweepOrphanedOpfsTempFiles(options: {
  root?: OpfsDirLike | null;
  activeSessionIds?: Set<string>;
} = {}): Promise<SweepResult> {
  const active = new Set<string>();
  if (options.activeSessionIds) {
    for (const id of options.activeSessionIds) {
      active.add(id.toLowerCase());
    }
  }

  let removedCount = 0;
  let freedBytes = 0;

  const root =
    options.root ??
    (typeof navigator?.storage?.getDirectory === 'function'
      ? ((await navigator.storage.getDirectory().catch(() => null)) as OpfsDirLike | null)
      : null);
  if (!root) {
    return { removedCount, freedBytes };
  }

  const sweepDir = async (dir: OpfsDirLike, isDedicatedDir: boolean): Promise<void> => {
    if (typeof dir.entries !== 'function') return;
    const namesToCheck: string[] = [];
    try {
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind !== 'file') continue;
        if (isDedicatedDir) {
          namesToCheck.push(name);
        } else if (
          name.startsWith(LEGACY_OPFS_TEMP_PREFIX) ||
          name.startsWith(OPFS_TEMP_PREFIX)
        ) {
          namesToCheck.push(name);
        }
      }
    } catch {
      return;
    }

    for (const name of namesToCheck) {
      const ownerSession = extractSessionIdFromTempName(name);
      if (ownerSession && active.has(ownerSession)) {
        continue;
      }
      try {
        if (typeof dir.getFileHandle === 'function') {
          const fh = await dir.getFileHandle(name).catch(() => null);
          if (fh && typeof fh.getFile === 'function') {
            const f = await fh.getFile().catch(() => null);
            if (f && typeof f.size === 'number') freedBytes += f.size;
          }
        }
        await dir.removeEntry(name);
        removedCount += 1;
      } catch {
        // Ignore locked or already-removed entries.
      }
    }
  };

  const tempDir = await getFluxDropTempDir(root, false);
  if (tempDir && tempDir !== root) {
    await sweepDir(tempDir, true);
  }
  await sweepDir(root, false);

  return { removedCount, freedBytes };
}

/**
 * Deletes every temporary OPFS file belonging to a specific session ID.
 */
export async function deleteOpfsSessionFiles(
  sessionId: string,
  rootOverride?: OpfsDirLike | null,
  keep?: ReadonlySet<string>,
): Promise<SweepResult> {
  const target = sessionId.toLowerCase();
  let removedCount = 0;
  let freedBytes = 0;
  const tempDir = await getFluxDropTempDir(rootOverride, false);
  if (!tempDir || typeof tempDir.entries !== 'function') {
    return { removedCount, freedBytes };
  }

  const names: string[] = [];
  try {
    for await (const [name, handle] of tempDir.entries()) {
      if (handle.kind !== 'file') continue;
      if (keep?.has(name)) continue;
      if (extractSessionIdFromTempName(name) === target) {
        names.push(name);
      }
    }
  } catch {
    return { removedCount, freedBytes };
  }

  for (const name of names) {
    try {
      const fh = await tempDir.getFileHandle(name).catch(() => null);
      if (fh && typeof fh.getFile === 'function') {
        const f = await fh.getFile().catch(() => null);
        if (f && typeof f.size === 'number') freedBytes += f.size;
      }
      await tempDir.removeEntry(name);
      removedCount += 1;
    } catch {
      // Ignore locked or already-removed entries.
    }
  }
  return { removedCount, freedBytes };
}

/**
 * Deletes a single OPFS temp entry inside `/fluxdrop-temp/` (or legacy root).
 */
export async function deleteOpfsTempEntryByName(
  tempName: string,
  rootOverride?: OpfsDirLike | null,
): Promise<boolean> {
  if (
    !tempName ||
    tempName.includes('/') ||
    tempName.includes('\\') ||
    (!tempName.startsWith(OPFS_TEMP_PREFIX) && !tempName.startsWith(LEGACY_OPFS_TEMP_PREFIX))
  ) {
    return false;
  }

  const root =
    rootOverride ??
    (typeof navigator?.storage?.getDirectory === 'function'
      ? ((await navigator.storage.getDirectory().catch(() => null)) as OpfsDirLike | null)
      : null);
  if (!root) return false;

  const tempDir = await getFluxDropTempDir(root, false);
  if (tempDir && tempDir !== root) {
    try {
      await tempDir.removeEntry(tempName);
      return true;
    } catch {
      // Try legacy root fallback below.
    }
  }

  try {
    await root.removeEntry(tempName);
    return true;
  } catch {
    return false;
  }
}

/**
 * Coordinates active OPFS session IDs across browser tabs via `navigator.locks`
 * and `BroadcastChannel`, then sweeps any orphaned temp files on app startup.
 */
export function registerOpfsSessionAndSweep(sessionId: string): {
  release: () => void;
  sweepPromise: Promise<SweepResult>;
} {
  const safeId = sessionId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 24) || 's0';
  const activeIds = new Set<string>([safeId]);
  let releaseLock: (() => void) | null = null;
  let channel: BroadcastChannel | null = null;

  // Hold a Web Lock for the lifetime of this tab so other tabs can inspect live sessions accurately.
  if (typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function') {
    void navigator.locks
      .request(`${SESSION_LOCK_PREFIX}${safeId}`, { mode: 'exclusive' }, () => {
        return new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
      })
      .catch(() => {});
  }

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(OPFS_CHANNEL_NAME);
      channel.onmessage = (event) => {
        const msg = event.data as { type?: string; sessionId?: string } | null;
        if (!msg || typeof msg.sessionId !== 'string') return;
        if (msg.type === 'ping') {
          channel?.postMessage({ type: 'alive', sessionId: safeId });
        } else if (msg.type === 'alive') {
          activeIds.add(msg.sessionId.toLowerCase());
        }
      };
      channel.postMessage({ type: 'ping', sessionId: safeId });
    } catch {
      channel = null;
    }
  }

  const sweepPromise = (async () => {
    // Query live Web Locks across tabs if available.
    if (typeof navigator !== 'undefined' && typeof navigator.locks?.query === 'function') {
      try {
        const snap = await navigator.locks.query();
        for (const held of snap.held ?? []) {
          if (held.name?.startsWith(SESSION_LOCK_PREFIX)) {
            activeIds.add(held.name.slice(SESSION_LOCK_PREFIX.length).toLowerCase());
          }
        }
      } catch {
        // Proceed with BroadcastChannel set.
      }
    }
    return sweepOrphanedOpfsTempFiles({ activeSessionIds: activeIds });
  })();

  const release = () => {
    if (releaseLock) {
      releaseLock();
      releaseLock = null;
    }
    if (channel) {
      channel.close();
      channel = null;
    }
  };

  return { release, sweepPromise };
}
