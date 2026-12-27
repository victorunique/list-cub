import { Hono } from 'hono';
import {
  ErrorCode,
  createListSchema,
  deleteListSchema,
  duplicateListSchema,
  finishOrClearSchema,
  unlockListSchema,
  updateListSchema,
  type FinishPreviewDto,
  type ItemDto,
  type ListDirectoryEntry,
  type ListSnapshotDto,
  type SyncResponseDto,
} from '../../contracts/index.js';
import {
  computeExpiresAt,
  formatMilli,
  isExpired,
  remainingMilli,
  validateRetentionDays,
} from '../../domain/index.js';
import {
  requireSession,
  verifyAndConsumeActionGrant,
  verifyListGrant,
} from '../auth.js';
import {
  computeCredentialVerifier,
  computeRequestFingerprint,
  randomId,
  randomToken,
  sha256Hex,
  verifyCredentialVerifier,
} from '../crypto.js';
import {
  LIST_GRANT_TTL_SECONDS,
  apiError,
  type AppContext,
} from '../http.js';
import { checkRateLimit, recordRateLimitFailure, resetSourceRateLimit } from '../rate-limit.js';
import type { AppVariables, Env, SessionContext } from '../types.js';

export const listsRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

interface ListRow {
  id: string;
  name: string;
  privacy: 'ordinary' | 'private';
  revision: number;
  round: number;
  retention_days: number | null;
  modified_at: number;
  expires_at: number | null;
  created_at: number;
  sort_order: number;
}

interface ItemRow {
  id: string;
  list_id: string;
  name: string;
  is_untitled: number;
  note: string | null;
  unit: string | null;
  target: number | null;
  bought: number;
  checked: number;
  unavailable: number;
  position: number;
  revision: number;
  photo_revision: number | null;
}

export function mapItemRowToDto(row: ItemRow): ItemDto {
  return {
    id: row.id,
    listId: row.list_id,
    name: row.name,
    isUntitled: row.is_untitled === 1,
    note: row.note,
    unit: row.unit,
    quantity: row.target !== null ? formatMilli(row.target) : null,
    bought: row.target !== null ? formatMilli(row.bought) : null,
    checked: row.checked === 1,
    unavailable: row.unavailable === 1,
    position: row.position,
    revision: row.revision,
    hasPhoto: row.photo_revision !== null,
    photoRevision: row.photo_revision,
  };
}

/**
 * Load a non-expired list and enforce private list grant before returning any metadata.
 */
export async function requireAccessibleList(
  c: AppContext,
  session: SessionContext,
  listId: string,
): Promise<{ list: ListRow; listGrantDigest: string | null } | { error: Response }> {
  const now = c.get('now');
  const list = await c.env.DB.prepare(
    `SELECT id, name, privacy, revision, round, retention_days, modified_at, expires_at, created_at, sort_order
     FROM lists
     WHERE id = ?1 AND (expires_at IS NULL OR expires_at > ?2)`,
  )
    .bind(listId, now)
    .first<ListRow>();

  if (!list) {
    return { error: apiError(c, 404, ErrorCode.RESOURCE_UNAVAILABLE) };
  }

  if (list.privacy === 'private') {
    const grant = await verifyListGrant(c, session, list.id);
    if (!grant) {
      return { error: apiError(c, 403, ErrorCode.NOT_AUTHORISED) };
    }
    return { list, listGrantDigest: grant.grantDigest };
  }

  return { list, listGrantDigest: null };
}

/**
 * GET /api/v1/sync
 * Lightweight indexed version check. Never writes business data or extends retention.
 */
listsRoutes.get('/sync', async (c) => {
  const auth = await requireSession(c);
  if ('error' in auth) return auth.error;

  const now = c.get('now');
  const listId = c.req.query('listId') ?? undefined;

  const expRow = await c.env.DB.prepare(
    `SELECT MIN(expires_at) AS earliest
     FROM lists
     WHERE privacy = 'ordinary' AND expires_at IS NOT NULL AND expires_at > ?1`,
  )
    .bind(now)
    .first<{ earliest: number | null }>();

  let currentList: SyncResponseDto['currentList'];
  if (listId) {
    const listRes = await requireAccessibleList(c, auth.session, listId);
    if ('list' in listRes) {
      currentList = {
        id: listRes.list.id,
        revision: listRes.list.revision,
        round: listRes.list.round,
        expiresAt: listRes.list.expires_at,
      };
    }
  }

  const etagValue = currentList
    ? `W/"p${auth.session.publicRev}-l${currentList.id}:${currentList.revision}:${currentList.round}"`
    : `W/"p${auth.session.publicRev}"`;

  const ifNoneMatch = c.req.header('if-none-match');
  c.header('ETag', etagValue);
  if (ifNoneMatch && ifNoneMatch === etagValue) {
    return c.body(null, 304);
  }

  const body: SyncResponseDto = {
    publicRev: auth.session.publicRev,
    serverTime: now,
    earliestOrdinaryExpiry: expRow?.earliest ?? null,
    ...(currentList ? { currentList } : {}),
  };
  return c.json(body);
});

