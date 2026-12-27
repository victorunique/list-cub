import { Hono } from 'hono';
import { z } from 'zod';
import { ErrorCode } from '../../contracts/index.js';
import {
  TRANSFER_FORMAT,
  TRANSFER_VERSION,
  UNTITLED_ITEM_NAME,
  formatMilli,
  parseQuantityToMilli,
  validateTransferDocument,
  type TransferDocumentV1,
  type TransferListV1,
} from '../../domain/index.js';
import { requireSession } from '../auth.js';
import { computeRequestFingerprint, randomId } from '../crypto.js';
import { apiError } from '../http.js';
import type { AppVariables, Env } from '../types.js';

export const transferRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

const exportRequestSchema = z.object({
  listIds: z.array(z.string().min(1).max(64)).min(1).max(100),
});

const importSingleListSchema = z.object({
  jobKey: z.string().min(8).max(64),
  listIndex: z.number().int().min(0).max(500),
  overrideName: z.string().trim().min(1).max(120).optional(),
  document: z.unknown(),
});

/**
 * POST /api/v1/transfer/export
 * Whitelisted JSON v1 export for any signed-in family user.
 */
transferRoutes.post('/transfer/export', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const parsed = exportRequestSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const now = c.get('now');
  const { listIds } = parsed.data;
  const exportedLists: TransferListV1[] = [];
  let untitledTotal = 0;

  for (const listId of listIds) {
    const list = await c.env.DB.prepare(
      `SELECT id, name, retention_days, modified_at, expires_at
       FROM lists
       WHERE id = ?1 AND (expires_at IS NULL OR expires_at > ?2)`,
    )
      .bind(listId, now)
      .first<{
        id: string;
        name: string;
        retention_days: number | null;
        modified_at: number;
        expires_at: number | null;
      }>();

    if (!list) {
      return apiError(c, 404, ErrorCode.RESOURCE_UNAVAILABLE);
    }

    const items = await c.env.DB.prepare(
      `SELECT name, is_untitled, note, unit, target, bought, checked, unavailable
       FROM items
       WHERE list_id = ?1
       ORDER BY position ASC, id ASC`,
    )
      .bind(list.id)
      .all<{
        name: string;
        is_untitled: number;
        note: string | null;
        unit: string | null;
        target: number | null;
        bought: number;
        checked: number;
        unavailable: number;
      }>();

    const mappedItems = items.results.map((item) => {
      if (item.is_untitled === 1 || item.name === UNTITLED_ITEM_NAME) {
        untitledTotal += 1;
      }
      return {
        name: item.name,
        note: item.note,
        quantity: item.target !== null ? formatMilli(item.target) : null,
        unit: item.unit,
        bought: item.target !== null ? formatMilli(item.bought) : null,
        checked: item.target === null ? item.checked === 1 : false,
        unavailable: item.unavailable === 1,
      };
    });

    exportedLists.push({
      name: list.name,
      private: false,
      retentionDays: list.retention_days,
      modifiedAt: new Date(list.modified_at * 1000).toISOString(),
      items: mappedItems,
    });
  }

  const doc: TransferDocumentV1 = {
    format: TRANSFER_FORMAT,
    version: TRANSFER_VERSION,
    exportedAt: new Date(now * 1000).toISOString(),
    lists: exportedLists,
  };

  return c.json({
    document: doc,
    untitledCount: untitledTotal,
  });
});

/**
 * POST /api/v1/transfer/import/validate
 */
transferRoutes.post('/transfer/import/validate', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const rawText = await c.req.text();
  const rawByteLength = new TextEncoder().encode(rawText).byteLength;
  let json: unknown;
  try {
    json = JSON.parse(rawText);
  } catch {
    return apiError(c, 400, ErrorCode.INVALID_INPUT, {
      details: { message: 'Malformed JSON file.' },
    });
  }

  const now = c.get('now');
  const validation = validateTransferDocument(json, now, rawByteLength);
  if (!validation.ok) {
    return apiError(c, 422, ErrorCode.INVALID_INPUT, {
      details: { message: validation.error },
    });
  }

  const existing = await c.env.DB.prepare(
    `SELECT name FROM lists WHERE expires_at IS NULL OR expires_at > ?1`,
  )
    .bind(now)
    .all<{ name: string }>();
  const existingNames = new Set(existing.results.map((r) => r.name.trim().toLowerCase()));

  const preview = validation.validatedLists.map((v) => ({
    index: v.index,
    name: v.list.name,
    itemCount: v.list.items.length,
    retentionDays: v.list.retentionDays,
    modifiedAt: v.list.modifiedAt,
    expired: v.expired,
    duplicateName: existingNames.has(v.list.name.trim().toLowerCase()),
    untitledCount: v.untitledCount,
  }));

  return c.json({
    valid: true,
    lists: preview,
  });
});

