import { Hono } from 'hono';
import {
  ErrorCode,
  PBKDF2_ITERATIONS,
  PBKDF2_SCHEME_VERSION,
  adminConfirmRequestSchema,
  adminSettingsSchema,
  adminVerifyRequestSchema,
  authParametersRequestSchema,
  credentialPayloadSchema,
  recoverAdminRequestSchema,
  resetAccessRequestSchema,
  sessionLoginRequestSchema,
  setupRequestSchema,
  type BootstrapResponse,
} from '../../contracts/index.js';
import { DEFAULT_RETENTION_DAYS } from '../../domain/index.js';
import { loadActiveSession, requireAdminGrant, requireSession, verifyAndConsumeActionGrant } from '../auth.js';
import {
  computeCredentialVerifier,
  computeRecoveryVerifier,
  randomId,
  randomToken,
  sha256Hex,
  timingSafeEqualStrings,
  verifyCredentialVerifier,
  verifyRecoveryVerifier,
} from '../crypto.js';
import {
  ACTION_GRANT_TTL_SECONDS,
  ADMIN_GRANT_TTL_SECONDS,
  SESSION_TTL_SECONDS,
  apiError,
  clearSessionCookieHeader,
  issueCsrfToken,
  requireMutationHeaders,
  setSessionCookieHeader,
  verifyCsrfToken,
} from '../http.js';
import { checkRateLimit, recordRateLimitFailure, resetSourceRateLimit } from '../rate-limit.js';
import type { AppVariables, Env } from '../types.js';

export const authRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

function getPbkdf2Iterations(env: Env): number {
  const override = env.PBKDF2_ITERATIONS_OVERRIDE ? Number(env.PBKDF2_ITERATIONS_OVERRIDE) : NaN;
  if (Number.isInteger(override) && override >= 1000 && override <= PBKDF2_ITERATIONS) {
    return override;
  }
  return PBKDF2_ITERATIONS;
}

/**
 * GET /api/v1/bootstrap
 * Never returns list data. Returns initialisation status, auth status, and CSRF token.
 */
authRoutes.get('/bootstrap', async (c) => {
  if (!c.env.DB) {
    return apiError(c, 503, ErrorCode.TEMPORARILY_UNAVAILABLE, {
      details: { message: 'D1 database binding "DB" is not configured on this Worker.' },
    });
  }
  if (!c.env.SERVER_PEPPER || c.env.SERVER_PEPPER.trim().length < 16) {
    return apiError(c, 503, ErrorCode.TEMPORARILY_UNAVAILABLE, {
      details: {
        message:
          'Worker Secret "SERVER_PEPPER" is missing. Add SERVER_PEPPER, SETUP_TOKEN_HASH, and SETUP_TOKEN_EXPIRES_AT under Worker Settings → Variables and Secrets.',
      },
    });
  }
  const now = c.get('now');
  const inst = await c.env.DB.prepare(
    'SELECT id, auth_epoch, public_rev, default_days, cache_partition FROM instance WHERE id = 1',
  ).first<{
    id: number;
    auth_epoch: number;
    public_rev: number;
    default_days: number | null;
    cache_partition: string;
  }>();

  if (!inst) {
    const csrfToken = await issueCsrfToken(c.env.SERVER_PEPPER, 'pre-session', now);
    const body: BootstrapResponse = {
      initialised: false,
      authenticated: false,
      csrfToken,
      serverTime: now,
      pbkdf2Iterations: getPbkdf2Iterations(c.env),
      schemeVersion: PBKDF2_SCHEME_VERSION,
    };
    return c.json(body);
  }

  const session = await loadActiveSession(c);
  if (!session) {
    const csrfToken = await issueCsrfToken(c.env.SERVER_PEPPER, 'pre-session', now);
    const body: BootstrapResponse = {
      initialised: true,
      authenticated: false,
      csrfToken,
      serverTime: now,
      pbkdf2Iterations: getPbkdf2Iterations(c.env),
      schemeVersion: PBKDF2_SCHEME_VERSION,
    };
    return c.json(body);
  }

  const csrfToken = await issueCsrfToken(c.env.SERVER_PEPPER, session.tokenHash, now);
  const body: BootstrapResponse = {
    initialised: true,
    authenticated: true,
    csrfToken,
    serverTime: now,
    pbkdf2Iterations: getPbkdf2Iterations(c.env),
    schemeVersion: PBKDF2_SCHEME_VERSION,
    cachePartition: session.cachePartition,
    sessionExpiresAt: session.expiresAt,
    defaultRetentionDays: session.defaultDays ?? undefined,
  };
  return c.json(body);
});