/**
 * GET /api/v1/lists
 * Dedicated directory projection: locked private lists return ONLY { id, privacy: 'private' }.
 */
listsRoutes.get('/lists', async (c) => {
  const auth = await requireSession(c);
  if ('error' in auth) return auth.error;

  const now = c.get('now');
  const rows = await c.env.DB.prepare(
    `SELECT l.id, l.privacy, l.name, l.revision, l.round, l.retention_days, l.modified_at, l.expires_at,
            CASE WHEN l.privacy = 'ordinary' THEN (
              SELECT COUNT(*) FROM items AS i WHERE i.list_id = l.id
            ) ELSE 0 END AS total_count,
            CASE WHEN l.privacy = 'ordinary' THEN (
              SELECT COUNT(*) FROM items AS i WHERE i.list_id = l.id
                AND NOT ((i.target IS NULL AND i.checked = 1) OR (i.target IS NOT NULL AND i.bought >= i.target))
            ) ELSE 0 END AS remaining_count
     FROM lists AS l
     WHERE l.expires_at IS NULL OR l.expires_at > ?1
     ORDER BY l.sort_order ASC, l.created_at ASC, l.id ASC`,
  )
    .bind(now)
    .all<{
      id: string;
      privacy: 'ordinary' | 'private';
      name: string;
      revision: number;
      round: number;
      retention_days: number | null;
      modified_at: number;
      expires_at: number | null;
      total_count: number;
      remaining_count: number;
    }>();

  const entries: ListDirectoryEntry[] = rows.results.map((r) => {
    if (r.privacy === 'private') {
      return { id: r.id, privacy: 'private' };
    }
    return {
      id: r.id,
      privacy: 'ordinary',
      name: r.name,
      remainingCount: r.remaining_count,
      totalCount: r.total_count,
      revision: r.revision,
      round: r.round,
      retentionDays: r.retention_days,
      modifiedAt: r.modified_at,
      expiresAt: r.expires_at,
    };
  });

  return c.json({
    publicRev: auth.session.publicRev,
    serverTime: now,
    lists: entries,
  });
});

/**
 * POST /api/v1/lists
 * Creates a new ordinary or private list. Private list requires PIN credential payload.
 */
