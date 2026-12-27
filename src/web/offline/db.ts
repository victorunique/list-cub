import type { ListDirectoryEntry, ListSnapshotDto } from '@contracts/index';
import type { OfflineOpSnapshot } from '@domain/index';

/**
 * Partitioned IndexedDB store for ordinary lists and offline progress outbox (TDD §6.1–6.2).
 * INVARIANT: Private lists, PINs, salts, derived keys, and auth grants MUST NEVER be stored here.
 */

const DB_NAME = 'listcub_offline_v1';
const DB_VERSION = 1;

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
  // Whitelist filter: private entries only keep { id, privacy: 'private' }
  const safeEntries: ListDirectoryEntry[] = entries.map((e) =>
    e.privacy === 'private' ? { id: e.id, privacy: 'private' } : e,
  );
  const db = await openDb();
  try {
    const tx = db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put({ key: `dir:${partition}`, value: safeEntries } satisfies StoredMeta);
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
  if (snapshot.privacy !== 'ordinary') {
    throw new Error('Refusing to persist private list to IndexedDB');
  }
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

export async function deleteOrdinaryListSnapshot(partition: string, listId: string): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction('lists', 'readwrite');
    tx.objectStore('lists').delete(`${partition}:${listId}`);
    await txDone(tx);
  } finally {
    db.close();
  }
}

/**
 * Atomically update the cached ordinary list snapshot AND enqueue the offline progress op
 * in the same IndexedDB transaction (TDD §6.2).
 */
export async function commitOfflineProgressOp(
  partition: string,
  updatedSnapshot: ListSnapshotDto,
  op: QueuedProgressOp,
): Promise<void> {
  if (updatedSnapshot.privacy !== 'ordinary') {
    throw new Error('Refusing to queue offline op for private list');
  }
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

    // Coalesce with an existing unsent 'queued' op for the same item, preserving first baseline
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
 * Clears all business data & queued ops for a partition (used on Sign Out or revoked session).
 */
export async function clearAllOfflineData(): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction(['meta', 'lists', 'queue'], 'readwrite');
    tx.objectStore('meta').clear();
    tx.objectStore('lists').clear();
    tx.objectStore('queue').clear();
    await txDone(tx);
  } finally {
    db.close();
  }
}
