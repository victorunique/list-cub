import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  CloudOff,
  Flag,
  Lock,
  Menu,
  Mic,
  MoreHorizontal,
  Plus,
  ShoppingBasket,
  SlidersHorizontal,
  Square,
} from 'lucide-react';
import {
  PBKDF2_SCHEME_VERSION,
  type BootstrapResponse,
  type FinishPreviewDto,
  type ItemDto,
  type ListDirectoryEntry,
  type ListSnapshotDto,
  type SyncResponseDto,
} from '@contracts/index';
import {
  computeListProgress,
  deriveItemStatus,
  evaluateOfflineOp,
  formatMilli,
  hasBatchDelimiter,
  isExpired,
  isItemPurchased,
  normalizeDuplicateKey,
  parseBatchInput,
  parseQuantityToMilli,
  parseSingleItemText,
  remainingMilli,
  type ParsedDraftItem,
} from '@domain/index';
import { Modal } from './components/Modal.js';
import { SettingsModal } from './components/SettingsModal.js';
import {
  BatchPreviewModal,
  ConflictModal,
  EditItemModal,
  FinishShoppingModal,
  ListSettingsModal,
  NewListModal,
  PrivateUnlockModal,
  QuantityEditorModal,
} from './components/ShoppingModals.js';
import { SetupWizard } from './components/SetupWizard.js';
import { UnlockScreen } from './components/UnlockScreen.js';
import { api, ApiClientError } from './lib/api.js';
import { derivePasswordKey, generateId, generateSalt } from './lib/crypto.js';
import {
  WakeLockController,
  isWebSpeechSupported,
  startVoiceDictation,
  type VoiceSession,
} from './lib/devices.js';
import { compressPhotoFile } from './lib/photo.js';
import {
  clearAllOfflineData,
  commitOfflineProgressOp,
  deleteOrdinaryListSnapshot,
  getMetaValue,
  loadOrdinaryDirectory,
  loadOrdinaryListSnapshot,
  loadQueuedOps,
  removeQueuedOp,
  saveOrdinaryDirectory,
  saveOrdinaryListSnapshot,
  setMetaValue,
  updateQueuedOp,
  type QueuedProgressOp,
} from './offline/db.js';

interface UndoState {
  listId: string;
  itemId: string;
  label: string;
  prevBought: string | null;
  prevChecked: boolean;
  prevUnavailable: boolean;
}

