/**
 * Pure reconnect reconciliation & conflict evaluation for offline progress ops (TDD §6.3).
 */

export interface OfflineOpSnapshot {
  opId: string;
  listId: string;
  itemId: string;
  round: number;
  baseItemRevision: number;
  baseTarget: number | null;
  baseBought: number;
  baseChecked: boolean;
  desiredBought: number | null; // non-null when target is non-null
  desiredChecked: boolean | null; // non-null when target is null
}

export interface ServerItemState {
  id: string;
  revision: number;
  target: number | null;
  bought: number;
  checked: boolean;
  unavailable: boolean;
}

export type ReconcileDecision =
  | { action: 'discard_missing' }
  | { action: 'already_synced' }
  | { action: 'submit' }
  | { action: 'conflict_round_or_target'; serverItem: ServerItemState }
  | { action: 'conflict_progress'; serverItem: ServerItemState };

/**
 * Determine how an offline progress operation should be handled on reconnect.
 */
export function evaluateOfflineOp(
  op: OfflineOpSnapshot,
  serverListRound: number | null,
  serverItem: ServerItemState | null,
): ReconcileDecision {
  // List deleted/expired or item deleted
  if (serverListRound === null || serverItem === null) {
    return { action: 'discard_missing' };
  }

  // Another device finished shopping or cleared the list (round changed)
  if (serverListRound !== op.round) {
    return { action: 'conflict_round_or_target', serverItem };
  }

  // Target quantity changed on another device
  if (serverItem.target !== op.baseTarget) {
    return { action: 'conflict_round_or_target', serverItem };
  }

  // Check if server already has the exact desired progress
  if (serverItem.target === null) {
    if (serverItem.checked === op.desiredChecked) {
      return { action: 'already_synced' };
    }
    if (serverItem.revision === op.baseItemRevision && serverItem.checked === op.baseChecked) {
      return { action: 'submit' };
    }
    return { action: 'conflict_progress', serverItem };
  }

  // Quantified item
  if (serverItem.bought === op.desiredBought) {
    return { action: 'already_synced' };
  }
  if (serverItem.revision === op.baseItemRevision && serverItem.bought === op.baseBought) {
    return { action: 'submit' };
  }
  return { action: 'conflict_progress', serverItem };
}
