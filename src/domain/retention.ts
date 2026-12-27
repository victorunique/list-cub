/**
 * List retention & expiration rules (FR-RET-01, TDD §3.2).
 * All timestamps are UTC epoch seconds.
 */

export const SECONDS_PER_DAY = 86_400;
export const DEFAULT_RETENTION_DAYS = 14;
export const PRESET_RETENTION_DAYS = [1, 3, 7, 14, 30, 90] as const;
export const MAX_RETENTION_DAYS = 3650; // 10 years upper bound for custom integer days

export function validateRetentionDays(days: number | null): boolean {
  if (days === null) {
    return true; // Never expire
  }
  return Number.isInteger(days) && days >= 1 && days <= MAX_RETENTION_DAYS;
}

/**
 * Compute UTC expiry timestamp in seconds from `modifiedAt` and `retentionDays`.
 * Returns null when `retentionDays` is null (Never).
 */
export function computeExpiresAt(modifiedAtSec: number, retentionDays: number | null): number | null {
  if (retentionDays === null) {
    return null;
  }
  return modifiedAtSec + retentionDays * SECONDS_PER_DAY;
}

/**
 * Check if a list is expired at `nowSec`.
 * A list expires at the exact `expiresAt` second (`expiresAt <= nowSec`).
 */
export function isExpired(expiresAtSec: number | null, nowSec: number): boolean {
  if (expiresAtSec === null) {
    return false;
  }
  return expiresAtSec <= nowSec;
}
