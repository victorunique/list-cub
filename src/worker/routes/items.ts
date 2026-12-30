import { Hono } from 'hono';
import {
  ErrorCode,
  batchCreateItemsSchema,
  createItemInputSchema,
  reorderItemsSchema,
  updateItemSchema,
  updateProgressSchema,
} from '../../contracts/index.js';
import {
  computeExpiresAt,
  formatMilli,
  formatUntitledItemName,
  parseQuantityToMilli,
  validateBoughtMilli,
} from '../../domain/index.js';
import { requireSession } from '../auth.js';
import { computeRequestFingerprint, randomId } from '../crypto.js';
import { apiError } from '../http.js';
import type { AppVariables, Env } from '../types.js';
import { mapItemRowToDto, requireAccessibleList } from './lists.js';

export const itemsRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

const MAX_PHOTO_BYTES = 512 * 1024; // 512 KiB hard limit (TDD §7.2)
const MAX_AUDIO_BYTES = 512 * 1024; // 512 KiB hard limit (60s @ 32kbps ≈ 240 KiB)
const MAX_AUDIO_DURATION_MS = 60_000; // 1 minute hard cap

/**
 * Inspect magic bytes to verify uploaded audio is genuine MP4/M4A, WebM, Ogg, WAV, or MP3.
 */
function detectAudioMime(
  bytes: Uint8Array,
): 'audio/mp4' | 'audio/webm' | 'audio/ogg' | 'audio/wav' | 'audio/mpeg' | null {
  if (bytes.length < 12) return null;
  // MP4 / M4A: ....ftyp at bytes 4..7
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return 'audio/mp4';
  }
  // WebM / EBML: 1A 45 DF A3
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return 'audio/webm';
  }
  // Ogg: OggS
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    return 'audio/ogg';
  }
  // WAV: RIFF....WAVE
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    return 'audio/wav';
  }
  // MP3: ID3 tag or MPEG frame sync
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
    (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)
  ) {
    return 'audio/mpeg';
  }
  return null;
}

function parseDurationMs(raw: string | null | undefined): number {
  if (!raw) return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(MAX_AUDIO_DURATION_MS, Math.round(n));
}

/**
 * Inspect magic bytes to verify uploaded photo is genuine WebP, JPEG, or PNG.
 * Rejects SVG, HTML, scripts, and spoofed Content-Type headers.
 */
function detectPhotoMime(bytes: Uint8Array): 'image/webp' | 'image/jpeg' | 'image/png' | null {
  if (bytes.length < 12) return null;
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

/**
 * POST /api/v1/lists/:id/items
 * Creates a single item using a stable client or server ID (idempotent retry safe).
 */
itemsRoutes.post('/lists/:id/items', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const access = await requireAccessibleList(c, listId);
  if ('error' in access) return access.error;

  const parsed = createItemInputSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const data = parsed.data;
  let targetMilli: number | null = null;
  if (data.quantity !== undefined && data.quantity !== null && data.quantity.trim() !== '') {
    const q = parseQuantityToMilli(data.quantity);
    if (!q.ok) return apiError(c, 422, ErrorCode.INVALID_QUANTITY);
    targetMilli = q.value;
  }

  const itemId = data.id ?? randomId('itm');
  const existing = await c.env.DB.prepare(
    `SELECT i.id, i.list_id, i.name, i.is_untitled, i.note, i.unit, i.target, i.bought, i.checked, i.unavailable, i.position, i.revision, p.revision AS photo_revision
     FROM items AS i LEFT JOIN photos AS p ON p.item_id = i.id
     WHERE i.id = ?1 AND i.list_id = ?2`,
  )
    .bind(itemId, listId)
    .first<any>();

  if (existing) {
    return c.json({ item: mapItemRowToDto(existing), idempotent: true }, 200);
  }

  const maxPos = await c.env.DB.prepare(
    'SELECT COALESCE(MAX(position), 0) AS mp FROM items WHERE list_id = ?1',
  )
    .bind(listId)
    .first<{ mp: number }>();
  const position = (maxPos?.mp ?? 0) + 1000;
  const now = c.get('now');
  const nextExpiresAt = computeExpiresAt(now, access.list.retention_days);

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `INSERT INTO items (id, list_id, name, is_untitled, note, unit, target, bought, checked, unavailable, position, revision)
       VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6, 0, 0, 0, ?7, 1)`,
    ).bind(
      itemId,
      listId,
      data.name,
      data.note ?? null,
      data.unit ?? null,
      targetMilli,
      position,
    ),
    c.env.DB.prepare(
      `UPDATE lists SET revision = revision + 1, modified_at = ?2, expires_at = ?3 WHERE id = ?1`,
    ).bind(listId, now, nextExpiresAt),
  ];

  stmts.push(c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'));

  await c.env.DB.batch(stmts);

  return c.json(
    {
      item: {
        id: itemId,
        listId,
        name: data.name,
        isUntitled: false,
        note: data.note ?? null,
        unit: data.unit ?? null,
        quantity: targetMilli !== null ? formatMilli(targetMilli) : null,
        bought: targetMilli !== null ? '0' : null,
        checked: false,
        unavailable: false,
        position,
        revision: 1,
        hasPhoto: false,
        photoRevision: null,
      },
    },
    201,
  );
});