/**
 * POST /api/v1/auth/parameters
 * Returns salt + fixed PBKDF2 parameters for the requested purpose.
 * List purpose requires an active family session.
 */
authRoutes.post('/auth/parameters', async (c) => {
  const originErr = requireMutationHeaders(c);
  if (originErr) return originErr;

  const parsed = authParametersRequestSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return apiError(c, 400, ErrorCode.INVALID_INPUT);
  }

  const { purpose, listId } = parsed.data;
  const iterations = getPbkdf2Iterations(c.env);

  if (purpose === 'list') {
    if (!listId) return apiError(c, 400, ErrorCode.INVALID_INPUT);
    const auth = await requireSession(c);
    if ('error' in auth) return auth.error;

    const rl = await checkRateLimit(c, 'list-params', listId);
    if (!rl.allowed) return apiError(c, 429, ErrorCode.RATE_LIMITED, { retryAfter: rl.retryAfter });

    const now = c.get('now');
    const row = await c.env.DB.prepare(
      `SELECT p.salt, p.scheme_version
       FROM list_pins AS p
       JOIN lists AS l ON l.id = p.list_id
       WHERE p.list_id = ?1 AND l.privacy = 'private'
         AND (l.expires_at IS NULL OR l.expires_at > ?2)`,
    )
      .bind(listId, now)
      .first<{ salt: string; scheme_version: number }>();

    if (!row) {
      return apiError(c, 404, ErrorCode.RESOURCE_UNAVAILABLE);
    }
    return c.json({
      salt: row.salt,
      schemeVersion: row.scheme_version,
      iterations,
    });
  }

  // access or admin
  const rl = await checkRateLimit(c, `params-${purpose}`, 'instance');
  if (!rl.allowed) return apiError(c, 429, ErrorCode.RATE_LIMITED, { retryAfter: rl.retryAfter });

  const row = await c.env.DB.prepare(
    'SELECT salt, scheme_version FROM credentials WHERE kind = ?1',
  )
    .bind(purpose)
    .first<{ salt: string | null; scheme_version: number | null }>();

  if (!row || !row.salt || !row.scheme_version) {
    return apiError(c, 404, ErrorCode.SETUP_REQUIRED);
  }

  return c.json({
    salt: row.salt,
    schemeVersion: row.scheme_version,
    iterations,
  });
});

/**
 * POST /api/v1/setup
 * One-time atomic instance initialisation protected by SETUP_TOKEN_HASH & expiry.
 * Concurrent setup calls can succeed at most once due to fixed primary key id=1.
 */
