import { ErrorCode, isValidAccessPasscode } from '../contracts/index.js';
import { DEFAULT_RETENTION_DAYS } from '../domain/index.js';
import { computePasscodeFingerprint, randomId, sha256Hex } from './crypto.js';
import {
  apiError,
  getSessionTokenFromRequest,
  verifyCsrfToken,
  verifyRequestOrigin,
  type AppContext,
} from './http.js';
import type { SessionContext } from './types.js';

export interface InstanceRow {
  id: number;
  auth_epoch: number;
  public_rev: number;
  default_days: number | null;
  cache_partition: string;
  passcode_fingerprint: string | null;
}

/**
 * Ensures the singleton instance(id=1) exists and its passcode_fingerprint matches
 * env.ACCESS_PASSCODE. When the deployer updates ACCESS_PASSCODE in Cloudflare Dashboard,
 * auth_epoch is automatically incremented to immediately invalidate all prior sessions.
 */
export async function ensureInstanceSynced(
  c: AppContext,
): Promise<{ instance: InstanceRow } | { error: Response }> {
  if (!c.env.DB) {
    return {
      error: apiError(c, 503, ErrorCode.TEMPORARILY_UNAVAILABLE, {
        details: { message: 'D1 database binding "DB" is not configured on this Worker.' },
      }),
    };
  }
  if (!c.env.ACCESS_PASSCODE || !isValidAccessPasscode(c.env.ACCESS_PASSCODE)) {
    return {
      error: apiError(c, 503, ErrorCode.TEMPORARILY_UNAVAILABLE, {
        details: {
          message:
            'Worker Secret "ACCESS_PASSCODE" (6–128 characters) is not configured. Add it in Cloudflare Dashboard → Worker Settings → Variables and Secrets.',
        },
      }),
    };
  }

  const now = c.get('now');
  const currentFp = await computePasscodeFingerprint(c.env.ACCESS_PASSCODE);

  let inst = await c.env.DB.prepare(
    'SELECT id, auth_epoch, public_rev, default_days, cache_partition, passcode_fingerprint FROM instance WHERE id = 1',
  ).first<InstanceRow>();

  if (!inst) {
    const cachePartition = randomId('p');
    try {
      await c.env.DB.prepare(
        `INSERT INTO instance (id, auth_epoch, public_rev, default_days, cache_partition, passcode_fingerprint, created_at)
         VALUES (1, 1, 1, ?1, ?2, ?3, ?4)`,
      )
        .bind(DEFAULT_RETENTION_DAYS, cachePartition, currentFp, now)
        .run();
    } catch {
      // Concurrent first request won the insert race — re-read below
    }
    inst = await c.env.DB.prepare(
      'SELECT id, auth_epoch, public_rev, default_days, cache_partition, passcode_fingerprint FROM instance WHERE id = 1',
    ).first<InstanceRow>();
    if (!inst) {
      return { error: apiError(c, 500, ErrorCode.TEMPORARILY_UNAVAILABLE) };
    }
    return { instance: inst };
  }

  if (inst.passcode_fingerprint !== currentFp) {
    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE instance
         SET passcode_fingerprint = ?1, auth_epoch = auth_epoch + 1
         WHERE id = 1`,
      ).bind(currentFp),
      c.env.DB.prepare('DELETE FROM attempts'),
    ]);
    inst = {
      ...inst,
      passcode_fingerprint: currentFp,
      auth_epoch: inst.auth_epoch + 1,
    };
  }

  return { instance: inst };
}

export async function loadActiveSession(c: AppContext): Promise<SessionContext | null> {
  const synced = await ensureInstanceSynced(c);
  if ('error' in synced) return null;

  const rawToken = getSessionTokenFromRequest(c);
  if (!rawToken) return null;

  const tokenHash = await sha256Hex(rawToken);
  const now = c.get('now');

  const row = await c.env.DB.prepare(
    `SELECT s.token_hash, s.epoch, s.expires_at, s.revoked_at
     FROM sessions AS s
     WHERE s.token_hash = ?1`,
  )
    .bind(tokenHash)
    .first<{
      token_hash: string;
      epoch: number;
      expires_at: number;
      revoked_at: number | null;
    }>();

  if (!row) return null;
  if (row.revoked_at !== null) return null;
  if (row.expires_at <= now) return null;
  if (row.epoch !== synced.instance.auth_epoch) return null;

  return {
    tokenHash: row.token_hash,
    epoch: row.epoch,
    expiresAt: row.expires_at,
    authEpoch: synced.instance.auth_epoch,
    publicRev: synced.instance.public_rev,
    cachePartition: synced.instance.cache_partition,
    defaultDays: synced.instance.default_days,
  };
}

export async function requireSession(
  c: AppContext,
  options: { requireCsrf?: boolean } = {},
): Promise<{ session: SessionContext } | { error: Response }> {
  const synced = await ensureInstanceSynced(c);
  if ('error' in synced) return { error: synced.error };

  const session = await loadActiveSession(c);
  if (!session) {
    return { error: apiError(c, 401, ErrorCode.SESSION_EXPIRED) };
  }
  c.set('session', session);

  if (options.requireCsrf) {
    if (!verifyRequestOrigin(c)) {
      return { error: apiError(c, 403, ErrorCode.NOT_AUTHORISED) };
    }
    const csrfOk = await verifyCsrfToken(c, session.tokenHash);
    if (!csrfOk) {
      return { error: apiError(c, 403, ErrorCode.NOT_AUTHORISED) };
    }
  }

  return { session };
}