/**
 * POST /api/v1/lists/:id/items/batch
 * Batch creation preserving order; reports per-item outcome and deduplicates retries by stable ID.
 */
itemsRoutes.post('/lists/:id/items/batch', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const access = await requireAccessibleList(c, listId);
  if ('error' in access) return access.error;

  const parsed = batchCreateItemsSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const maxPosRow = await c.env.DB.prepare(
    'SELECT COALESCE(MAX(position), 0) AS mp FROM items WHERE list_id = ?1',
  )
    .bind(listId)
    .first<{ mp: number }>();
  let nextPos = (maxPosRow?.mp ?? 0) + 1000;
  const now = c.get('now');
  const nextExpiresAt = computeExpiresAt(now, access.list.retention_days);

  const results: Array<{ index: number; id: string; status: 'created' | 'exists' | 'failed'; error?: string }> = [];
  const insertStmts: D1PreparedStatement[] = [];

  for (let i = 0; i < parsed.data.items.length; i++) {
    const entry = parsed.data.items[i]!;
    const itemId = entry.id ?? randomId('itm');
    let targetMilli: number | null = null;
    if (entry.quantity !== undefined && entry.quantity !== null && entry.quantity.trim() !== '') {
      const q = parseQuantityToMilli(entry.quantity);
      if (!q.ok) {
        results.push({ index: i, id: itemId, status: 'failed', error: ErrorCode.INVALID_QUANTITY });
        continue;
      }
      targetMilli = q.value;
    }

    const exists = await c.env.DB.prepare('SELECT id FROM items WHERE id = ?1 AND list_id = ?2')
      .bind(itemId, listId)
      .first();
    if (exists) {
      results.push({ index: i, id: itemId, status: 'exists' });
      continue;
    }

    insertStmts.push(
      c.env.DB.prepare(
        `INSERT INTO items (id, list_id, name, is_untitled, note, unit, target, bought, checked, unavailable, position, revision)
         VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6, 0, 0, 0, ?7, 1)`,
      ).bind(
        itemId,
        listId,
        entry.name,
        entry.note ?? null,
        entry.unit ?? null,
        targetMilli,
        nextPos,
      ),
    );
    nextPos += 1000;
    results.push({ index: i, id: itemId, status: 'created' });
  }

  if (insertStmts.length > 0) {
    insertStmts.push(
      c.env.DB.prepare(
        'UPDATE lists SET revision = revision + 1, modified_at = ?2, expires_at = ?3 WHERE id = ?1',
      ).bind(listId, now, nextExpiresAt),
    );
    insertStmts.push(c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'));
    await c.env.DB.batch(insertStmts);
  }

  return c.json({ results }, 201);
});

/**
 * POST /api/v1/lists/:id/items/photo
 * Multipart creation of a photo-only (or named+photo) item in a single atomic batch.
 */
itemsRoutes.post('/lists/:id/items/photo', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const access = await requireAccessibleList(c, listId);
  if ('error' in access) return access.error;

  const formData = await c.req.formData().catch(() => null);
  if (!formData) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const file = formData.get('photo');
  if (!(file instanceof File)) {
    return apiError(c, 400, ErrorCode.INVALID_INPUT);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_PHOTO_BYTES) {
    return apiError(c, 413, ErrorCode.PHOTO_TOO_LARGE);
  }
  const detectedMime = detectPhotoMime(bytes);
  if (!detectedMime) {
    return apiError(c, 415, ErrorCode.UNSUPPORTED_MEDIA);
  }

  const rawName = String(formData.get('name') ?? '').trim();
  const isUntitled = rawName.length === 0;
  const itemName = isUntitled
    ? formatUntitledItemName(new Date(c.get('now') * 1000))
    : rawName.slice(0, 200);
  const rawNote = formData.get('note') ? String(formData.get('note')).slice(0, 500) : null;
  const rawUnit = formData.get('unit') ? String(formData.get('unit')).trim().slice(0, 40) || null : null;
  const rawQty = formData.get('quantity') ? String(formData.get('quantity')).trim() : '';

  let targetMilli: number | null = null;
  if (rawQty) {
    const q = parseQuantityToMilli(rawQty);
    if (!q.ok) return apiError(c, 422, ErrorCode.INVALID_QUANTITY);
    targetMilli = q.value;
  }

  const itemId = String(formData.get('id') ?? '').trim() || randomId('itm');
  const maxPos = await c.env.DB.prepare(
    'SELECT COALESCE(MAX(position), 0) AS mp FROM items WHERE list_id = ?1',
  )
    .bind(listId)
    .first<{ mp: number }>();
  const position = (maxPos?.mp ?? 0) + 1000;
  const now = c.get('now');
  const nextExpiresAt = computeExpiresAt(now, access.list.retention_days);

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `INSERT INTO items (id, list_id, name, is_untitled, note, unit, target, bought, checked, unavailable, position, revision)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, 0, ?8, 1)`,
    ).bind(
      itemId,
      listId,
      itemName,
      isUntitled ? 1 : 0,
      rawNote,
      rawUnit,
      targetMilli,
      position,
    ),
    c.env.DB.prepare(
      `INSERT INTO photos (item_id, mime, payload, byte_count, revision)
       VALUES (?1, ?2, ?3, ?4, 1)`,
    ).bind(itemId, detectedMime, bytes, bytes.byteLength),
    c.env.DB.prepare(
      'UPDATE lists SET revision = revision + 1, modified_at = ?2, expires_at = ?3 WHERE id = ?1',
    ).bind(listId, now, nextExpiresAt),
  ];

  stmts.push(c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'));

  await c.env.DB.batch(stmts);
  return c.json(
    {
      item: {
        id: itemId,
        listId,
        name: itemName,
        isUntitled,
        note: rawNote,
        unit: rawUnit,
        quantity: targetMilli !== null ? formatMilli(targetMilli) : null,
        bought: targetMilli !== null ? '0' : null,
        checked: false,
        unavailable: false,
        position,
        revision: 1,
        hasPhoto: true,
        photoRevision: 1,
      },
    },
    201,
  );
});