listsRoutes.post('/lists', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const parsed = createListSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const data = parsed.data;
  if (data.private && !data.pin) {
    return apiError(c, 400, ErrorCode.INVALID_INPUT);
  }
  const retentionDays =
    data.retentionDays !== undefined ? data.retentionDays : auth.session.defaultDays;
  if (!validateRetentionDays(retentionDays)) {
    return apiError(c, 400, ErrorCode.INVALID_INPUT);
  }

  const now = c.get('now');
  const listId = data.id ?? randomId('lst');
  const expiresAt = computeExpiresAt(now, retentionDays);

  const maxSortRow = await c.env.DB.prepare(
    'SELECT COALESCE(MAX(sort_order), 0) AS max_sort FROM lists',
  ).first<{ max_sort: number }>();
  const sortOrder = (maxSortRow?.max_sort ?? 0) + 10;

  const statements: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `INSERT INTO lists (id, name, privacy, revision, round, retention_days, modified_at, expires_at, created_at, sort_order)
       VALUES (?1, ?2, ?3, 1, 1, ?4, ?5, ?6, ?5, ?7)`,
    ).bind(
      listId,
      data.name,
      data.private ? 'private' : 'ordinary',
      retentionDays,
      now,
      expiresAt,
      sortOrder,
    ),
    c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'),
  ];

  let listGrant: string | undefined;
  let grantExpiresAt: number | undefined;

  if (data.private && data.pin) {
    const verifier = await computeCredentialVerifier(c.env.SERVER_PEPPER, {
      purpose: 'list',
      targetId: listId,
      salt: data.pin.salt,
      derivedKey: data.pin.derivedKey,
      schemeVersion: data.pin.schemeVersion,
    });
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO list_pins (list_id, salt, verifier, scheme_version, pin_rev)
         VALUES (?1, ?2, ?3, ?4, 1)`,
      ).bind(listId, data.pin.salt, verifier, data.pin.schemeVersion),
    );

    // Issue immediate session-bound list grant so creator enters the new private list right away
    listGrant = randomToken(32);
    const grantDigest = await sha256Hex(listGrant);
    grantExpiresAt = now + LIST_GRANT_TTL_SECONDS;
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO grants (digest, session_hash, scope, action, list_id, pin_rev, expires_at, used_at)
         VALUES (?1, ?2, 'list', NULL, ?3, 1, ?4, NULL)`,
      ).bind(grantDigest, auth.session.tokenHash, listId, grantExpiresAt),
    );
  }

  try {
    await c.env.DB.batch(statements);
  } catch {
    // Check if idempotent retry with same ID already created it
    const exists = await c.env.DB.prepare('SELECT id FROM lists WHERE id = ?1')
      .bind(listId)
      .first();
    if (exists) {
      return c.json({ id: listId, ...(listGrant ? { listGrant, grantExpiresAt } : {}) }, 200);
    }
    return apiError(c, 500, ErrorCode.TEMPORARILY_UNAVAILABLE);
  }

  return c.json({ id: listId, ...(listGrant ? { listGrant, grantExpiresAt } : {}) }, 201);
});

/**
 * POST /api/v1/lists/:id/unlock
 * Verifies PIN online and issues short-lived memory-only X-List-Grant (max 15 min).
 */
listsRoutes.post('/lists/:id/unlock', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const rl = await checkRateLimit(c, 'list-unlock', listId);
  if (!rl.allowed) return apiError(c, 429, ErrorCode.RATE_LIMITED, { retryAfter: rl.retryAfter });

  const parsed = unlockListSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const now = c.get('now');
  const row = await c.env.DB.prepare(
    `SELECT p.salt, p.verifier, p.scheme_version, p.pin_rev
     FROM list_pins AS p
     JOIN lists AS l ON l.id = p.list_id
     WHERE p.list_id = ?1 AND l.privacy = 'private'
       AND (l.expires_at IS NULL OR l.expires_at > ?2)`,
  )
    .bind(listId, now)
    .first<{ salt: string; verifier: string; scheme_version: number; pin_rev: number }>();

  if (!row || parsed.data.schemeVersion !== row.scheme_version) {
    return apiError(c, 404, ErrorCode.RESOURCE_UNAVAILABLE);
  }

  const valid = await verifyCredentialVerifier(
    c.env.SERVER_PEPPER,
    {
      purpose: 'list',
      targetId: listId,
      salt: row.salt,
      derivedKey: parsed.data.derivedKey,
      schemeVersion: row.scheme_version,
    },
    row.verifier,
  );

  if (!valid) {
    const retryAfter = await recordRateLimitFailure(c, rl);
    if (retryAfter > 0) return apiError(c, 429, ErrorCode.RATE_LIMITED, { retryAfter });
    return apiError(c, 403, ErrorCode.NOT_AUTHORISED);
  }

  await resetSourceRateLimit(c, rl);

  const rawGrant = randomToken(32);
  const digest = await sha256Hex(rawGrant);
  const expiresAt = now + LIST_GRANT_TTL_SECONDS;

  await c.env.DB.prepare(
    `INSERT INTO grants (digest, session_hash, scope, action, list_id, pin_rev, expires_at, used_at)
     VALUES (?1, ?2, 'list', NULL, ?3, ?4, ?5, NULL)`,
  )
    .bind(digest, auth.session.tokenHash, listId, row.pin_rev, expiresAt)
    .run();

  return c.json({ listGrant: rawGrant, expiresAt });
});

/**
 * POST /api/v1/lists/:id/lock
 * Revokes the caller's active X-List-Grant on the server.
 */
listsRoutes.post('/lists/:id/lock', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const rawGrant = c.req.header('x-list-grant');
  if (rawGrant) {
    const digest = await sha256Hex(rawGrant);
    await c.env.DB.prepare(
      'DELETE FROM grants WHERE digest = ?1 AND session_hash = ?2',
    )
      .bind(digest, auth.session.tokenHash)
      .run();
  }
  return c.body(null, 204);
});

