/**
 * Milli-unit decimal quantity arithmetic (1.5 -> 1500, 0.8 -> 800).
 * Guarantees zero floating-point drift and enforces max 3 decimal places.
 */

export const MILLI_SCALE = 1000;
export const MAX_WHOLE_QUANTITY = 999_999_999; // Well within Number.MAX_SAFE_INTEGER / 1000
export const MAX_MILLI_QUANTITY = MAX_WHOLE_QUANTITY * MILLI_SCALE;

const DECIMAL_RE = /^(\d+)(?:\.(\d+))?$/;

export type ParseQuantityResult =
  | { ok: true; value: number }
  | { ok: false; reason: 'empty' | 'invalid_format' | 'too_many_decimals' | 'out_of_range' | 'non_positive' };

/**
 * Parse a decimal string into integer milli-units.
 * When `allowZero` is false (default, for target quantities), 0 is rejected.
 */
export function parseQuantityToMilli(
  raw: string,
  options: { allowZero?: boolean } = {},
): ParseQuantityResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: 'empty' };
  }
  const match = DECIMAL_RE.exec(trimmed);
  if (!match) {
    return { ok: false, reason: 'invalid_format' };
  }
  const wholeStr = match[1]!;
  const fracStr = match[2] ?? '';
  if (fracStr.length > 3) {
    return { ok: false, reason: 'too_many_decimals' };
  }
  const whole = Number(wholeStr);
  if (!Number.isSafeInteger(whole) || whole > MAX_WHOLE_QUANTITY) {
    return { ok: false, reason: 'out_of_range' };
  }
  const fracPadded = fracStr.padEnd(3, '0');
  const frac = Number(fracPadded);
  const milli = whole * MILLI_SCALE + frac;
  if (!Number.isSafeInteger(milli) || milli > MAX_MILLI_QUANTITY) {
    return { ok: false, reason: 'out_of_range' };
  }
  if (!options.allowZero && milli <= 0) {
    return { ok: false, reason: 'non_positive' };
  }
  return { ok: true, value: milli };
}

/**
 * Format integer milli-units as a clean decimal string without trailing zeroes.
 * Examples: 1500 -> "1.5", 3000 -> "3", 750 -> "0.75", 125 -> "0.125"
 */
export function formatMilli(milli: number): string {
  if (!Number.isSafeInteger(milli) || milli < 0) {
    throw new RangeError(`Invalid milli quantity: ${milli}`);
  }
  const whole = Math.floor(milli / MILLI_SCALE);
  const frac = milli % MILLI_SCALE;
  if (frac === 0) {
    return String(whole);
  }
  const fracStr = String(frac).padStart(3, '0').replace(/0+$/, '');
  return `${whole}.${fracStr}`;
}

/**
 * Subtract bought milli-units from target milli-units safely.
 */
export function remainingMilli(targetMilli: number, boughtMilli: number): number {
  const diff = targetMilli - boughtMilli;
  if (diff < 0 || !Number.isSafeInteger(diff)) {
    throw new RangeError(`Invalid remaining calculation: ${targetMilli} - ${boughtMilli}`);
  }
  return diff;
}

/**
 * Validate bought milli-units against target milli-units.
 */
export function validateBoughtMilli(boughtMilli: number, targetMilli: number): boolean {
  return (
    Number.isSafeInteger(boughtMilli) &&
    Number.isSafeInteger(targetMilli) &&
    targetMilli > 0 &&
    boughtMilli >= 0 &&
    boughtMilli <= targetMilli
  );
}