/**
 * PATCH /api/v1/lists/:id/items/:itemId
 * Edits item details. Protects existing bought progress when target shrinks, is removed, or unit changes (FR-ITEM-03).
 */
itemsRoutes.patch('/lists/:id/items/:itemId', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const itemId = c.req.param('itemId');
  const access = await requireAccessibleList(c, listId);
  if ('error' in access) return access.error;

  const parsed = updateItemSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const data = parsed.data;
  if (data.round !== access.list.round) {
    return apiError(c, 409, ErrorCode.ROUND_CHANGED);
  }

  const current = await c.env.DB.prepare(
    `SELECT id, list_id, name, is_untitled, note, unit, target, bought, checked, unavailable, position, revision
     FROM items WHERE id = ?1 AND list_id = ?2`,
  )
    .bind(itemId, listId)
    .first<any>();

  if (!current) return apiError(c, 404, ErrorCode.RESOURCE_UNAVAILABLE);
  if (current.revision !== data.baseItemRevision) {
    return apiError(c, 409, ErrorCode.ITEM_CHANGED);
  }

  const nextName = data.name !== undefined ? data.name : current.name;
  const nextIsUntitled = data.name !== undefined ? 0 : current.is_untitled;
  const nextNote = data.note !== undefined ? data.note : current.note;
  const nextUnit = data.unit !== undefined ? (data.unit?.trim() || null) : current.unit;

  let nextTarget: number | null = current.target;
  if (data.quantity !== undefined) {
    if (data.quantity === null || data.quantity.trim() === '') {
      nextTarget = null;
    } else {
      const q = parseQuantityToMilli(data.quantity);
      if (!q.ok) return apiError(c, 422, ErrorCode.INVALID_QUANTITY);
      nextTarget = q.value;
    }
  }

  let nextBought: number = current.bought;
  let nextChecked: number = current.checked;
  let nextUnavailable: number = current.unavailable;

  const hadProgress = current.bought > 0 || current.checked === 1;
  const targetShrank = nextTarget !== null && current.target !== null && nextTarget < current.bought;
  const targetRemovedWithProgress = current.target !== null && nextTarget === null && current.bought > 0;
  const targetAddedWithChecked = current.target === null && nextTarget !== null && current.checked === 1;
  const unitChangedWithProgress = nextUnit !== current.unit && hadProgress;

  if (targetShrank || targetRemovedWithProgress || targetAddedWithChecked || unitChangedWithProgress) {
    if (!data.confirmProgressAdjustment) {
      return apiError(c, 409, ErrorCode.PROGRESS_ADJUSTMENT_REQUIRED, {
        details: {
          currentBought: current.target !== null ? formatMilli(current.bought) : null,
          currentChecked: current.checked === 1,
          currentUnit: current.unit,
        },
      });
    }
    if (nextTarget === null) {
      nextBought = 0;
      nextChecked = data.adjustedChecked ? 1 : 0;
    } else {
      nextChecked = 0;
      if (data.adjustedBought !== undefined && data.adjustedBought !== null && data.adjustedBought.trim() !== '') {
        const ab = parseQuantityToMilli(data.adjustedBought, { allowZero: true });
        if (!ab.ok || !validateBoughtMilli(ab.value, nextTarget)) {
          return apiError(c, 422, ErrorCode.INVALID_QUANTITY);
        }
        nextBought = ab.value;
      } else {
        nextBought = Math.min(current.bought, nextTarget);
      }
    }
  } else if (nextTarget === null) {
    nextBought = 0;
  } else if (current.target === null && nextTarget !== null) {
    nextBought = 0;
    nextChecked = 0;
  }

  // Clear unavailable if item is now purchased
  const nowPurchased = nextTarget === null ? nextChecked === 1 : nextBought >= nextTarget;
  if (nowPurchased) {
    nextUnavailable = 0;
  }

  const unchanged =
    nextName === current.name &&
    nextIsUntitled === current.is_untitled &&
    nextNote === current.note &&
    nextUnit === current.unit &&
    nextTarget === current.target &&
    nextBought === current.bought &&
    nextChecked === current.checked &&
    nextUnavailable === current.unavailable;

  if (unchanged) {
    const photoRow = await c.env.DB.prepare('SELECT revision FROM photos WHERE item_id = ?1')
      .bind(itemId)
      .first<{ revision: number }>();
    return c.json({
      item: mapItemRowToDto({ ...current, photo_revision: photoRow?.revision ?? null }),
    });
  }

  const now = c.get('now');
  const nextExpiresAt = computeExpiresAt(now, access.list.retention_days);
  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `UPDATE items
       SET name = ?1, is_untitled = ?2, note = ?3, unit = ?4, target = ?5,
           bought = ?6, checked = ?7, unavailable = ?8, revision = revision + 1
       WHERE id = ?9 AND list_id = ?10 AND revision = ?11`,
    ).bind(
      nextName,
      nextIsUntitled,
      nextNote,
      nextUnit,
      nextTarget,
      nextBought,
      nextChecked,
      nextUnavailable,
      itemId,
      listId,
      current.revision,
    ),
    c.env.DB.prepare(
      'UPDATE lists SET revision = revision + 1, modified_at = ?2, expires_at = ?3 WHERE id = ?1',
    ).bind(listId, now, nextExpiresAt),
  ];

  stmts.push(c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'));

  const res = await c.env.DB.batch(stmts);
  if ((res[0]?.meta.changes ?? 0) !== 1) {
    return apiError(c, 409, ErrorCode.ITEM_CHANGED);
  }

  const photoRow = await c.env.DB.prepare('SELECT revision FROM photos WHERE item_id = ?1')
    .bind(itemId)
    .first<{ revision: number }>();

  return c.json({
    item: mapItemRowToDto({
      ...current,
      name: nextName,
      is_untitled: nextIsUntitled,
      note: nextNote,
      unit: nextUnit,
      target: nextTarget,
      bought: nextBought,
      checked: nextChecked,
      unavailable: nextUnavailable,
      revision: current.revision + 1,
      photo_revision: photoRow?.revision ?? null,
    }),
  });
});