/**
 * GET /api/v1/lists/:id
 * Returns full list snapshot with items (excluding photo blobs; includes hasPhoto/photoRevision).
 */
listsRoutes.get('/lists/:id', async (c) => {
  const auth = await requireSession(c);
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const access = await requireAccessibleList(c, auth.session, listId);
  if ('error' in access) return access.error;

  const itemsRes = await c.env.DB.prepare(
    `SELECT i.id, i.list_id, i.name, i.is_untitled, i.note, i.unit,
            i.target, i.bought, i.checked, i.unavailable, i.position, i.revision,
            p.revision AS photo_revision
     FROM items AS i
     LEFT JOIN photos AS p ON p.item_id = i.id
     WHERE i.list_id = ?1
     ORDER BY i.position ASC, i.id ASC`,
  )
    .bind(listId)
    .all<ItemRow>();

  const snapshot: ListSnapshotDto = {
    id: access.list.id,
    name: access.list.name,
    privacy: access.list.privacy,
    revision: access.list.revision,
    round: access.list.round,
    retentionDays: access.list.retention_days,
    modifiedAt: access.list.modified_at,
    expiresAt: access.list.expires_at,
    items: itemsRes.results.map(mapItemRowToDto),
  };
  return c.json(snapshot);
});

/**
 * PATCH /api/v1/lists/:id
 * Rename list and/or change retention policy.
 * Changing ONLY retentionDays preserves original modified_at (FR-RET-01).
 */
listsRoutes.patch('/lists/:id', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const access = await requireAccessibleList(c, auth.session, listId);
  if ('error' in access) return access.error;

  const parsed = updateListSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const { list } = access;
  const data = parsed.data;
  if (data.expectedRevision !== list.revision) {
    return apiError(c, 409, ErrorCode.ITEM_CHANGED);
  }

  const nameChanged = data.name !== undefined && data.name !== list.name;
  const retentionChanged =
    data.retentionDays !== undefined && data.retentionDays !== list.retention_days;

  if (!nameChanged && !retentionChanged) {
    return c.json({
      id: list.id,
      name: list.name,
      revision: list.revision,
      retentionDays: list.retention_days,
      modifiedAt: list.modified_at,
      expiresAt: list.expires_at,
    });
  }

  const now = c.get('now');
  const nextName = nameChanged ? data.name! : list.name;
  const nextRetention = retentionChanged ? data.retentionDays! : list.retention_days;
  const nextModifiedAt = nameChanged ? now : list.modified_at;
  const nextExpiresAt = computeExpiresAt(nextModifiedAt, nextRetention);

  // If retention-only change would immediately expire the list, require explicit confirmation
  if (!nameChanged && retentionChanged && isExpired(nextExpiresAt, now) && !data.confirmImmediateExpiry) {
    return apiError(c, 409, ErrorCode.IMMEDIATE_EXPIRY_CONFIRM, {
      details: { expiresAt: nextExpiresAt },
    });
  }

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `UPDATE lists
       SET name = ?1, retention_days = ?2, modified_at = ?3, expires_at = ?4, revision = revision + 1
       WHERE id = ?5 AND revision = ?6`,
    ).bind(nextName, nextRetention, nextModifiedAt, nextExpiresAt, list.id, list.revision),
  ];

  if (list.privacy === 'ordinary') {
    stmts.push(c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'));
  }

  const res = await c.env.DB.batch(stmts);
  if ((res[0]?.meta.changes ?? 0) !== 1) {
    return apiError(c, 409, ErrorCode.ITEM_CHANGED);
  }

  return c.json({
    id: list.id,
    name: nextName,
    revision: list.revision + 1,
    retentionDays: nextRetention,
    modifiedAt: nextModifiedAt,
    expiresAt: nextExpiresAt,
  });
});

/**
 * POST /api/v1/lists/:id/duplicate
 * Duplicates a list in-DB (including photos), resetting bought/checked/unavailable.
 * Private source requires a new PIN (never silently downgraded to ordinary).
 */