export function App() {
  const [phase, setPhase] = useState<'loading' | 'setup' | 'locked' | 'ready'>('loading');
  const [unlockMessage, setUnlockMessage] = useState('');
  const [pbkdf2Iterations, setPbkdf2Iterations] = useState(600_000);
  const [cachePartition, setCachePartition] = useState<string>('');
  const [defaultRetentionDays, setDefaultRetentionDays] = useState<number | null>(14);

  const [online, setOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [directory, setDirectory] = useState<ListDirectoryEntry[]>([]);
  const [activeListId, setActiveListId] = useState<string | null>(null);
  const [activeList, setActiveList] = useState<ListSnapshotDto | null>(null);
  const [listUnavailableMsg, setListUnavailableMsg] = useState('');

  // Private list memory-only grant (NEVER persisted)
  const listGrantRef = useRef<{ listId: string; grant: string } | null>(null);
  const requestEpochRef = useRef(0);
  const syncEtagRef = useRef<string | null>(null);
  const syncInFlightRef = useRef(false);
  const syncBackoffIdxRef = useRef(0);

  // Offline queue & conflicts
  const [queuedOps, setQueuedOps] = useState<QueuedProgressOp[]>([]);
  const [activeConflict, setActiveConflict] = useState<QueuedProgressOp | null>(null);

  // Photo object URLs (revoked on list switch / lock / unmount)
  const [photoUrls, setPhotoUrls] = useState<Record<string, string>>({});
  const photoUrlsRef = useRef<Record<string, string>>({});
  const [lightboxPhoto, setLightboxPhoto] = useState<{ url: string; name: string } | null>(null);

  // Shopping UI state
  const [quickInput, setQuickInput] = useState('');
  const [composing, setComposing] = useState(false);
  const [purchasedExpanded, setPurchasedExpanded] = useState(false);
  const [undo, setUndo] = useState<UndoState | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  const [dragItemId, setDragItemId] = useState<string | null>(null);

  // Voice dictation
  const [voiceActive, setVoiceActive] = useState(false);
  const [voiceDisclosed, setVoiceDisclosed] = useState(false);
  const [voiceBanner, setVoiceBanner] = useState('');
  const voiceSessionRef = useRef<VoiceSession | null>(null);

  // Modals
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [newListOpen, setNewListOpen] = useState(false);
  const [listSettingsOpen, setListSettingsOpen] = useState(false);
  const [privateUnlockTargetId, setPrivateUnlockTargetId] = useState<string | null>(null);
  const [qtyEditItem, setQtyEditItem] = useState<ItemDto | null>(null);
  const [editItem, setEditItem] = useState<ItemDto | null>(null);
  const [batchModal, setBatchModal] = useState<{ open: boolean; raw: string; drafts: ParsedDraftItem[] }>({
    open: false,
    raw: '',
    drafts: [],
  });
  const [finishModalOpen, setFinishModalOpen] = useState(false);
  const [finishPreview, setFinishPreview] = useState<FinishPreviewDto | null>(null);
  const [finishStale, setFinishStale] = useState(false);
  const [finishBusy, setFinishBusy] = useState(false);
  const [finishError, setFinishError] = useState('');
  const finishKeyRef = useRef<string>('');

  // Wake lock & PWA update
  const wakeLockRef = useRef(new WakeLockController());
  const [wakeLockEnabled, setWakeLockEnabled] = useState(false);
  const [swUpdateWaiting, setSwUpdateWaiting] = useState<ServiceWorker | null>(null);
  const [syncErrorBanner, setSyncErrorBanner] = useState('');

  const quickPhotoInputRef = useRef<HTMLInputElement>(null);

  const revokeAllPhotos = useCallback(() => {
    for (const url of Object.values(photoUrlsRef.current)) {
      URL.revokeObjectURL(url);
    }
    photoUrlsRef.current = {};
    setPhotoUrls({});
    setLightboxPhoto(null);
  }, []);

  /**
   * Immediately clear private list data from memory and revoke server grant (FR-PRIV-02 #3).
   */
  const lockActivePrivateList = useCallback(
    (notifyServer = true) => {
      const currentGrant = listGrantRef.current;
      listGrantRef.current = null;
      requestEpochRef.current += 1;
      revokeAllPhotos();
      setActiveList((prev) => (prev?.privacy === 'private' ? null : prev));
      setQtyEditItem(null);
      setEditItem(null);
      setFinishModalOpen(false);
      if (notifyServer && currentGrant && navigator.onLine) {
        api
          .request(`/api/v1/lists/${currentGrant.listId}/lock`, {
            method: 'POST',
            listGrant: currentGrant.grant,
          })
          .catch(() => undefined);
      }
    },
    [revokeAllPhotos],
  );

  // Register Service Worker safely
  useEffect(() => {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker
        .register('/sw.js')
        .then((reg) => {
          if (reg.waiting) setSwUpdateWaiting(reg.waiting);
          reg.addEventListener('updatefound', () => {
            const installing = reg.installing;
            if (!installing) return;
            installing.addEventListener('statechange', () => {
              if (installing.state === 'installed' && navigator.serviceWorker.controller) {
                setSwUpdateWaiting(installing);
              }
            });
          });
        })
        .catch(() => undefined);
    }
  }, []);

  // Load photo thumbnails lazily for items that have photos
  useEffect(() => {
    if (!activeList || !online) return;
    const epoch = requestEpochRef.current;
    const grant =
      activeList.privacy === 'private' && listGrantRef.current?.listId === activeList.id
        ? listGrantRef.current.grant
        : undefined;

    for (const item of activeList.items) {
      if (!item.hasPhoto) continue;
      const cacheKey = `${item.id}:${item.photoRevision ?? 1}`;
      if (photoUrlsRef.current[cacheKey]) continue;

      api
        .request<Blob>(`/api/v1/lists/${activeList.id}/items/${item.id}/photo`, {
          listGrant: grant,
        })
        .then(({ data }) => {
          if (requestEpochRef.current !== epoch) return;
          const url = URL.createObjectURL(data);
          photoUrlsRef.current[cacheKey] = url;
          setPhotoUrls((prev) => ({ ...prev, [cacheKey]: url }));
        })
        .catch(() => undefined);
    }
  }, [activeList, online]);

  const fetchDirectory = useCallback(
    async (partition: string): Promise<ListDirectoryEntry[]> => {
      const { data } = await api.request<{
        publicRev: number;
        serverTime: number;
        lists: ListDirectoryEntry[];
      }>('/api/v1/lists');
      setDirectory(data.lists);
      if (partition) {
        await saveOrdinaryDirectory(partition, data.lists).catch(() => undefined);
      }
      return data.lists;
    },
    [],
  );

  const openList = useCallback(
    async (
      listId: string,
      options: { partition?: string; listGrant?: string; skipCache?: boolean } = {},
    ) => {
      const part = options.partition ?? cachePartition;
      const entry = directory.find((d) => d.id === listId);

      // Switching away from an unlocked private list locks it immediately
      if (listGrantRef.current && listGrantRef.current.listId !== listId) {
        lockActivePrivateList(true);
      }

      if (entry?.privacy === 'private' && !options.listGrant) {
        setPrivateUnlockTargetId(listId);
        return;
      }

      setActiveListId(listId);
      setListUnavailableMsg('');
      setUndo(null);
      if (part && (!entry || entry.privacy === 'ordinary')) {
        setMetaValue(`lastList:${part}`, listId).catch(() => undefined);
      }

      const epoch = ++requestEpochRef.current;

      if (!navigator.onLine) {
        if (entry?.privacy === 'private') {
          setActiveList(null);
          setListUnavailableMsg('Connect to open a private list.');
          return;
        }
        if (part) {
          const cached = await loadOrdinaryListSnapshot(part, listId).catch(() => null);
          const nowSec = Math.floor(Date.now() / 1000);
          if (cached && !isExpired(cached.expiresAt, nowSec)) {
            setActiveList(cached);
          } else {
            setActiveList(null);
            setListUnavailableMsg('This list isn’t available offline.');
          }
        }
        return;
      }

      try {
        const grant =
          options.listGrant ??
          (listGrantRef.current?.listId === listId ? listGrantRef.current.grant : undefined);
        const { data } = await api.request<ListSnapshotDto>(`/api/v1/lists/${listId}`, {
          listGrant: grant,
        });
        if (requestEpochRef.current !== epoch) return;
        setActiveList(data);
        if (data.privacy === 'ordinary' && part) {
          await saveOrdinaryListSnapshot(part, data).catch(() => undefined);
        }
      } catch (err) {
        if (requestEpochRef.current !== epoch) return;
        if (err instanceof ApiClientError && err.status === 401) {
          await clearAllOfflineData().catch(() => undefined);
          lockActivePrivateList(false);
          setPhase('locked');
          setUnlockMessage('Your session ended. Please unlock ListCub again.');
          return;
        }
        if (err instanceof ApiClientError && (err.status === 403 || err.status === 404)) {
          if (entry?.privacy === 'private') {
            setPrivateUnlockTargetId(listId);
            setActiveList(null);
          } else {
            if (part) await deleteOrdinaryListSnapshot(part, listId).catch(() => undefined);
            setActiveList(null);
            setListUnavailableMsg('This list is no longer available.');
          }
          return;
        }
        // Network failure fallback to cached ordinary list
        if (part && (!entry || entry.privacy === 'ordinary')) {
          const cached = await loadOrdinaryListSnapshot(part, listId).catch(() => null);
          if (cached) {
            setActiveList(cached);
            return;
          }
        }
        setListUnavailableMsg('Couldn’t load this list.');
      }
    },
    [cachePartition, directory, lockActivePrivateList],
  );

  // Replay queued offline progress ops upon reconnect (TDD §6.3)
  const replayOfflineQueue = useCallback(
    async (partition: string) => {
      if (!partition || !navigator.onLine) return;
      const ops = await loadQueuedOps(partition).catch(() => []);
      setQueuedOps(ops);
      if (ops.length === 0) return;

      for (const op of ops) {
        if (op.state === 'conflict') continue;
        try {
          const { data: srvList } = await api.request<ListSnapshotDto>(`/api/v1/lists/${op.listId}`);
          const srvItem = srvList.items.find((i) => i.id === op.itemId) ?? null;
          const srvParsed = srvItem
            ? {
                id: srvItem.id,
                revision: srvItem.revision,
                target: srvItem.quantity !== null ? (parseQuantityToMilli(srvItem.quantity).ok ? (parseQuantityToMilli(srvItem.quantity) as { ok: true; value: number }).value : null) : null,
                bought: srvItem.bought !== null ? (parseQuantityToMilli(srvItem.bought, { allowZero: true }).ok ? (parseQuantityToMilli(srvItem.bought, { allowZero: true }) as { ok: true; value: number }).value : 0) : 0,
                checked: srvItem.checked,
                unavailable: srvItem.unavailable,
              }
            : null;

          const decision = evaluateOfflineOp(op, srvList.round, srvParsed);
          if (decision.action === 'discard_missing' || decision.action === 'already_synced') {
            await removeQueuedOp(op.opId);
          } else if (decision.action === 'submit') {
            await updateQueuedOp({ ...op, state: 'sending' });
            await api.request(`/api/v1/lists/${op.listId}/items/${op.itemId}/progress`, {
              method: 'PUT',
              idempotencyKey: op.opId,
              body: {
                baseItemRevision: op.baseItemRevision,
                round: op.round,
                ...(op.desiredBought !== null
                  ? { bought: formatMilli(op.desiredBought) }
                  : { checked: !!op.desiredChecked }),
                offlineReplay: true,
              },
            });
            await removeQueuedOp(op.opId);
          } else if (
            decision.action === 'conflict_progress' ||
            decision.action === 'conflict_round_or_target'
          ) {
            await updateQueuedOp({
              ...op,
              state: 'conflict',
              conflictKind:
                decision.action === 'conflict_progress' ? 'progress' : 'round_or_target',
              conflictServerItem: decision.serverItem,
            });
          }
        } catch (err) {
          if (err instanceof ApiClientError && err.status === 401) {
            await clearAllOfflineData().catch(() => undefined);
            setQueuedOps([]);
            setPhase('locked');
            setUnlockMessage('Your session ended. Please unlock ListCub again.');
            return;
          }
          if (err instanceof ApiClientError && (err.status === 403 || err.status === 404)) {
            await removeQueuedOp(op.opId);
            await deleteOrdinaryListSnapshot(partition, op.listId).catch(() => undefined);
          } else {
            await updateQueuedOp({ ...op, state: 'failed' });
          }
        }
      }

      const remaining = await loadQueuedOps(partition).catch(() => []);
      setQueuedOps(remaining);
      const firstConflict = remaining.find((o) => o.state === 'conflict') ?? null;
      if (firstConflict) setActiveConflict(firstConflict);
    },
    [],
  );

  // Bootstrap application
  const bootstrap = useCallback(async () => {
    try {
      const { data } = await api.request<BootstrapResponse>('/api/v1/bootstrap');
      api.setCsrfToken(data.csrfToken);
      setPbkdf2Iterations(data.pbkdf2Iterations);
      if (data.defaultRetentionDays !== undefined) {
        setDefaultRetentionDays(data.defaultRetentionDays);
      }

      if (!data.initialised) {
        setPhase('setup');
        return;
      }
      if (!data.authenticated || !data.cachePartition) {
        setPhase('locked');
        return;
      }

      setCachePartition(data.cachePartition);
      await setMetaValue('activePartition', data.cachePartition).catch(() => undefined);
      setPhase('ready');

      await replayOfflineQueue(data.cachePartition);
      const lists = await fetchDirectory(data.cachePartition);
      const lastId = await getMetaValue<string>(`lastList:${data.cachePartition}`).catch(() => null);
      const candidate =
        (lastId && lists.find((l) => l.id === lastId)) ||
        lists.find((l) => l.privacy === 'ordinary') ||
        null;

      if (candidate) {
        if (candidate.privacy === 'private') {
          setPrivateUnlockTargetId(candidate.id);
        } else {
          await openList(candidate.id, { partition: data.cachePartition });
        }
      }
    } catch (err) {
      // Offline startup fallback for ordinary lists
      if (!navigator.onLine) {
        const part = await getMetaValue<string>('activePartition').catch(() => null);
        const lockedFlag = await getMetaValue<boolean>('lockedFlag').catch(() => false);
        if (part && !lockedFlag) {
          const cachedDir = await loadOrdinaryDirectory(part).catch(() => null);
          if (cachedDir) {
            setCachePartition(part);
            setDirectory(cachedDir);
            const ops = await loadQueuedOps(part).catch(() => []);
            setQueuedOps(ops);
            setPhase('ready');
            const lastId = await getMetaValue<string>(`lastList:${part}`).catch(() => null);
            const target =
              (lastId && cachedDir.find((l) => l.id === lastId && l.privacy === 'ordinary')) ||
              cachedDir.find((l) => l.privacy === 'ordinary');
            if (target) {
              const snap = await loadOrdinaryListSnapshot(part, target.id).catch(() => null);
              const nowSec = Math.floor(Date.now() / 1000);
              setActiveListId(target.id);
              if (snap && !isExpired(snap.expiresAt, nowSec)) {
                setActiveList(snap);
              } else {
                setListUnavailableMsg('This list isn’t available offline.');
              }
            }
            return;
          }
        }
        setPhase('locked');
        setUnlockMessage('Connect to the internet to unlock ListCub.');
        return;
      }

      // Online error (e.g. Worker secrets or D1 binding not yet configured)
      setPhase('locked');
      setUnlockMessage(
        err instanceof ApiClientError
          ? err.message
          : 'Could not reach the ListCub server. Check your Worker Secrets (SERVER_PEPPER) and D1 binding.',
      );
    }
  }, [fetchDirectory, openList, replayOfflineQueue]);

  useEffect(() => {
    bootstrap();
  }, []);

  // Lightweight sync check (30s foreground polling, focus, online)
  const runSyncCheck = useCallback(async () => {
    if (phase !== 'ready' || !navigator.onLine || document.visibilityState !== 'visible') return;
    if (syncInFlightRef.current) return;
    syncInFlightRef.current = true;
    try {
      if (cachePartition) {
        await replayOfflineQueue(cachePartition);
      }
      const query = activeListId ? `?listId=${encodeURIComponent(activeListId)}` : '';
      const grant =
        activeList?.privacy === 'private' && listGrantRef.current?.listId === activeList.id
          ? listGrantRef.current.grant
          : undefined;

      const { status, etag } = await api.request<SyncResponseDto>(`/api/v1/sync${query}`, {
        etag: syncEtagRef.current ?? undefined,
        listGrant: grant,
      });
      syncBackoffIdxRef.current = 0;
      setSyncErrorBanner('');

      if (status !== 304) {
        if (etag) syncEtagRef.current = etag;
        await fetchDirectory(cachePartition);
        if (activeListId && (activeList?.privacy !== 'private' || grant)) {
          await openList(activeListId, { partition: cachePartition, listGrant: grant });
        }
      }
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        await clearAllOfflineData().catch(() => undefined);
        lockActivePrivateList(false);
        setPhase('locked');
        setUnlockMessage('Your session ended. Please unlock ListCub again.');
        return;
      }
      syncBackoffIdxRef.current = Math.min(syncBackoffIdxRef.current + 1, 3);
      setSyncErrorBanner('Sync delayed. Showing last known data.');
    } finally {
      syncInFlightRef.current = false;
    }
  }, [activeList?.id, activeList?.privacy, activeListId, cachePartition, fetchDirectory, lockActivePrivateList, openList, phase, replayOfflineQueue]);

  // 30-second foreground polling with exponential backoff (30, 60, 120, 300s)
  useEffect(() => {
    if (phase !== 'ready') return;
    const intervals = [30_000, 60_000, 120_000, 300_000];
    let timer: number;

    const schedule = () => {
      const delay = intervals[syncBackoffIdxRef.current] ?? 30_000;
      timer = window.setTimeout(async () => {
        await runSyncCheck();
        schedule();
      }, delay);
    };
    schedule();

    return () => window.clearTimeout(timer);
  }, [phase, runSyncCheck]);

  // Network, visibilitychange, pagehide, bfcache pageshow lifecycle
  useEffect(() => {
    const onOnline = () => {
      setOnline(true);
      runSyncCheck();
    };
    const onOffline = () => {
      setOnline(false);
      // Private lists must lock immediately on disconnect (FR-PRIV-02 #3)
      if (listGrantRef.current || activeList?.privacy === 'private') {
        lockActivePrivateList(false);
        setListUnavailableMsg('Connect to open a private list.');
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (listGrantRef.current || activeList?.privacy === 'private') {
          lockActivePrivateList(true);
        }
        wakeLockRef.current.release();
      } else {
        if (wakeLockEnabled) wakeLockRef.current.acquire();
        runSyncCheck();
      }
    };
    const onPageHide = () => {
      if (listGrantRef.current || activeList?.privacy === 'private') {
        lockActivePrivateList(true);
      }
      wakeLockRef.current.release();
    };
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) {
        lockActivePrivateList(false);
        runSyncCheck();
      }
    };

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);

    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [activeList?.privacy, lockActivePrivateList, runSyncCheck, wakeLockEnabled]);

  // Helper to get active list grant if private
  const currentGrant = useCallback((): string | undefined => {
    if (activeList?.privacy === 'private' && listGrantRef.current?.listId === activeList.id) {
      return listGrantRef.current.grant;
    }
    return undefined;
  }, [activeList]);

  const showUndoToast = useCallback((state: UndoState) => {
    setUndo(state);
    if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current);
    undoTimerRef.current = window.setTimeout(() => setUndo(null), 6000);
  }, []);

  // Toggle item tick or update progress (works online & offline for ordinary lists!)
  const updateItemProgress = useCallback(
    async (
      item: ItemDto,
      next: { bought?: string; checked?: boolean; unavailable?: boolean },
      options: { showUndoLabel?: string } = {},
    ) => {
      if (!activeList) return;
      const listId = activeList.id;

      const prevBought = item.bought;
      const prevChecked = item.checked;
      const prevUnavailable = item.unavailable;

      const nextBought = item.quantity !== null ? (next.bought ?? item.bought ?? '0') : null;
      const nextChecked = item.quantity === null ? (next.checked ?? item.checked) : false;
      const purchasedNow =
        item.quantity === null ? nextChecked : nextBought === item.quantity;
      const nextUnavailable = purchasedNow ? false : (next.unavailable ?? item.unavailable);

      // Optimistic local state
      const updatedItems = activeList.items.map((i) =>
        i.id === item.id
          ? {
              ...i,
              bought: nextBought,
              checked: nextChecked,
              unavailable: nextUnavailable,
            }
          : i,
      );
      const optimisticSnapshot: ListSnapshotDto = { ...activeList, items: updatedItems };
      setActiveList(optimisticSnapshot);

      // Offline path (ordinary lists only)
      if (!navigator.onLine) {
        if (activeList.privacy === 'private') {
          lockActivePrivateList(false);
          return;
        }
        const targetMilli =
          item.quantity !== null ? (parseQuantityToMilli(item.quantity) as { ok: true; value: number }).value : null;
        const baseBoughtMilli =
          item.bought !== null ? (parseQuantityToMilli(item.bought, { allowZero: true }) as { ok: true; value: number }).value : 0;
        const desiredBoughtMilli =
          nextBought !== null ? (parseQuantityToMilli(nextBought, { allowZero: true }) as { ok: true; value: number }).value : null;

        const op: QueuedProgressOp = {
          opId: generateId('op'),
          partition: cachePartition,
          listId,
          itemId: item.id,
          round: activeList.round,
          baseItemRevision: item.revision,
          baseTarget: targetMilli,
          baseBought: baseBoughtMilli,
          baseChecked: prevChecked,
          desiredBought: desiredBoughtMilli,
          desiredChecked: targetMilli === null ? nextChecked : null,
          state: 'queued',
          createdAt: Date.now(),
        };
        await commitOfflineProgressOp(cachePartition, optimisticSnapshot, op);
        const allOps = await loadQueuedOps(cachePartition);
        setQueuedOps(allOps);
        if (options.showUndoLabel) {
          showUndoToast({
            listId,
            itemId: item.id,
            label: options.showUndoLabel,
            prevBought,
            prevChecked,
            prevUnavailable,
          });
        }
        return;
      }

      // Online path
      try {
        const { data } = await api.request<{ item: ItemDto }>(
          `/api/v1/lists/${listId}/items/${item.id}/progress`,
          {
            method: 'PUT',
            listGrant: currentGrant(),
            idempotencyKey: generateId('prg'),
            body: {
              baseItemRevision: item.revision,
              round: activeList.round,
              ...(item.quantity !== null ? { bought: nextBought! } : { checked: nextChecked }),
              unavailable: nextUnavailable,
            },
          },
        );
        const committedSnapshot: ListSnapshotDto = {
          ...activeList,
          revision: activeList.revision + 1,
          items: activeList.items.map((i) => (i.id === item.id ? data.item : i)),
        };
        setActiveList(committedSnapshot);
        if (committedSnapshot.privacy === 'ordinary' && cachePartition) {
          await saveOrdinaryListSnapshot(cachePartition, committedSnapshot).catch(() => undefined);
        }
        fetchDirectory(cachePartition).catch(() => undefined);
        if (options.showUndoLabel) {
          showUndoToast({
            listId,
            itemId: item.id,
            label: options.showUndoLabel,
            prevBought,
            prevChecked,
            prevUnavailable,
          });
        }
      } catch (err) {
        // Refresh from server on conflict
        await openList(listId, { listGrant: currentGrant() });
        throw err;
      }
    },
    [activeList, cachePartition, currentGrant, fetchDirectory, lockActivePrivateList, openList, showUndoToast],
  );

  // Quick add submission
  const handleQuickAddSubmit = useCallback(async () => {
    if (!activeList || !online) return;
    const raw = quickInput.trim();
    if (!raw) return;

    const existingMap = new Map<string, ItemDto>();
    for (const item of activeList.items) {
      const k = normalizeDuplicateKey(item.name, item.isUntitled);
      if (k) existingMap.set(k, item);
    }

    if (hasBatchDelimiter(raw)) {
      const drafts = parseBatchInput(raw);
      if (drafts.length > 0) {
        setBatchModal({ open: true, raw, drafts });
      }
      return;
    }

    const parsed = parseSingleItemText(raw);
    const dupKey = normalizeDuplicateKey(parsed.name, false);
    if (dupKey && existingMap.has(dupKey)) {
      setBatchModal({ open: true, raw, drafts: [parsed] });
      return;
    }

    setQuickInput('');
    try {
      await api.request(`/api/v1/lists/${activeList.id}/items`, {
        method: 'POST',
        listGrant: currentGrant(),
        body: {
          id: generateId('itm'),
          name: parsed.name,
          quantity: parsed.quantity,
          unit: parsed.unit,
        },
      });
      await openList(activeList.id, { listGrant: currentGrant() });
      await fetchDirectory(cachePartition);
    } catch {
      setQuickInput(raw); // Preserve input on failure (FR-ITEM-01)
    }
  }, [activeList, cachePartition, currentGrant, fetchDirectory, online, openList, quickInput]);

  // Reorder items (drag-and-drop or Move up/down)
  const handleReorder = useCallback(
    async (newOrderIds: string[]) => {
      if (!activeList || !online) return;
      const byId = new Map(activeList.items.map((i) => [i.id, i]));
      const reordered = newOrderIds.map((id) => byId.get(id)!).filter(Boolean);
      setActiveList({ ...activeList, items: reordered });
      try {
        await api.request(`/api/v1/lists/${activeList.id}/order`, {
          method: 'PUT',
          listGrant: currentGrant(),
          body: { expectedRevision: activeList.revision, itemIds: newOrderIds },
        });
        await openList(activeList.id, { listGrant: currentGrant() });
      } catch {
        await openList(activeList.id, { listGrant: currentGrant() });
      }
    },
    [activeList, currentGrant, online, openList],
  );

  // Open Finish Shopping preview
  const openFinishPreview = useCallback(async () => {
    if (!activeList || !online || queuedOps.length > 0) return;
    setFinishError('');
    setFinishStale(false);
    setFinishModalOpen(true);
    finishKeyRef.current = generateId('fin');
    try {
      const { data } = await api.request<FinishPreviewDto>(
        `/api/v1/lists/${activeList.id}/finish-preview`,
        { listGrant: currentGrant() },
      );
      setFinishPreview(data);
    } catch (err) {
      setFinishError(err instanceof Error ? err.message : 'Couldn’t load preview.');
    }
  }, [activeList, currentGrant, online, queuedOps.length]);

  // Derived lists & progress
  const { pendingItems, purchasedItems, progress } = useMemo(() => {
    if (!activeList) {
      return {
        pendingItems: [] as ItemDto[],
        purchasedItems: [] as ItemDto[],
        progress: { total: 0, bought: 0, remaining: 0 },
      };
    }
    const pending: ItemDto[] = [];
    const purchased: ItemDto[] = [];
    const progressInputs = activeList.items.map((i) => {
      const target =
        i.quantity !== null && parseQuantityToMilli(i.quantity).ok
          ? (parseQuantityToMilli(i.quantity) as { ok: true; value: number }).value
          : null;
      const bought =
        i.bought !== null && parseQuantityToMilli(i.bought, { allowZero: true }).ok
          ? (parseQuantityToMilli(i.bought, { allowZero: true }) as { ok: true; value: number }).value
          : 0;
      const fields = { target, bought, checked: i.checked, unavailable: i.unavailable };
      if (isItemPurchased(fields)) {
        purchased.push(i);
      } else {
        pending.push(i);
      }
      return fields;
    });
    return {
      pendingItems: pending,
      purchasedItems: purchased,
      progress: computeListProgress(progressInputs),
    };
  }, [activeList]);

  const existingNamesMap = useMemo(() => {
    const map = new Map<string, ItemDto>();
    if (!activeList) return map;
    for (const item of activeList.items) {
      const k = normalizeDuplicateKey(item.name, item.isUntitled);
      if (k) map.set(k, item);
    }
    return map;
  }, [activeList]);

  // Render loading / setup / locked screens
  if (phase === 'loading') {
    return (
      <div className="lockpage">
        <div className="brand">
          <span className="mark">
            <img src="/listcub.svg" alt="" />
          </span>
          <span>ListCub</span>
        </div>
      </div>
    );
  }

  if (phase === 'setup') {
    return (
      <SetupWizard
        pbkdf2Iterations={pbkdf2Iterations}
        onComplete={() => {
          setUnlockMessage('Setup complete! Enter your new family passcode to begin.');
          setPhase('locked');
        }}
      />
    );
  }

  if (phase === 'locked') {
    return (
      <UnlockScreen
        pbkdf2Iterations={pbkdf2Iterations}
        message={unlockMessage}
        onUnlocked={async (sess) => {
          api.setCsrfToken(sess.csrfToken);
          setCachePartition(sess.cachePartition);
          setDefaultRetentionDays(sess.defaultRetentionDays);
          setUnlockMessage('');
          await setMetaValue('activePartition', sess.cachePartition).catch(() => undefined);
          await setMetaValue('lockedFlag', false).catch(() => undefined);
          setPhase('ready');
          await replayOfflineQueue(sess.cachePartition);
          const lists = await fetchDirectory(sess.cachePartition);
          const lastId = await getMetaValue<string>(`lastList:${sess.cachePartition}`).catch(() => null);
          const candidate =
            (lastId && lists.find((l) => l.id === lastId)) ||
            lists.find((l) => l.privacy === 'ordinary') ||
            null;
          if (candidate) {
            if (candidate.privacy === 'private') {
              setPrivateUnlockTargetId(candidate.id);
            } else {
              await openList(candidate.id, { partition: sess.cachePartition });
            }
          }
        }}
      />
    );
  }

  const conflictCount = queuedOps.filter((o) => o.state === 'conflict').length;
  const pendingCount = queuedOps.length;

  const renderListNavItems = (onPick?: () => void, hideTitle = false) => (
    <div className="listnav">
      {!hideTitle && <div className="navtitle">My lists</div>}
      {directory.map((entry) => {
        const chosen = activeListId === entry.id && activeList?.id === entry.id;
        return (
          <button
            key={entry.id}
            type="button"
            className={`navitem${chosen ? ' chosen' : ''}`}
            aria-current={chosen ? 'page' : undefined}
            data-testid={`nav-list-${entry.id}`}
            onClick={() => {
              onPick?.();
              openList(entry.id);
            }}
          >
            {entry.privacy === 'private' ? (
              <>
                <Lock size={19} aria-hidden="true" />
                <span>Private list</span>
              </>
            ) : (
              <>
                <ShoppingBasket size={19} aria-hidden="true" />
                <span>{entry.name}</span>
                <span className="count">{entry.remainingCount}</span>
              </>
            )}
          </button>
        );
      })}
      <button
        type="button"
        className="new-list-btn"
        disabled={!online}
        data-testid="new-list-btn"
        onClick={() => {
          onPick?.();
          setNewListOpen(true);
        }}
      >
        <Plus size={19} /> New list
      </button>
    </div>
  );

  const renderGroceryRow = (item: ItemDto, isPurchasedRow: boolean) => {
    const targetM =
      item.quantity !== null && parseQuantityToMilli(item.quantity).ok
        ? (parseQuantityToMilli(item.quantity) as { ok: true; value: number }).value
        : null;
    const boughtM =
      item.bought !== null && parseQuantityToMilli(item.bought, { allowZero: true }).ok
        ? (parseQuantityToMilli(item.bought, { allowZero: true }) as { ok: true; value: number }).value
        : 0;
    const status = deriveItemStatus({
      target: targetM,
      bought: boughtM,
      checked: item.checked,
      unavailable: item.unavailable,
    });
    const remStr =
      targetM !== null && boughtM > 0 && boughtM < targetM
        ? formatMilli(remainingMilli(targetM, boughtM))
        : null;
    const photoKey = `${item.id}:${item.photoRevision ?? 1}`;
    const photoUrl = item.hasPhoto ? photoUrls[photoKey] : undefined;

    return (
      <div
        key={item.id}
        className={`item-row${isPurchasedRow ? ' done' : ''}${dragItemId === item.id ? ' dragging' : ''}`}
        draggable={online && !isPurchasedRow}
        onDragStart={() => setDragItemId(item.id)}
        onDragOver={(e) => {
          if (dragItemId && dragItemId !== item.id) e.preventDefault();
        }}
        onDrop={(e) => {
          e.preventDefault();
          if (!dragItemId || dragItemId === item.id || !activeList) return;
          const ids = activeList.items.map((i) => i.id);
          const fromIdx = ids.indexOf(dragItemId);
          const toIdx = ids.indexOf(item.id);
          if (fromIdx >= 0 && toIdx >= 0) {
            ids.splice(fromIdx, 1);
            ids.splice(toIdx, 0, dragItemId);
            handleReorder(ids);
          }
          setDragItemId(null);
        }}
        onDragEnd={() => setDragItemId(null)}
        data-testid={`item-row-${item.id}`}
      >
        {/* 1. Completion circle (left) */}
        <button
          type="button"
          className={`tick-btn${status === 'partial' ? ' partial' : status === 'purchased' ? ' done' : ''}`}
          role="checkbox"
          aria-checked={status === 'purchased' ? true : status === 'partial' ? 'mixed' : false}
          aria-label={
            status === 'purchased' ? `Mark ${item.name} not bought` : `Mark ${item.name} bought`
          }
          data-testid={`tick-${item.id}`}
          onClick={() => {
            if (status === 'purchased') {
              updateItemProgress(
                item,
                item.quantity !== null ? { bought: '0' } : { checked: false },
              );
            } else {
              updateItemProgress(
                item,
                item.quantity !== null ? { bought: item.quantity } : { checked: true },
                { showUndoLabel: `Bought ${item.name}` },
              );
            }
          }}
        >
          <span className="tick-circle">
            {status === 'purchased' && <Check size={16} strokeWidth={3} />}
          </span>
        </button>

        {/* 2. Name & note (middle -> Edit item) */}
        <button
          type="button"
          className="item-name-btn"
          disabled={!online}
          data-testid={`edit-trigger-${item.id}`}
          onClick={() => setEditItem(item)}
        >
          <span className="item-title">{item.name}</span>
          {item.note && <small>{item.note}</small>}
          {item.unavailable && <span className="unavail-badge">Unavailable</span>}
        </button>

        {/* 3. Optional photo thumbnail */}
        {item.hasPhoto && (
          <button
            type="button"
            className="photo-thumb-btn"
            aria-label={`View photo for ${item.name}`}
            onClick={() => {
              if (photoUrl) {
                setLightboxPhoto({ url: photoUrl, name: item.name });
              }
            }}
          >
            {photoUrl ? (
              <img src={photoUrl} alt={item.name} />
            ) : (
              <Camera size={18} aria-hidden="true" />
            )}
          </button>
        )}

        {/* 4. Optional quantity pill (right -> QuantityEditor) */}
        {item.quantity !== null && (
          <button
            type="button"
            className={`qty-btn${status === 'partial' ? ' partial' : ''}`}
            aria-label={`Adjust quantity for ${item.name}`}
            data-testid={`qty-btn-${item.id}`}
            onClick={() => setQtyEditItem(item)}
          >
            <span className="qty-pill">
              {status === 'partial' ? (
                <>
                  {item.bought} / {item.quantity}
                  <small>{remStr} left</small>
                </>
              ) : (
                <>
                  {item.quantity}
                  {item.unit ? ` ${item.unit}` : ''}
                </>
              )}
            </span>
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="shell">
      {/* Header */}
      <header className="app-header">
        <div className="row" style={{ gap: 6 }}>
          <button
            type="button"
            className="mobile-only"
            aria-label="Open my lists"
            data-testid="mobile-lists-btn"
            onClick={() => setMobileNavOpen(true)}
          >
            <Menu size={22} />
          </button>
          <div className="brand">
            <span className="mark">
              <img src="/listcub.svg" alt="" />
            </span>
            <span>ListCub</span>
          </div>
        </div>

        <div className="controls">
          <button
            type="button"
            className={`state-pill${!online ? ' off' : conflictCount > 0 ? ' conflict' : pendingCount > 0 ? ' pending' : ''}`}
            aria-live="polite"
            data-testid="sync-status-btn"
            onClick={() => {
              if (conflictCount > 0) {
                const c = queuedOps.find((o) => o.state === 'conflict');
                if (c) setActiveConflict(c);
              } else if (online) {
                runSyncCheck();
              }
            }}
          >
            {!online ? <CloudOff size={18} /> : <Cloud size={18} />}
            <span>
              {!online
                ? 'Offline'
                : conflictCount > 0
                  ? `${conflictCount} conflict`
                  : pendingCount > 0
                    ? `${pendingCount} pending`
                    : 'Synced'}
            </span>
          </button>

          <button
            type="button"
            className="header-lock-btn"
            aria-label="Lock app"
            data-testid="header-lock-btn"
            onClick={async () => {
              lockActivePrivateList(true);
              wakeLockRef.current.release();
              await setMetaValue('lockedFlag', true).catch(() => undefined);
              if (online) {
                await api.request('/api/v1/auth/lock', { method: 'POST' }).catch(() => undefined);
              }
              setPhase('locked');
              setUnlockMessage('ListCub is locked.');
            }}
          >
            <Lock size={20} />
          </button>

          <button
            type="button"
            aria-label="Settings"
            data-testid="settings-btn"
            onClick={() => setSettingsOpen(true)}
          >
            <SlidersHorizontal size={20} />
          </button>
        </div>
      </header>

      <div className="layout">
        {/* Desktop Sidebar */}
        <aside className="sidebar" aria-label="My lists">
          {renderListNavItems()}
        </aside>

        {/* Main Column */}
        <main className="main-col">
          {/* Status banners */}
          {!online && (
            <div className="banner warn-box" role="status" data-testid="offline-banner">
              <span>Offline · Changes will sync when you’re back online.</span>
            </div>
          )}
          {syncErrorBanner && online && (
            <div className="banner warn-box" role="status">
              <span>{syncErrorBanner}</span>
              <button type="button" className="btn secondary" onClick={() => runSyncCheck()}>
                Retry
              </button>
            </div>
          )}
          {swUpdateWaiting && (
            <div className="banner pale-box" role="status">
              <span>A new version of ListCub is ready.</span>
              <button
                type="button"
                className="btn primary"
                disabled={pendingCount > 0 || quickInput.trim().length > 0}
                onClick={() => {
                  swUpdateWaiting.postMessage({ type: 'SKIP_WAITING' });
                  window.location.reload();
                }}
              >
                Update now
              </button>
            </div>
          )}

          {/* Active list or empty / unavailable states */}
          {!activeList ? (
            <div className="empty-state">
              <img src="/cub.png" alt="" />
              {listUnavailableMsg ? (
                <>
                  <h2>{listUnavailableMsg}</h2>
                  <p>Check your connection or pick another list.</p>
                </>
              ) : directory.length === 0 ? (
                <>
                  <h2>Create your first list</h2>
                  <p>Keep groceries, errands, or private gift ideas synced across your family.</p>
                  <button
                    type="button"
                    className="btn primary"
                    disabled={!online}
                    data-testid="empty-create-list-btn"
                    onClick={() => setNewListOpen(true)}
                  >
                    <Plus size={19} /> New list
                  </button>
                </>
              ) : (
                <>
                  <h2>Choose a list</h2>
                  <p>Pick a list from My lists to start shopping.</p>
                  <button
                    type="button"
                    className="btn secondary mobile-only"
                    onClick={() => setMobileNavOpen(true)}
                  >
                    Open my lists
                  </button>
                </>
              )}
            </div>
          ) : (
            <>
              {/* Hero Progress Card */}
              <section className="hero" aria-label="List progress">
                <button
                  type="button"
                  className="more-btn"
                  aria-label="List options"
                  disabled={!online}
                  data-testid="list-options-btn"
                  onClick={() => setListSettingsOpen(true)}
                >
                  <MoreHorizontal size={22} />
                </button>
                <h1 data-testid="active-list-title">{activeList.name}</h1>
                <p className="summary" data-testid="list-progress-summary">
                  {progress.total === 0
                    ? 'Empty list'
                    : `${progress.bought} of ${progress.total} bought · ${progress.remaining} left`}
                </p>
                {progress.total > 0 && (
                  <div className="progress-track" aria-hidden="true">
                    <div
                      className="progress-fill"
                      style={{ width: `${Math.round((progress.bought / progress.total) * 100)}%` }}
                    />
                  </div>
                )}
                <img className="cub" src="/cub.png" alt="" />
              </section>

              {/* Quick Add Composer */}
              <div className="composer-wrap">
                {voiceBanner && (
                  <div className="warn-box" style={{ marginBottom: 8 }}>
                    {voiceBanner}
                  </div>
                )}
                <div className="composer">
                  <button
                    type="button"
                    className="primary add-btn"
                    aria-label="Add item"
                    disabled={!online}
                    data-testid="quick-add-btn"
                    onClick={handleQuickAddSubmit}
                  >
                    <Plus size={22} />
                  </button>
                  <textarea
                    value={quickInput}
                    disabled={!online}
                    placeholder={online ? 'Add an item…' : 'Connect to add items…'}
                    aria-label="Add an item"
                    data-testid="quick-add-input"
                    onCompositionStart={() => setComposing(true)}
                    onCompositionEnd={() => setComposing(false)}
                    onChange={(e) => setQuickInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && !composing) {
                        e.preventDefault();
                        handleQuickAddSubmit();
                      }
                    }}
                  />
                  <input
                    ref={quickPhotoInputRef}
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    capture="environment"
                    style={{ display: 'none' }}
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (!file || !activeList) return;
                      try {
                        const compressed = await compressPhotoFile(file);
                        const fd = new FormData();
                        fd.append('id', generateId('itm'));
                        fd.append('name', quickInput.trim());
                        fd.append('photo', compressed.blob, 'photo.webp');
                        await api.request(`/api/v1/lists/${activeList.id}/items/photo`, {
                          method: 'POST',
                          listGrant: currentGrant(),
                          rawBody: fd,
                        });
                        setQuickInput('');
                        await openList(activeList.id, { listGrant: currentGrant() });
                        await fetchDirectory(cachePartition);
                      } catch (err) {
                        setVoiceBanner(err instanceof Error ? err.message : 'Photo upload failed.');
                      }
                    }}
                  />
                  <button
                    type="button"
                    aria-label="Add item with photo"
                    disabled={!online}
                    onClick={() => quickPhotoInputRef.current?.click()}
                  >
                    <Camera size={20} />
                  </button>
                  {isWebSpeechSupported() && (
                    <button
                      type="button"
                      aria-label={voiceActive ? 'Stop voice dictation' : 'Voice dictation'}
                      disabled={!online}
                      onClick={() => {
                        if (voiceActive) {
                          voiceSessionRef.current?.stop();
                          setVoiceActive(false);
                          return;
                        }
                        if (!voiceDisclosed) {
                          setVoiceBanner(
                            'Browser speech recognition may send audio to your browser or OS provider. ListCub does not store audio.',
                          );
                          setVoiceDisclosed(true);
                        }
                        setVoiceActive(true);
                        voiceSessionRef.current = startVoiceDictation({
                          onResult: (transcript) => {
                            setQuickInput((prev) => (prev ? `${prev}, ${transcript}` : transcript));
                          },
                          onError: (msg) => setVoiceBanner(msg),
                          onEnd: () => setVoiceActive(false),
                        });
                      }}
                    >
                      {voiceActive ? <Square size={18} /> : <Mic size={20} />}
                    </button>
                  )}
                </div>
              </div>

              {/* To Buy Section */}
              <div className="spread section-head">
                <div className="row" style={{ gap: 4 }}>
                  <h2>To buy</h2>
                  <span className="section-count">{pendingItems.length}</span>
                </div>
                <button
                  type="button"
                  className="finish-btn"
                  disabled={!online || queuedOps.length > 0 || progress.total === 0}
                  data-testid="finish-shopping-btn"
                  onClick={openFinishPreview}
                >
                  <Flag size={18} /> Finish shopping
                </button>
              </div>

              {pendingItems.length === 0 ? (
                <div className="item-group">
                  <div className="empty-state" style={{ padding: '24px 8px' }}>
                    <p style={{ margin: 0 }}>
                      {progress.total === 0
                        ? 'Add your first item above — try “3 bottles of milk” or paste a whole list.'
                        : 'Everything on this list is bought! Tap Finish shopping when you leave the shop.'}
                    </p>
                  </div>
                </div>
              ) : (
                <div className="item-group" data-testid="to-buy-group">
                  {pendingItems.map((item) => renderGroceryRow(item, false))}
                </div>
              )}

              {/* Collapsible Purchased Section */}
              {purchasedItems.length > 0 && (
                <section aria-label="Purchased items">
                  <button
                    type="button"
                    className="bought-toggle"
                    aria-expanded={purchasedExpanded}
                    data-testid="purchased-toggle-btn"
                    onClick={() => setPurchasedExpanded((v) => !v)}
                  >
                    {purchasedExpanded ? <ChevronDown size={19} /> : <ChevronRight size={19} />}
                    <span>Purchased</span>
                    <span className="section-count">{purchasedItems.length}</span>
                  </button>
                  {purchasedExpanded && (
                    <div className="item-group" data-testid="purchased-group">
                      {purchasedItems.map((item) => renderGroceryRow(item, true))}
                    </div>
                  )}
                </section>
              )}
            </>
          )}
        </main>
      </div>

      {/* Undo Toast */}
      {undo && (
        <div
          className="notice-wrap"
          onFocus={() => {
            if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current);
          }}
        >
          <div className="toast" role="status" aria-live="polite" data-testid="undo-toast">
            <span>{undo.label}</span>
            <button
              type="button"
              data-testid="undo-btn"
              onClick={async () => {
                const target = activeList?.items.find((i) => i.id === undo.itemId);
                const u = undo;
                setUndo(null);
                if (target) {
                  await updateItemProgress(target, {
                    ...(target.quantity !== null
                      ? { bought: u.prevBought ?? '0' }
                      : { checked: u.prevChecked }),
                    unavailable: u.prevUnavailable,
                  });
                }
              }}
            >
              Undo
            </button>
          </div>
        </div>
      )}

      {/* Mobile Lists Bottom Sheet */}
      <Modal
        open={mobileNavOpen}
        title="My lists"
        onClose={() => setMobileNavOpen(false)}
        testId="mobile-lists-sheet"
      >
        {renderListNavItems(() => setMobileNavOpen(false), true)}
      </Modal>

      {/* Lightbox Photo Viewer */}
      <Modal
        open={!!lightboxPhoto}
        title={lightboxPhoto?.name ?? 'Photo'}
        onClose={() => setLightboxPhoto(null)}
      >
        {lightboxPhoto && (
          <img
            src={lightboxPhoto.url}
            alt={lightboxPhoto.name}
            style={{ width: '100%', maxHeight: '65dvh', objectFit: 'contain', borderRadius: 12 }}
          />
        )}
      </Modal>

      {/* Shopping & List Modals */}
      <QuantityEditorModal
        item={qtyEditItem}
        offline={!online}
        onClose={() => setQtyEditItem(null)}
        onSave={async (bought, unavailable) => {
          if (!qtyEditItem) return;
          await updateItemProgress(qtyEditItem, { bought, unavailable });
        }}
      />

      <FinishShoppingModal
        open={finishModalOpen}
        preview={finishPreview}
        stale={finishStale}
        busy={finishBusy}
        error={finishError}
        onClose={() => setFinishModalOpen(false)}
        onRefresh={openFinishPreview}
        onConfirm={async () => {
          if (!activeList || !finishPreview) return;
          setFinishBusy(true);
          setFinishError('');
          try {
            await api.request(`/api/v1/lists/${activeList.id}/finish`, {
              method: 'POST',
              listGrant: currentGrant(),
              idempotencyKey: finishKeyRef.current,
              body: {
                expectedRevision: finishPreview.revision,
                round: finishPreview.round,
              },
            });
            setFinishModalOpen(false);
            await openList(activeList.id, { listGrant: currentGrant() });
            await fetchDirectory(cachePartition);
          } catch (err) {
            if (err instanceof ApiClientError && err.status === 409) {
              setFinishStale(true);
            } else {
              setFinishError(err instanceof Error ? err.message : 'Couldn’t finish shopping.');
            }
          } finally {
            setFinishBusy(false);
          }
        }}
      />

      <EditItemModal
        item={editItem}
        photoUrl={
          editItem?.hasPhoto ? (photoUrls[`${editItem.id}:${editItem.photoRevision ?? 1}`] ?? null) : null
        }
        canMoveUp={
          !!editItem &&
          !!activeList &&
          activeList.items.findIndex((i) => i.id === editItem.id) > 0
        }
        canMoveDown={
          !!editItem &&
          !!activeList &&
          activeList.items.findIndex((i) => i.id === editItem.id) < activeList.items.length - 1
        }
        onClose={() => setEditItem(null)}
        onSave={async (payload) => {
          if (!activeList || !editItem) return;
          await api.request(`/api/v1/lists/${activeList.id}/items/${editItem.id}`, {
            method: 'PATCH',
            listGrant: currentGrant(),
            body: {
              baseItemRevision: editItem.revision,
              round: activeList.round,
              ...payload,
            },
          });
          await openList(activeList.id, { listGrant: currentGrant() });
        }}
        onDelete={async () => {
          if (!activeList || !editItem) return;
          await api.request(`/api/v1/lists/${activeList.id}/items/${editItem.id}`, {
            method: 'DELETE',
            listGrant: currentGrant(),
          });
          await openList(activeList.id, { listGrant: currentGrant() });
          await fetchDirectory(cachePartition);
        }}
        onUploadPhoto={async (file) => {
          if (!activeList || !editItem) return;
          const compressed = await compressPhotoFile(file);
          await api.request(`/api/v1/lists/${activeList.id}/items/${editItem.id}/photo`, {
            method: 'PUT',
            listGrant: currentGrant(),
            rawBody: compressed.blob,
          });
          await openList(activeList.id, { listGrant: currentGrant() });
        }}
        onRemovePhoto={async () => {
          if (!activeList || !editItem) return;
          await api.request(`/api/v1/lists/${activeList.id}/items/${editItem.id}/photo`, {
            method: 'DELETE',
            listGrant: currentGrant(),
          });
          await openList(activeList.id, { listGrant: currentGrant() });
        }}
        onToggleUnavailable={async (next) => {
          if (!editItem) return;
          await updateItemProgress(editItem, { unavailable: next });
          setEditItem((prev) => (prev ? { ...prev, unavailable: next } : null));
        }}
        onMove={async (dir) => {
          if (!activeList || !editItem) return;
          const ids = activeList.items.map((i) => i.id);
          const idx = ids.indexOf(editItem.id);
          const nextIdx = idx + dir;
          if (idx < 0 || nextIdx < 0 || nextIdx >= ids.length) return;
          const temp = ids[nextIdx]!;
          ids[nextIdx] = ids[idx]!;
          ids[idx] = temp;
          await handleReorder(ids);
        }}
      />

      <BatchPreviewModal
        open={batchModal.open}
        rawText={batchModal.raw}
        initialDrafts={batchModal.drafts}
        existingNames={existingNamesMap}
        onClose={() => setBatchModal((prev) => ({ ...prev, open: false }))}
        onEditExisting={(item) => setEditItem(item)}
        onConfirm={async (items) => {
          if (!activeList) return;
          await api.request(`/api/v1/lists/${activeList.id}/items/batch`, {
            method: 'POST',
            listGrant: currentGrant(),
            body: {
              items: items.map((i) => ({
                id: generateId('itm'),
                name: i.name,
                quantity: i.quantity,
                unit: i.unit,
              })),
            },
          });
          setQuickInput('');
          await openList(activeList.id, { listGrant: currentGrant() });
          await fetchDirectory(cachePartition);
        }}
      />

      <NewListModal
        open={newListOpen}
        defaultRetentionDays={defaultRetentionDays}
        onClose={() => setNewListOpen(false)}
        onCreate={async ({ name, retentionDays, isPrivate, pin }) => {
          let pinPayload:
            | { salt: string; derivedKey: string; schemeVersion: number }
            | undefined;
          if (isPrivate && pin) {
            const salt = generateSalt();
            const derivedKey = await derivePasswordKey(pin, salt, pbkdf2Iterations);
            pinPayload = { salt, derivedKey, schemeVersion: PBKDF2_SCHEME_VERSION };
          }
          const { data } = await api.request<{ id: string; listGrant?: string }>('/api/v1/lists', {
            method: 'POST',
            body: {
              id: generateId('lst'),
              name,
              retentionDays,
              private: isPrivate,
              pin: pinPayload,
            },
          });
          if (data.listGrant) {
            listGrantRef.current = { listId: data.id, grant: data.listGrant };
          }
          await fetchDirectory(cachePartition);
          await openList(data.id, { listGrant: data.listGrant });
        }}
      />

      <ListSettingsModal
        open={listSettingsOpen}
        list={activeList}
        onClose={() => setListSettingsOpen(false)}
        onUpdate={async ({ name, retentionDays, confirmImmediateExpiry }) => {
          if (!activeList) return;
          await api.request(`/api/v1/lists/${activeList.id}`, {
            method: 'PATCH',
            listGrant: currentGrant(),
            body: {
              expectedRevision: activeList.revision,
              name,
              retentionDays,
              confirmImmediateExpiry,
            },
          });
          await fetchDirectory(cachePartition);
          await openList(activeList.id, { listGrant: currentGrant() });
        }}
        onDuplicate={async ({ name, pin }) => {
          if (!activeList) return;
          let pinPayload:
            | { salt: string; derivedKey: string; schemeVersion: number }
            | undefined;
          if (activeList.privacy === 'private' && pin) {
            const salt = generateSalt();
            const derivedKey = await derivePasswordKey(pin, salt, pbkdf2Iterations);
            pinPayload = { salt, derivedKey, schemeVersion: PBKDF2_SCHEME_VERSION };
          }
          const { data } = await api.request<{ id: string; listGrant?: string }>(
            `/api/v1/lists/${activeList.id}/duplicate`,
            {
              method: 'POST',
              listGrant: currentGrant(),
              body: {
                sourceRevision: activeList.revision,
                targetId: generateId('lst'),
                name,
                pin: pinPayload,
              },
            },
          );
          if (data.listGrant) {
            listGrantRef.current = { listId: data.id, grant: data.listGrant };
          }
          await fetchDirectory(cachePartition);
          await openList(data.id, { listGrant: data.listGrant });
        }}
        onClear={async () => {
          if (!activeList) return;
          await api.request(`/api/v1/lists/${activeList.id}/clear`, {
            method: 'POST',
            listGrant: currentGrant(),
            body: { expectedRevision: activeList.revision, round: activeList.round },
          });
          await openList(activeList.id, { listGrant: currentGrant() });
          await fetchDirectory(cachePartition);
        }}
        onDelete={async () => {
          if (!activeList) return;
          const deletedId = activeList.id;
          await api.request(`/api/v1/lists/${deletedId}`, {
            method: 'DELETE',
            listGrant: currentGrant(),
            body: { expectedRevision: activeList.revision },
          });
          if (cachePartition) {
            await deleteOrdinaryListSnapshot(cachePartition, deletedId).catch(() => undefined);
          }
          listGrantRef.current = null;
          setActiveList(null);
          setActiveListId(null);
          const lists = await fetchDirectory(cachePartition);
          const next = lists.find((l) => l.privacy === 'ordinary');
          if (next) {
            await openList(next.id);
          }
        }}
      />

      <PrivateUnlockModal
        open={!!privateUnlockTargetId}
        offline={!online}
        onClose={() => setPrivateUnlockTargetId(null)}
        onUnlock={async (pin) => {
          if (!privateUnlockTargetId) return;
          const listId = privateUnlockTargetId;
          const { data: params } = await api.request<{
            salt: string;
            schemeVersion: number;
            iterations: number;
          }>('/api/v1/auth/parameters', {
            method: 'POST',
            body: { purpose: 'list', listId },
          });
          const derivedKey = await derivePasswordKey(pin, params.salt, params.iterations);
          const { data } = await api.request<{ listGrant: string }>(
            `/api/v1/lists/${listId}/unlock`,
            {
              method: 'POST',
              body: { derivedKey, schemeVersion: params.schemeVersion },
            },
          );
          listGrantRef.current = { listId, grant: data.listGrant };
          setPrivateUnlockTargetId(null);
          await openList(listId, { listGrant: data.listGrant });
        }}
      />

      <ConflictModal
        op={activeConflict}
        itemName={
          activeList?.items.find((i) => i.id === activeConflict?.itemId)?.name ?? 'Item'
        }
        onClose={() => setActiveConflict(null)}
        onUseLatest={async () => {
          if (!activeConflict) return;
          await removeQueuedOp(activeConflict.opId);
          setActiveConflict(null);
          const rem = await loadQueuedOps(cachePartition);
          setQueuedOps(rem);
          if (activeListId) await openList(activeListId);
        }}
        onKeepMine={async () => {
          if (!activeConflict || !activeConflict.conflictServerItem) return;
          const srv = activeConflict.conflictServerItem;
          const { data: freshList } = await api.request<ListSnapshotDto>(
            `/api/v1/lists/${activeConflict.listId}`,
          );
          await api.request(
            `/api/v1/lists/${activeConflict.listId}/items/${activeConflict.itemId}/progress`,
            {
              method: 'PUT',
              idempotencyKey: generateId('res'),
              body: {
                baseItemRevision: srv.revision,
                round: freshList.round,
                ...(activeConflict.desiredBought !== null
                  ? { bought: formatMilli(activeConflict.desiredBought) }
                  : { checked: !!activeConflict.desiredChecked }),
                offlineReplay: true,
              },
            },
          );
          await removeQueuedOp(activeConflict.opId);
          setActiveConflict(null);
          const rem = await loadQueuedOps(cachePartition);
          setQueuedOps(rem);
          if (activeListId) await openList(activeListId);
        }}
      />

      <SettingsModal
        open={settingsOpen}
        offline={!online}
        pendingCount={pendingCount}
        wakeLockEnabled={wakeLockEnabled}
        defaultRetentionDays={defaultRetentionDays}
        pbkdf2Iterations={pbkdf2Iterations}
        directory={directory}
        onClose={() => setSettingsOpen(false)}
        onToggleWakeLock={async (next) => {
          setWakeLockEnabled(next);
          await wakeLockRef.current.setEnabled(next);
        }}
        onLockApp={async () => {
          lockActivePrivateList(true);
          wakeLockRef.current.release();
          await setMetaValue('lockedFlag', true).catch(() => undefined);
          if (online) {
            await api.request('/api/v1/auth/lock', { method: 'POST' }).catch(() => undefined);
          }
          setPhase('locked');
          setUnlockMessage('ListCub is locked.');
        }}
        onSignOut={async () => {
          lockActivePrivateList(true);
          wakeLockRef.current.release();
          if (online) {
            await api.request('/api/v1/auth/logout', { method: 'POST' }).catch(() => undefined);
          }
          await clearAllOfflineData().catch(() => undefined);
          setQueuedOps([]);
          setDirectory([]);
          setActiveList(null);
          setActiveListId(null);
          setPhase('locked');
          setUnlockMessage('Signed out of this device.');
        }}
        onDefaultRetentionChanged={(days) => setDefaultRetentionDays(days)}
        onDataChanged={async () => {
          await fetchDirectory(cachePartition);
          if (activeListId) await openList(activeListId, { listGrant: currentGrant() });
        }}
        onForceRelogin={async (msg) => {
          lockActivePrivateList(false);
          await clearAllOfflineData().catch(() => undefined);
          setQueuedOps([]);
          setDirectory([]);
          setActiveList(null);
          setActiveListId(null);
          setPhase('locked');
          setUnlockMessage(msg);
        }}
      />
    </div>
  );
}
