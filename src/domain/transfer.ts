import { parseQuantityToMilli } from './quantity.js';
import { computeExpiresAt, isExpired, validateRetentionDays } from './retention.js';
import { UNTITLED_ITEM_NAME } from './parser.js';

export const TRANSFER_FORMAT = 'listcub';
export const TRANSFER_VERSION = 1;
export const MAX_TRANSFER_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB
export const MAX_TRANSFER_LIST_BYTES = 512 * 1024; // 512 KiB

export interface TransferItemV1 {
  name: string;
  note: string | null;
  quantity: string | null;
  unit: string | null;
  bought: string | null;
  checked: boolean;
  unavailable: boolean;
}

export interface TransferListV1 {
  name: string;
  private: boolean;
  retentionDays: number | null;
  modifiedAt: string; // ISO-8601 UTC timestamp
  items: TransferItemV1[];
}

export interface TransferDocumentV1 {
  format: 'listcub';
  version: 1;
  exportedAt: string;
  lists: TransferListV1[];
}

const ALLOWED_ROOT_KEYS = new Set(['format', 'version', 'exportedAt', 'lists']);
const ALLOWED_LIST_KEYS = new Set(['name', 'private', 'retentionDays', 'modifiedAt', 'items']);
const ALLOWED_ITEM_KEYS = new Set([
  'name',
  'note',
  'quantity',
  'unit',
  'bought',
  'checked',
  'unavailable',
]);

const FORBIDDEN_SUBSTRINGS = [
  'photo',
  'image',
  'blob',
  'data:image',
  'pin',
  'passcode',
  'password',
  'verifier',
  'salt',
  'token',
  'session',
  'recovery',
  'grant',
];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function checkAllowedKeys(obj: Record<string, unknown>, allowed: Set<string>, context: string): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      const lower = key.toLowerCase();
      if (FORBIDDEN_SUBSTRINGS.some((f) => lower.includes(f))) {
        return `${context} contains forbidden field "${key}"`;
      }
      return `${context} contains unknown field "${key}"`;
    }
  }
  return null;
}

export interface ValidatedTransferList {
  index: number;
  list: TransferListV1;
  modifiedAtSec: number;
  expiresAtSec: number | null;
  expired: boolean;
  untitledCount: number;
  byteLength: number;
}

export type TransferValidationResult =
  | { ok: true; document: TransferDocumentV1; validatedLists: ValidatedTransferList[] }
  | { ok: false; error: string };

/**
 * Strictly validate an imported JSON v1 document against whitelist, types,
 * quantity invariants, timestamps, and size budgets.
 */
