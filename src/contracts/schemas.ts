import { z } from 'zod';

/**
 * Credential validation rules (FR-AUTH-02, TDD §2.1):
 * - Access Passcode: exactly 6 ASCII digits, OR 6–12 ASCII letters + digits (must contain both letter and digit).
 *   Leading zeros preserved, case-sensitive.
 * - Admin Passcode: 12–128 characters (printable non-control).
 * - List PIN: 6 ASCII digits.
 */
export const ACCESS_PASSCODE_DIGITS_RE = /^\d{6}$/;
export const ACCESS_PASSCODE_ALNUM_RE = /^(?=.*[A-Za-z])(?=.*\d)[A-Za-z\d]{6,12}$/;
export const LIST_PIN_RE = /^\d{6}$/;

export function isValidAccessPasscode(value: string): boolean {
  return ACCESS_PASSCODE_DIGITS_RE.test(value) || ACCESS_PASSCODE_ALNUM_RE.test(value);
}

export function isValidAdminPasscode(value: string): boolean {
  return value.length >= 12 && value.length <= 128;
}

export function isValidListPin(value: string): boolean {
  return LIST_PIN_RE.test(value);
}

export const PBKDF2_SCHEME_VERSION = 1;
export const PBKDF2_ITERATIONS = 600_000;

export const base64UrlSchema = z.string().min(16).max(256).regex(/^[A-Za-z0-9_-]+$/);

export const credentialPayloadSchema = z.object({
  salt: base64UrlSchema,
  derivedKey: base64UrlSchema,
  schemeVersion: z.literal(PBKDF2_SCHEME_VERSION),
});

export const setupRequestSchema = z.object({
  setupToken: z.string().min(16).max(256),
  access: credentialPayloadSchema,
  admin: credentialPayloadSchema,
  recoveryCode: z.string().min(20).max(128),
});

export const authParametersRequestSchema = z.object({
  purpose: z.enum(['access', 'admin', 'list']),
  listId: z.string().min(1).max(64).optional(),
});

export const sessionLoginRequestSchema = z.object({
  derivedKey: base64UrlSchema,
  schemeVersion: z.literal(PBKDF2_SCHEME_VERSION),
});

export const adminVerifyRequestSchema = z.object({
  derivedKey: base64UrlSchema,
  schemeVersion: z.literal(PBKDF2_SCHEME_VERSION),
});

export const adminConfirmRequestSchema = z.object({
  derivedKey: base64UrlSchema,
  schemeVersion: z.literal(PBKDF2_SCHEME_VERSION),
  action: z.enum([
    'change_access',
    'change_admin',
    'revoke_all',
    'purge_all',
    'destroy_private',
    'export_lists',
    'import_lists',
  ]),
  targetListId: z.string().min(1).max(64).optional(),
});

export const resetAccessRequestSchema = z.object({
  adminDerivedKey: base64UrlSchema,
  schemeVersion: z.literal(PBKDF2_SCHEME_VERSION),
  newAccess: credentialPayloadSchema,
});

export const recoverAdminRequestSchema = z.object({
  recoveryCode: z.string().min(20).max(128),
  newAdmin: credentialPayloadSchema,
  newRecoveryCode: z.string().min(20).max(128),
});

export const adminSettingsSchema = z.object({
  defaultRetentionDays: z.number().int().min(1).max(3650).nullable(),
});

export const createListSchema = z.object({
  id: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/).optional(),
  name: z.string().trim().min(1).max(120),
  retentionDays: z.number().int().min(1).max(3650).nullable().optional(),
  private: z.boolean().default(false),
  pin: credentialPayloadSchema.optional(),
});

export const updateListSchema = z.object({
  expectedRevision: z.number().int().min(1),
  name: z.string().trim().min(1).max(120).optional(),
  retentionDays: z.number().int().min(1).max(3650).nullable().optional(),
  confirmImmediateExpiry: z.boolean().optional(),
});

