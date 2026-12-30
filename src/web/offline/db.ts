import type { ListDirectoryEntry, ListSnapshotDto } from '@contracts/index';
import type { ConflictMarker, OfflineOpSnapshot } from '@domain/index';

/**
 * Partitioned IndexedDB store for local-first ordinary lists, sync baselines,
 * dirty tracking, and conflict markers.
 * INVARIANT: Private lists, PINs, salts, derived keys, and auth grants MUST NEVER be stored here.
 */

const DB_NAME = 'listcub_offline_v1';
const DB_VERSION = 3;

export interface QueuedProgressOp extends OfflineOpSnapshot {
  partition: string;
  state: 'queued' | 'sending' | 'conflict' | 'failed';
  createdAt: number;
  conflictServerItem?: {
    id: string;
    revision: number;
    target: number | null;
    bought: number;
    checked: boolean;
    unavailable: boolean;
  };
  conflictKind?: 'progress' | 'round_or_target';
}

export interface ListSyncState {
  key: string; // `${partition}:${listId}`
  partition: string;
  listId: string;
  dirty: boolean;
  pendingCount: number;
  bumpedRound: boolean;
  conflicts: Record<string, ConflictMarker>;
  updatedAt: number;
}

export interface StoredMediaRecord {
  key: string; // `${partition}:${listId}:${itemId}:${kind}`
  partition: string;
  listId: string;
  itemId: string;
  kind: 'photo' | 'audio';
  action: 'put' | 'delete';
  pendingUpload: boolean;
  blob?: Blob;
  mime?: string;
  durationMs?: number;
  updatedAt: number;
}

interface StoredMeta {
  key: string;
  value: unknown;
}

interface StoredListRecord {
  key: string; // `${partition}:${listId}`
  partition: string;
  listId: string;
  snapshot: ListSnapshotDto;
  savedAt: number;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('lists')) {
        const store = db.createObjectStore('lists', { keyPath: 'key' });
        store.createIndex('by_partition', 'partition', { unique: false });
      }
      if (!db.objectStoreNames.contains('queue')) {
        const store = db.createObjectStore('queue', { keyPath: 'opId' });
        store.createIndex('by_partition', 'partition', { unique: false });
      }
      if (!db.objectStoreNames.contains('baselines')) {
        const store = db.createObjectStore('baselines', { keyPath: 'key' });
        store.createIndex('by_partition', 'partition', { unique: false });
      }
      if (!db.objectStoreNames.contains('sync_state')) {
        const store = db.createObjectStore('sync_state', { keyPath: 'key' });
        store.createIndex('by_partition', 'partition', { unique: false });
      }
      if (!db.objectStoreNames.contains('media')) {
        const store = db.createObjectStore('media', { keyPath: 'key' });
        store.createIndex('by_partition', 'partition', { unique: false });
        store.createIndex('by_list', 'listId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB unavailable'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function reqPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

export async function saveOrdinaryDirectory(
  partition: string,
  entries: ListDirectoryEntry[],
): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put({ key: `dir:${partition}`, value: entries } satisfies StoredMeta);
    await txDone(tx);
  } finally {
    db.close();
  }
}

export async function loadOrdinaryDirectory(partition: string): Promise<ListDirectoryEntry[] | null> {
  const db = await openDb();
  try {
    const tx = db.transaction('meta', 'readonly');
    const row = (await reqPromise(tx.objectStore('meta').get(`dir:${partition}`))) as StoredMeta | undefined;
    return (row?.value as ListDirectoryEntry[] | undefined) ?? null;
  } finally {
    db.close();
  }
}

export async function saveOrdinaryListSnapshot(
  partition: string,
  snapshot: ListSnapshotDto,
): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction('lists', 'readwrite');
    tx.objectStore('lists').put({
      key: `${partition}:${snapshot.id}`,
      partition,
      listId: snapshot.id,
      snapshot,
      savedAt: Date.now(),
    } satisfies StoredListRecord);
    await txDone(tx);
  } finally {
    db.close();
  }
}

