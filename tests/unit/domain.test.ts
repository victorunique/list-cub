import { describe, it, expect } from 'vitest';
import {
  parseQuantityToMilli,
  formatMilli,
  formatUntitledItemName,
  remainingMilli,
  deriveItemStatus,
  computeListProgress,
  parseSingleItemText,
  parseBatchInput,
  normalizeDuplicateKey,
  computeExpiresAt,
  isExpired,
  evaluateOfflineOp,
  validateTransferDocument,
} from '../../src/domain/index.js';
import { isValidAccessPasscode } from '../../src/contracts/index.js';

describe('Domain: milli-unit quantity arithmetic', () => {
  it('parses integer and decimal strings without floating point drift', () => {
    expect(parseQuantityToMilli('3')).toEqual({ ok: true, value: 3000 });
    expect(parseQuantityToMilli('1.5')).toEqual({ ok: true, value: 1500 });
    expect(parseQuantityToMilli('0.8')).toEqual({ ok: true, value: 800 });
    expect(parseQuantityToMilli('0.125')).toEqual({ ok: true, value: 125 });
    expect(formatMilli(remainingMilli(1500, 800))).toBe('0.7');
    expect(formatMilli(3000)).toBe('3');
    expect(formatMilli(750)).toBe('0.75');
  });

  it('rejects negative, zero (when disallowed), >3 decimals, and non-numeric inputs', () => {
    expect(parseQuantityToMilli('-1').ok).toBe(false);
    expect(parseQuantityToMilli('0').ok).toBe(false);
    expect(parseQuantityToMilli('0', { allowZero: true })).toEqual({ ok: true, value: 0 });
    expect(parseQuantityToMilli('1.2345')).toEqual({ ok: false, reason: 'too_many_decimals' });
    expect(parseQuantityToMilli('abc').ok).toBe(false);
    expect(parseQuantityToMilli('1e3').ok).toBe(false);
  });
});

describe('Domain: status derivation and progress counting', () => {
  it('derives pending, partial, purchased and allows unavailable + partial coexistence', () => {
    expect(deriveItemStatus({ target: null, bought: 0, checked: false, unavailable: false })).toBe('pending');
    expect(deriveItemStatus({ target: null, bought: 0, checked: true, unavailable: false })).toBe('purchased');
    expect(deriveItemStatus({ target: 3000, bought: 2000, checked: false, unavailable: true })).toBe('partial');
    expect(deriveItemStatus({ target: 3000, bought: 3000, checked: false, unavailable: false })).toBe('purchased');

    const progress = computeListProgress([
      { target: 3000, bought: 2000, checked: false, unavailable: true }, // partial -> remaining
      { target: 12000, bought: 12000, checked: false, unavailable: false }, // purchased
      { target: null, bought: 0, checked: true, unavailable: false }, // purchased
      { target: null, bought: 0, checked: false, unavailable: true }, // pending+unavailable -> remaining
    ]);
    expect(progress).toEqual({ total: 4, bought: 2, remaining: 2 });
  });
});

describe('Domain: batch splitting and English quantity/unit extraction (FR-ITEM-02)', () => {
  it('parses TDD §7.1 fixed examples accurately', () => {
    expect(parseSingleItemText('3 bottles of milk')).toMatchObject({ name: 'milk', quantity: '3', unit: 'bottle' });
    expect(parseSingleItemText('500g beef')).toMatchObject({ name: 'beef', quantity: '500', unit: 'g' });
    expect(parseSingleItemText('12 eggs')).toMatchObject({ name: 'eggs', quantity: '12', unit: null });
    expect(parseSingleItemText('1.5 kg apples')).toMatchObject({ name: 'apples', quantity: '1.5', unit: 'kg' });
    expect(parseSingleItemText('7UP')).toMatchObject({ name: '7UP', quantity: null, unit: null });
    expect(parseSingleItemText('三桶牛奶')).toMatchObject({ name: '三桶牛奶', quantity: null, unit: null });
  });

  it('splits AC-09 mixed delimiters preserving order', () => {
    const items = parseBatchInput('牛奶，鸡蛋、Bread,500g beef\n12 eggs');
    expect(items).toHaveLength(5);
    expect(items.map((i) => ({ name: i.name, quantity: i.quantity, unit: i.unit }))).toEqual([
      { name: '牛奶', quantity: null, unit: null },
      { name: '鸡蛋', quantity: null, unit: null },
      { name: 'Bread', quantity: null, unit: null },
      { name: 'beef', quantity: '500', unit: 'g' },
      { name: 'eggs', quantity: '12', unit: null },
    ]);
  });

  it('formats untitled media item default titles as HH:MM:SS (Mon D) and skips them in duplicate detection', () => {
    expect(formatUntitledItemName(new Date(2026, 0, 3, 9, 5, 4))).toBe('09:05:04 (Jan 3)');
    expect(formatUntitledItemName(new Date(2026, 11, 22, 22, 43, 59))).toBe('22:43:59 (Dec 22)');
    expect(normalizeDuplicateKey('  Milk ')).toBe('milk');
    expect(normalizeDuplicateKey('MILK')).toBe('milk');
    expect(normalizeDuplicateKey('Untitled item', true)).toBeNull();
    expect(normalizeDuplicateKey('22:43:59 (Dec 22)', true)).toBeNull();
    expect(normalizeDuplicateKey('Untitled item', false)).toBe('untitled item');
  });
});