authRoutes.post('/setup', async (c) => {
  const originErr = requireMutationHeaders(c);
  if (originErr) return originErr;

  const csrfOk = await verifyCsrfToken(c, 'pre-session');
  if (!csrfOk) return apiError(c, 403, ErrorCode.NOT_AUTHORISED);

  const rl = await checkRateLimit(c, 'setup', 'instance');
  if (!rl.allowed) return apiError(c, 429, ErrorCode.RATE_LIMITED, { retryAfter: rl.retryAfter });

  const parsed = setupRequestSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return apiError(c, 400, ErrorCode.INVALID_INPUT);
  }

  // Check if already initialised
  const existing = await c.env.DB.prepare('SELECT id FROM instance WHERE id = 1').first();
  if (existing) {
    return apiError(c, 409, ErrorCode.ALREADY_INITIALISED);
  }

  // Validate setup token against Worker secret hash and UTC expiry
  const expectedHash = c.env.SETUP_TOKEN_HASH?.trim();
  const expiresAtRaw = c.env.SETUP_TOKEN_EXPIRES_AT?.trim();
  const now = c.get('now');

  if (!expectedHash) {
    return apiError(c, 403, ErrorCode.NOT_AUTHORISED);
  }
  if (expiresAtRaw) {
    const expSec = /^\d+$/.test(expiresAtRaw)
      ? Number(expiresAtRaw)
      : Math.floor(Date.parse(expiresAtRaw) / 1000);
    if (Number.isNaN(expSec) || expSec <= now) {
      await recordRateLimitFailure(c, rl);
      return apiError(c, 403, ErrorCode.NOT_AUTHORISED);
    }
  }

  const submittedHash = await sha256Hex(parsed.data.setupToken.trim());
  if (!timingSafeEqualStrings(submittedHash.toLowerCase(), expectedHash.toLowerCase())) {
    const retryAfter = await recordRateLimitFailure(c, rl);
    if (retryAfter > 0) {
      return apiError(c, 429, ErrorCode.RATE_LIMITED, { retryAfter });
    }
    return apiError(c, 403, ErrorCode.NOT_AUTHORISED);
  }

  const { access, admin, recoveryCode } = parsed.data;
  const [accessVerifier, adminVerifier, recoveryVerifier] = await Promise.all([
    computeCredentialVerifier(c.env.SERVER_PEPPER, {
      purpose: 'access',
      targetId: 'instance',
      salt: access.salt,
      derivedKey: access.derivedKey,
      schemeVersion: access.schemeVersion,
    }),
    computeCredentialVerifier(c.env.SERVER_PEPPER, {
      purpose: 'admin',
      targetId: 'instance',
      salt: admin.salt,
      derivedKey: admin.derivedKey,
      schemeVersion: admin.schemeVersion,
    }),
    computeRecoveryVerifier(c.env.SERVER_PEPPER, recoveryCode),
  ]);

  const cachePartition = randomId('p');

  try {
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO instance (id, auth_epoch, public_rev, default_days, cache_partition, created_at)
         VALUES (1, 1, 1, ?1, ?2, ?3)`,
      ).bind(DEFAULT_RETENTION_DAYS, cachePartition, now),
      c.env.DB.prepare(
        `INSERT INTO credentials (kind, salt, verifier, scheme_version, generation)
         VALUES ('access', ?1, ?2, ?3, 1)`,
      ).bind(access.salt, accessVerifier, access.schemeVersion),
      c.env.DB.prepare(
        `INSERT INTO credentials (kind, salt, verifier, scheme_version, generation)
         VALUES ('admin', ?1, ?2, ?3, 1)`,
      ).bind(admin.salt, adminVerifier, admin.schemeVersion),
      c.env.DB.prepare(
        `INSERT INTO credentials (kind, salt, verifier, scheme_version, generation)
         VALUES ('recovery', NULL, ?1, NULL, 1)`,
      ).bind(recoveryVerifier),
    ]);
  } catch {
    // Concurrent setup hit PK constraint -> atomic rollback leaves no partial credentials
    return apiError(c, 409, ErrorCode.ALREADY_INITIALISED);
  }

  await resetSourceRateLimit(c, rl);
  return c.json({ initialised: true }, 201);
});

/**
 * POST /api/v1/auth/session
 * Family passcode login -> issues HttpOnly cookie session valid for 30 days.
 */
authRoutes.post('/auth/session', async (c) => {
  const originErr = requireMutationHeaders(c);
  if (originErr) return originErr;

  const csrfOk = await verifyCsrfToken(c, 'pre-session');
  if (!csrfOk) return apiError(c, 403, ErrorCode.NOT_AUTHORISED);

  const rl = await checkRateLimit(c, 'access-login', 'instance');
  if (!rl.allowed) return apiError(c, 429, ErrorCode.RATE_LIMITED, { retryAfter: rl.retryAfter });

  const parsed = sessionLoginRequestSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return apiError(c, 400, ErrorCode.INVALID_INPUT);
  }

  const cred = await c.env.DB.prepare(
    `SELECT c.salt, c.verifier, c.scheme_version, i.auth_epoch, i.cache_partition, i.default_days
     FROM credentials AS c
     JOIN instance AS i ON i.id = 1
     WHERE c.kind = 'access'`,
  ).first<{
    salt: string;
    verifier: string;
    scheme_version: number;
    auth_epoch: number;
    cache_partition: string;
    default_days: number | null;
  }>();

  if (!cred) {
    return apiError(c, 404, ErrorCode.SETUP_REQUIRED);
  }

  if (parsed.data.schemeVersion !== cred.scheme_version) {
    return apiError(c, 400, ErrorCode.INVALID_INPUT);
  }

  const valid = await verifyCredentialVerifier(
    c.env.SERVER_PEPPER,
    {
      purpose: 'access',
      targetId: 'instance',
      salt: cred.salt,
      derivedKey: parsed.data.derivedKey,
      schemeVersion: cred.scheme_version,
    },
    cred.verifier,
  );

  if (!valid) {
    const retryAfter = await recordRateLimitFailure(c, rl);
    if (retryAfter > 0) {
      return apiError(c, 429, ErrorCode.RATE_LIMITED, { retryAfter });
    }
    return apiError(c, 401, ErrorCode.NOT_AUTHORISED);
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
    .bind(tokenHash, cred.auth_epoch, expiresAt, now)
    .run();

  setSessionCookieHeader(c, rawToken);
  const csrfToken = await issueCsrfToken(c.env.SERVER_PEPPER, tokenHash, now);

  return c.json({
    authenticated: true,
    csrfToken,
    cachePartition: cred.cache_partition,
    authEpoch: cred.auth_epoch,
    sessionExpiresAt: expiresAt,
    defaultRetentionDays: cred.default_days,
  });
});

/**
 * POST /api/v1/auth/lock & POST /api/v1/auth/logout
 * Revokes current session and clears cookie. Other devices remain signed in.
 */
async function handleRevokeCurrentSession(c: import('../http.js').AppContext) {
  const originErr = requireMutationHeaders(c);
  if (originErr) return originErr;

  const session = await loadActiveSession(c);
  if (session) {
    const csrfOk = await verifyCsrfToken(c, session.tokenHash);
    if (!csrfOk) {
      return apiError(c, 403, ErrorCode.NOT_AUTHORISED);
    }
    const now = c.get('now');
    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE sessions SET revoked_at = ?1 WHERE token_hash = ?2').bind(
        now,
        session.tokenHash,
      ),
      c.env.DB.prepare('DELETE FROM grants WHERE session_hash = ?1').bind(session.tokenHash),
    ]);
  }
  clearSessionCookieHeader(c);
  return c.body(null, 204);
}

authRoutes.post('/auth/lock', handleRevokeCurrentSession);
authRoutes.post('/auth/logout', handleRevokeCurrentSession);

/**
 * POST /api/v1/admin/verify
 * Issues a short-lived memory-only X-Admin-Grant (5 minutes) bound to current session.
 */
authRoutes.post('/admin/verify', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const rl = await checkRateLimit(c, 'admin-verify', 'instance');
  if (!rl.allowed) return apiError(c, 429, ErrorCode.RATE_LIMITED, { retryAfter: rl.retryAfter });

  const parsed = adminVerifyRequestSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const cred = await c.env.DB.prepare(
    "SELECT salt, verifier, scheme_version FROM credentials WHERE kind = 'admin'",
  ).first<{ salt: string; verifier: string; scheme_version: number }>();

  if (!cred || parsed.data.schemeVersion !== cred.scheme_version) {
    return apiError(c, 403, ErrorCode.NOT_AUTHORISED);
  }

  const valid = await verifyCredentialVerifier(
    c.env.SERVER_PEPPER,
    {
      purpose: 'admin',
      targetId: 'instance',
      salt: cred.salt,
      derivedKey: parsed.data.derivedKey,
      schemeVersion: cred.scheme_version,
    },
    cred.verifier,
  );

  if (!valid) {
    const retryAfter = await recordRateLimitFailure(c, rl);
    if (retryAfter > 0) return apiError(c, 429, ErrorCode.RATE_LIMITED, { retryAfter });
    return apiError(c, 403, ErrorCode.NOT_AUTHORISED);
  }

  await resetSourceRateLimit(c, rl);
  const now = c.get('now');
  const rawGrant = randomToken(32);
  const digest = await sha256Hex(rawGrant);
  const expiresAt = now + ADMIN_GRANT_TTL_SECONDS;

  await c.env.DB.prepare(
    `INSERT INTO grants (digest, session_hash, scope, action, list_id, pin_rev, expires_at, used_at)
     VALUES (?1, ?2, 'admin', NULL, NULL, NULL, ?3, NULL)`,
  )
    .bind(digest, auth.session.tokenHash, expiresAt)
    .run();

  return c.json({ adminGrant: rawGrant, expiresAt });
});

/**
 * POST /api/v1/admin/confirm
 * Re-verifies admin passcode and issues a one-time 60s action grant bound to action & optional targetListId.
 */
authRoutes.post('/admin/confirm', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const rl = await checkRateLimit(c, 'admin-verify', 'instance');
  if (!rl.allowed) return apiError(c, 429, ErrorCode.RATE_LIMITED, { retryAfter: rl.retryAfter });

  const parsed = adminConfirmRequestSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const cred = await c.env.DB.prepare(
    "SELECT salt, verifier, scheme_version FROM credentials WHERE kind = 'admin'",
  ).first<{ salt: string; verifier: string; scheme_version: number }>();

  if (!cred || parsed.data.schemeVersion !== cred.scheme_version) {
    return apiError(c, 403, ErrorCode.NOT_AUTHORISED);
  }

  const valid = await verifyCredentialVerifier(
    c.env.SERVER_PEPPER,
    {
      purpose: 'admin',
      targetId: 'instance',
      salt: cred.salt,
      derivedKey: parsed.data.derivedKey,
      schemeVersion: cred.scheme_version,
    },
    cred.verifier,
  );

  if (!valid) {
    const retryAfter = await recordRateLimitFailure(c, rl);
    if (retryAfter > 0) return apiError(c, 429, ErrorCode.RATE_LIMITED, { retryAfter });
    return apiError(c, 403, ErrorCode.NOT_AUTHORISED);
  }

  await resetSourceRateLimit(c, rl);
  const now = c.get('now');
  const rawGrant = randomToken(32);
  const digest = await sha256Hex(rawGrant);
  const expiresAt = now + ACTION_GRANT_TTL_SECONDS;

  await c.env.DB.prepare(
    `INSERT INTO grants (digest, session_hash, scope, action, list_id, pin_rev, expires_at, used_at)
     VALUES (?1, ?2, 'action', ?3, ?4, NULL, ?5, NULL)`,
  )
    .bind(digest, auth.session.tokenHash, parsed.data.action, parsed.data.targetListId ?? null, expiresAt)
    .run();

  return c.json({ actionGrant: rawGrant, expiresAt });
});

/**
 * POST /api/v1/auth/reset-access
 * Restricted unauthenticated recovery path: admin passcode resets lost family access passcode.
 */
authRoutes.post('/auth/reset-access', async (c) => {
  const originErr = requireMutationHeaders(c);
  if (originErr) return originErr;

  const csrfOk = await verifyCsrfToken(c, 'pre-session');
  if (!csrfOk) return apiError(c, 403, ErrorCode.NOT_AUTHORISED);

  const rl = await checkRateLimit(c, 'admin-verify', 'instance');
  if (!rl.allowed) return apiError(c, 429, ErrorCode.RATE_LIMITED, { retryAfter: rl.retryAfter });

  const parsed = resetAccessRequestSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const cred = await c.env.DB.prepare(
    "SELECT salt, verifier, scheme_version FROM credentials WHERE kind = 'admin'",
  ).first<{ salt: string; verifier: string; scheme_version: number }>();

  if (!cred || parsed.data.schemeVersion !== cred.scheme_version) {
    return apiError(c, 403, ErrorCode.NOT_AUTHORISED);
  }

  const valid = await verifyCredentialVerifier(
    c.env.SERVER_PEPPER,
    {
      purpose: 'admin',
      targetId: 'instance',
      salt: cred.salt,
      derivedKey: parsed.data.adminDerivedKey,
      schemeVersion: cred.scheme_version,
    },
    cred.verifier,
  );

  if (!valid) {
    const retryAfter = await recordRateLimitFailure(c, rl);
    if (retryAfter > 0) return apiError(c, 429, ErrorCode.RATE_LIMITED, { retryAfter });
    return apiError(c, 403, ErrorCode.NOT_AUTHORISED);
  }

  await resetSourceRateLimit(c, rl);
  const { newAccess } = parsed.data;
  const newVerifier = await computeCredentialVerifier(c.env.SERVER_PEPPER, {
    purpose: 'access',
    targetId: 'instance',
    salt: newAccess.salt,
    derivedKey: newAccess.derivedKey,
    schemeVersion: newAccess.schemeVersion,
  });

  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE credentials
       SET salt = ?1, verifier = ?2, scheme_version = ?3, generation = generation + 1
       WHERE kind = 'access'`,
    ).bind(newAccess.salt, newVerifier, newAccess.schemeVersion),
    c.env.DB.prepare('UPDATE instance SET auth_epoch = auth_epoch + 1 WHERE id = 1'),
    c.env.DB.prepare('DELETE FROM grants'),
  ]);

  clearSessionCookieHeader(c);
  return c.body(null, 204);
});