export async function loadOrdinaryListSnapshot(
  partition: string,
  listId: string,
): Promise<ListSnapshotDto | null> {
  const db = await openDb();
  try {
    const tx = db.transaction('lists', 'readonly');
    const row = (await reqPromise(tx.objectStore('lists').get(`${partition}:${listId}`))) as
      | StoredListRecord
      | undefined;
    return row?.snapshot ?? null;
  } finally {
    db.close();
  }
}

export async function loadBaselineSnapshot(
  partition: string,
  listId: string,
): Promise<ListSnapshotDto | null> {
  const db = await openDb();
  try {
    const tx = db.transaction('baselines', 'readonly');
    const row = (await reqPromise(tx.objectStore('baselines').get(`${partition}:${listId}`))) as
      | StoredListRecord
      | undefined;
    return row?.snapshot ?? null;
  } finally {
    db.close();
  }
}

export async function loadListSyncState(
  partition: string,
  listId: string,
): Promise<ListSyncState | null> {
  const db = await openDb();
  try {
    const tx = db.transaction('sync_state', 'readonly');
    const row = (await reqPromise(tx.objectStore('sync_state').get(`${partition}:${listId}`))) as
      | ListSyncState
      | undefined;
    return row ?? null;
  } finally {
    db.close();
  }
}

export async function loadAllSyncStates(partition: string): Promise<ListSyncState[]> {
  const db = await openDb();
  try {
    const tx = db.transaction('sync_state', 'readonly');
    const rows = (await reqPromise(
      tx.objectStore('sync_state').index('by_partition').getAll(partition),
    )) as ListSyncState[];
    return rows;
  } finally {
    db.close();
  }
}

/**
 * Atomically save a local edit to `lists` and mark `sync_state` dirty.
 */
export async function saveLocalListEdit(
  partition: string,
  updatedSnapshot: ListSnapshotDto,
  options: {
    incrementPending?: boolean;
    bumpedRound?: boolean;
    conflicts?: Record<string, ConflictMarker>;
  } = {},
): Promise<ListSyncState> {
  const db = await openDb();
  const key = `${partition}:${updatedSnapshot.id}`;
  try {
    const tx = db.transaction(['lists', 'sync_state'], 'readwrite');
    tx.objectStore('lists').put({
      key,
      partition,
      listId: updatedSnapshot.id,
      snapshot: updatedSnapshot,
      savedAt: Date.now(),
    } satisfies StoredListRecord);

    const syncStore = tx.objectStore('sync_state');
    const existing = (await reqPromise(syncStore.get(key))) as ListSyncState | undefined;
    const nextState: ListSyncState = {
      key,
      partition,
      listId: updatedSnapshot.id,
      dirty: true,
      pendingCount: (existing?.pendingCount ?? 0) + (options.incrementPending === false ? 0 : 1),
      bumpedRound: (existing?.bumpedRound ?? false) || !!options.bumpedRound,
      conflicts: options.conflicts ?? existing?.conflicts ?? {},
      updatedAt: Date.now(),
    };
    syncStore.put(nextState);
    await txDone(tx);
    return nextState;
  } finally {
    db.close();
  }
}

/**
 * Atomically persist the authoritative server snapshot after Sync (or initial fetch),
 * updating both `lists` and `baselines` and clearing the dirty flag.
 */
export async function commitSyncedList(
  partition: string,
  serverSnapshot: ListSnapshotDto,
  conflicts: Record<string, ConflictMarker>,
): Promise<ListSyncState> {
  const db = await openDb();
  const key = `${partition}:${serverSnapshot.id}`;
  const now = Date.now();
  try {
    const tx = db.transaction(['lists', 'baselines', 'sync_state'], 'readwrite');
    const rec: StoredListRecord = {
      key,
      partition,
      listId: serverSnapshot.id,
      snapshot: serverSnapshot,
      savedAt: now,
    };
    tx.objectStore('lists').put(rec);
    tx.objectStore('baselines').put(rec);

    const nextState: ListSyncState = {
      key,
      partition,
      listId: serverSnapshot.id,
      dirty: false,
      pendingCount: 0,
      bumpedRound: false,
      conflicts,
      updatedAt: now,
    };
    tx.objectStore('sync_state').put(nextState);
    await txDone(tx);
    return nextState;
  } finally {
    db.close();
  }
}

