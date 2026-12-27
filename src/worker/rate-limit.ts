import { deriveInternalSigningKey, hmacSha256Hex } from './crypto.js';
import type { AppContext } from './http.js';
import { getClientSourceKey } from './http.js';

const WINDOW_SECONDS = 10 * 60; // 10 minutes
const SOURCE_THRESHOLD = 5; // 5 consecutive failures per source+target
const GLOBAL_THRESHOLD = 20; // 20 total failures per target across sources
const BASE_BACKOFF_SECONDS = 30;
const MAX_BACKOFF_SECONDS = 15 * 60; // 15 minutes

export interface RateLimitCheck {
  allowed: boolean;
  retryAfter: number;
  sourceBucket: string;
  globalBucket: string;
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
 * Check if either the per-source or cross-source target bucket is currently blocked.
 */
export async function checkRateLimit(
  c: AppContext,
  purpose: string,
  targetId: string,
): Promise<RateLimitCheck> {
  const now = c.get('now');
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
  for (const row of rows.results) {
    if (row.blocked_until > now) {
      maxRetryAfter = Math.max(maxRetryAfter, row.blocked_until - now);
    }
  }

  return {
    allowed: maxRetryAfter === 0,
    retryAfter: maxRetryAfter,
    sourceBucket,
    globalBucket,
  };
}

/**
 * Atomically record a failed authentication attempt and compute exponential backoff.
 */
export async function recordRateLimitFailure(
  c: AppContext,
  check: RateLimitCheck,
): Promise<number> {
  const now = c.get('now');

  // Atomically upsert both buckets
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO attempts (bucket, failures, window_start, blocked_until)
       VALUES (?1, 1, ?2, 0)
       ON CONFLICT(bucket) DO UPDATE SET
         failures = CASE WHEN ?2 - attempts.window_start > ?3 THEN 1 ELSE attempts.failures + 1 END,
         window_start = CASE WHEN ?2 - attempts.window_start > ?3 THEN ?2 ELSE attempts.window_start END`,
    ).bind(check.sourceBucket, now, WINDOW_SECONDS),
    c.env.DB.prepare(
      `INSERT INTO attempts (bucket, failures, window_start, blocked_until)
       VALUES (?1, 1, ?2, 0)
       ON CONFLICT(bucket) DO UPDATE SET
         failures = CASE WHEN ?2 - attempts.window_start > ?3 THEN 1 ELSE attempts.failures + 1 END,
         window_start = CASE WHEN ?2 - attempts.window_start > ?3 THEN ?2 ELSE attempts.window_start END`,
    ).bind(check.globalBucket, now, WINDOW_SECONDS),
  ]);

  const rows = await c.env.DB.prepare(
    'SELECT bucket, failures FROM attempts WHERE bucket IN (?1, ?2)',
  )
    .bind(check.sourceBucket, check.globalBucket)
    .all<{ bucket: string; failures: number }>();

  let retryAfter = 0;
  const updates: D1PreparedStatement[] = [];

  for (const row of rows.results) {
    if (row.bucket === check.sourceBucket && row.failures >= SOURCE_THRESHOLD) {
      const exp = Math.min(row.failures - SOURCE_THRESHOLD, 6);
      const wait = Math.min(BASE_BACKOFF_SECONDS * 2 ** exp, MAX_BACKOFF_SECONDS);
      retryAfter = Math.max(retryAfter, wait);
      updates.push(
        c.env.DB.prepare('UPDATE attempts SET blocked_until = ?2 WHERE bucket = ?1').bind(
          check.sourceBucket,
          now + wait,
        ),
      );
    } else if (row.bucket === check.globalBucket && row.failures >= GLOBAL_THRESHOLD) {
      const wait = MAX_BACKOFF_SECONDS;
      retryAfter = Math.max(retryAfter, wait);
      updates.push(
        c.env.DB.prepare('UPDATE attempts SET blocked_until = ?2 WHERE bucket = ?1').bind(
          check.globalBucket,
          now + wait,
        ),
      );
    }
  }

  if (updates.length > 0) {
    await c.env.DB.batch(updates);
  }

  return retryAfter;
}

/**
 * Reset the per-source failure bucket upon successful authentication.
 */
export async function resetSourceRateLimit(c: AppContext, check: RateLimitCheck): Promise<void> {
  await c.env.DB.prepare('DELETE FROM attempts WHERE bucket = ?1').bind(check.sourceBucket).run();
}