listsRoutes.post('/lists/:id/duplicate', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const sourceId = c.req.param('id');
  const access = await requireAccessibleList(c, auth.session, sourceId);
  if ('error' in access) return access.error;

  const parsed = duplicateListSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const { list: source } = access;
  const data = parsed.data;

  if (source.privacy === 'private' && !data.pin) {
    return apiError(c, 400, ErrorCode.INVALID_INPUT);
  }

  const now = c.get('now');
  const targetId = data.targetId ?? randomId('lst');
  const targetExpiresAt = computeExpiresAt(now, source.retention_days);

  const maxSortRow = await c.env.DB.prepare(
    'SELECT COALESCE(MAX(sort_order), 0) AS max_sort FROM lists',
  ).first<{ max_sort: number }>();
  const sortOrder = (maxSortRow?.max_sort ?? 0) + 10;

  // Fetch only item IDs (no photo blobs!) to build stable ID mapping for in-DB photo copy
  const srcItems = await c.env.DB.prepare(
    'SELECT id FROM items WHERE list_id = ?1 ORDER BY position ASC, id ASC',
  )
    .bind(source.id)
    .all<{ id: string }>();

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `INSERT INTO lists (id, name, privacy, revision, round, retention_days, modified_at, expires_at, created_at, sort_order)
       VALUES (?1, ?2, ?3, 1, 1, ?4, ?5, ?6, ?5, ?7)`,
    ).bind(
      targetId,
      data.name,
      source.privacy,
      source.retention_days,
      now,
      targetExpiresAt,
      sortOrder,
    ),
    c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'),
  ];

  let listGrant: string | undefined;
  let grantExpiresAt: number | undefined;

  if (source.privacy === 'private' && data.pin) {
    const verifier = await computeCredentialVerifier(c.env.SERVER_PEPPER, {
      purpose: 'list',
      targetId,
      salt: data.pin.salt,
      derivedKey: data.pin.derivedKey,
      schemeVersion: data.pin.schemeVersion,
    });
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO list_pins (list_id, salt, verifier, scheme_version, pin_rev)
         VALUES (?1, ?2, ?3, ?4, 1)`,
      ).bind(targetId, data.pin.salt, verifier, data.pin.schemeVersion),
    );

    listGrant = randomToken(32);
    const grantDigest = await sha256Hex(listGrant);
    grantExpiresAt = now + LIST_GRANT_TTL_SECONDS;
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO grants (digest, session_hash, scope, action, list_id, pin_rev, expires_at, used_at)
         VALUES (?1, ?2, 'list', NULL, ?3, 1, ?4, NULL)`,
      ).bind(grantDigest, auth.session.tokenHash, targetId, grantExpiresAt),
    );
  }

  for (const row of srcItems.results) {
    const newItemId = randomId('itm');
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO items (id, list_id, name, is_untitled, note, unit, target, bought, checked, unavailable, position, revision)
         SELECT ?1, ?2, name, is_untitled, note, unit, target, 0, 0, 0, position, 1
         FROM items WHERE id = ?3 AND list_id = ?4`,
      ).bind(newItemId, targetId, row.id, source.id),
    );
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO photos (item_id, mime, payload, byte_count, revision)
         SELECT ?1, mime, payload, byte_count, 1
         FROM photos WHERE item_id = ?2`,
      ).bind(newItemId, row.id),
    );
  }

  await c.env.DB.batch(stmts);
  return c.json({ id: targetId, ...(listGrant ? { listGrant, grantExpiresAt } : {}) }, 201);
});

/**
 * POST /api/v1/lists/:id/clear
 * Removes all items and cascaded photos while preserving list name, privacy, and retention.
 */
listsRoutes.post('/lists/:id/clear', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const access = await requireAccessibleList(c, auth.session, listId);
  if ('error' in access) return access.error;

  const parsed = finishOrClearSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const { list } = access;
  if (parsed.data.expectedRevision !== list.revision || parsed.data.round !== list.round) {
    return apiError(c, 409, ErrorCode.REVIEW_REQUIRED);
  }

  const countRow = await c.env.DB.prepare(
    'SELECT COUNT(*) AS cnt FROM items WHERE list_id = ?1',
  )
    .bind(list.id)
    .first<{ cnt: number }>();

  if ((countRow?.cnt ?? 0) === 0) {
    return c.json({ cleared: false, revision: list.revision, round: list.round });
  }

  const now = c.get('now');
  const nextExpiresAt = computeExpiresAt(now, list.retention_days);
  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare('DELETE FROM items WHERE list_id = ?1').bind(list.id),
    c.env.DB.prepare(
      `UPDATE lists
       SET revision = revision + 1, round = round + 1, modified_at = ?2, expires_at = ?3
       WHERE id = ?1 AND revision = ?4 AND round = ?5`,
    ).bind(list.id, now, nextExpiresAt, list.revision, list.round),
  ];
  if (list.privacy === 'ordinary') {
    stmts.push(c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'));
  }

  await c.env.DB.batch(stmts);
  return c.json({ cleared: true, revision: list.revision + 1, round: list.round + 1 });
});

