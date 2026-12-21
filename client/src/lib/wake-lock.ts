interface WakeLockSentinelLike {
  released: boolean;
  release(): Promise<void>;
  addEventListener?(type: 'release', listener: () => void): void;
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request(type: 'screen'): Promise<WakeLockSentinelLike>;
  };
}

/**
 * Keeps mobile screens awake while pairing or transferring files.
 * Gracefully degrades to a no-op when Screen Wake Lock API is unsupported
 * or rejected (e.g., low-power mode or non-HTTPS test environments).
 */
export class ScreenWakeLockController {
  private sentinel: WakeLockSentinelLike | null = null;
  private wanted = false;
  private acquiring = false;
  private visibilityBound = false;

  private readonly onVisibilityChange = () => {
    if (
      this.wanted &&
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible' &&
      (!this.sentinel || this.sentinel.released)
    ) {
      void this.acquire();
    }
  };

  setActive(active: boolean): void {
    this.wanted = active;
    if (active) {
      this.bindVisibility();
      void this.acquire();
    } else {
      this.unbindVisibility();
      void this.release();
    }
  }

  private bindVisibility(): void {
    if (this.visibilityBound || typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    this.visibilityBound = true;
  }

  private unbindVisibility(): void {
    if (!this.visibilityBound || typeof document === 'undefined') return;
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.visibilityBound = false;
  }

  private async acquire(): Promise<void> {
    if (!this.wanted || this.acquiring || (this.sentinel && !this.sentinel.released)) return;
    const nav = (typeof navigator !== 'undefined' ? navigator : undefined) as
      | NavigatorWithWakeLock
      | undefined;
    if (!nav?.wakeLock || typeof nav.wakeLock.request !== 'function') return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;

    this.acquiring = true;
    try {
      const sentinel = await nav.wakeLock.request('screen');
      if (!this.wanted) {
        await sentinel.release().catch(() => {});
        return;
      }
      this.sentinel = sentinel;
      sentinel.addEventListener?.('release', () => {
        if (this.sentinel === sentinel) {
          this.sentinel = null;
        }
      });
    } catch {
      // Ignore permission/battery-saver rejections silently.
    } finally {
      this.acquiring = false;
    }
  }

  private async release(): Promise<void> {
    const current = this.sentinel;
    this.sentinel = null;
    if (!current || current.released) return;
    try {
      await current.release();
    } catch {
      // Ignore already-released sentinels.
    }
  }
}
