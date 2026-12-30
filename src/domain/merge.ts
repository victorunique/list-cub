/**
 * Pure 3-way snapshot merge engine for local-first manual Sync.
 *
 * Principle: NEVER lose user data.
 * - Unilateral adds, edits, and deletes propagate cleanly.
 * - Identical concurrent edits converge without conflict.
 * - Divergent concurrent edits (or edit vs. delete) keep BOTH/surviving versions
 *   and return ConflictMarker metadata so the UI can highlight them by color.
 */

export interface MergeableItem {
  id: string;
  listId: string;
  name: string;
  isUntitled: boolean;
  note: string | null;
  unit: string | null;
  quantity: string | null;
  bought: string | null;
  checked: boolean;
  unavailable: boolean;
  position: number;
  revision: number;
  hasPhoto: boolean;
  photoRevision: number | null;
  hasAudio?: boolean;
  audioRevision?: number | null;
  audioDurationMs?: number | null;
}

export interface ConflictMarker {
  groupId: string;
  side: 'local' | 'remote';
  reason: 'both_modified' | 'deleted_remotely' | 'deleted_locally';
}

export interface SyncCreatePayload {
  id: string;
  name: string;
  isUntitled?: boolean;
  note: string | null;
  quantity: string | null;
  unit: string | null;
  bought: string | null;
  checked: boolean;
  unavailable: boolean;
}

export interface SyncUpdatePayload {
  id: string;
  name: string;
  isUntitled?: boolean;
  note: string | null;
  quantity: string | null;
  unit: string | null;
  bought: string | null;
  checked: boolean;
  unavailable: boolean;
}

export interface MergeResult {
  mergedItems: MergeableItem[];
  creates: SyncCreatePayload[];
  updates: SyncUpdatePayload[];
  deletes: string[];
  orderChanged: boolean;
  hasMutations: boolean;
  conflicts: Record<string, ConflictMarker>;
}

/**
 * Compare user-editable item fields (excluding revision/position/photo/audio metadata).
 */
export function itemsContentEqual(a: MergeableItem, b: MergeableItem): boolean {
  return (
    a.name === b.name &&
    a.isUntitled === b.isUntitled &&
    (a.note ?? null) === (b.note ?? null) &&
    (a.unit ?? null) === (b.unit ?? null) &&
    (a.quantity ?? null) === (b.quantity ?? null) &&
    (a.bought ?? null) === (b.bought ?? null) &&
    a.checked === b.checked &&
    a.unavailable === b.unavailable
  );
}

function toCreatePayload(item: MergeableItem): SyncCreatePayload {
  return {
    id: item.id,
    name: item.name,
    isUntitled: item.isUntitled,
    note: item.note,
    quantity: item.quantity,
    unit: item.unit,
    bought: item.bought,
    checked: item.checked,
    unavailable: item.unavailable,
  };
}

function toUpdatePayload(item: MergeableItem): SyncUpdatePayload {
  return {
    id: item.id,
    name: item.name,
    isUntitled: item.isUntitled,
    note: item.note,
    quantity: item.quantity,
    unit: item.unit,
    bought: item.bought,
    checked: item.checked,
    unavailable: item.unavailable,
  };
}

function orderIdsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Perform a deterministic 3-way merge of (base, local, remote) list items.
 *
 * @param baseItems   Items from the last synced server snapshot (empty if never synced)
 * @param localItems  Current local working items
 * @param remoteItems Latest server items fetched during manual Sync
 * @param createId    Deterministic or random ID generator for conflict copies and conflict groups
 */