export const duplicateListSchema = z.object({
  sourceRevision: z.number().int().min(1),
  targetId: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/).optional(),
  name: z.string().trim().min(1).max(120),
  pin: credentialPayloadSchema.optional(),
});

export const unlockListSchema = z.object({
  derivedKey: base64UrlSchema,
  schemeVersion: z.literal(PBKDF2_SCHEME_VERSION),
});

export const createItemInputSchema = z.object({
  id: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/).optional(),
  name: z.string().trim().min(1).max(200),
  note: z.string().max(500).nullable().optional(),
  quantity: z.string().max(32).nullable().optional(),
  unit: z.string().trim().max(40).nullable().optional(),
});

export const batchCreateItemsSchema = z.object({
  items: z.array(createItemInputSchema).min(1).max(200),
});

export const updateItemSchema = z.object({
  baseItemRevision: z.number().int().min(1),
  round: z.number().int().min(1),
  name: z.string().trim().min(1).max(200).optional(),
  note: z.string().max(500).nullable().optional(),
  quantity: z.string().max(32).nullable().optional(),
  unit: z.string().trim().max(40).nullable().optional(),
  confirmProgressAdjustment: z.boolean().optional(),
  adjustedBought: z.string().max(32).nullable().optional(),
  adjustedChecked: z.boolean().optional(),
});

export const updateProgressSchema = z.object({
  baseItemRevision: z.number().int().min(1),
  round: z.number().int().min(1),
  bought: z.string().max(32).optional(),
  checked: z.boolean().optional(),
  unavailable: z.boolean().optional(),
  offlineReplay: z.boolean().optional(),
});

export const reorderItemsSchema = z.object({
  expectedRevision: z.number().int().min(1),
  itemIds: z.array(z.string().min(1).max(64)).max(2000),
});

export const finishOrClearSchema = z.object({
  expectedRevision: z.number().int().min(1),
  round: z.number().int().min(1),
});

export const deleteListSchema = z.object({
  expectedRevision: z.number().int().min(1),
});

// --- Whitelisted Response DTOs ---

export interface BootstrapResponse {
  initialised: boolean;
  authenticated: boolean;
  csrfToken: string;
  serverTime: number;
  pbkdf2Iterations: number;
  schemeVersion: number;
  cachePartition?: string;
  sessionExpiresAt?: number;
  defaultRetentionDays?: number;
}

export type ListDirectoryEntry =
  | {
      id: string;
      privacy: 'ordinary';
      name: string;
      remainingCount: number;
      totalCount: number;
      revision: number;
      round: number;
      retentionDays: number | null;
      modifiedAt: number;
      expiresAt: number | null;
    }
  | {
      id: string;
      privacy: 'private';
    };

export interface ItemDto {
  id: string;
  listId: string;
  name: string;
  isUntitled: boolean;
  note: string | null;
  unit: string | null;
  quantity: string | null; // formatted decimal string or null
  bought: string | null; // formatted decimal string or null (null when quantity is null)
  checked: boolean;
  unavailable: boolean;
  position: number;
  revision: number;
  hasPhoto: boolean;
  photoRevision: number | null;
}

export interface ListSnapshotDto {
  id: string;
  name: string;
  privacy: 'ordinary' | 'private';
  revision: number;
  round: number;
  retentionDays: number | null;
  modifiedAt: number;
  expiresAt: number | null;
  items: ItemDto[];
}

export interface FinishPreviewDto {
  listId: string;
  revision: number;
  round: number;
  removeCount: number;
  keepCount: number;
  hasChanges: boolean;
  partialRemainders: Array<{
    itemId: string;
    name: string;
    remaining: string;
    unit: string | null;
  }>;
}

export interface SyncResponseDto {
  publicRev: number;
  serverTime: number;
  earliestOrdinaryExpiry: number | null;
  currentList?: {
    id: string;
    revision: number;
    round: number;
    expiresAt: number | null;
  };
}