/**
 * DELETE /api/v1/lists/:id
 * Family member (or private list PIN holder) permanently deletes the list and cascaded contents.
 */
listsRoutes.delete('/lists/:id', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const access = await requireAccessibleList(c, auth.session, listId);
  if ('error' in access) return access.error;

  const body = await c.req.json().catch(() => null);
  const parsed = deleteListSchema.safeParse(body);
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  if (parsed.data.expectedRevision !== access.list.revision) {
    return apiError(c, 409, ErrorCode.ITEM_CHANGED);
  }

  const res = await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM lists WHERE id = ?1 AND revision = ?2').bind(
      listId,
      parsed.data.expectedRevision,
    ),
    c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'),
  ]);

  if ((res[0]?.meta.changes ?? 0) !== 1) {
    return apiError(c, 409, ErrorCode.ITEM_CHANGED);
  }
  return c.body(null, 204);
});

/**
 * POST /api/v1/admin/lists/:id/destroy
 * Admin-only exception to irreversibly destroy a locked private list without PIN.
 * Requires one-time action grant bound to targetListId. Returns 204 with zero content leaked.
 */
listsRoutes.post('/admin/lists/:id/destroy', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const action = await verifyAndConsumeActionGrant(c, auth.session, 'destroy_private', listId);
  if ('error' in action) return action.error;

  const res = await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM lists WHERE id = ?1 AND privacy = 'private'").bind(listId),
    c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'),
  ]);

  if ((res[0]?.meta.changes ?? 0) !== 1) {
    return apiError(c, 404, ErrorCode.RESOURCE_UNAVAILABLE);
  }
  return c.body(null, 204);
});

/**
 * GET /api/v1/lists/:id/finish-preview
 * Computes removal/keep counts and partial remainders for Finish Shopping confirmation.
 */
listsRoutes.get('/lists/:id/finish-preview', async (c) => {
  const auth = await requireSession(c);
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const access = await requireAccessibleList(c, auth.session, listId);
  if ('error' in access) return access.error;

  const itemsRes = await c.env.DB.prepare(
    `SELECT id, name, unit, target, bought, checked, unavailable
     FROM items WHERE list_id = ?1 ORDER BY position ASC, id ASC`,
  )
    .bind(listId)
    .all<{
      id: string;
      name: string;
      unit: string | null;
      target: number | null;
      bought: number;
      checked: number;
      unavailable: number;
    }>();

  let removeCount = 0;
  let keepCount = 0;
  let hasChanges = false;
  const partialRemainders: FinishPreviewDto['partialRemainders'] = [];

  for (const item of itemsRes.results) {
    const purchased =
      item.target === null ? item.checked === 1 : item.bought >= item.target;
    if (purchased) {
      removeCount += 1;
      hasChanges = true;
    } else {
      keepCount += 1;
      if (item.target !== null && item.bought > 0) {
        hasChanges = true;
        partialRemainders.push({
          itemId: item.id,
          name: item.name,
          remaining: formatMilli(remainingMilli(item.target, item.bought)),
          unit: item.unit,
        });
      } else if (item.unavailable === 1) {
        hasChanges = true;
      }
    }
  }

  const preview: FinishPreviewDto = {
    listId: access.list.id,
    revision: access.list.revision,
    round: access.list.round,
    removeCount,
    keepCount,
    hasChanges,
    partialRemainders,
  };
  return c.json(preview);
});

/**
 * POST /api/v1/lists/:id/finish
 * Executes TDD §4.2 5-statement atomic D1 batch with Idempotency-Key receipt.
 */
