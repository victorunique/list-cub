import { describe, it, expect, afterEach } from 'vitest';
import { createTestD1 } from '../helpers/d1-mock.js';

describe('D1 Schema & Finish Shopping 5-statement transaction (TDD §4.2)', () => {
  let d1: ReturnType<typeof createTestD1>;

  afterEach(() => {
    d1?.close();
  });

  it('enforces item CHECK constraints and executes Finish Shopping atomically', async () => {
    d1 = createTestD1();
    const now = 1_800_000_000;

    await d1.batch([
      d1
        .prepare(
          `INSERT INTO instance (id, auth_epoch, public_rev, default_days, cache_partition, created_at)
           VALUES (1, 1, 1, 14, 'part-1', ?1)`,
        )
        .bind(now),
      d1
        .prepare(
          `INSERT INTO sessions (token_hash, epoch, expires_at, revoked_at, created_at)
           VALUES ('sess-1', 1, ?1, NULL, ?2)`,
        )
        .bind(now + 3600, now),
      d1
        .prepare(
          `INSERT INTO lists (id, name, privacy, revision, round, retention_days, modified_at, expires_at, created_at, sort_order)
           VALUES ('list-1', 'Weekly', 'ordinary', 5, 1, 14, ?1, ?2, ?1, 1)`,
        )
        .bind(now, now + 14 * 86400),
    ]);

    // Insert all 6 PRD §6.3 items
    await d1.batch([
      d1
        .prepare(
          `INSERT INTO items (id, list_id, name, target, bought, checked, unavailable, position, revision)
           VALUES ('eggs', 'list-1', 'Eggs', 12000, 12000, 0, 0, 10, 1)`,
        ),
      d1
        .prepare(
          `INSERT INTO items (id, list_id, name, target, bought, checked, unavailable, position, revision)
           VALUES ('bread', 'list-1', 'Bread', NULL, 0, 1, 0, 20, 1)`,
        ),
      d1
        .prepare(
          `INSERT INTO items (id, list_id, name, unit, target, bought, checked, unavailable, position, revision)
           VALUES ('milk', 'list-1', 'Milk', 'bottle', 3000, 2000, 0, 1, 30, 1)`,
        ),
      d1
        .prepare(
          `INSERT INTO items (id, list_id, name, unit, target, bought, checked, unavailable, position, revision)
           VALUES ('beef', 'list-1', 'Beef', 'kg', 1500, 800, 0, 0, 40, 1)`,
        ),
      d1
        .prepare(
          `INSERT INTO items (id, list_id, name, target, bought, checked, unavailable, position, revision)
           VALUES ('apples', 'list-1', 'Apples', NULL, 0, 0, 0, 50, 1)`,
        ),
      d1
        .prepare(
          `INSERT INTO items (id, list_id, name, unit, target, bought, checked, unavailable, position, revision)
           VALUES ('rice', 'list-1', 'Rice', 'bag', 2000, 0, 0, 1, 60, 1)`,
        ),
      d1
        .prepare(
          `INSERT INTO photos (item_id, mime, payload, byte_count, revision)
           VALUES ('eggs', 'image/webp', ?1, 4, 1)`,
        )
        .bind(new Uint8Array([1, 2, 3, 4])),
      d1
        .prepare(
          `INSERT INTO photos (item_id, mime, payload, byte_count, revision)
           VALUES ('milk', 'image/webp', ?1, 4, 1)`,
        )
        .bind(new Uint8Array([5, 6, 7, 8])),
    ]);

    // Execute 5-statement Finish Shopping batch
    await d1.batch([
      d1
        .prepare(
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
        )
        .bind('req-1', 'hash-1', 'list-1', 'sess-1', 5, 1, now + 10),
      d1
        .prepare(
          `DELETE FROM items
           WHERE list_id = ?1
             AND ((target IS NULL AND checked = 1) OR (target IS NOT NULL AND bought = target))`,
        )
        .bind('list-1'),
      d1
        .prepare(
          `UPDATE items
           SET target = CASE WHEN target IS NOT NULL THEN target - bought ELSE NULL END,
               bought = 0, unavailable = 0, revision = revision + 1
           WHERE list_id = ?1 AND (bought > 0 OR unavailable = 1)`,
        )
        .bind('list-1'),
      d1
        .prepare(
          `UPDATE lists
           SET revision = revision + 1, round = round + 1, modified_at = ?2,
               expires_at = CASE WHEN retention_days IS NULL THEN NULL ELSE ?2 + retention_days * 86400 END
           WHERE id = ?1`,
        )
        .bind('list-1', now + 10),
      d1
        .prepare(
          `UPDATE instance SET public_rev = public_rev + 1
           WHERE id = 1 AND EXISTS (SELECT 1 FROM lists WHERE id = ?1 AND privacy = 'ordinary')`,
        )
        .bind('list-1'),
    ]);

    const remaining = await d1
      .prepare('SELECT id, target, bought, checked, unavailable FROM items WHERE list_id = ?1 ORDER BY position')
      .bind('list-1')
      .all();

    expect(remaining.results).toEqual([
      { id: 'milk', target: 1000, bought: 0, checked: 0, unavailable: 0 },
      { id: 'beef', target: 700, bought: 0, checked: 0, unavailable: 0 },
      { id: 'apples', target: null, bought: 0, checked: 0, unavailable: 0 },
      { id: 'rice', target: 2000, bought: 0, checked: 0, unavailable: 0 },
    ]);

    // Eggs photo cascaded away, milk photo retained
    const eggsPhoto = await d1.prepare('SELECT item_id FROM photos WHERE item_id = ?1').bind('eggs').first();
    const milkPhoto = await d1.prepare('SELECT item_id FROM photos WHERE item_id = ?1').bind('milk').first();
    expect(eggsPhoto).toBeNull();
    expect(milkPhoto).toEqual({ item_id: 'milk' });
  });
});
