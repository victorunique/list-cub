import { Hono } from 'hono';
import {
  ErrorCode,
  createListSchema,
  deleteListSchema,
  duplicateListSchema,
  finishOrClearSchema,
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
import { requireSession } from '../auth.js';
import { computeRequestFingerprint, randomId } from '../crypto.js';
import { apiError, type AppContext } from '../http.js';
import type { AppVariables, Env } from '../types.js';

export const listsRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

export interface ListRow {
  id: string;
  name: string;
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
 * Load a non-expired list.
 */
export async function requireAccessibleList(
  c: AppContext,
  listId: string,
): Promise<{ list: ListRow } | { error: Response }> {
  const now = c.get('now');
  const list = await c.env.DB.prepare(
    `SELECT id, name, revision, round, retention_days, modified_at, expires_at, created_at, sort_order
     FROM lists
     WHERE id = ?1 AND (expires_at IS NULL OR expires_at > ?2)`,
  )
    .bind(listId, now)
    .first<ListRow>();

  if (!list) {
    return { error: apiError(c, 404, ErrorCode.RESOURCE_UNAVAILABLE) };
  }

  return { list };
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
     WHERE expires_at IS NOT NULL AND expires_at > ?1`,
  )
    .bind(now)
    .first<{ earliest: number | null }>();

  let currentList: SyncResponseDto['currentList'];
  if (listId) {
    const listRes = await requireAccessibleList(c, listId);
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
    earliestExpiry: expRow?.earliest ?? null,
    ...(currentList ? { currentList } : {}),
  };
  return c.json(body);
});

/**
 * GET /api/v1/lists
 */
listsRoutes.get('/lists', async (c) => {
  const auth = await requireSession(c);
  if ('error' in auth) return auth.error;

  const now = c.get('now');
  const rows = await c.env.DB.prepare(
    `SELECT l.id, l.name, l.revision, l.round, l.retention_days, l.modified_at, l.expires_at,
            (SELECT COUNT(*) FROM items AS i WHERE i.list_id = l.id) AS total_count,
            (SELECT COUNT(*) FROM items AS i WHERE i.list_id = l.id
              AND NOT ((i.target IS NULL AND i.checked = 1) OR (i.target IS NOT NULL AND i.bought >= i.target))
            ) AS remaining_count
     FROM lists AS l
     WHERE l.expires_at IS NULL OR l.expires_at > ?1
     ORDER BY l.sort_order ASC, l.created_at ASC, l.id ASC`,
  )
    .bind(now)
    .all<{
      id: string;
      name: string;
      revision: number;
      round: number;
      retention_days: number | null;
      modified_at: number;
      expires_at: number | null;
      total_count: number;
      remaining_count: number;
    }>();

  const entries: ListDirectoryEntry[] = rows.results.map((r) => ({
    id: r.id,
    name: r.name,
    remainingCount: r.remaining_count,
    totalCount: r.total_count,
    revision: r.revision,
    round: r.round,
    retentionDays: r.retention_days,
    modifiedAt: r.modified_at,
    expiresAt: r.expires_at,
  }));

  return c.json({
    publicRev: auth.session.publicRev,
    serverTime: now,
    lists: entries,
  });
});

/**
 * POST /api/v1/lists
 */
listsRoutes.post('/lists', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const parsed = createListSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const data = parsed.data;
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

  try {
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO lists (id, name, privacy, revision, round, retention_days, modified_at, expires_at, created_at, sort_order)
         VALUES (?1, ?2, 'ordinary', 1, 1, ?3, ?4, ?5, ?4, ?6)`,
      ).bind(listId, data.name, retentionDays, now, expiresAt, sortOrder),
      c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'),
    ]);
  } catch {
    const exists = await c.env.DB.prepare('SELECT id FROM lists WHERE id = ?1')
      .bind(listId)
      .first();
    if (exists) {
      return c.json({ id: listId }, 200);
    }
    return apiError(c, 500, ErrorCode.TEMPORARILY_UNAVAILABLE);
  }

  return c.json({ id: listId }, 201);
});

