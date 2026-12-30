import { formatMilli, parseQuantityToMilli } from './quantity.js';

export const UNTITLED_ITEM_NAME = 'Untitled item';

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

/**
 * Format default title for unnamed photo/audio items using 24-hour time + short date,
 * e.g. "09:05:12 (Jan 3)" or "22:43:45 (Dec 29)".
 */
export function formatUntitledItemName(date: Date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  const mon = SHORT_MONTHS[date.getMonth()]!;
  const day = date.getDate();
  return `${hh}:${mm}:${ss} (${mon} ${day})`;
}

export const PRESET_UNITS = [
  'pcs',
  'g',
  'kg',
  'oz',
  'lb',
  'ml',
  'L',
  'pack',
  'box',
  'bag',
  'bottle',
  'can',
  'carton',
  'jar',
  'loaf',
] as const;

/**
 * Map English unit tokens (singular & plural, case-insensitive) to canonical unit string.
 */
const UNIT_ALIASES: Record<string, string> = {
  pc: 'pcs',
  pcs: 'pcs',
  piece: 'pcs',
  pieces: 'pcs',
  g: 'g',
  gram: 'g',
  grams: 'g',
  kg: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  oz: 'oz',
  ounce: 'oz',
  ounces: 'oz',
  lb: 'lb',
  lbs: 'lb',
  pound: 'lb',
  pounds: 'lb',
  ml: 'ml',
  milliliter: 'ml',
  milliliters: 'ml',
  millilitre: 'ml',
  millilitres: 'ml',
  l: 'L',
  liter: 'L',
  liters: 'L',
  litre: 'L',
  litres: 'L',
  pack: 'pack',
  packs: 'pack',
  pkg: 'pack',
  packet: 'pack',
  packets: 'pack',
  box: 'box',
  boxes: 'box',
  bag: 'bag',
  bags: 'bag',
  bottle: 'bottle',
  bottles: 'bottle',
  can: 'can',
  cans: 'can',
  carton: 'carton',
  cartons: 'carton',
  jar: 'jar',
  jars: 'jar',
  loaf: 'loaf',
  loaves: 'loaf',
  tin: 'can',
  tins: 'can',
  bunch: 'bunch',
  bunches: 'bunch',
};

const COMPACT_METRIC_UNITS = new Set(['g', 'kg', 'oz', 'lb', 'lbs', 'ml', 'l']);

export interface ParsedDraftItem {
  raw: string;
  name: string;
  quantity: string | null;
  unit: string | null;
}

/**
 * Split batch input by newline, ASCII comma, Chinese comma (，), and ideographic comma (、).
 * Trims whitespace, discards empty fragments, and preserves order.
 */
export function splitBatchInput(raw: string): string[] {
  return raw
    .split(/[\r\n,，、]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Check whether input contains any batch delimiter.
 */
export function hasBatchDelimiter(raw: string): boolean {
  return /[\r\n,，、]/.test(raw);
}

/**
 * Parse a single item string to extract unambiguous leading English quantity and optional unit.
 * Preserves original language and case of the item name.
 * Never swallows unrecognized content: falls back to original trimmed text.
 */
export function parseSingleItemText(raw: string): ParsedDraftItem {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { raw: trimmed, name: '', quantity: null, unit: null };
  }

  // Case 1: Compact number+unit followed by whitespace and name, e.g. "500g beef", "1.5L milk"
  // Notice "7UP" has no whitespace after "7UP", so it will NOT match.
  const compactMatch = /^(\d+(?:\.\d+)?)([a-zA-Z]+)\s+(.+)$/.exec(trimmed);
  if (compactMatch) {
    const numStr = compactMatch[1]!;
    const unitToken = compactMatch[2]!.toLowerCase();
    const rest = compactMatch[3]!.trim();
    const canonicalUnit = COMPACT_METRIC_UNITS.has(unitToken) ? UNIT_ALIASES[unitToken] : undefined;
    if (canonicalUnit && rest.length > 0) {
      const parsedNum = parseQuantityToMilli(numStr);
      if (parsedNum.ok) {
        const cleanedRest = rest.replace(/^of\s+/i, '').trim();
        if (cleanedRest.length > 0) {
          return {
            raw: trimmed,
            name: cleanedRest,
            quantity: formatMilli(parsedNum.value),
            unit: canonicalUnit,
          };
        }
      }
    }
  }

  // Case 2: Number + whitespace + optional unit (+ optional "of") + name
  // e.g. "3 bottles of milk", "1.5 kg apples", "12 eggs"
  const spacedMatch = /^(\d+(?:\.\d+)?)\s+(.+)$/.exec(trimmed);
  if (spacedMatch) {
    const numStr = spacedMatch[1]!;
    const rest = spacedMatch[2]!.trim();
    const parsedNum = parseQuantityToMilli(numStr);
    if (parsedNum.ok && rest.length > 0) {
      const firstWordMatch = /^([a-zA-Z]+)\s+(.+)$/.exec(rest);
      if (firstWordMatch) {
        const maybeUnit = firstWordMatch[1]!.toLowerCase();
        const afterUnit = firstWordMatch[2]!.trim();
        const canonicalUnit = UNIT_ALIASES[maybeUnit];
        if (canonicalUnit && afterUnit.length > 0) {
          const cleanedName = afterUnit.replace(/^of\s+/i, '').trim();
          if (cleanedName.length > 0) {
            return {
              raw: trimmed,
              name: cleanedName,
              quantity: formatMilli(parsedNum.value),
              unit: canonicalUnit,
            };
          }
        }
      }
      // Number + name without recognized unit, e.g. "12 eggs"
      return {
        raw: trimmed,
        name: rest,
        quantity: formatMilli(parsedNum.value),
        unit: null,
      };
    }
  }

  // Fallback: preserve original text verbatim (e.g. "7UP", "三桶牛奶", "Sourdough")
  return {
    raw: trimmed,
    name: trimmed,
    quantity: null,
    unit: null,
  };
}

/**
 * Parse a multi-item batch string into preview items.
 */
export function parseBatchInput(raw: string): ParsedDraftItem[] {
  return splitBatchInput(raw).map((fragment) => parseSingleItemText(fragment));
}

/**
 * Normalize an item name for duplicate comparison:
 * trim leading/trailing whitespace and lowercase ASCII letters only.
 * Returns null for untitled photo/audio placeholder items when `isUntitled` is true.
 */
export function normalizeDuplicateKey(name: string, isUntitled = false): string | null {
  const trimmed = name.trim();
  if (!trimmed || isUntitled) {
    return null;
  }
  return trimmed.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}
