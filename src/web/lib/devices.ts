/**
 * Screen Wake Lock helper (NFR-PWA-02).
 */

export function isWakeLockSupported(): boolean {
  return typeof navigator !== 'undefined' && 'wakeLock' in navigator;
}

export class WakeLockController {
  private sentinel: WakeLockSentinel | null = null;
  private enabled = false;

  isEnabled(): boolean {
    return this.enabled;
  }

  async setEnabled(next: boolean): Promise<boolean> {
    this.enabled = next;
    if (!next) {
      await this.release();
      return false;
    }
    return this.acquire();
  }

  async acquire(): Promise<boolean> {
    if (!this.enabled || !isWakeLockSupported() || document.visibilityState !== 'visible') {
      return false;
    }
    try {
      this.sentinel = await navigator.wakeLock.request('screen');
      this.sentinel.addEventListener('release', () => {
        this.sentinel = null;
      });
      return true;
    } catch {
      this.sentinel = null;
      return false;
    }
  }

  async release(): Promise<void> {
    if (this.sentinel) {
      try {
        await this.sentinel.release();
      } catch {
        // ignore
      }
      this.sentinel = null;
    }
  }
}
