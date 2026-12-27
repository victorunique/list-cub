import type { LoginThrottleStatus } from '../contracts/index.js';
import { deriveInternalSigningKey, hmacSha256Hex } from './crypto.js';
import type { AppContext } from './http.js';
import { getClientSourceKey } from './http.js';

const SOURCE_WINDOW_SECONDS = 24 * 60 * 60; // 24-hour rolling window per IP
const GLOBAL_WINDOW_SECONDS = 15 * 60; // 15-minute window across all IPs
const DEFAULT_MAX_ATTEMPTS = 5;
const GLOBAL_THRESHOLD = 15; // 15 failures across all IPs in 15 min -> 15 min global cooldown

// Escalating lockout durations after hitting maxAttempts (5th -> 15m, 6th -> 1h, 7th+ -> 24h)
const ESCALATING_LOCKOUTS_SECONDS = [15 * 60, 60 * 60, 24 * 60 * 60] as const;
const GLOBAL_LOCKOUT_SECONDS = 15 * 60;

export interface RateLimitCheck {
  allowed: boolean;
  retryAfter: number;
  remainingAttempts: number;
  maxAttempts: number;
  sourceBucket: string;
  globalBucket: string;
}

export interface RateLimitFailureResult {
  retryAfter: number;
  remainingAttempts: number;
  maxAttempts: number;
}

export function getMaxLoginAttempts(c: AppContext): number {
  const raw = c.env.MAX_LOGIN_ATTEMPTS ? Number(c.env.MAX_LOGIN_ATTEMPTS) : NaN;
  if (Number.isInteger(raw) && raw >= 1 && raw <= 20) {
    return raw;
  }
  return DEFAULT_MAX_ATTEMPTS;
}

async function computeBuckets(
  key: string,
  purpose: string,
  targetId: string,
  sourceIp: string,
): Promise<{ sourceBucket: string; globalBucket: string }> {
  const sourceHash = await hmacSha256Hex(key, `rl-src|${purpose}|${targetId}|${sourceIp}`);
  const globalHash = await hmacSha256Hex(key, `rl-glb|${purpose}|${targetId}`);
  return {
    sourceBucket: `s:${sourceHash.slice(0, 32)}`,
    globalBucket: `g:${globalHash.slice(0, 32)}`,
  };
}

/**
 * Check current rate-limit status for a source + global target without mutating D1.
 */
export async function checkRateLimit(
  c: AppContext,
  purpose: string,
  targetId: string,
): Promise<RateLimitCheck> {
  const now = c.get('now');
  const maxAttempts = getMaxLoginAttempts(c);
  const sourceIp = getClientSourceKey(c);
  const signingKey = await deriveInternalSigningKey(c.env.ACCESS_PASSCODE);
  const { sourceBucket, globalBucket } = await computeBuckets(
    signingKey,
    purpose,
    targetId,
    sourceIp,
  );

  const rows = await c.env.DB.prepare(
    'SELECT bucket, failures, window_start, blocked_until FROM attempts WHERE bucket IN (?1, ?2)',
  )
    .bind(sourceBucket, globalBucket)
    .all<{ bucket: string; failures: number; window_start: number; blocked_until: number }>();

  let maxRetryAfter = 0;
  let sourceFailures = 0;

  for (const row of rows.results) {
    if (row.blocked_until > now) {
      maxRetryAfter = Math.max(maxRetryAfter, row.blocked_until - now);
    }
    if (row.bucket === sourceBucket && now - row.window_start <= SOURCE_WINDOW_SECONDS) {
      sourceFailures = row.failures;
    }
  }

  const remainingAttempts =
    maxRetryAfter > 0 ? 0 : Math.max(0, maxAttempts - sourceFailures);

  return {
    allowed: maxRetryAfter === 0,
    retryAfter: maxRetryAfter,
    remainingAttempts,
    maxAttempts,
    sourceBucket,
    globalBucket,
  };
}

/**
 * Read-only throttle status helper for GET /api/v1/bootstrap.
 */
