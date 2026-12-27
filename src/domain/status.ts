/**
 * Shopping item status derivation & progress calculation.
 * Status is always derived from (target, bought, checked) — never stored separately.
 */

export type ItemPrimaryStatus = 'pending' | 'partial' | 'purchased';

export interface ItemProgressFields {
  target: number | null; // integer milli-units, or null when no target quantity
  bought: number; // integer milli-units (0 when target is null)
  checked: boolean; // only true when target is null and purchased
  unavailable: boolean;
}

export function isItemPurchased(item: ItemProgressFields): boolean {
  if (item.target === null) {
    return item.checked;
  }
  return item.target > 0 && item.bought >= item.target;
}

export function deriveItemStatus(item: ItemProgressFields): ItemPrimaryStatus {
  if (isItemPurchased(item)) {
    return 'purchased';
  }
  if (item.target !== null && item.bought > 0 && item.bought < item.target) {
    return 'partial';
  }
  return 'pending';
}

export interface ListProgress {
  total: number;
  bought: number;
  remaining: number;
}

/**
 * Count progress strictly by item count — never summing kg, bottles, and pieces.
 * Partial and unavailable items still count as remaining.
 */
export function computeListProgress(items: readonly ItemProgressFields[]): ListProgress {
  let bought = 0;
  for (const item of items) {
    if (isItemPurchased(item)) {
      bought += 1;
    }
  }
  const total = items.length;
  return {
    total,
    bought,
    remaining: total - bought,
  };
}
