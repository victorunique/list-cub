import { Hono } from 'hono';
import {
  ErrorCode,
  sessionLoginRequestSchema,
  settingsUpdateSchema,
  type BootstrapResponse,
} from '../../contracts/index.js';
import { ensureInstanceSynced, loadActiveSession, requireSession } from '../auth.js';
import { randomId, randomToken, sha256Hex, verifyPasscodeMatch } from '../crypto.js';
import {
  SESSION_TTL_SECONDS,
  apiError,
  clearSessionCookieHeader,
  issueCsrfToken,
  requireMutationHeaders,
  setSessionCookieHeader,
  verifyCsrfToken,
  type AppContext,
} from '../http.js';
import {
  checkRateLimit,
  getLoginThrottleStatus,
  recordRateLimitFailure,
  resetSourceRateLimit,
} from '../rate-limit.js';
import type { AppVariables, Env } from '../types.js';

export const authRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

/**
 * GET /api/v1/bootstrap
 * Auto-initialises the instance row if needed and checks if ACCESS_PASSCODE changed.
 */
authRoutes.get('/bootstrap', async (c) => {
  const synced = await ensureInstanceSynced(c);
  if ('error' in synced) return synced.error;

  const now = c.get('now');
  const session = await loadActiveSession(c);
  if (!session) {
    const [csrfToken, loginThrottle] = await Promise.all([
      issueCsrfToken(c.env.ACCESS_PASSCODE, 'pre-session', now),
      getLoginThrottleStatus(c),
    ]);
    const body: BootstrapResponse = {
      authenticated: false,
      csrfToken,
      serverTime: now,
      loginThrottle,
    };
    return c.json(body);
  }

  const csrfToken = await issueCsrfToken(c.env.ACCESS_PASSCODE, session.tokenHash, now);
  const body: BootstrapResponse = {
    authenticated: true,
    csrfToken,
    serverTime: now,
    cachePartition: session.cachePartition,
    sessionExpiresAt: session.expiresAt,
    defaultRetentionDays: session.defaultDays ?? undefined,
  };
  return c.json(body);
});

/**
 * POST /api/v1/auth/session
 * Verifies submitted passcode against Cloudflare Secret ACCESS_PASSCODE (constant-time).
 */
authRoutes.post('/auth/session', async (c) => {
  const originErr = requireMutationHeaders(c);
  if (originErr) return originErr;

  const synced = await ensureInstanceSynced(c);
  if ('error' in synced) return synced.error;

  const csrfOk = await verifyCsrfToken(c, 'pre-session');
  if (!csrfOk) return apiError(c, 403, ErrorCode.NOT_AUTHORISED);

  const rl = await checkRateLimit(c, 'access-login', 'instance');
  if (!rl.allowed) {
    return apiError(c, 429, ErrorCode.RATE_LIMITED, {
      retryAfter: rl.retryAfter,
      details: { remainingAttempts: 0, maxAttempts: rl.maxAttempts },
    });
  }

  const parsed = sessionLoginRequestSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return apiError(c, 400, ErrorCode.INVALID_INPUT);
  }

  const valid = await verifyPasscodeMatch(parsed.data.passcode, c.env.ACCESS_PASSCODE);
  if (!valid) {
    const fail = await recordRateLimitFailure(c, rl);
    if (fail.retryAfter > 0) {
      return apiError(c, 429, ErrorCode.RATE_LIMITED, {
        retryAfter: fail.retryAfter,
        details: { remainingAttempts: 0, maxAttempts: fail.maxAttempts },
      });
    }
    return apiError(c, 401, ErrorCode.NOT_AUTHORISED, {
      details: {
        remainingAttempts: fail.remainingAttempts,
        maxAttempts: fail.maxAttempts,
      },
    });
  }

  await resetSourceRateLimit(c, rl);

  const now = c.get('now');
  const rawToken = randomToken(32);
  const tokenHash = await sha256Hex(rawToken);
  const expiresAt = now + SESSION_TTL_SECONDS;

  await c.env.DB.prepare(
    `INSERT INTO sessions (token_hash, epoch, expires_at, revoked_at, created_at)
     VALUES (?1, ?2, ?3, NULL, ?4)`,
  )
    .bind(tokenHash, synced.instance.auth_epoch, expiresAt, now)
    .run();

  setSessionCookieHeader(c, rawToken);
  const csrfToken = await issueCsrfToken(c.env.ACCESS_PASSCODE, tokenHash, now);

  return c.json({
    authenticated: true,
    csrfToken,
    cachePartition: synced.instance.cache_partition,
    authEpoch: synced.instance.auth_epoch,
    sessionExpiresAt: expiresAt,
    defaultRetentionDays: synced.instance.default_days,
  });
});

async function handleRevokeCurrentSession(c: AppContext) {
  const originErr = requireMutationHeaders(c);
  if (originErr) return originErr;

  const session = await loadActiveSession(c);
  if (session) {
    const csrfOk = await verifyCsrfToken(c, session.tokenHash);
    if (!csrfOk) {
      return apiError(c, 403, ErrorCode.NOT_AUTHORISED);
    }
    const now = c.get('now');
    await c.env.DB.prepare('UPDATE sessions SET revoked_at = ?1 WHERE token_hash = ?2')
      .bind(now, session.tokenHash)
      .run();
  }
  clearSessionCookieHeader(c);
  return c.body(null, 204);
}

authRoutes.post('/auth/lock', handleRevokeCurrentSession);
authRoutes.post('/auth/logout', handleRevokeCurrentSession);

/**
 * PATCH /api/v1/settings
 * Updates global default retention days (applies to future lists only).
 */
authRoutes.patch('/settings', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const parsed = settingsUpdateSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  await c.env.DB.prepare('UPDATE instance SET default_days = ?1 WHERE id = 1')
    .bind(parsed.data.defaultRetentionDays)
    .run();

  return c.json({ defaultRetentionDays: parsed.data.defaultRetentionDays });
});

/**
 * POST /api/v1/sessions/revoke-all
 * Signs out all devices by incrementing auth_epoch.
 */
authRoutes.post('/sessions/revoke-all', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  await c.env.DB.prepare('UPDATE instance SET auth_epoch = auth_epoch + 1 WHERE id = 1').run();
  clearSessionCookieHeader(c);
  return c.body(null, 204);
});

/**
 * POST /api/v1/data/purge
 * Permanently deletes all lists, items, photos, and receipts, and rotates cache_partition.
 */
authRoutes.post('/data/purge', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const newPartition = randomId('p');
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM lists'),
    c.env.DB.prepare('DELETE FROM receipts'),
    c.env.DB.prepare(
      'UPDATE instance SET public_rev = public_rev + 1, cache_partition = ?1 WHERE id = 1',
    ).bind(newPartition),
  ]);

  return c.json({ purged: true, cachePartition: newPartition });
});