/**
 * Update only the conflict markers for a list (e.g., when user clicks Keep on a conflict item).
 */
export async function updateListConflicts(
  partition: string,
  listId: string,
  conflicts: Record<string, ConflictMarker>,
): Promise<void> {
  const db = await openDb();
  const key = `${partition}:${listId}`;
  try {
    const tx = db.transaction('sync_state', 'readwrite');
    const store = tx.objectStore('sync_state');
    const existing = (await reqPromise(store.get(key))) as ListSyncState | undefined;
    store.put({
      key,
      partition,
      listId,
      dirty: existing?.dirty ?? false,
      pendingCount: existing?.pendingCount ?? 0,
      bumpedRound: existing?.bumpedRound ?? false,
      conflicts,
      updatedAt: Date.now(),
    } satisfies ListSyncState);
    await txDone(tx);
  } finally {
    db.close();
  }
}

export async function deleteOrdinaryListSnapshot(partition: string, listId: string): Promise<void> {
  const db = await openDb();
  const key = `${partition}:${listId}`;
  try {
    const tx = db.transaction(['lists', 'baselines', 'sync_state', 'media'], 'readwrite');
    tx.objectStore('lists').delete(key);
    tx.objectStore('baselines').delete(key);
    tx.objectStore('sync_state').delete(key);
    const mediaStore = tx.objectStore('media');
    const listMedia = (await reqPromise(mediaStore.index('by_list').getAll(listId))) as StoredMediaRecord[];
    for (const m of listMedia) {
      if (m.partition === partition) mediaStore.delete(m.key);
    }
    await txDone(tx);
  } finally {
    db.close();
  }
}

export function mediaKey(
  partition: string,
  listId: string,
  itemId: string,
  kind: 'photo' | 'audio',
): string {
  return `${partition}:${listId}:${itemId}:${kind}`;
}

export async function saveLocalMedia(
  record: Omit<StoredMediaRecord, 'key' | 'updatedAt'>,
): Promise<StoredMediaRecord> {
  const db = await openDb();
  const full: StoredMediaRecord = {
    ...record,
    key: mediaKey(record.partition, record.listId, record.itemId, record.kind),
    updatedAt: Date.now(),
  };
  try {
    const tx = db.transaction('media', 'readwrite');
    tx.objectStore('media').put(full);
    await txDone(tx);
    return full;
  } finally {
    db.close();
  }
}

export async function loadLocalMedia(
  partition: string,
  listId: string,
  itemId: string,
  kind: 'photo' | 'audio',
): Promise<StoredMediaRecord | null> {
  const db = await openDb();
  try {
    const tx = db.transaction('media', 'readonly');
    const row = (await reqPromise(
      tx.objectStore('media').get(mediaKey(partition, listId, itemId, kind)),
    )) as StoredMediaRecord | undefined;
    return row ?? null;
  } finally {
    db.close();
  }
}

export async function loadPendingMediaForList(
  partition: string,
  listId: string,
): Promise<StoredMediaRecord[]> {
  const db = await openDb();
  try {
    const tx = db.transaction('media', 'readonly');
    const rows = (await reqPromise(
      tx.objectStore('media').index('by_list').getAll(listId),
    )) as StoredMediaRecord[];
    return rows.filter((r) => r.partition === partition && r.pendingUpload);
  } finally {
    db.close();
  }
}

export async function loadAllPendingMedia(partition: string): Promise<StoredMediaRecord[]> {
  const db = await openDb();
  try {
    const tx = db.transaction('media', 'readonly');
    const rows = (await reqPromise(
      tx.objectStore('media').index('by_partition').getAll(partition),
    )) as StoredMediaRecord[];
    return rows.filter((r) => r.pendingUpload);
  } finally {
    db.close();
  }
}

