import { sqliteTable, text, integer, blob, index } from 'drizzle-orm/sqlite-core';

export const instanceTable = sqliteTable('instance', {
  id: integer('id').primaryKey(),
  authEpoch: integer('auth_epoch').notNull().default(1),
  publicRev: integer('public_rev').notNull().default(1),
  defaultDays: integer('default_days').default(14),
  cachePartition: text('cache_partition').notNull(),
  passcodeFingerprint: text('passcode_fingerprint'),
  createdAt: integer('created_at').notNull(),
});

export const credentialsTable = sqliteTable('credentials', {
  kind: text('kind').primaryKey(), // 'access' | 'admin' | 'recovery'
  salt: text('salt'),
  verifier: text('verifier').notNull(),
  schemeVersion: integer('scheme_version'),
  generation: integer('generation').notNull().default(1),
});

export const sessionsTable = sqliteTable(
  'sessions',
  {
    tokenHash: text('token_hash').primaryKey(),
    epoch: integer('epoch').notNull(),
    expiresAt: integer('expires_at').notNull(),
    revokedAt: integer('revoked_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('idx_sessions_expires_at').on(t.expiresAt)],
);

export const grantsTable = sqliteTable(
  'grants',
  {
    digest: text('digest').primaryKey(),
    sessionHash: text('session_hash')
      .notNull()
      .references(() => sessionsTable.tokenHash, { onDelete: 'cascade' }),
    scope: text('scope').notNull(), // 'admin' | 'list' | 'action'
    action: text('action'),
    listId: text('list_id').references(() => listsTable.id, { onDelete: 'cascade' }),
    pinRev: integer('pin_rev'),
    expiresAt: integer('expires_at').notNull(),
    usedAt: integer('used_at'),
  },
  (t) => [index('idx_grants_expires_at').on(t.expiresAt)],
);

export const attemptsTable = sqliteTable(
  'attempts',
  {
    bucket: text('bucket').primaryKey(),
    failures: integer('failures').notNull().default(0),
    windowStart: integer('window_start').notNull(),
    blockedUntil: integer('blocked_until').notNull().default(0),
  },
  (t) => [index('idx_attempts_window').on(t.windowStart)],
);

export const listsTable = sqliteTable(
  'lists',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    privacy: text('privacy').notNull(), // 'ordinary' | 'private'
    revision: integer('revision').notNull().default(1),
    round: integer('round').notNull().default(1),
    retentionDays: integer('retention_days'),
    modifiedAt: integer('modified_at').notNull(),
    expiresAt: integer('expires_at'),
    createdAt: integer('created_at').notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (t) => [index('idx_lists_expires_at').on(t.expiresAt)],
);

export const listPinsTable = sqliteTable('list_pins', {
  listId: text('list_id')
    .primaryKey()
    .references(() => listsTable.id, { onDelete: 'cascade' }),
  salt: text('salt').notNull(),
  verifier: text('verifier').notNull(),
  schemeVersion: integer('scheme_version').notNull(),
  pinRev: integer('pin_rev').notNull().default(1),
});

export const itemsTable = sqliteTable(
  'items',
  {
    id: text('id').primaryKey(),
    listId: text('list_id')
      .notNull()
      .references(() => listsTable.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    isUntitled: integer('is_untitled').notNull().default(0),
    note: text('note'),
    unit: text('unit'),
    target: integer('target'), // milli-units or NULL
    bought: integer('bought').notNull().default(0), // milli-units
    checked: integer('checked').notNull().default(0), // 0 or 1
    unavailable: integer('unavailable').notNull().default(0), // 0 or 1
    position: integer('position').notNull().default(0),
    revision: integer('revision').notNull().default(1),
  },
  (t) => [index('idx_items_list_pos').on(t.listId, t.position, t.id)],
);

export const photosTable = sqliteTable('photos', {
  itemId: text('item_id')
    .primaryKey()
    .references(() => itemsTable.id, { onDelete: 'cascade' }),
  mime: text('mime').notNull(),
  payload: blob('payload', { mode: 'buffer' }).notNull(),
  byteCount: integer('byte_count').notNull(),
  revision: integer('revision').notNull().default(1),
});

export const audiosTable = sqliteTable('audios', {
  itemId: text('item_id')
    .primaryKey()
    .references(() => itemsTable.id, { onDelete: 'cascade' }),
  mime: text('mime').notNull(),
  payload: blob('payload', { mode: 'buffer' }).notNull(),
  byteCount: integer('byte_count').notNull(),
  durationMs: integer('duration_ms').notNull().default(0),
  revision: integer('revision').notNull().default(1),
});

export const receiptsTable = sqliteTable(
  'receipts',
  {
    requestId: text('request_id').primaryKey(),
    requestHash: text('request_hash').notNull(),
    scopeId: text('scope_id').notNull(),
    accepted: integer('accepted').notNull(),
    committedAt: integer('committed_at').notNull(),
  },
  (t) => [index('idx_receipts_committed_at').on(t.committedAt)],
);