/**
 * POST /api/v1/transfer/import
 */
transferRoutes.post('/transfer/import', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const parsed = importSingleListSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const now = c.get('now');
  const { jobKey, listIndex, overrideName, document } = parsed.data;
  const validation = validateTransferDocument(document, now);
  if (!validation.ok) {
    return apiError(c, 422, ErrorCode.INVALID_INPUT, {
      details: { message: validation.error },
    });
  }

  const target = validation.validatedLists.find((v) => v.index === listIndex);
  if (!target) {
    return apiError(c, 400, ErrorCode.INVALID_INPUT);
  }

  if (target.expired) {
    return c.json({ status: 'skipped_expired', index: listIndex });
  }

  const finalName = (overrideName ?? target.list.name).trim();
  if (!finalName) {
    return apiError(c, 400, ErrorCode.INVALID_INPUT);
  }

  const requestId = `imp:${jobKey}:${listIndex}`;
  const fingerprint = await computeRequestFingerprint(
    c.env.ACCESS_PASSCODE,
    'import_list',
    requestId,
    { finalName, itemCount: target.list.items.length },
  );

  const existingReceipt = await c.env.DB.prepare(
    'SELECT request_hash FROM receipts WHERE request_id = ?1',
  )
    .bind(requestId)
    .first<{ request_hash: string }>();

  if (existingReceipt) {
    if (existingReceipt.request_hash === fingerprint) {
      return c.json({ status: 'already_imported', index: listIndex });
    }
    return apiError(c, 409, ErrorCode.KEY_REUSED);
  }

  const clash = await c.env.DB.prepare(
    `SELECT id FROM lists
     WHERE lower(trim(name)) = lower(trim(?1))
       AND (expires_at IS NULL OR expires_at > ?2)`,
  )
    .bind(finalName, now)
    .first();
  if (clash) {
    return apiError(c, 409, ErrorCode.DUPLICATE_ITEMS, {
      details: { message: 'A list with this name already exists. Choose a new name.' },
    });
  }

  const newListId = randomId('lst');
  const maxSortRow = await c.env.DB.prepare(
    'SELECT COALESCE(MAX(sort_order), 0) AS max_sort FROM lists',
  ).first<{ max_sort: number }>();
  const sortOrder = (maxSortRow?.max_sort ?? 0) + 10;

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `INSERT INTO receipts (request_id, request_hash, scope_id, accepted, committed_at)
       VALUES (?1, ?2, ?3, 1, ?4)`,
    ).bind(requestId, fingerprint, newListId, now),
    c.env.DB.prepare(
      `INSERT INTO lists (id, name, privacy, revision, round, retention_days, modified_at, expires_at, created_at, sort_order)
       VALUES (?1, ?2, 'ordinary', 1, 1, ?3, ?4, ?5, ?6, ?7)`,
    ).bind(
      newListId,
      finalName,
      target.list.retentionDays,
      target.modifiedAtSec,
      target.expiresAtSec,
      now,
      sortOrder,
    ),
    c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'),
  ];

  for (let i = 0; i < target.list.items.length; i++) {
    const item = target.list.items[i]!;
    const itemId = randomId('itm');
    const targetMilli = item.quantity !== null ? parseQuantityToMilli(item.quantity) : null;
    const boughtMilli =
      item.quantity !== null && item.bought !== null
        ? parseQuantityToMilli(item.bought, { allowZero: true })
        : null;

    const targetVal = targetMilli && targetMilli.ok ? targetMilli.value : null;
    const boughtVal = targetVal !== null && boughtMilli && boughtMilli.ok ? boughtMilli.value : 0;
    const checkedVal = targetVal === null && item.checked ? 1 : 0;
    const isUntitled = item.name === UNTITLED_ITEM_NAME ? 1 : 0;

    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO items (id, list_id, name, is_untitled, note, unit, target, bought, checked, unavailable, position, revision)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 1)`,
      ).bind(
        itemId,
        newListId,
        item.name,
        isUntitled,
        item.note,
        item.unit,
        targetVal,
        boughtVal,
        checkedVal,
        item.unavailable ? 1 : 0,
        (i + 1) * 1000,
      ),
    );
  }

  await c.env.DB.batch(stmts);
  return c.json({ status: 'imported', index: listIndex, listId: newListId }, 201);
});