/**
 * POST /api/v1/auth/recover-admin
 * Uses one-time Recovery Code to reset admin passcode and issue a fresh Recovery Code.
 * Old recovery code is immediately invalidated; all sessions revoked; private list PINs untouched.
 */
authRoutes.post('/auth/recover-admin', async (c) => {
  const originErr = requireMutationHeaders(c);
  if (originErr) return originErr;

  const session = await loadActiveSession(c);
  const csrfSubject = session ? session.tokenHash : 'pre-session';
  const csrfOk = await verifyCsrfToken(c, csrfSubject);
  if (!csrfOk) return apiError(c, 403, ErrorCode.NOT_AUTHORISED);

  const rl = await checkRateLimit(c, 'admin-recovery', 'instance');
  if (!rl.allowed) return apiError(c, 429, ErrorCode.RATE_LIMITED, { retryAfter: rl.retryAfter });

  const parsed = recoverAdminRequestSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const rec = await c.env.DB.prepare(
    "SELECT verifier, generation FROM credentials WHERE kind = 'recovery'",
  ).first<{ verifier: string; generation: number }>();

  if (!rec) return apiError(c, 404, ErrorCode.SETUP_REQUIRED);

  const valid = await verifyRecoveryVerifier(
    c.env.SERVER_PEPPER,
    parsed.data.recoveryCode,
    rec.verifier,
  );
  if (!valid) {
    const retryAfter = await recordRateLimitFailure(c, rl);
    if (retryAfter > 0) return apiError(c, 429, ErrorCode.RATE_LIMITED, { retryAfter });
    return apiError(c, 403, ErrorCode.NOT_AUTHORISED);
  }

  await resetSourceRateLimit(c, rl);
  const { newAdmin, newRecoveryCode } = parsed.data;
  const [newAdminVerifier, newRecoveryVerifier] = await Promise.all([
    computeCredentialVerifier(c.env.SERVER_PEPPER, {
      purpose: 'admin',
      targetId: 'instance',
      salt: newAdmin.salt,
      derivedKey: newAdmin.derivedKey,
      schemeVersion: newAdmin.schemeVersion,
    }),
    computeRecoveryVerifier(c.env.SERVER_PEPPER, newRecoveryCode),
  ]);

  // Atomically consume old recovery generation & replace admin + recovery + bump auth_epoch
  const res = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE credentials
       SET verifier = ?1, generation = generation + 1
       WHERE kind = 'recovery' AND generation = ?2`,
    ).bind(newRecoveryVerifier, rec.generation),
    c.env.DB.prepare(
      `UPDATE credentials
       SET salt = ?1, verifier = ?2, scheme_version = ?3, generation = generation + 1
       WHERE kind = 'admin'`,
    ).bind(newAdmin.salt, newAdminVerifier, newAdmin.schemeVersion),
    c.env.DB.prepare('UPDATE instance SET auth_epoch = auth_epoch + 1 WHERE id = 1'),
    c.env.DB.prepare('DELETE FROM grants'),
  ]);

  if ((res[0]?.meta.changes ?? 0) !== 1) {
    return apiError(c, 409, ErrorCode.REVIEW_REQUIRED);
  }

  clearSessionCookieHeader(c);
  return c.body(null, 204);
});

/**
 * PATCH /api/v1/admin/settings
 * Updates global default retention days (does not retroactively alter existing lists).
 */
authRoutes.patch('/admin/settings', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const admin = await requireAdminGrant(c, auth.session);
  if ('error' in admin) return admin.error;

  const parsed = adminSettingsSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  await c.env.DB.prepare('UPDATE instance SET default_days = ?1 WHERE id = 1')
    .bind(parsed.data.defaultRetentionDays)
    .run();

  return c.json({ defaultRetentionDays: parsed.data.defaultRetentionDays });
});

/**
 * POST /api/v1/admin/change-access
 * Atomically swaps access credential and bumps auth_epoch (signing out ALL devices immediately).
 */
authRoutes.post('/admin/change-access', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const action = await verifyAndConsumeActionGrant(c, auth.session, 'change_access');
  if ('error' in action) return action.error;

  const parsed = credentialPayloadSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const newVerifier = await computeCredentialVerifier(c.env.SERVER_PEPPER, {
    purpose: 'access',
    targetId: 'instance',
    salt: parsed.data.salt,
    derivedKey: parsed.data.derivedKey,
    schemeVersion: parsed.data.schemeVersion,
  });

  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE credentials
       SET salt = ?1, verifier = ?2, scheme_version = ?3, generation = generation + 1
       WHERE kind = 'access'`,
    ).bind(parsed.data.salt, newVerifier, parsed.data.schemeVersion),
    c.env.DB.prepare('UPDATE instance SET auth_epoch = auth_epoch + 1 WHERE id = 1'),
    c.env.DB.prepare('DELETE FROM grants'),
  ]);

  clearSessionCookieHeader(c);
  return c.body(null, 204);
});

