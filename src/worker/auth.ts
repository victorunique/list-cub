import { ErrorCode } from '../contracts/index.js';
import { sha256Hex } from './crypto.js';
import {
  apiError,
  getSessionTokenFromRequest,
  verifyCsrfToken,
  verifyRequestOrigin,
  type AppContext,
} from './http.js';
import type { SessionContext } from './types.js';

export async function loadActiveSession(c: AppContext): Promise<SessionContext | null> {
  const rawToken = getSessionTokenFromRequest(c);
  if (!rawToken) return null;

  const tokenHash = await sha256Hex(rawToken);
  const now = c.get('now');

  const row = await c.env.DB.prepare(
    `SELECT s.token_hash, s.epoch, s.expires_at, s.revoked_at,
            i.auth_epoch, i.public_rev, i.cache_partition, i.default_days
     FROM sessions AS s
     JOIN instance AS i ON i.id = 1
     WHERE s.token_hash = ?1`,
  )
    .bind(tokenHash)
    .first<{
      token_hash: string;
      epoch: number;
      expires_at: number;
      revoked_at: number | null;
      auth_epoch: number;
      public_rev: number;
      cache_partition: string;
      default_days: number | null;
    }>();

  if (!row) return null;
  if (row.revoked_at !== null) return null;
  if (row.expires_at <= now) return null;
  if (row.epoch !== row.auth_epoch) return null;

  return {
    tokenHash: row.token_hash,
    epoch: row.epoch,
    expiresAt: row.expires_at,
    authEpoch: row.auth_epoch,
    publicRev: row.public_rev,
    cachePartition: row.cache_partition,
    defaultDays: row.default_days,
  };
}

export async function requireSession(
  c: AppContext,
  options: { requireCsrf?: boolean } = {},
): Promise<{ session: SessionContext } | { error: Response }> {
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

export async function requireAdminGrant(
  c: AppContext,
  session: SessionContext,
): Promise<{ grantDigest: string } | { error: Response }> {
  const rawGrant = c.req.header('x-admin-grant');
  if (!rawGrant) {
    return { error: apiError(c, 403, ErrorCode.NOT_AUTHORISED) };
  }
  const digest = await sha256Hex(rawGrant);
  const now = c.get('now');

  const row = await c.env.DB.prepare(
    `SELECT digest FROM grants
     WHERE digest = ?1 AND session_hash = ?2 AND scope = 'admin'
       AND used_at IS NULL AND expires_at > ?3`,
  )
    .bind(digest, session.tokenHash, now)
    .first<{ digest: string }>();

  if (!row) {
    return { error: apiError(c, 403, ErrorCode.NOT_AUTHORISED) };
  }
  return { grantDigest: digest };
}

export async function verifyAndConsumeActionGrant(
  c: AppContext,
  session: SessionContext,
  action: string,
  targetListId?: string,
): Promise<{ grantDigest: string } | { error: Response }> {
  const rawGrant = c.req.header('x-action-grant');
  if (!rawGrant) {
    return { error: apiError(c, 403, ErrorCode.NOT_AUTHORISED) };
  }
  const digest = await sha256Hex(rawGrant);
  const now = c.get('now');

  const res = await c.env.DB.prepare(
    `UPDATE grants
     SET used_at = ?1
     WHERE digest = ?2 AND session_hash = ?3 AND scope = 'action'
       AND action = ?4
       AND ((?5 IS NULL AND list_id IS NULL) OR list_id = ?5)
       AND used_at IS NULL AND expires_at > ?1`,
  )
    .bind(now, digest, session.tokenHash, action, targetListId ?? null)
    .run();

  if ((res.meta.changes ?? 0) !== 1) {
    return { error: apiError(c, 403, ErrorCode.NOT_AUTHORISED) };
  }
  return { grantDigest: digest };
}

export async function verifyListGrant(
  c: AppContext,
  session: SessionContext,
  listId: string,
): Promise<{ grantDigest: string } | null> {
  const rawGrant = c.req.header('x-list-grant');
  if (!rawGrant) return null;
  const digest = await sha256Hex(rawGrant);
  const now = c.get('now');

  const row = await c.env.DB.prepare(
    `SELECT g.digest
     FROM grants AS g
     JOIN list_pins AS p ON p.list_id = g.list_id AND p.pin_rev = g.pin_rev
     WHERE g.digest = ?1 AND g.session_hash = ?2 AND g.scope = 'list'
       AND g.list_id = ?3 AND g.used_at IS NULL AND g.expires_at > ?4`,
  )
    .bind(digest, session.tokenHash, listId, now)
    .first<{ digest: string }>();

  return row ? { grantDigest: digest } : null;
}