/**
 * GET /api/v1/lists/:id
 */
listsRoutes.get('/lists/:id', async (c) => {
  const auth = await requireSession(c);
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const access = await requireAccessibleList(c, listId);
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
 */
listsRoutes.patch('/lists/:id', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const access = await requireAccessibleList(c, listId);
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

  if (!nameChanged && retentionChanged && isExpired(nextExpiresAt, now) && !data.confirmImmediateExpiry) {
    return apiError(c, 409, ErrorCode.IMMEDIATE_EXPIRY_CONFIRM, {
      details: { expiresAt: nextExpiresAt },
    });
  }

  const res = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE lists
       SET name = ?1, retention_days = ?2, modified_at = ?3, expires_at = ?4, revision = revision + 1
       WHERE id = ?5 AND revision = ?6`,
    ).bind(nextName, nextRetention, nextModifiedAt, nextExpiresAt, list.id, list.revision),
    c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'),
  ]);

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
 */
listsRoutes.post('/lists/:id/duplicate', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const sourceId = c.req.param('id');
  const access = await requireAccessibleList(c, sourceId);
  if ('error' in access) return access.error;

  const parsed = duplicateListSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const { list: source } = access;
  const data = parsed.data;
  const now = c.get('now');
  const targetId = data.targetId ?? randomId('lst');
  const targetExpiresAt = computeExpiresAt(now, source.retention_days);

  const maxSortRow = await c.env.DB.prepare(
    'SELECT COALESCE(MAX(sort_order), 0) AS max_sort FROM lists',
  ).first<{ max_sort: number }>();
  const sortOrder = (maxSortRow?.max_sort ?? 0) + 10;

  const srcItems = await c.env.DB.prepare(
    'SELECT id FROM items WHERE list_id = ?1 ORDER BY position ASC, id ASC',
  )
    .bind(source.id)
    .all<{ id: string }>();

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `INSERT INTO lists (id, name, privacy, revision, round, retention_days, modified_at, expires_at, created_at, sort_order)
       VALUES (?1, ?2, 'ordinary', 1, 1, ?3, ?4, ?5, ?4, ?6)`,
    ).bind(targetId, data.name, source.retention_days, now, targetExpiresAt, sortOrder),
    c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'),
  ];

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
  return c.json({ id: targetId }, 201);
});

/**
 * POST /api/v1/lists/:id/clear
 */
listsRoutes.post('/lists/:id/clear', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const access = await requireAccessibleList(c, listId);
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
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM items WHERE list_id = ?1').bind(list.id),
    c.env.DB.prepare(
      `UPDATE lists
       SET revision = revision + 1, round = round + 1, modified_at = ?2, expires_at = ?3
       WHERE id = ?1 AND revision = ?4 AND round = ?5`,
    ).bind(list.id, now, nextExpiresAt, list.revision, list.round),
    c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'),
  ]);
  return c.json({ cleared: true, revision: list.revision + 1, round: list.round + 1 });
});

/**
 * DELETE /api/v1/lists/:id
 */
listsRoutes.delete('/lists/:id', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const access = await requireAccessibleList(c, listId);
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
 * GET /api/v1/lists/:id/finish-preview
 */
listsRoutes.get('/lists/:id/finish-preview', async (c) => {
  const auth = await requireSession(c);
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const access = await requireAccessibleList(c, listId);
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
 * Executes 5-statement atomic D1 batch with Idempotency-Key receipt.
 */
listsRoutes.post('/lists/:id/finish', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const access = await requireAccessibleList(c, listId);
  if ('error' in access) return access.error;

  const parsed = finishOrClearSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const idempotencyKey = c.req.header('idempotency-key')?.trim() || randomId('fin');
  const fingerprint = await computeRequestFingerprint(
    c.env.ACCESS_PASSCODE,
    'finish_shopping',
    listId,
    parsed.data,
  );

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
      c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'),
    ]);
  } catch {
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