export function mergeListSnapshots(
  baseItems: MergeableItem[],
  localItems: MergeableItem[],
  remoteItems: MergeableItem[],
  createId: (prefix: string) => string,
): MergeResult {
  const baseMap = new Map(baseItems.map((i) => [i.id, i]));
  const localMap = new Map(localItems.map((i) => [i.id, i]));
  const remoteMap = new Map(remoteItems.map((i) => [i.id, i]));

  const creates: SyncCreatePayload[] = [];
  const updates: SyncUpdatePayload[] = [];
  const deletes: string[] = [];
  const conflicts: Record<string, ConflictMarker> = {};
  const mergedById = new Map<string, MergeableItem>();
  // Track conflict copies placed right after their remote counterpart
  const conflictCopyAfter = new Map<string, MergeableItem>();

  const allIds = new Set<string>([
    ...remoteItems.map((i) => i.id),
    ...localItems.map((i) => i.id),
    ...baseItems.map((i) => i.id),
  ]);

  for (const id of allIds) {
    const base = baseMap.get(id);
    const local = localMap.get(id);
    const remote = remoteMap.get(id);

    if (!base && local && !remote) {
      // 1. Newly added locally
      mergedById.set(local.id, local);
      creates.push(toCreatePayload(local));
      continue;
    }

    if (!base && !local && remote) {
      // 2. Newly added remotely
      mergedById.set(remote.id, remote);
      continue;
    }

    if (base && !local && !remote) {
      // 3. Deleted on both sides
      continue;
    }

    if (local && remote) {
      if (itemsContentEqual(local, remote)) {
        // 4. Already identical (either untouched or converged)
        mergedById.set(remote.id, remote);
        continue;
      }

      const localChanged = !base || !itemsContentEqual(base, local);
      const remoteChanged = !base || !itemsContentEqual(base, remote);

      if (!localChanged && remoteChanged) {
        // 5. Only remote changed -> fast-forward to remote
        mergedById.set(remote.id, remote);
        continue;
      }

      if (localChanged && !remoteChanged) {
        // 6. Only local changed -> push local update to remote
        const nextItem: MergeableItem = {
          ...remote,
          name: local.name,
          isUntitled: local.isUntitled,
          note: local.note,
          unit: local.unit,
          quantity: local.quantity,
          bought: local.bought,
          checked: local.checked,
          unavailable: local.unavailable,
        };
        mergedById.set(nextItem.id, nextItem);
        updates.push(toUpdatePayload(nextItem));
        continue;
      }

      // 7. CONFLICT: Both local and remote modified differently -> keep BOTH
      const groupId = createId('cfl');
      const copyId = createId('itm');
      const localCopy: MergeableItem = {
        ...local,
        id: copyId,
        hasPhoto: false,
        photoRevision: null,
        revision: 1,
      };
      mergedById.set(remote.id, remote);
      conflictCopyAfter.set(remote.id, localCopy);
      creates.push(toCreatePayload(localCopy));

      conflicts[remote.id] = {
        groupId,
        side: 'remote',
        reason: 'both_modified',
      };
      conflicts[localCopy.id] = {
        groupId,
        side: 'local',
        reason: 'both_modified',
      };
      continue;
    }

    if (base && local && !remote) {
      // Exists locally, missing remotely (deleted or finished remotely)
      if (itemsContentEqual(base, local)) {
        // 8. Unchanged locally, deleted remotely -> accept remote deletion
        continue;
      }
      // 9. CONFLICT: Local edited, remote deleted -> preserve local copy & highlight
      const groupId = createId('cfl');
      const restoredLocal: MergeableItem = {
        ...local,
        hasPhoto: false,
        photoRevision: null,
        revision: 1,
      };
      mergedById.set(restoredLocal.id, restoredLocal);
      creates.push(toCreatePayload(restoredLocal));
      conflicts[restoredLocal.id] = {
        groupId,
        side: 'local',
        reason: 'deleted_remotely',
      };
      continue;
    }

    if (base && !local && remote) {
      // Missing locally (deleted or finished locally), exists remotely
      if (itemsContentEqual(base, remote)) {
        // 10. Deleted locally, untouched remotely -> delete on remote
        deletes.push(remote.id);
        continue;
      }
      // 11. CONFLICT: Local deleted, remote edited -> preserve remote item & highlight
      const groupId = createId('cfl');
      mergedById.set(remote.id, remote);
      conflicts[remote.id] = {
        groupId,
        side: 'remote',
        reason: 'deleted_locally',
      };
      continue;
    }
  }

  // Determine final item ordering:
  // If local reordered surviving base items while remote did not, honor local order.
  // Otherwise start from remote order and append local-only items at the end.
  const baseOrder = baseItems.map((i) => i.id).filter((id) => mergedById.has(id));
  const localSurvivingOrder = localItems.map((i) => i.id).filter((id) => baseMap.has(id) && mergedById.has(id));
  const remoteSurvivingOrder = remoteItems.map((i) => i.id).filter((id) => baseMap.has(id) && mergedById.has(id));

  const localReordered = !orderIdsEqual(baseOrder, localSurvivingOrder);
  const remoteReordered = !orderIdsEqual(baseOrder, remoteSurvivingOrder);

  const primaryOrderIds: string[] = [];
  const seen = new Set<string>();

  const pushId = (id: string) => {
    if (seen.has(id)) return;
    const item = mergedById.get(id);
    if (!item) return;
    seen.add(id);
    primaryOrderIds.push(id);
    const copy = conflictCopyAfter.get(id);
    if (copy && !seen.has(copy.id)) {
      seen.add(copy.id);
      mergedById.set(copy.id, copy);
      primaryOrderIds.push(copy.id);
    }
  };

  if (localReordered && !remoteReordered) {
    for (const item of localItems) pushId(item.id);
    for (const item of remoteItems) pushId(item.id);
  } else {
    for (const item of remoteItems) pushId(item.id);
    for (const item of localItems) pushId(item.id);
  }

  const mergedItems = primaryOrderIds.map((id, idx) => ({
    ...mergedById.get(id)!,
    position: (idx + 1) * 1000,
  }));

  const remoteOrder = remoteItems.map((i) => i.id);
  const mergedOrder = mergedItems.map((i) => i.id);
  const orderChanged = !orderIdsEqual(remoteOrder, mergedOrder);
  const hasMutations = creates.length > 0 || updates.length > 0 || deletes.length > 0 || orderChanged;

  return {
    mergedItems,
    creates,
    updates,
    deletes,
    orderChanged,
    hasMutations,
    conflicts,
  };
}