export async function getLoginThrottleStatus(c: AppContext): Promise<LoginThrottleStatus> {
  const check = await checkRateLimit(c, 'access-login', 'instance');
  return {
    maxAttempts: check.maxAttempts,
    remainingAttempts: check.remainingAttempts,
    retryAfter: check.retryAfter,
  };
}

/**
 * Atomically record a failed login attempt and apply escalating lockout:
 * - 5th failure: 15 minutes
 * - 6th failure (after cooldown): 1 hour
 * - 7th+ failure: 24 hours
 * - Global cross-IP >= 15 failures in 15 min: 15 minutes
 */
export async function recordRateLimitFailure(
  c: AppContext,
  check: RateLimitCheck,
): Promise<RateLimitFailureResult> {
  const now = c.get('now');

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO attempts (bucket, failures, window_start, blocked_until)
       VALUES (?1, 1, ?2, 0)
       ON CONFLICT(bucket) DO UPDATE SET
         failures = CASE WHEN ?2 - attempts.window_start > ?3 THEN 1 ELSE attempts.failures + 1 END,
         window_start = CASE WHEN ?2 - attempts.window_start > ?3 THEN ?2 ELSE attempts.window_start END`,
    ).bind(check.sourceBucket, now, SOURCE_WINDOW_SECONDS),
    c.env.DB.prepare(
      `INSERT INTO attempts (bucket, failures, window_start, blocked_until)
       VALUES (?1, 1, ?2, 0)
       ON CONFLICT(bucket) DO UPDATE SET
         failures = CASE WHEN ?2 - attempts.window_start > ?3 THEN 1 ELSE attempts.failures + 1 END,
         window_start = CASE WHEN ?2 - attempts.window_start > ?3 THEN ?2 ELSE attempts.window_start END`,
    ).bind(check.globalBucket, now, GLOBAL_WINDOW_SECONDS),
  ]);

  const rows = await c.env.DB.prepare(
    'SELECT bucket, failures FROM attempts WHERE bucket IN (?1, ?2)',
  )
    .bind(check.sourceBucket, check.globalBucket)
    .all<{ bucket: string; failures: number }>();

  let retryAfter = 0;
  let sourceFailures = 1;
  const updates: D1PreparedStatement[] = [];

  for (const row of rows.results) {
    if (row.bucket === check.sourceBucket) {
      sourceFailures = row.failures;
      if (row.failures >= check.maxAttempts) {
        const tier = Math.min(
          row.failures - check.maxAttempts,
          ESCALATING_LOCKOUTS_SECONDS.length - 1,
        );
        const wait = ESCALATING_LOCKOUTS_SECONDS[tier]!;
        retryAfter = Math.max(retryAfter, wait);
        updates.push(
          c.env.DB.prepare('UPDATE attempts SET blocked_until = ?2 WHERE bucket = ?1').bind(
            check.sourceBucket,
            now + wait,
          ),
        );
      }
    } else if (row.bucket === check.globalBucket && row.failures >= GLOBAL_THRESHOLD) {
      retryAfter = Math.max(retryAfter, GLOBAL_LOCKOUT_SECONDS);
      updates.push(
        c.env.DB.prepare('UPDATE attempts SET blocked_until = ?2 WHERE bucket = ?1').bind(
          check.globalBucket,
          now + GLOBAL_LOCKOUT_SECONDS,
        ),
      );
    }
  }

  if (updates.length > 0) {
    await c.env.DB.batch(updates);
  }

  const remainingAttempts =
    retryAfter > 0 ? 0 : Math.max(0, check.maxAttempts - sourceFailures);

  return {
    retryAfter,
    remainingAttempts,
    maxAttempts: check.maxAttempts,
  };
}

/**
 * Reset the per-source failure bucket upon successful authentication.
 */
export async function resetSourceRateLimit(c: AppContext, check: RateLimitCheck): Promise<void> {
  await c.env.DB.prepare('DELETE FROM attempts WHERE bucket = ?1').bind(check.sourceBucket).run();
}