listsRoutes.post('/lists/:id/finish', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const access = await requireAccessibleList(c, auth.session, listId);
  if ('error' in access) return access.error;

  const parsed = finishOrClearSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const idempotencyKey = c.req.header('idempotency-key')?.trim() || randomId('fin');
  const fingerprint = await computeRequestFingerprint(
    c.env.SERVER_PEPPER,
    'finish_shopping',
    listId,
    parsed.data,
  );

  // Check existing receipt first (idempotent retry protection)
  const existingReceipt = await c.env.DB.prepare(
    'SELECT request_hash, scope_id FROM receipts WHERE request_id = ?1',
  )
    .bind(idempotencyKey)
    .first<{ request_hash: string; scope_id: string }>();

  if (existingReceipt) {
    if (existingReceipt.request_hash === fingerprint && existingReceipt.scope_id === listId) {
      return c.json({ committed: true, idempotent: true, requestId: idempotencyKey });
    }
    return apiError(c, 409, ErrorCode.KEY_REUSED);
  }

  const now = c.get('now');
  const { expectedRevision, round } = parsed.data;

  try {
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO receipts(request_id, request_hash, scope_id, accepted, committed_at)
         SELECT ?1, ?2, ?3, EXISTS (
           SELECT 1
           FROM lists AS l
           JOIN instance AS d ON d.id = 1
           JOIN sessions AS s ON s.token_hash = ?4 AND s.epoch = d.auth_epoch
           WHERE l.id = ?3 AND l.revision = ?5 AND l.round = ?6
             AND s.revoked_at IS NULL AND s.expires_at > ?7
             AND (l.expires_at IS NULL OR l.expires_at > ?7)
             AND (l.privacy = 'ordinary' OR EXISTS (
               SELECT 1 FROM grants AS g
               JOIN list_pins AS p ON p.list_id = g.list_id AND p.pin_rev = g.pin_rev
               WHERE g.digest = ?8 AND g.scope = 'list' AND g.session_hash = s.token_hash
                 AND g.list_id = l.id AND g.used_at IS NULL AND g.expires_at > ?7
             ))
             AND EXISTS (
               SELECT 1 FROM items AS i WHERE i.list_id = l.id
                 AND (i.checked = 1 OR i.bought > 0 OR i.unavailable = 1)
             )
         ), ?7`,
      ).bind(
        idempotencyKey,
        fingerprint,
        listId,
        auth.session.tokenHash,
        expectedRevision,
        round,
        now,
        access.listGrantDigest ?? '',
      ),
      c.env.DB.prepare(
        `DELETE FROM items
         WHERE list_id = ?1
           AND ((target IS NULL AND checked = 1) OR (target IS NOT NULL AND bought = target))`,
      ).bind(listId),
      c.env.DB.prepare(
        `UPDATE items
         SET target = CASE WHEN target IS NOT NULL THEN target - bought ELSE NULL END,
             bought = 0, unavailable = 0, revision = revision + 1
         WHERE list_id = ?1 AND (bought > 0 OR unavailable = 1)`,
      ).bind(listId),
      c.env.DB.prepare(
        `UPDATE lists
         SET revision = revision + 1, round = round + 1, modified_at = ?2,
             expires_at = CASE WHEN retention_days IS NULL THEN NULL ELSE ?2 + retention_days * 86400 END
         WHERE id = ?1`,
      ).bind(listId, now),
      c.env.DB.prepare(
        `UPDATE instance SET public_rev = public_rev + 1
         WHERE id = 1 AND EXISTS (SELECT 1 FROM lists WHERE id = ?1 AND privacy = 'ordinary')`,
      ).bind(listId),
    ]);
  } catch {
    // Re-read receipt to see if concurrent identical request succeeded
    const afterReceipt = await c.env.DB.prepare(
      'SELECT request_hash, scope_id FROM receipts WHERE request_id = ?1',
    )
      .bind(idempotencyKey)
      .first<{ request_hash: string; scope_id: string }>();
    if (afterReceipt) {
      if (afterReceipt.request_hash === fingerprint && afterReceipt.scope_id === listId) {
        return c.json({ committed: true, idempotent: true, requestId: idempotencyKey });
      }
      return apiError(c, 409, ErrorCode.KEY_REUSED);
    }

    // Check whether list changed or had no changes
    const freshList = await c.env.DB.prepare(
      'SELECT revision, round, expires_at FROM lists WHERE id = ?1',
    )
      .bind(listId)
      .first<{ revision: number; round: number; expires_at: number | null }>();
    if (!freshList || isExpired(freshList.expires_at, now)) {
      return apiError(c, 404, ErrorCode.RESOURCE_UNAVAILABLE);
    }
    if (freshList.revision !== expectedRevision || freshList.round !== round) {
      return apiError(c, 409, ErrorCode.REVIEW_REQUIRED);
    }
    return c.json({ committed: false, noChange: true });
  }

  return c.json({ committed: true, requestId: idempotencyKey });
});
