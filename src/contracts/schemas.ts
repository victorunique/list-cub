import { z } from 'zod';

/**
 * Simplified single-passcode validation rule:
 * ACCESS_PASSCODE is configured directly via Cloudflare Worker Secret.
 * Accepts any 6–128 characters (leading zeros and case preserved).
 */
export function isValidAccessPasscode(value: string): boolean {
  return value.length >= 6 && value.length <= 128;
}

export const sessionLoginRequestSchema = z.object({
  passcode: z.string().min(1).max(128),
});

export const settingsUpdateSchema = z.object({
  defaultRetentionDays: z.number().int().min(1).max(3650).nullable(),
});

export const createListSchema = z.object({
  id: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/).optional(),
  name: z.string().trim().min(1).max(120),
  retentionDays: z.number().int().min(1).max(3650).nullable().optional(),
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
  clearUnavailable: z.boolean().optional(),
});

export const syncItemPayloadSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
  name: z.string().trim().min(1).max(200),
  isUntitled: z.boolean().optional().default(false),
  note: z.string().max(500).nullable().optional(),
  quantity: z.string().max(32).nullable().optional(),
  unit: z.string().trim().max(40).nullable().optional(),
  bought: z.string().max(32).nullable().optional(),
  checked: z.boolean().optional().default(false),
  unavailable: z.boolean().optional().default(false),
});

export const syncListSchema = z.object({
  expectedRevision: z.number().int().min(1),
  creates: z.array(syncItemPayloadSchema).max(500).default([]),
  updates: z.array(syncItemPayloadSchema).max(500).default([]),
  deletes: z.array(z.string().min(1).max(64)).max(500).default([]),
  order: z.array(z.string().min(1).max(64)).max(2000).optional(),
  bumpRound: z.boolean().optional(),
});

export const deleteListSchema = z.object({
  expectedRevision: z.number().int().min(1),
});

// --- Whitelisted Response DTOs ---

export interface LoginThrottleStatus {
  maxAttempts: number;
  remainingAttempts: number;
  retryAfter: number;
}

export interface BootstrapResponse {
  authenticated: boolean;
  csrfToken: string;
  serverTime: number;
  cachePartition?: string;
  sessionExpiresAt?: number;
  defaultRetentionDays?: number;
  loginThrottle?: LoginThrottleStatus;
}

export interface ListDirectoryEntry {
  id: string;
  name: string;
  remainingCount: number;
  totalCount: number;
  revision: number;
  round: number;
  retentionDays: number | null;
  modifiedAt: number;
  expiresAt: number | null;
}

export interface ItemDto {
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
  hasAudio: boolean;
  audioRevision: number | null;
  audioDurationMs: number | null;
}

export interface ListSnapshotDto {
  id: string;
  name: string;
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
  unavailableCount: number;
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
  earliestExpiry: number | null;
  currentList?: {
    id: string;
    revision: number;
    round: number;
    expiresAt: number | null;
  };
}