/**
 * DELETE /api/v1/lists/:id/items/:itemId
 */
itemsRoutes.delete('/lists/:id/items/:itemId', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const itemId = c.req.param('itemId');
  const access = await requireAccessibleList(c, listId);
  if ('error' in access) return access.error;

  const now = c.get('now');
  const nextExpiresAt = computeExpiresAt(now, access.list.retention_days);
  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare('DELETE FROM items WHERE id = ?1 AND list_id = ?2').bind(itemId, listId),
    c.env.DB.prepare(
      'UPDATE lists SET revision = revision + 1, modified_at = ?2, expires_at = ?3 WHERE id = ?1',
    ).bind(listId, now, nextExpiresAt),
  ];
  stmts.push(c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'));
  const res = await c.env.DB.batch(stmts);
  if ((res[0]?.meta.changes ?? 0) !== 1) {
    return apiError(c, 404, ErrorCode.RESOURCE_UNAVAILABLE);
  }
  return c.body(null, 204);
});

/**
 * PUT /api/v1/lists/:id/items/:itemId/progress
 * Updates absolute bought/checked/unavailable state with optimistic locking & idempotency.
 */
itemsRoutes.put('/lists/:id/items/:itemId/progress', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const itemId = c.req.param('itemId');
  const access = await requireAccessibleList(c, listId);
  if ('error' in access) return access.error;

  const parsed = updateProgressSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const data = parsed.data;
  if (data.bought !== undefined && data.checked !== undefined) {
    return apiError(c, 400, ErrorCode.INVALID_INPUT);
  }

  const idempotencyKey = c.req.header('idempotency-key')?.trim();
  const fingerprint = idempotencyKey
    ? await computeRequestFingerprint(c.env.ACCESS_PASSCODE, 'item_progress', `${listId}:${itemId}`, data)
    : null;

  if (idempotencyKey && fingerprint) {
    const receipt = await c.env.DB.prepare(
      'SELECT request_hash, scope_id FROM receipts WHERE request_id = ?1',
    )
      .bind(idempotencyKey)
      .first<{ request_hash: string; scope_id: string }>();
    if (receipt) {
      if (receipt.request_hash === fingerprint && receipt.scope_id === `${listId}:${itemId}`) {
        const fresh = await c.env.DB.prepare(
          `SELECT i.*, p.revision AS photo_revision FROM items AS i LEFT JOIN photos AS p ON p.item_id = i.id WHERE i.id = ?1 AND i.list_id = ?2`,
        )
          .bind(itemId, listId)
          .first<any>();
        return c.json({
          item: fresh ? mapItemRowToDto(fresh) : null,
          idempotent: true,
        });
      }
      return apiError(c, 409, ErrorCode.KEY_REUSED);
    }
  }

  if (data.round !== access.list.round) {
    return apiError(c, 409, ErrorCode.ROUND_CHANGED);
  }

  const current = await c.env.DB.prepare(
    `SELECT i.*, p.revision AS photo_revision FROM items AS i LEFT JOIN photos AS p ON p.item_id = i.id WHERE i.id = ?1 AND i.list_id = ?2`,
  )
    .bind(itemId, listId)
    .first<any>();

  if (!current) return apiError(c, 404, ErrorCode.RESOURCE_UNAVAILABLE);
  if (current.revision !== data.baseItemRevision) {
    return apiError(c, 409, ErrorCode.ITEM_CHANGED);
  }

  let nextBought: number = current.bought;
  let nextChecked: number = current.checked;
  let nextUnavailable: number = current.unavailable;

  if (current.target === null) {
    if (data.bought !== undefined) {
      return apiError(c, 422, ErrorCode.INVALID_QUANTITY);
    }
    if (data.checked !== undefined) {
      nextChecked = data.checked ? 1 : 0;
    }
  } else {
    if (data.checked !== undefined) {
      return apiError(c, 422, ErrorCode.INVALID_QUANTITY);
    }
    if (data.bought !== undefined) {
      const parsedBought = parseQuantityToMilli(data.bought, { allowZero: true });
      if (!parsedBought.ok || !validateBoughtMilli(parsedBought.value, current.target)) {
        return apiError(c, 422, ErrorCode.INVALID_QUANTITY);
      }
      nextBought = parsedBought.value;
    }
  }

  // Offline replay never alters unavailable flag directly; completing clears unavailable automatically
  if (!data.offlineReplay && data.unavailable !== undefined) {
    nextUnavailable = data.unavailable ? 1 : 0;
  }

  const purchased = current.target === null ? nextChecked === 1 : nextBought >= current.target;
  if (purchased) {
    nextUnavailable = 0;
  }

  const unchanged =
    nextBought === current.bought &&
    nextChecked === current.checked &&
    nextUnavailable === current.unavailable;

  if (unchanged) {
    return c.json({ item: mapItemRowToDto(current) });
  }

  const now = c.get('now');
  const nextExpiresAt = computeExpiresAt(now, access.list.retention_days);
  const stmts: D1PreparedStatement[] = [];

  if (idempotencyKey && fingerprint) {
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO receipts (request_id, request_hash, scope_id, accepted, committed_at)
         SELECT ?1, ?2, ?3, EXISTS (
           SELECT 1 FROM items WHERE id = ?4 AND list_id = ?5 AND revision = ?6
         ), ?7`,
      ).bind(idempotencyKey, fingerprint, `${listId}:${itemId}`, itemId, listId, current.revision, now),
    );
  }

  stmts.push(
    c.env.DB.prepare(
      `UPDATE items SET bought = ?1, checked = ?2, unavailable = ?3, revision = revision + 1
       WHERE id = ?4 AND list_id = ?5 AND revision = ?6`,
    ).bind(nextBought, nextChecked, nextUnavailable, itemId, listId, current.revision),
    c.env.DB.prepare(
      'UPDATE lists SET revision = revision + 1, modified_at = ?2, expires_at = ?3 WHERE id = ?1',
    ).bind(listId, now, nextExpiresAt),
  );

  stmts.push(c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'));

  try {
    const res = await c.env.DB.batch(stmts);
    const updateIdx = idempotencyKey && fingerprint ? 1 : 0;
    if ((res[updateIdx]?.meta.changes ?? 0) !== 1) {
      return apiError(c, 409, ErrorCode.ITEM_CHANGED);
    }
  } catch {
    return apiError(c, 409, ErrorCode.ITEM_CHANGED);
  }

  return c.json({
    item: mapItemRowToDto({
      ...current,
      bought: nextBought,
      checked: nextChecked,
      unavailable: nextUnavailable,
      revision: current.revision + 1,
    }),
  });
});

/**
 * PUT /api/v1/lists/:id/order
 * Reorders all items in the list atomically after validating exact ID set membership.
 */
itemsRoutes.put('/lists/:id/order', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const access = await requireAccessibleList(c, listId);
  if ('error' in access) return access.error;

  const parsed = reorderItemsSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  if (parsed.data.expectedRevision !== access.list.revision) {
    return apiError(c, 409, ErrorCode.ITEM_CHANGED);
  }

  const currentRows = await c.env.DB.prepare(
    'SELECT id FROM items WHERE list_id = ?1 ORDER BY position ASC, id ASC',
  )
    .bind(listId)
    .all<{ id: string }>();

  const existingIds = currentRows.results.map((r) => r.id);
  const incomingIds = parsed.data.itemIds;

  if (existingIds.length !== incomingIds.length) {
    return apiError(c, 409, ErrorCode.ITEM_CHANGED);
  }
  const existingSet = new Set(existingIds);
  const incomingSet = new Set(incomingIds);
  if (incomingSet.size !== existingSet.size || incomingIds.some((id) => !existingSet.has(id))) {
    return apiError(c, 400, ErrorCode.INVALID_INPUT);
  }

  // No-op if order did not change (do not extend retention!)
  const orderChanged = existingIds.some((id, idx) => id !== incomingIds[idx]);
  if (!orderChanged) {
    return c.json({ revision: access.list.revision });
  }

  const now = c.get('now');
  const nextExpiresAt = computeExpiresAt(now, access.list.retention_days);
  const stmts: D1PreparedStatement[] = incomingIds.map((id, idx) =>
    c.env.DB.prepare('UPDATE items SET position = ?1 WHERE id = ?2 AND list_id = ?3').bind(
      (idx + 1) * 1000,
      id,
      listId,
    ),
  );
  stmts.push(
    c.env.DB.prepare(
      'UPDATE lists SET revision = revision + 1, modified_at = ?2, expires_at = ?3 WHERE id = ?1 AND revision = ?4',
    ).bind(listId, now, nextExpiresAt, access.list.revision),
  );
  stmts.push(c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'));

  await c.env.DB.batch(stmts);
  return c.json({ revision: access.list.revision + 1 });
});

/**
 * GET /api/v1/lists/:id/items/:itemId/photo
 * Streams private photo bytes after enforcing list access & expiry.
 */
itemsRoutes.get('/lists/:id/items/:itemId/photo', async (c) => {
  const auth = await requireSession(c);
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const itemId = c.req.param('itemId');
  const access = await requireAccessibleList(c, listId);
  if ('error' in access) return access.error;

  const row = await c.env.DB.prepare(
    `SELECT p.mime, p.payload
     FROM photos AS p
     JOIN items AS i ON i.id = p.item_id
     WHERE p.item_id = ?1 AND i.list_id = ?2`,
  )
    .bind(itemId, listId)
    .first<{ mime: string; payload: ArrayBuffer | Uint8Array | number[] }>();

  if (!row) return apiError(c, 404, ErrorCode.RESOURCE_UNAVAILABLE);

  // D1 Worker bindings may return BLOB as number[] or Uint8Array or ArrayBuffer (TDD §7.2)
  const bytes =
    row.payload instanceof Uint8Array
      ? row.payload
      : row.payload instanceof ArrayBuffer
        ? new Uint8Array(row.payload)
        : new Uint8Array(row.payload);

  return new Response(bytes.slice().buffer, {
    status: 200,
    headers: {
      'Content-Type': row.mime,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'inline',
    },
  });
});

/**
 * PUT /api/v1/lists/:id/items/:itemId/photo
 * Uploads or replaces compressed photo binary (<= 512 KiB, verified magic bytes).
 */
itemsRoutes.put('/lists/:id/items/:itemId/photo', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const itemId = c.req.param('itemId');
  const access = await requireAccessibleList(c, listId);
  if ('error' in access) return access.error;

  const item = await c.env.DB.prepare(
    'SELECT id, revision FROM items WHERE id = ?1 AND list_id = ?2',
  )
    .bind(itemId, listId)
    .first<{ id: string; revision: number }>();
  if (!item) return apiError(c, 404, ErrorCode.RESOURCE_UNAVAILABLE);

  const rawBuf = await c.req.arrayBuffer();
  const bytes = new Uint8Array(rawBuf);
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_PHOTO_BYTES) {
    return apiError(c, 413, ErrorCode.PHOTO_TOO_LARGE);
  }
  const mime = detectPhotoMime(bytes);
  if (!mime) {
    return apiError(c, 415, ErrorCode.UNSUPPORTED_MEDIA);
  }

  const now = c.get('now');
  const nextExpiresAt = computeExpiresAt(now, access.list.retention_days);
  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `INSERT INTO photos (item_id, mime, payload, byte_count, revision)
       VALUES (?1, ?2, ?3, ?4, 1)
       ON CONFLICT(item_id) DO UPDATE SET
         mime = excluded.mime,
         payload = excluded.payload,
         byte_count = excluded.byte_count,
         revision = photos.revision + 1`,
    ).bind(itemId, mime, bytes, bytes.byteLength),
    c.env.DB.prepare(
      'UPDATE items SET revision = revision + 1 WHERE id = ?1 AND list_id = ?2',
    ).bind(itemId, listId),
    c.env.DB.prepare(
      'UPDATE lists SET revision = revision + 1, modified_at = ?2, expires_at = ?3 WHERE id = ?1',
    ).bind(listId, now, nextExpiresAt),
  ];
  stmts.push(c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'));

  await c.env.DB.batch(stmts);
  const photo = await c.env.DB.prepare('SELECT revision FROM photos WHERE item_id = ?1')
    .bind(itemId)
    .first<{ revision: number }>();

  return c.json({
    itemId,
    itemRevision: item.revision + 1,
    photoRevision: photo?.revision ?? 1,
    mime,
    byteCount: bytes.byteLength,
  });
});

/**
 * DELETE /api/v1/lists/:id/items/:itemId/photo
 * Removes item photo. Refuses to remove photo from a photo-only Untitled item until named or deleted (FR-PHOTO-01).
 */
itemsRoutes.delete('/lists/:id/items/:itemId/photo', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const itemId = c.req.param('itemId');
  const access = await requireAccessibleList(c, listId);
  if ('error' in access) return access.error;

  const item = await c.env.DB.prepare(
    'SELECT id, is_untitled, revision FROM items WHERE id = ?1 AND list_id = ?2',
  )
    .bind(itemId, listId)
    .first<{ id: string; is_untitled: number; revision: number }>();
  if (!item) return apiError(c, 404, ErrorCode.RESOURCE_UNAVAILABLE);

  if (item.is_untitled === 1) {
    const hasAudioRow = await c.env.DB.prepare('SELECT item_id FROM audios WHERE item_id = ?1')
      .bind(itemId)
      .first();
    if (!hasAudioRow) {
      return apiError(c, 409, ErrorCode.INVALID_INPUT, {
        details: { reason: 'UNTITLED_REQUIRES_NAME_OR_DELETE' },
      });
    }
  }

  const now = c.get('now');
  const nextExpiresAt = computeExpiresAt(now, access.list.retention_days);
  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare('DELETE FROM photos WHERE item_id = ?1').bind(itemId),
    c.env.DB.prepare(
      'UPDATE items SET revision = revision + 1 WHERE id = ?1 AND list_id = ?2',
    ).bind(itemId, listId),
    c.env.DB.prepare(
      'UPDATE lists SET revision = revision + 1, modified_at = ?2, expires_at = ?3 WHERE id = ?1',
    ).bind(listId, now, nextExpiresAt),
  ];
  stmts.push(c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'));

  await c.env.DB.batch(stmts);
  return c.body(null, 204);
});

/**
 * POST /api/v1/lists/:id/items/audio
 * Multipart creation of a voice-note (or named+audio) item in a single atomic batch.
 */
itemsRoutes.post('/lists/:id/items/audio', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const access = await requireAccessibleList(c, listId);
  if ('error' in access) return access.error;

  const formData = await c.req.formData().catch(() => null);
  if (!formData) return apiError(c, 400, ErrorCode.INVALID_INPUT);

  const file = formData.get('audio');
  if (!(file instanceof File)) {
    return apiError(c, 400, ErrorCode.INVALID_INPUT);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_AUDIO_BYTES) {
    return apiError(c, 413, ErrorCode.PHOTO_TOO_LARGE, {
      details: { message: 'Voice note is too large (limit 512 KiB / 1 minute).' },
    });
  }
  const detectedMime = detectAudioMime(bytes);
  if (!detectedMime) {
    return apiError(c, 415, ErrorCode.UNSUPPORTED_MEDIA, {
      details: { message: 'Unsupported audio format.' },
    });
  }

  const durationMs = parseDurationMs(
    formData.get('durationMs') ? String(formData.get('durationMs')) : null,
  );
  const rawName = String(formData.get('name') ?? '').trim();
  const isUntitled = rawName.length === 0;
  const itemName = isUntitled
    ? formatUntitledItemName(new Date(c.get('now') * 1000))
    : rawName.slice(0, 200);
  const rawNote = formData.get('note') ? String(formData.get('note')).slice(0, 500) : null;
  const rawUnit = formData.get('unit') ? String(formData.get('unit')).trim().slice(0, 40) || null : null;
  const rawQty = formData.get('quantity') ? String(formData.get('quantity')).trim() : '';

  let targetMilli: number | null = null;
  if (rawQty) {
    const q = parseQuantityToMilli(rawQty);
    if (!q.ok) return apiError(c, 422, ErrorCode.INVALID_QUANTITY);
    targetMilli = q.value;
  }

  const itemId = String(formData.get('id') ?? '').trim() || randomId('itm');
  const maxPos = await c.env.DB.prepare(
    'SELECT COALESCE(MAX(position), 0) AS mp FROM items WHERE list_id = ?1',
  )
    .bind(listId)
    .first<{ mp: number }>();
  const position = (maxPos?.mp ?? 0) + 1000;
  const now = c.get('now');
  const nextExpiresAt = computeExpiresAt(now, access.list.retention_days);

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `INSERT INTO items (id, list_id, name, is_untitled, note, unit, target, bought, checked, unavailable, position, revision)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, 0, ?8, 1)`,
    ).bind(
      itemId,
      listId,
      itemName,
      isUntitled ? 1 : 0,
      rawNote,
      rawUnit,
      targetMilli,
      position,
    ),
    c.env.DB.prepare(
      `INSERT INTO audios (item_id, mime, payload, byte_count, duration_ms, revision)
       VALUES (?1, ?2, ?3, ?4, ?5, 1)`,
    ).bind(itemId, detectedMime, bytes, bytes.byteLength, durationMs),
    c.env.DB.prepare(
      'UPDATE lists SET revision = revision + 1, modified_at = ?2, expires_at = ?3 WHERE id = ?1',
    ).bind(listId, now, nextExpiresAt),
    c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'),
  ];

  await c.env.DB.batch(stmts);
  return c.json(
    {
      item: {
        id: itemId,
        listId,
        name: itemName,
        isUntitled,
        note: rawNote,
        unit: rawUnit,
        quantity: targetMilli !== null ? formatMilli(targetMilli) : null,
        bought: targetMilli !== null ? '0' : null,
        checked: false,
        unavailable: false,
        position,
        revision: 1,
        hasPhoto: false,
        photoRevision: null,
        hasAudio: true,
        audioRevision: 1,
        audioDurationMs: durationMs,
      },
    },
    201,
  );
});

/**
 * GET /api/v1/lists/:id/items/:itemId/audio
 * Streams private voice-note bytes after enforcing list access & expiry.
 */
itemsRoutes.get('/lists/:id/items/:itemId/audio', async (c) => {
  const auth = await requireSession(c);
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const itemId = c.req.param('itemId');
  const access = await requireAccessibleList(c, listId);
  if ('error' in access) return access.error;

  const row = await c.env.DB.prepare(
    `SELECT a.mime, a.payload
     FROM audios AS a
     JOIN items AS i ON i.id = a.item_id
     WHERE a.item_id = ?1 AND i.list_id = ?2`,
  )
    .bind(itemId, listId)
    .first<{ mime: string; payload: ArrayBuffer | Uint8Array | number[] }>();

  if (!row) return apiError(c, 404, ErrorCode.RESOURCE_UNAVAILABLE);

  const bytes =
    row.payload instanceof Uint8Array
      ? row.payload
      : row.payload instanceof ArrayBuffer
        ? new Uint8Array(row.payload)
        : new Uint8Array(row.payload);

  return new Response(bytes.slice().buffer, {
    status: 200,
    headers: {
      'Content-Type': row.mime,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'inline',
    },
  });
});

/**
 * PUT /api/v1/lists/:id/items/:itemId/audio
 * Uploads or replaces voice-note audio binary (<= 512 KiB, <= 60s, verified magic bytes).
 */
itemsRoutes.put('/lists/:id/items/:itemId/audio', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const itemId = c.req.param('itemId');
  const access = await requireAccessibleList(c, listId);
  if ('error' in access) return access.error;

  const item = await c.env.DB.prepare(
    'SELECT id, revision FROM items WHERE id = ?1 AND list_id = ?2',
  )
    .bind(itemId, listId)
    .first<{ id: string; revision: number }>();
  if (!item) return apiError(c, 404, ErrorCode.RESOURCE_UNAVAILABLE);

  const rawBuf = await c.req.arrayBuffer();
  const bytes = new Uint8Array(rawBuf);
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_AUDIO_BYTES) {
    return apiError(c, 413, ErrorCode.PHOTO_TOO_LARGE, {
      details: { message: 'Voice note is too large (limit 512 KiB / 1 minute).' },
    });
  }
  const mime = detectAudioMime(bytes);
  if (!mime) {
    return apiError(c, 415, ErrorCode.UNSUPPORTED_MEDIA, {
      details: { message: 'Unsupported audio format.' },
    });
  }

  const durationMs = parseDurationMs(c.req.header('x-audio-duration-ms'));
  const now = c.get('now');
  const nextExpiresAt = computeExpiresAt(now, access.list.retention_days);
  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `INSERT INTO audios (item_id, mime, payload, byte_count, duration_ms, revision)
       VALUES (?1, ?2, ?3, ?4, ?5, 1)
       ON CONFLICT(item_id) DO UPDATE SET
         mime = excluded.mime,
         payload = excluded.payload,
         byte_count = excluded.byte_count,
         duration_ms = excluded.duration_ms,
         revision = audios.revision + 1`,
    ).bind(itemId, mime, bytes, bytes.byteLength, durationMs),
    c.env.DB.prepare(
      'UPDATE items SET revision = revision + 1 WHERE id = ?1 AND list_id = ?2',
    ).bind(itemId, listId),
    c.env.DB.prepare(
      'UPDATE lists SET revision = revision + 1, modified_at = ?2, expires_at = ?3 WHERE id = ?1',
    ).bind(listId, now, nextExpiresAt),
    c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'),
  ];

  await c.env.DB.batch(stmts);
  const audio = await c.env.DB.prepare(
    'SELECT revision, duration_ms FROM audios WHERE item_id = ?1',
  )
    .bind(itemId)
    .first<{ revision: number; duration_ms: number }>();

  return c.json({
    itemId,
    itemRevision: item.revision + 1,
    audioRevision: audio?.revision ?? 1,
    audioDurationMs: audio?.duration_ms ?? durationMs,
    mime,
    byteCount: bytes.byteLength,
  });
});

/**
 * DELETE /api/v1/lists/:id/items/:itemId/audio
 * Removes item audio. Refuses to remove audio from an untitled audio-only item until named or deleted.
 */
itemsRoutes.delete('/lists/:id/items/:itemId/audio', async (c) => {
  const auth = await requireSession(c, { requireCsrf: true });
  if ('error' in auth) return auth.error;

  const listId = c.req.param('id');
  const itemId = c.req.param('itemId');
  const access = await requireAccessibleList(c, listId);
  if ('error' in access) return access.error;

  const item = await c.env.DB.prepare(
    'SELECT id, is_untitled, revision FROM items WHERE id = ?1 AND list_id = ?2',
  )
    .bind(itemId, listId)
    .first<{ id: string; is_untitled: number; revision: number }>();
  if (!item) return apiError(c, 404, ErrorCode.RESOURCE_UNAVAILABLE);

  if (item.is_untitled === 1) {
    const hasPhotoRow = await c.env.DB.prepare('SELECT item_id FROM photos WHERE item_id = ?1')
      .bind(itemId)
      .first();
    if (!hasPhotoRow) {
      return apiError(c, 409, ErrorCode.INVALID_INPUT, {
        details: { reason: 'UNTITLED_REQUIRES_NAME_OR_DELETE' },
      });
    }
  }

  const now = c.get('now');
  const nextExpiresAt = computeExpiresAt(now, access.list.retention_days);
  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare('DELETE FROM audios WHERE item_id = ?1').bind(itemId),
    c.env.DB.prepare(
      'UPDATE items SET revision = revision + 1 WHERE id = ?1 AND list_id = ?2',
    ).bind(itemId, listId),
    c.env.DB.prepare(
      'UPDATE lists SET revision = revision + 1, modified_at = ?2, expires_at = ?3 WHERE id = ?1',
    ).bind(listId, now, nextExpiresAt),
    c.env.DB.prepare('UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1'),
  ];

  await c.env.DB.batch(stmts);
  return c.body(null, 204);
});