/**
 * POST /api/v1/admin/change-admin
 * Updates admin passcode and clears existing admin grants.
 */
authRoutes.post('/admin/change-admin', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const action = await verifyAndConsumeActionGrant(c, auth.session, 'change_admin');
  if ('error' in action) return action.error;

  const parsed = credentialPayloadSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const newVerifier = await computeCredentialVerifier(c.env.SERVER_PEPPER, {
    purpose: 'admin',
    targetId: 'instance',
    salt: parsed.data.salt,
    derivedKey: parsed.data.derivedKey,
    schemeVersion: parsed.data.schemeVersion,
  });

  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE credentials
       SET salt = ?1, verifier = ?2, scheme_version = ?3, generation = generation + 1
       WHERE kind = 'admin'`,
    ).bind(parsed.data.salt, newVerifier, parsed.data.schemeVersion),
    c.env.DB.prepare("DELETE FROM grants WHERE scope IN ('admin', 'action')"),
  ]);

  return c.body(null, 204);
});

/**
 * POST /api/v1/admin/revoke-all
 * Revokes all active family sessions across all devices.
 */
authRoutes.post('/admin/revoke-all', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const action = await verifyAndConsumeActionGrant(c, auth.session, 'revoke_all');
  if ('error' in action) return action.error;

  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE instance SET auth_epoch = auth_epoch + 1 WHERE id = 1'),
    c.env.DB.prepare('DELETE FROM grants'),
  ]);

  clearSessionCookieHeader(c);
  return c.body(null, 204);
});

/**
 * POST /api/v1/admin/purge
 * Deletes all business data (ordinary & private lists, items, photos, receipts),
 * bumps auth_epoch & public_rev & cache_partition, while keeping instance credentials.
 */
authRoutes.post('/admin/purge', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const action = await verifyAndConsumeActionGrant(c, auth.session, 'purge_all');
  if ('error' in action) return action.error;

  const newPartition = randomId('p');
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM lists'),
    c.env.DB.prepare('DELETE FROM receipts'),
    c.env.DB.prepare('DELETE FROM grants'),
    c.env.DB.prepare(
      'UPDATE instance SET auth_epoch = auth_epoch + 1, public_rev = public_rev + 1, cache_partition = ?1 WHERE id = 1',
    ).bind(newPartition),
  ]);

  clearSessionCookieHeader(c);
  return c.body(null, 204);
});