export async function markMediaSynced(
  partition: string,
  listId: string,
  itemId: string,
  kind: 'photo' | 'audio',
): Promise<void> {
  const db = await openDb();
  const key = mediaKey(partition, listId, itemId, kind);
  try {
    const tx = db.transaction('media', 'readwrite');
    const store = tx.objectStore('media');
    const existing = (await reqPromise(store.get(key))) as StoredMediaRecord | undefined;
    if (existing) {
      if (existing.action === 'delete') {
        store.delete(key);
      } else {
        store.put({ ...existing, pendingUpload: false, updatedAt: Date.now() });
      }
    }
    await txDone(tx);
  } finally {
    db.close();
  }
}

export async function deleteItemMedia(
  partition: string,
  listId: string,
  itemId: string,
): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction('media', 'readwrite');
    const store = tx.objectStore('media');
    store.delete(mediaKey(partition, listId, itemId, 'photo'));
    store.delete(mediaKey(partition, listId, itemId, 'audio'));
    await txDone(tx);
  } finally {
    db.close();
  }
}

/**
 * Legacy helper preserved for compatibility.
 */
export async function commitOfflineProgressOp(
  partition: string,
  updatedSnapshot: ListSnapshotDto,
  op: QueuedProgressOp,
): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction(['lists', 'queue'], 'readwrite');
    tx.objectStore('lists').put({
      key: `${partition}:${updatedSnapshot.id}`,
      partition,
      listId: updatedSnapshot.id,
      snapshot: updatedSnapshot,
      savedAt: Date.now(),
    } satisfies StoredListRecord);

    const queueStore = tx.objectStore('queue');
    const allOps = (await reqPromise(queueStore.index('by_partition').getAll(partition))) as QueuedProgressOp[];
    const existingQueued = allOps.find(
      (q) => q.listId === op.listId && q.itemId === op.itemId && q.state === 'queued',
    );
    if (existingQueued) {
      queueStore.put({
        ...existingQueued,
        desiredBought: op.desiredBought,
        desiredChecked: op.desiredChecked,
      } satisfies QueuedProgressOp);
    } else {
      queueStore.put(op);
    }
    await txDone(tx);
  } finally {
    db.close();
  }
}

export async function loadQueuedOps(partition: string): Promise<QueuedProgressOp[]> {
  const db = await openDb();
  try {
    const tx = db.transaction('queue', 'readonly');
    const ops = (await reqPromise(tx.objectStore('queue').index('by_partition').getAll(partition))) as QueuedProgressOp[];
    return ops.sort((a, b) => a.createdAt - b.createdAt);
  } finally {
    db.close();
  }
}

export async function updateQueuedOp(op: QueuedProgressOp): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction('queue', 'readwrite');
    tx.objectStore('queue').put(op);
    await txDone(tx);
  } finally {
    db.close();
  }
}

export async function removeQueuedOp(opId: string): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction('queue', 'readwrite');
    tx.objectStore('queue').delete(opId);
    await txDone(tx);
  } finally {
    db.close();
  }
}

export async function setMetaValue(key: string, value: unknown): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put({ key, value } satisfies StoredMeta);
    await txDone(tx);
  } finally {
    db.close();
  }
}

export async function getMetaValue<T>(key: string): Promise<T | null> {
  const db = await openDb();
  try {
    const tx = db.transaction('meta', 'readonly');
    const row = (await reqPromise(tx.objectStore('meta').get(key))) as StoredMeta | undefined;
    return (row?.value as T | undefined) ?? null;
  } finally {
    db.close();
  }
}

/**
 * Clears all business data, media cache & sync state for all partitions (used on Sign Out or revoked session).
 */
export async function clearAllOfflineData(): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction(['meta', 'lists', 'queue', 'baselines', 'sync_state', 'media'], 'readwrite');
    tx.objectStore('meta').clear();
    tx.objectStore('lists').clear();
    tx.objectStore('queue').clear();
    tx.objectStore('baselines').clear();
    tx.objectStore('sync_state').clear();
    tx.objectStore('media').clear();
    await txDone(tx);
  } finally {
    db.close();
  }
}
