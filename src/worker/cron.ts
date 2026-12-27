import type { Env } from './types.js';

const RECEIPT_RETENTION_SECONDS = 31 * 86_400; // 31 days (TDD §4.1)
const ATTEMPT_RETENTION_SECONDS = 24 * 3600; // 24 hours
const EXPIRED_LIST_BATCH_SIZE = 25;

export interface CleanupStats {
  expiredListsDeleted: number;
  expiredSessionsDeleted: number;
  expiredGrantsDeleted: number;
  staleAttemptsDeleted: number;
  oldReceiptsDeleted: number;
}

/**
 * Scheduled 15-minute cleanup job (TDD §8.1).
 * Deletes expired lists (cascading items, photos, list_pins, grants) in small batches,
 * bumps public_rev when any list is removed, and prunes expired auth/idempotency tables.
 */
export async function runScheduledCleanup(env: Env, nowSec?: number): Promise<CleanupStats> {
  const now = nowSec ?? Math.floor(Date.now() / 1000);

  const expiredLists = await env.DB.prepare(
    `SELECT id FROM lists
     WHERE expires_at IS NOT NULL AND expires_at <= ?1
     ORDER BY expires_at ASC
     LIMIT ?2`,
  )
    .bind(now, EXPIRED_LIST_BATCH_SIZE)
    .all<{ id: string }>();

  let expiredListsDeleted = 0;
  if (expiredLists.results.length > 0) {
    const deleteStmts: D1PreparedStatement[] = expiredLists.results.map((row) =>
      env.DB.prepare(
        'DELETE FROM lists WHERE id = ?1 AND expires_at IS NOT NULL AND expires_at <= ?2',
      ).bind(row.id, now),
    );
    deleteStmts.push(env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'));
    const results = await env.DB.batch(deleteStmts);
    for (let i = 0; i < expiredLists.results.length; i++) {
      expiredListsDeleted += results[i]?.meta.changes ?? 0;
    }
  }

  const maintenance = await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?1 OR revoked_at IS NOT NULL').bind(now),
    env.DB.prepare('DELETE FROM grants WHERE expires_at <= ?1 OR used_at IS NOT NULL').bind(now),
    env.DB.prepare('DELETE FROM attempts WHERE blocked_until <= ?1 AND window_start < ?2').bind(
      now,
      now - ATTEMPT_RETENTION_SECONDS,
    ),
    env.DB.prepare('DELETE FROM receipts WHERE committed_at < ?1').bind(
      now - RECEIPT_RETENTION_SECONDS,
    ),
  ]);

  return {
    expiredListsDeleted,
    expiredSessionsDeleted: maintenance[0]?.meta.changes ?? 0,
    expiredGrantsDeleted: maintenance[1]?.meta.changes ?? 0,
    staleAttemptsDeleted: maintenance[2]?.meta.changes ?? 0,
    oldReceiptsDeleted: maintenance[3]?.meta.changes ?? 0,
  };
}