describe('Domain: retention, credentials, conflict & JSON transfer validation', () => {
  it('computes exact 24h retention expiry (FR-RET-01)', () => {
    const dec5 = Date.UTC(2026, 11, 5, 18, 30, 0) / 1000;
    const dec19 = Date.UTC(2026, 11, 19, 18, 30, 0) / 1000;
    expect(computeExpiresAt(dec5, 14)).toBe(dec19);
    expect(isExpired(dec19, dec19 - 1)).toBe(false);
    expect(isExpired(dec19, dec19)).toBe(true);
    expect(computeExpiresAt(dec5, null)).toBeNull();
    expect(isExpired(null, dec19 + 999999)).toBe(false);
  });

  it('validates ACCESS_PASSCODE length (6-128 chars) preserving leading zeros', () => {
    expect(isValidAccessPasscode('001234')).toBe(true);
    expect(isValidAccessPasscode('Abc123!')).toBe(true);
    expect(isValidAccessPasscode('12345')).toBe(false);
    expect(isValidAccessPasscode('abcdef')).toBe(true);
    expect(isValidAccessPasscode('a'.repeat(129))).toBe(false);
  });

  it('evaluates offline conflicts per TDD §6.3', () => {
    const baseOp = {
      opId: 'op1',
      listId: 'l1',
      itemId: 'i1',
      round: 1,
      baseItemRevision: 2,
      baseTarget: 3000,
      baseBought: 0,
      baseChecked: false,
      desiredBought: 2000,
      desiredChecked: null,
    };
    expect(evaluateOfflineOp(baseOp, null, null)).toEqual({ action: 'discard_missing' });
    expect(
      evaluateOfflineOp(baseOp, 2, { id: 'i1', revision: 3, target: 1000, bought: 0, checked: false, unavailable: false }).action,
    ).toBe('conflict_round_or_target');
    expect(
      evaluateOfflineOp(baseOp, 1, { id: 'i1', revision: 3, target: 3000, bought: 2000, checked: false, unavailable: false }).action,
    ).toBe('already_synced');
    expect(
      evaluateOfflineOp(baseOp, 1, { id: 'i1', revision: 3, target: 3000, bought: 1000, checked: false, unavailable: false }).action,
    ).toBe('conflict_progress');
    expect(
      evaluateOfflineOp(baseOp, 1, { id: 'i1', revision: 2, target: 3000, bought: 0, checked: false, unavailable: false }).action,
    ).toBe('submit');
  });

  it('rejects forbidden fields and validates clean v1 JSON transfer documents', () => {
    const now = Math.floor(Date.UTC(2026, 11, 27, 12, 0, 0) / 1000);
    const validDoc = {
      format: 'listcub',
      version: 1,
      exportedAt: '2026-12-27T10:00:00Z',
      lists: [
        {
          name: 'Weekly groceries',
          private: false,
          retentionDays: 14,
          modifiedAt: '2026-12-26T16:30:00Z',
          items: [
            {
              name: 'Milk',
              note: 'Full fat',
              quantity: '3',
              unit: 'bottle',
              bought: '2',
              checked: false,
              unavailable: true,
            },
          ],
        },
      ],
    };
    const okRes = validateTransferDocument(validDoc, now);
    expect(okRes.ok).toBe(true);

    const maliciousDoc = {
      ...validDoc,
      lists: [
        {
          ...validDoc.lists[0],
          pin: '123456',
        },
      ],
    };
    const badRes = validateTransferDocument(maliciousDoc, now);
    expect(badRes.ok).toBe(false);
  });
});