export function validateTransferDocument(
  input: unknown,
  nowSec: number,
  rawByteLength?: number,
): TransferValidationResult {
  if (rawByteLength !== undefined && rawByteLength > MAX_TRANSFER_FILE_BYTES) {
    return { ok: false, error: 'File exceeds the 5 MiB import limit. Split the export into smaller files.' };
  }
  if (!isPlainObject(input)) {
    return { ok: false, error: 'Import file must be a JSON object.' };
  }
  const rootKeyErr = checkAllowedKeys(input, ALLOWED_ROOT_KEYS, 'Root');
  if (rootKeyErr) return { ok: false, error: rootKeyErr };

  if (input.format !== TRANSFER_FORMAT) {
    return { ok: false, error: 'Unrecognised export format.' };
  }
  if (input.version !== TRANSFER_VERSION) {
    return { ok: false, error: `Unsupported export version: ${String(input.version)}.` };
  }
  if (typeof input.exportedAt !== 'string' || Number.isNaN(Date.parse(input.exportedAt))) {
    return { ok: false, error: 'Invalid exportedAt timestamp.' };
  }
  if (!Array.isArray(input.lists)) {
    return { ok: false, error: 'lists must be an array.' };
  }

  const encoder = new TextEncoder();
  const validatedLists: ValidatedTransferList[] = [];

  for (let i = 0; i < input.lists.length; i++) {
    const rawList = input.lists[i];
    if (!isPlainObject(rawList)) {
      return { ok: false, error: `List #${i + 1} must be an object.` };
    }
    const listKeyErr = checkAllowedKeys(rawList, ALLOWED_LIST_KEYS, `List #${i + 1}`);
    if (listKeyErr) return { ok: false, error: listKeyErr };

    if (typeof rawList.name !== 'string' || rawList.name.trim().length === 0 || rawList.name.trim().length > 120) {
      return { ok: false, error: `List #${i + 1} has an invalid name.` };
    }
    if (rawList.private !== undefined && typeof rawList.private !== 'boolean') {
      return { ok: false, error: `List #${i + 1} private must be a boolean if provided.` };
    }
    if (rawList.retentionDays !== null && (typeof rawList.retentionDays !== 'number' || !validateRetentionDays(rawList.retentionDays))) {
      return { ok: false, error: `List #${i + 1} has an invalid retentionDays value.` };
    }
    if (typeof rawList.modifiedAt !== 'string') {
      return { ok: false, error: `List #${i + 1} has an invalid modifiedAt timestamp.` };
    }
    const parsedMs = Date.parse(rawList.modifiedAt);
    if (Number.isNaN(parsedMs)) {
      return { ok: false, error: `List #${i + 1} has an unparseable modifiedAt timestamp.` };
    }
    const modifiedAtSec = Math.floor(parsedMs / 1000);
    // Reject anomalous future timestamps (allow 5 minutes clock skew)
    if (modifiedAtSec > nowSec + 300) {
      return { ok: false, error: `List #${i + 1} has a future modifiedAt timestamp.` };
    }

    if (!Array.isArray(rawList.items)) {
      return { ok: false, error: `List #${i + 1} items must be an array.` };
    }

    let untitledCount = 0;
    const cleanItems: TransferItemV1[] = [];

    for (let j = 0; j < rawList.items.length; j++) {
      const rawItem = rawList.items[j];
      if (!isPlainObject(rawItem)) {
        return { ok: false, error: `List #${i + 1}, item #${j + 1} must be an object.` };
      }
      const itemKeyErr = checkAllowedKeys(rawItem, ALLOWED_ITEM_KEYS, `List #${i + 1}, item #${j + 1}`);
      if (itemKeyErr) return { ok: false, error: itemKeyErr };

      if (typeof rawItem.name !== 'string' || rawItem.name.trim().length === 0 || rawItem.name.trim().length > 200) {
        return { ok: false, error: `List #${i + 1}, item #${j + 1} has an invalid name.` };
      }
      const itemName = rawItem.name.trim();
      if (itemName === UNTITLED_ITEM_NAME) {
        untitledCount += 1;
      }
      if (rawItem.note !== null && (typeof rawItem.note !== 'string' || rawItem.note.length > 500)) {
        return { ok: false, error: `List #${i + 1}, item #${j + 1} has an invalid note.` };
      }
      if (rawItem.unit !== null && (typeof rawItem.unit !== 'string' || rawItem.unit.length > 40)) {
        return { ok: false, error: `List #${i + 1}, item #${j + 1} has an invalid unit.` };
      }
      if (typeof rawItem.checked !== 'boolean' || typeof rawItem.unavailable !== 'boolean') {
        return { ok: false, error: `List #${i + 1}, item #${j + 1} has invalid boolean flags.` };
      }

      let quantity: string | null = null;
      let bought: string | null = null;
      if (rawItem.quantity === null) {
        if (rawItem.bought !== null) {
          return { ok: false, error: `List #${i + 1}, item #${j + 1} cannot have bought without quantity.` };
        }
        if (rawItem.checked && rawItem.unavailable) {
          return { ok: false, error: `List #${i + 1}, item #${j + 1} cannot be both purchased and unavailable.` };
        }
      } else {
        if (typeof rawItem.quantity !== 'string') {
          return { ok: false, error: `List #${i + 1}, item #${j + 1} quantity must be a decimal string or null.` };
        }
        const parsedQty = parseQuantityToMilli(rawItem.quantity);
        if (!parsedQty.ok) {
          return { ok: false, error: `List #${i + 1}, item #${j + 1} has invalid quantity.` };
        }
        if (rawItem.checked) {
          return { ok: false, error: `List #${i + 1}, item #${j + 1} must have checked=false when quantity is set.` };
        }
        const boughtRaw = rawItem.bought === null ? '0' : rawItem.bought;
        if (typeof boughtRaw !== 'string') {
          return { ok: false, error: `List #${i + 1}, item #${j + 1} bought must be a decimal string.` };
        }
        const parsedBought = parseQuantityToMilli(boughtRaw, { allowZero: true });
        if (!parsedBought.ok || parsedBought.value > parsedQty.value) {
          return { ok: false, error: `List #${i + 1}, item #${j + 1} has invalid bought quantity.` };
        }
        if (parsedBought.value === parsedQty.value && rawItem.unavailable) {
          return { ok: false, error: `List #${i + 1}, item #${j + 1} cannot be both purchased and unavailable.` };
        }
        quantity = rawItem.quantity.trim();
        bought = boughtRaw.trim();
      }

      cleanItems.push({
        name: itemName,
        note: rawItem.note === null ? null : rawItem.note,
        quantity,
        unit: rawItem.unit === null ? null : rawItem.unit.trim() || null,
        bought,
        checked: rawItem.checked,
        unavailable: rawItem.unavailable,
      });
    }

    const cleanList: TransferListV1 = {
      name: rawList.name.trim(),
      private: false,
      retentionDays: rawList.retentionDays as number | null,
      modifiedAt: new Date(modifiedAtSec * 1000).toISOString(),
      items: cleanItems,
    };

    const byteLength = encoder.encode(JSON.stringify(cleanList)).byteLength;
    if (byteLength > MAX_TRANSFER_LIST_BYTES) {
      return {
        ok: false,
        error: `List "${cleanList.name}" exceeds the 512 KiB per-list limit. Split it into smaller lists before importing.`,
      };
    }

    const expiresAtSec = computeExpiresAt(modifiedAtSec, cleanList.retentionDays);
    validatedLists.push({
      index: i,
      list: cleanList,
      modifiedAtSec,
      expiresAtSec,
      expired: isExpired(expiresAtSec, nowSec),
      untitledCount,
      byteLength,
    });
  }

  return {
    ok: true,
    document: {
      format: 'listcub',
      version: 1,
      exportedAt: input.exportedAt,
      lists: validatedLists.map((v) => v.list),
    },
    validatedLists,
  };
}
