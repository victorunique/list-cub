import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  CloudOff,
  Flag,
  Lock,
  Menu,
  Mic,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShoppingBasket,
  SlidersHorizontal,
  Square,
  X,
} from 'lucide-react';
import type {
  BootstrapResponse,
  FinishPreviewDto,
  ItemDto,
  ListDirectoryEntry,
  ListSnapshotDto,
  LoginThrottleStatus,
} from '@contracts/index';
import {
  computeListProgress,
  deriveItemStatus,
  formatMilli,
  formatUntitledItemName,
  hasBatchDelimiter,
  isExpired,
  isItemPurchased,
  mergeListSnapshots,
  normalizeDuplicateKey,
  parseBatchInput,
  parseQuantityToMilli,
  parseSingleItemText,
  remainingMilli,
  type ConflictMarker,
  type ParsedDraftItem,
} from '@domain/index';
import { Modal } from './components/Modal.js';
import { SettingsModal } from './components/SettingsModal.js';
import {
  BatchPreviewModal,
  EditItemModal,
  FinishShoppingModal,
  ListSettingsModal,
  NewListModal,
  QuantityEditorModal,
} from './components/ShoppingModals.js';
import { SwipeableItemRow } from './components/SwipeableItemRow.js';
import { UnlockScreen } from './components/UnlockScreen.js';
import { api, ApiClientError } from './lib/api.js';
import {
  formatAudioDuration,
  isAudioRecordingSupported,
  startAudioRecording,
  type AudioRecorderSession,
  type AudioRecordingResult,
} from './lib/audio.js';
import { generateId } from './lib/crypto.js';
import { WakeLockController } from './lib/devices.js';
import { compressPhotoFile } from './lib/photo.js';
import {
  clearAllOfflineData,
  commitSyncedList,
  deleteItemMedia,
  deleteOrdinaryListSnapshot,
  getMetaValue,
  loadAllPendingMedia,
  loadAllSyncStates,
  loadBaselineSnapshot,
  loadListSyncState,
  loadLocalMedia,
  loadOrdinaryDirectory,
  loadOrdinaryListSnapshot,
  loadPendingMediaForList,
  markMediaSynced,
  saveLocalListEdit,
  saveLocalMedia,
  saveOrdinaryDirectory,
  setMetaValue,
  updateListConflicts,
  type ListSyncState,
} from './offline/db.js';

interface UndoState {
  listId: string;
  itemId: string;
  label: string;
  prevBought: string | null;
  prevChecked: boolean;
  prevUnavailable: boolean;
}

function computeDirectoryCounts(items: ItemDto[]): { totalCount: number; remainingCount: number } {
  let remainingCount = 0;
  for (const i of items) {
    const target =
      i.quantity !== null && parseQuantityToMilli(i.quantity).ok
        ? (parseQuantityToMilli(i.quantity) as { ok: true; value: number }).value
        : null;
    const bought =
      i.bought !== null && parseQuantityToMilli(i.bought, { allowZero: true }).ok
        ? (parseQuantityToMilli(i.bought, { allowZero: true }) as { ok: true; value: number }).value
        : 0;
    if (!isItemPurchased({ target, bought, checked: i.checked, unavailable: i.unavailable })) {
      remainingCount += 1;
    }
  }
  return { totalCount: items.length, remainingCount };
}

export function App() {
  const [phase, setPhase] = useState<'loading' | 'locked' | 'ready'>('loading');
  const [unlockMessage, setUnlockMessage] = useState('');
  const [loginThrottle, setLoginThrottle] = useState<LoginThrottleStatus | undefined>(undefined);
  const [cachePartition, setCachePartition] = useState<string>('');
  const [defaultRetentionDays, setDefaultRetentionDays] = useState<number | null>(14);

  const [online, setOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [directory, setDirectory] = useState<ListDirectoryEntry[]>([]);
  const [activeListId, setActiveListId] = useState<string | null>(null);
  const [activeList, setActiveList] = useState<ListSnapshotDto | null>(null);
  const [listUnavailableMsg, setListUnavailableMsg] = useState('');

  const requestEpochRef = useRef(0);
  const syncInFlightRef = useRef(false);

  // Manual sync & conflict tracking
  const [syncing, setSyncing] = useState(false);
  const [syncStates, setSyncStates] = useState<Record<string, ListSyncState>>({});
  const [pendingMediaCount, setPendingMediaCount] = useState(0);
  const [syncBanner, setSyncBanner] = useState<{ kind: 'info' | 'warn'; text: string } | null>(null);

  // Swipe-to-delete state (only one row open at a time)
  const [swipedItemId, setSwipedItemId] = useState<string | null>(null);

  // Photo & Audio object URLs + inline audio playback
  const [photoUrls, setPhotoUrls] = useState<Record<string, string>>({});
  const photoUrlsRef = useRef<Record<string, string>>({});
  const audioUrlsRef = useRef<Record<string, string>>({});
  const audioPlayerRef = useRef<HTMLAudioElement | null>(null);
  const [playingAudioItemId, setPlayingAudioItemId] = useState<string | null>(null);
  const [lightboxPhoto, setLightboxPhoto] = useState<{ url: string; name: string } | null>(null);

  // Shopping UI state
  const [quickInput, setQuickInput] = useState('');
  const [composing, setComposing] = useState(false);
  const [purchasedExpanded, setPurchasedExpanded] = useState(false);
  const [undo, setUndo] = useState<UndoState | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  const [dragItemId, setDragItemId] = useState<string | null>(null);

  // Voice note recording (click to start, click to stop; 1-minute max cap)
  const [voiceActive, setVoiceActive] = useState(false);
  const [recordingMs, setRecordingMs] = useState(0);
  const [voiceBanner, setVoiceBanner] = useState('');
  const voiceSessionRef = useRef<AudioRecorderSession | null>(null);

  // Modals
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [newListOpen, setNewListOpen] = useState(false);
  const [listSettingsOpen, setListSettingsOpen] = useState(false);
  const [qtyEditItem, setQtyEditItem] = useState<ItemDto | null>(null);
  const [editItem, setEditItem] = useState<ItemDto | null>(null);
  const [batchModal, setBatchModal] = useState<{ open: boolean; raw: string; drafts: ParsedDraftItem[] }>({
    open: false,
    raw: '',
    drafts: [],
  });
  const [finishModalOpen, setFinishModalOpen] = useState(false);
  const [finishBusy, setFinishBusy] = useState(false);
  const [finishError, setFinishError] = useState('');

  // Wake lock & PWA update
  const wakeLockRef = useRef(new WakeLockController());
  const [wakeLockEnabled, setWakeLockEnabled] = useState(false);
  const [swUpdateWaiting, setSwUpdateWaiting] = useState<ServiceWorker | null>(null);

  const quickPhotoInputRef = useRef<HTMLInputElement>(null);

  const stopAudioPlayback = useCallback(() => {
    if (audioPlayerRef.current) {
      audioPlayerRef.current.pause();
      audioPlayerRef.current.src = '';
      audioPlayerRef.current = null;
    }
    setPlayingAudioItemId(null);
  }, []);

  const revokeAllPhotos = useCallback(() => {
    stopAudioPlayback();
    voiceSessionRef.current?.cancel();
    voiceSessionRef.current = null;
    setVoiceActive(false);
    for (const url of Object.values(photoUrlsRef.current)) {
      URL.revokeObjectURL(url);
    }
    photoUrlsRef.current = {};
    for (const url of Object.values(audioUrlsRef.current)) {
      URL.revokeObjectURL(url);
    }
    audioUrlsRef.current = {};
    setPhotoUrls({});
    setLightboxPhoto(null);
  }, [stopAudioPlayback]);

  const refreshAllSyncStates = useCallback(async (partition: string) => {
    if (!partition) return;
    const [all, pendingMedia] = await Promise.all([
      loadAllSyncStates(partition).catch(() => []),
      loadAllPendingMedia(partition).catch(() => []),
    ]);
    const map: Record<string, ListSyncState> = {};
    for (const s of all) {
      map[s.listId] = s;
    }
    setSyncStates(map);
    setPendingMediaCount(pendingMedia.length);
  }, []);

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

  // Load photo thumbnails lazily: prefer local IndexedDB media cache, fallback to server when online
  useEffect(() => {
    if (!activeList || !cachePartition) return;
    const epoch = requestEpochRef.current;

    for (const item of activeList.items) {
      if (!item.hasPhoto) continue;
      const cacheKey = `${item.id}:${item.photoRevision ?? 1}`;
      if (photoUrlsRef.current[cacheKey]) continue;

      void (async () => {
        const local = await loadLocalMedia(cachePartition, activeList.id, item.id, 'photo').catch(
          () => null,
        );
        if (requestEpochRef.current !== epoch) return;
        if (local && local.action === 'put' && local.blob) {
          const url = URL.createObjectURL(local.blob);
          photoUrlsRef.current[cacheKey] = url;
          setPhotoUrls((prev) => ({ ...prev, [cacheKey]: url }));
          return;
        }
        if (!online) return;
        try {
          const { data } = await api.request<Blob>(
            `/api/v1/lists/${activeList.id}/items/${item.id}/photo`,
          );
          if (requestEpochRef.current !== epoch) return;
          await saveLocalMedia({
            partition: cachePartition,
            listId: activeList.id,
            itemId: item.id,
            kind: 'photo',
            action: 'put',
            pendingUpload: false,
            blob: data,
            mime: data.type || 'image/webp',
          }).catch(() => undefined);
          const url = URL.createObjectURL(data);
          photoUrlsRef.current[cacheKey] = url;
          setPhotoUrls((prev) => ({ ...prev, [cacheKey]: url }));
        } catch {
          // ignore
        }
      })();
    }
  }, [activeList, cachePartition, online]);

  // Inline play/pause handler for voice-note audio items
  const togglePlayAudio = useCallback(
    async (item: ItemDto) => {
      if (!activeList || !cachePartition || !item.hasAudio) return;
      if (playingAudioItemId === item.id) {
        stopAudioPlayback();
        return;
      }
      stopAudioPlayback();

      const cacheKey = `${item.id}:${item.audioRevision ?? 1}`;
      let url = audioUrlsRef.current[cacheKey];

      if (!url) {
        const local = await loadLocalMedia(cachePartition, activeList.id, item.id, 'audio').catch(
          () => null,
        );
        if (local && local.action === 'put' && local.blob) {
          url = URL.createObjectURL(local.blob);
          audioUrlsRef.current[cacheKey] = url;
        } else if (online) {
          try {
            const { data } = await api.request<Blob>(
              `/api/v1/lists/${activeList.id}/items/${item.id}/audio`,
            );
            await saveLocalMedia({
              partition: cachePartition,
              listId: activeList.id,
              itemId: item.id,
              kind: 'audio',
              action: 'put',
              pendingUpload: false,
              blob: data,
              mime: data.type || 'audio/mp4',
              durationMs: item.audioDurationMs ?? 0,
            }).catch(() => undefined);
            url = URL.createObjectURL(data);
            audioUrlsRef.current[cacheKey] = url;
          } catch {
            setVoiceBanner('Could not load this voice note.');
            return;
          }
        } else {
          setVoiceBanner('Connect to the internet to download this voice note.');
          return;
        }
      }

      const audio = new Audio(url);
      audioPlayerRef.current = audio;
      setPlayingAudioItemId(item.id);
      audio.onended = () => {
        if (audioPlayerRef.current === audio) {
          audioPlayerRef.current = null;
          setPlayingAudioItemId(null);
        }
      };
      audio.onerror = () => {
        if (audioPlayerRef.current === audio) {
          audioPlayerRef.current = null;
          setPlayingAudioItemId(null);
        }
      };
      try {
        await audio.play();
      } catch {
        setPlayingAudioItemId(null);
      }
    },
    [activeList, cachePartition, online, playingAudioItemId, stopAudioPlayback],
  );

  const fetchDirectory = useCallback(async (partition: string): Promise<ListDirectoryEntry[]> => {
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
  }, []);

  /**
   * Fetch a fresh pre-session CSRF token and current loginThrottle whenever
   * transitioning from signed-in -> locked (Sign out, Lock app, Revoke all, or 401).
   */
  const refreshPreSessionState = useCallback(async () => {
    if (!navigator.onLine) return;
    try {
      const { data } = await api.request<BootstrapResponse>('/api/v1/bootstrap');
      api.setCsrfToken(data.csrfToken);
      setLoginThrottle(data.loginThrottle);
    } catch {
      // ignore if offline
    }
  }, []);

  const handleSessionExpired = useCallback(async () => {
    await clearAllOfflineData().catch(() => undefined);
    revokeAllPhotos();
    setSyncStates({});
    await refreshPreSessionState();
    setPhase('locked');
    setUnlockMessage('Your session ended. Please unlock ListCub again.');
  }, [refreshPreSessionState, revokeAllPhotos]);

  /**
   * Open a list. Prefers local cached snapshot if it has unsynced local edits
   * (or when offline / not forcing remote) so local changes are never overwritten.
   */
  const openList = useCallback(
    async (listId: string, options: { partition?: string; forceRemote?: boolean } = {}) => {
      const part = options.partition ?? cachePartition;

      setActiveListId(listId);
      setListUnavailableMsg('');
      setUndo(null);
      setSwipedItemId(null);
      if (part) {
        setMetaValue(`lastList:${part}`, listId).catch(() => undefined);
      }

      const epoch = ++requestEpochRef.current;

      const cached = part ? await loadOrdinaryListSnapshot(part, listId).catch(() => null) : null;
      const syncState = part ? await loadListSyncState(part, listId).catch(() => null) : null;
      const nowSec = Math.floor(Date.now() / 1000);

      // Use local snapshot when offline, when dirty (unsynced local edits), or when already cached and not forcing remote
      if (cached && (!navigator.onLine || syncState?.dirty || !options.forceRemote)) {
        if (!isExpired(cached.expiresAt, nowSec)) {
          setActiveList(cached);
          if (part) await refreshAllSyncStates(part);
          return;
        }
      }

      if (!navigator.onLine) {
        setActiveList(null);
        setListUnavailableMsg('This list isn’t available offline.');
        return;
      }

      try {
        const { data } = await api.request<ListSnapshotDto>(`/api/v1/lists/${listId}`);
        if (requestEpochRef.current !== epoch) return;
        setActiveList(data);
        if (part) {
          const survivingConflicts: Record<string, ConflictMarker> = {};
          const existingConflicts = syncState?.conflicts ?? {};
          const validIds = new Set(data.items.map((i) => i.id));
          for (const [k, v] of Object.entries(existingConflicts)) {
            if (validIds.has(k)) survivingConflicts[k] = v;
          }
          await commitSyncedList(part, data, survivingConflicts).catch(() => undefined);
          await refreshAllSyncStates(part);
        }
      } catch (err) {
        if (requestEpochRef.current !== epoch) return;
        if (err instanceof ApiClientError && err.status === 401) {
          await handleSessionExpired();
          return;
        }
        if (err instanceof ApiClientError && (err.status === 403 || err.status === 404)) {
          if (part) await deleteOrdinaryListSnapshot(part, listId).catch(() => undefined);
          setActiveList(null);
          setListUnavailableMsg('This list is no longer available.');
          return;
        }
        if (cached) {
          setActiveList(cached);
          return;
        }
        setListUnavailableMsg('Couldn’t load this list.');
      }
    },
    [cachePartition, handleSessionExpired, refreshAllSyncStates],
  );

  // Bootstrap application (loads initial state once; no background polling)
  const bootstrap = useCallback(async () => {
    try {
      const { data } = await api.request<BootstrapResponse>('/api/v1/bootstrap');
      api.setCsrfToken(data.csrfToken);
      if (data.defaultRetentionDays !== undefined) {
        setDefaultRetentionDays(data.defaultRetentionDays);
      }

      if (!data.authenticated || !data.cachePartition) {
        setLoginThrottle(data.loginThrottle);
        setPhase('locked');
        return;
      }

      setCachePartition(data.cachePartition);
      await setMetaValue('activePartition', data.cachePartition).catch(() => undefined);
      setPhase('ready');

      await refreshAllSyncStates(data.cachePartition);
      const lists = await fetchDirectory(data.cachePartition);
      const lastId = await getMetaValue<string>(`lastList:${data.cachePartition}`).catch(() => null);
      const candidate = (lastId && lists.find((l) => l.id === lastId)) || lists[0] || null;

      if (candidate) {
        await openList(candidate.id, { partition: data.cachePartition });
      }
    } catch (err) {
      if (!navigator.onLine) {
        const part = await getMetaValue<string>('activePartition').catch(() => null);
        const lockedFlag = await getMetaValue<boolean>('lockedFlag').catch(() => false);
        if (part && !lockedFlag) {
          const cachedDir = await loadOrdinaryDirectory(part).catch(() => null);
          if (cachedDir) {
            setCachePartition(part);
            setDirectory(cachedDir);
            await refreshAllSyncStates(part);
            setPhase('ready');
            const lastId = await getMetaValue<string>(`lastList:${part}`).catch(() => null);
            const target = (lastId && cachedDir.find((l) => l.id === lastId)) || cachedDir[0];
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

      setPhase('locked');
      setUnlockMessage(
        err instanceof ApiClientError
          ? err.message
          : 'Could not reach the ListCub server. Check your Worker Secret (ACCESS_PASSCODE) and D1 binding.',
      );
    }
  }, [fetchDirectory, openList, refreshAllSyncStates]);

  useEffect(() => {
    bootstrap();
  }, []);

  // Network & visibility lifecycle (NO auto-sync on online/visibility/pageshow)
  useEffect(() => {
    const onOnline = () => {
      setOnline(true);
      if (phase === 'locked') {
        void refreshPreSessionState();
      }
    };
    const onOffline = () => {
      setOnline(false);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        wakeLockRef.current.release();
      } else {
        if (wakeLockEnabled) wakeLockRef.current.acquire();
        if (phase === 'locked') {
          void refreshPreSessionState();
        }
      }
    };
    const onPageHide = () => {
      wakeLockRef.current.release();
    };
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted && phase === 'locked') {
        void refreshPreSessionState();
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
  }, [phase, refreshPreSessionState, wakeLockEnabled]);

  // --- Manual Sync with 3-Way Auto-Merge ---
  const syncSingleList = useCallback(
    async (partition: string, listId: string, attempt = 0): Promise<number> => {
      let remote: ListSnapshotDto;
      try {
        const { data } = await api.request<ListSnapshotDto>(`/api/v1/lists/${listId}`);
        remote = data;
      } catch (err) {
        if (err instanceof ApiClientError && (err.status === 403 || err.status === 404)) {
          await deleteOrdinaryListSnapshot(partition, listId).catch(() => undefined);
          return 0;
        }
        throw err;
      }

      const [local, baseline, state, pendingMedia] = await Promise.all([
        loadOrdinaryListSnapshot(partition, listId).catch(() => null),
        loadBaselineSnapshot(partition, listId).catch(() => null),
        loadListSyncState(partition, listId).catch(() => null),
        loadPendingMediaForList(partition, listId).catch(() => []),
      ]);

      const existingConflicts = state?.conflicts ?? {};

      // If no local edits and no pending media exist on this list, simply fast-forward to remote
      if (!state?.dirty && pendingMedia.length === 0) {
        const validIds = new Set(remote.items.map((i) => i.id));
        const surviving: Record<string, ConflictMarker> = {};
        for (const [k, v] of Object.entries(existingConflicts)) {
          if (validIds.has(k)) surviving[k] = v;
        }
        await commitSyncedList(partition, remote, surviving);
        return 0;
      }

      let authoritative = remote;
      const combinedConflicts: Record<string, ConflictMarker> = { ...existingConflicts };
      let newConflictCount = 0;

      if (state?.dirty && local) {
        // 3-way auto-merge: base vs local vs remote (never lose data)
        const baseItems = baseline?.items ?? [];
        const merged = mergeListSnapshots(baseItems, local.items, remote.items, generateId);
        newConflictCount = Object.keys(merged.conflicts).length;

        Object.assign(combinedConflicts, merged.conflicts);
        const mergedIds = new Set(merged.mergedItems.map((i) => i.id));
        for (const k of Object.keys(combinedConflicts)) {
          if (!mergedIds.has(k)) delete combinedConflicts[k];
        }

        if (merged.hasMutations || state.bumpedRound) {
          try {
            const { data } = await api.request<ListSnapshotDto>(`/api/v1/lists/${listId}/sync`, {
              method: 'POST',
              body: {
                expectedRevision: remote.revision,
                creates: merged.creates,
                updates: merged.updates,
                deletes: merged.deletes,
                order: merged.mergedItems.map((i) => i.id),
                bumpRound: state.bumpedRound || undefined,
              },
            });
            authoritative = data;
          } catch (err) {
            if (err instanceof ApiClientError && err.status === 409 && attempt < 2) {
              return syncSingleList(partition, listId, attempt + 1);
            }
            throw err;
          }
        }
      }

      // Flush pending local photos and audio recordings to Cloudflare D1
      if (pendingMedia.length > 0) {
        const survivingIds = new Set(authoritative.items.map((i) => i.id));
        let uploadedAny = false;
        for (const m of pendingMedia) {
          if (!survivingIds.has(m.itemId)) {
            await markMediaSynced(partition, listId, m.itemId, m.kind).catch(() => undefined);
            continue;
          }
          if (m.action === 'put' && m.blob) {
            if (m.kind === 'photo') {
              await api.request(`/api/v1/lists/${listId}/items/${m.itemId}/photo`, {
                method: 'PUT',
                rawBody: m.blob,
              });
            } else {
              await api.request(`/api/v1/lists/${listId}/items/${m.itemId}/audio`, {
                method: 'PUT',
                rawBody: m.blob,
                headers: { 'X-Audio-Duration-Ms': String(m.durationMs ?? 0) },
              });
            }
            uploadedAny = true;
          } else if (m.action === 'delete') {
            await api
              .request(`/api/v1/lists/${listId}/items/${m.itemId}/${m.kind}`, {
                method: 'DELETE',
              })
              .catch(() => undefined);
            uploadedAny = true;
          }
          await markMediaSynced(partition, listId, m.itemId, m.kind).catch(() => undefined);
        }
        if (uploadedAny) {
          const { data: refreshed } = await api.request<ListSnapshotDto>(`/api/v1/lists/${listId}`);
          authoritative = refreshed;
        }
      }

      await commitSyncedList(partition, authoritative, combinedConflicts);
      return newConflictCount;
    },
    [],
  );

  const handleManualSync = useCallback(async () => {
    if (phase !== 'ready' || !cachePartition) return;
    if (!navigator.onLine) {
      setSyncBanner({ kind: 'warn', text: 'You are offline. Changes are saved locally until you sync.' });
      return;
    }
    if (syncInFlightRef.current) return;
    syncInFlightRef.current = true;
    setSyncing(true);
    setSyncBanner(null);

    try {
      const [allStates, allPendingMedia] = await Promise.all([
        loadAllSyncStates(cachePartition).catch(() => []),
        loadAllPendingMedia(cachePartition).catch(() => []),
      ]);
      const targetIds = new Set<string>();
      for (const s of allStates) {
        if (s.dirty) targetIds.add(s.listId);
      }
      for (const m of allPendingMedia) {
        targetIds.add(m.listId);
      }
      if (activeListId) targetIds.add(activeListId);

      let newConflictsTotal = 0;
      for (const id of targetIds) {
        newConflictsTotal += await syncSingleList(cachePartition, id);
      }

      const freshDir = await fetchDirectory(cachePartition);
      await refreshAllSyncStates(cachePartition);

      if (activeListId) {
        const stillExists = freshDir.some((l) => l.id === activeListId);
        if (stillExists) {
          const updated = await loadOrdinaryListSnapshot(cachePartition, activeListId).catch(() => null);
          if (updated) {
            setActiveList(updated);
          }
        } else {
          setActiveList(null);
          setActiveListId(null);
          if (freshDir[0]) {
            await openList(freshDir[0].id, { partition: cachePartition });
          }
        }
      } else if (freshDir[0]) {
        await openList(freshDir[0].id, { partition: cachePartition });
      }

      if (newConflictsTotal > 0) {
        setSyncBanner({
          kind: 'warn',
          text: `Synced with ${newConflictsTotal} conflict items highlighted. Both versions were kept.`,
        });
      } else {
        setSyncBanner({ kind: 'info', text: 'Synced with cloud.' });
        window.setTimeout(() => {
          setSyncBanner((prev) => (prev?.text === 'Synced with cloud.' ? null : prev));
        }, 3000);
      }
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        await handleSessionExpired();
        return;
      }
      setSyncBanner({
        kind: 'warn',
        text: err instanceof Error ? `Sync failed: ${err.message}` : 'Sync failed. Local changes are safe.',
      });
    } finally {
      syncInFlightRef.current = false;
      setSyncing(false);
    }
  }, [
    activeListId,
    cachePartition,
    fetchDirectory,
    handleSessionExpired,
    openList,
    phase,
    refreshAllSyncStates,
    syncSingleList,
  ]);

  // --- Local-First Mutation Helper ---
  const commitLocalMutation = useCallback(
    async (
      nextItems: ItemDto[],
      options: {
        bumpedRound?: boolean;
        conflicts?: Record<string, ConflictMarker>;
        incrementPending?: boolean;
      } = {},
    ) => {
      if (!activeList || !cachePartition) return;
      const nowSec = Math.floor(Date.now() / 1000);
      const updatedSnapshot: ListSnapshotDto = {
        ...activeList,
        modifiedAt: nowSec,
        items: nextItems,
      };
      setActiveList(updatedSnapshot);

      const { totalCount, remainingCount } = computeDirectoryCounts(nextItems);
      setDirectory((prev) => {
        const nextDir = prev.map((d) =>
          d.id === activeList.id ? { ...d, totalCount, remainingCount, modifiedAt: nowSec } : d,
        );
        saveOrdinaryDirectory(cachePartition, nextDir).catch(() => undefined);
        return nextDir;
      });

      const nextState = await saveLocalListEdit(cachePartition, updatedSnapshot, options).catch(() => null);
      if (nextState) {
        setSyncStates((prev) => ({ ...prev, [activeList.id]: nextState }));
      }
    },
    [activeList, cachePartition],
  );

  const activeConflicts = useMemo<Record<string, ConflictMarker>>(
    () => (activeListId ? (syncStates[activeListId]?.conflicts ?? {}) : {}),
    [activeListId, syncStates],
  );

  const resolveConflictItem = useCallback(
    async (itemId: string) => {
      if (!activeListId || !cachePartition) return;
      const next = { ...activeConflicts };
      if (!next[itemId]) return;
      delete next[itemId];
      await updateListConflicts(cachePartition, activeListId, next).catch(() => undefined);
      setSyncStates((prev) => {
        const cur = prev[activeListId];
        if (!cur) return prev;
        return { ...prev, [activeListId]: { ...cur, conflicts: next } };
      });
    },
    [activeConflicts, activeListId, cachePartition],
  );

  const showUndoToast = useCallback((state: UndoState) => {
    setUndo(state);
    if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current);
    undoTimerRef.current = window.setTimeout(() => setUndo(null), 6000);
  }, []);

  // Update item progress (local-first)
  const updateItemProgress = useCallback(
    async (
      item: ItemDto,
      next: { bought?: string; checked?: boolean; unavailable?: boolean },
      options: { showUndoLabel?: string } = {},
    ) => {
      if (!activeList) return;

      const prevBought = item.bought;
      const prevChecked = item.checked;
      const prevUnavailable = item.unavailable;

      const nextBought = item.quantity !== null ? (next.bought ?? item.bought ?? '0') : null;
      const nextChecked = item.quantity === null ? (next.checked ?? item.checked) : false;
      const purchasedNow = item.quantity === null ? nextChecked : nextBought === item.quantity;
      const nextUnavailable = purchasedNow ? false : (next.unavailable ?? item.unavailable);

      const updatedItems = activeList.items.map((i) =>
        i.id === item.id
          ? { ...i, bought: nextBought, checked: nextChecked, unavailable: nextUnavailable }
          : i,
      );

      await commitLocalMutation(updatedItems);

      if (options.showUndoLabel) {
        showUndoToast({
          listId: activeList.id,
          itemId: item.id,
          label: options.showUndoLabel,
          prevBought,
          prevChecked,
          prevUnavailable,
        });
      }
    },
    [activeList, commitLocalMutation, showUndoToast],
  );

  // Delete item locally (used by both Swipe-to-Delete and EditItemModal)
  const handleDeleteItem = useCallback(
    async (itemId: string) => {
      if (!activeList) return;
      if (playingAudioItemId === itemId) stopAudioPlayback();
      const updatedItems = activeList.items.filter((i) => i.id !== itemId);

      // If this item was part of a conflict pair, clear the conflict highlight on its surviving partner
      const nextConflicts = { ...activeConflicts };
      const deletedMarker = nextConflicts[itemId];
      if (deletedMarker) {
        delete nextConflicts[itemId];
        for (const [otherId, marker] of Object.entries(nextConflicts)) {
          if (marker.groupId === deletedMarker.groupId) {
            delete nextConflicts[otherId];
          }
        }
      }

      if (cachePartition) {
        await deleteItemMedia(cachePartition, activeList.id, itemId).catch(() => undefined);
      }

      setSwipedItemId(null);
      await commitLocalMutation(updatedItems, { conflicts: nextConflicts });
      if (cachePartition) await refreshAllSyncStates(cachePartition);
    },
    [activeConflicts, activeList, cachePartition, commitLocalMutation, playingAudioItemId, refreshAllSyncStates, stopAudioPlayback],
  );

  // Quick add submission (local-first)
  const handleQuickAddSubmit = useCallback(async () => {
    if (!activeList) return;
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

    const maxPos = activeList.items.reduce((m, i) => Math.max(m, i.position), 0);
    const newItem: ItemDto = {
      id: generateId('itm'),
      listId: activeList.id,
      name: parsed.name,
      isUntitled: false,
      note: null,
      unit: parsed.unit,
      quantity: parsed.quantity,
      bought: parsed.quantity !== null ? '0' : null,
      checked: false,
      unavailable: false,
      position: maxPos + 1000,
      revision: 1,
      hasPhoto: false,
      photoRevision: null,
      hasAudio: false,
      audioRevision: null,
      audioDurationMs: null,
    };

    setQuickInput('');
    await commitLocalMutation([...activeList.items, newItem]);
  }, [activeList, commitLocalMutation, quickInput]);

  // Reorder items (local-first)
  const handleReorder = useCallback(
    async (newOrderIds: string[]) => {
      if (!activeList) return;
      const byId = new Map(activeList.items.map((i) => [i.id, i]));
      const reordered = newOrderIds
        .map((id, idx) => {
          const item = byId.get(id);
          return item ? { ...item, position: (idx + 1) * 1000 } : null;
        })
        .filter((x): x is ItemDto => x !== null);
      await commitLocalMutation(reordered);
    },
    [activeList, commitLocalMutation],
  );

  // Local Finish Shopping preview
  const finishPreview = useMemo(() => {
    if (!activeList) return null;
    let removeCount = 0;
    let keepCount = 0;
    let unavailableCount = 0;
    const partialRemainders: FinishPreviewDto['partialRemainders'] = [];

    for (const item of activeList.items) {
      if (item.unavailable) {
        unavailableCount += 1;
        keepCount += 1;
        if (item.quantity !== null) {
          const t = parseQuantityToMilli(item.quantity);
          const b = item.bought !== null ? parseQuantityToMilli(item.bought, { allowZero: true }) : null;
          if (t.ok && b && b.ok && b.value > 0 && b.value < t.value) {
            partialRemainders.push({
              itemId: item.id,
              name: item.name,
              remaining: formatMilli(remainingMilli(t.value, b.value)),
              unit: item.unit,
            });
          }
        }
      } else {
        removeCount += 1;
      }
    }

    return {
      removeCount,
      keepCount,
      unavailableCount,
      totalCount: activeList.items.length,
      partialRemainders,
    };
  }, [activeList]);

  // Execute Finish Shopping locally (clears non-unavailable items, or all items if clearUnavailable=true)
  const handleConfirmFinish = useCallback(
    async (clearUnavailable: boolean) => {
      if (!activeList) return;
      setFinishBusy(true);
      setFinishError('');
      try {
        const nextItems: ItemDto[] = [];
        if (!clearUnavailable) {
          for (const item of activeList.items) {
            if (!item.unavailable) continue;
            if (item.quantity !== null) {
              const t = parseQuantityToMilli(item.quantity);
              const b =
                item.bought !== null
                  ? parseQuantityToMilli(item.bought, { allowZero: true })
                  : null;
              const nextTarget =
                t.ok && b && b.ok && b.value > 0 && b.value < t.value
                  ? formatMilli(remainingMilli(t.value, b.value))
                  : item.quantity;
              nextItems.push({
                ...item,
                quantity: nextTarget,
                bought: '0',
                unavailable: false,
              });
            } else {
              nextItems.push({
                ...item,
                checked: false,
                unavailable: false,
              });
            }
          }
        }

        const survivingIds = new Set(nextItems.map((i) => i.id));
        const nextConflicts: Record<string, ConflictMarker> = {};
        for (const [k, v] of Object.entries(activeConflicts)) {
          if (survivingIds.has(k)) nextConflicts[k] = v;
        }

        await commitLocalMutation(nextItems, {
          bumpedRound: true,
          conflicts: nextConflicts,
        });
        setFinishModalOpen(false);
      } catch (err) {
        setFinishError(err instanceof Error ? err.message : 'Couldn’t finish shopping.');
      } finally {
        setFinishBusy(false);
      }
    },
    [activeConflicts, activeList, commitLocalMutation],
  );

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

  const totalPendingChanges = useMemo(
    () =>
      Object.values(syncStates).reduce((sum, s) => sum + (s.dirty ? Math.max(1, s.pendingCount) : 0), 0) +
      pendingMediaCount,
    [pendingMediaCount, syncStates],
  );

  const activeConflictCount = Object.keys(activeConflicts).length;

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

  if (phase === 'locked') {
    return (
      <UnlockScreen
        message={unlockMessage}
        initialThrottle={loginThrottle}
        onUnlocked={async (sess) => {
          api.setCsrfToken(sess.csrfToken);
          setCachePartition(sess.cachePartition);
          setDefaultRetentionDays(sess.defaultRetentionDays);
          setUnlockMessage('');
          await setMetaValue('activePartition', sess.cachePartition).catch(() => undefined);
          await setMetaValue('lockedFlag', false).catch(() => undefined);
          setPhase('ready');
          await refreshAllSyncStates(sess.cachePartition);
          const lists = await fetchDirectory(sess.cachePartition);
          const lastId = await getMetaValue<string>(`lastList:${sess.cachePartition}`).catch(() => null);
          const candidate = (lastId && lists.find((l) => l.id === lastId)) || lists[0] || null;
          if (candidate) {
            await openList(candidate.id, { partition: sess.cachePartition });
          }
        }}
      />
    );
  }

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
            <ShoppingBasket size={19} aria-hidden="true" />
            <span>{entry.name}</span>
            <span className="count">{entry.remainingCount}</span>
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
    const conflict = activeConflicts[item.id];
    const conflictClass = conflict
      ? conflict.side === 'local'
        ? ' conflict-local'
        : ' conflict-remote'
      : '';

    return (
      <SwipeableItemRow
        key={item.id}
        itemId={item.id}
        itemName={item.name}
        isOpen={swipedItemId === item.id}
        onOpenChange={(open) => setSwipedItemId(open ? item.id : null)}
        onDelete={() => void handleDeleteItem(item.id)}
        className={`item-row${isPurchasedRow ? ' done' : ''}${dragItemId === item.id ? ' dragging' : ''}${conflictClass}`}
        draggable={!isPurchasedRow}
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
        testId={`item-row-${item.id}`}
      >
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

        <div className="fill" style={{ minWidth: 0 }}>
          <button
            type="button"
            className="item-name-btn full"
            data-testid={`edit-trigger-${item.id}`}
            onClick={() => setEditItem(item)}
          >
            <span className="item-title">{item.name}</span>
            {item.note && <small>{item.note}</small>}
            {item.unavailable && <span className="unavail-badge">Unavailable</span>}
          </button>
          {conflict && (
            <div className="conflict-meta" data-testid={`conflict-badge-${item.id}`}>
              <span className={`conflict-badge ${conflict.side}`}>
                {conflict.reason === 'both_modified'
                  ? conflict.side === 'local'
                    ? 'Conflict · Local'
                    : 'Conflict · Cloud'
                  : conflict.reason === 'deleted_remotely'
                    ? 'Conflict · Kept local edit'
                    : 'Conflict · Kept cloud edit'}
              </span>
              <button
                type="button"
                className="conflict-keep-btn"
                data-testid={`resolve-conflict-${item.id}`}
                onClick={() => void resolveConflictItem(item.id)}
              >
                Keep
              </button>
            </div>
          )}
        </div>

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
            {photoUrl ? <img src={photoUrl} alt={item.name} /> : <Camera size={18} aria-hidden="true" />}
          </button>
        )}

        {item.hasAudio && (
          <button
            type="button"
            className={`audio-play-btn${playingAudioItemId === item.id ? ' playing' : ''}`}
            aria-label={
              playingAudioItemId === item.id
                ? `Pause voice note for ${item.name}`
                : `Play voice note for ${item.name}`
            }
            data-testid={`audio-play-btn-${item.id}`}
            onClick={() => void togglePlayAudio(item)}
          >
            {playingAudioItemId === item.id ? (
              <Pause size={16} aria-hidden="true" />
            ) : (
              <Play size={16} aria-hidden="true" />
            )}
            <span>{formatAudioDuration(item.audioDurationMs)}</span>
          </button>
        )}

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
      </SwipeableItemRow>
    );
  };

  return (
    <div className="shell">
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
            className={`state-pill${!online ? ' off' : activeConflictCount > 0 ? ' conflict' : totalPendingChanges > 0 ? ' pending' : ''}`}
            aria-live="polite"
            aria-label="Sync with cloud"
            disabled={syncing}
            data-testid="sync-status-btn"
            onClick={() => void handleManualSync()}
          >
            {!online ? (
              <CloudOff size={18} />
            ) : (
              <RefreshCw size={17} className={syncing ? 'spin' : undefined} />
            )}
            <span>
              {syncing
                ? 'Syncing…'
                : !online
                  ? totalPendingChanges > 0
                    ? `Offline (${totalPendingChanges})`
                    : 'Offline'
                  : totalPendingChanges > 0
                    ? `Sync (${totalPendingChanges})`
                    : 'Sync'}
            </span>
          </button>

          <button
            type="button"
            className="header-lock-btn"
            aria-label="Lock app"
            data-testid="header-lock-btn"
            onClick={async () => {
              revokeAllPhotos();
              wakeLockRef.current.release();
              await setMetaValue('lockedFlag', true).catch(() => undefined);
              if (online) {
                await api.request('/api/v1/auth/lock', { method: 'POST' }).catch(() => undefined);
                await refreshPreSessionState();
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
        <aside className="sidebar" aria-label="My lists">
          {renderListNavItems()}
        </aside>

        <main className="main-col">
          {!online && (
            <div className="banner warn-box" role="status" data-testid="offline-banner">
              <span>Offline · Changes are saved locally. Tap Sync when you’re back online.</span>
            </div>
          )}
          {syncBanner && (
            <div
              className={`banner ${syncBanner.kind === 'warn' ? 'warn-box' : 'pale-box'}`}
              role="status"
              data-testid="sync-banner"
            >
              <span>{syncBanner.text}</span>
              {syncBanner.kind === 'warn' && online && (
                <button type="button" className="btn secondary" onClick={() => void handleManualSync()}>
                  Retry
                </button>
              )}
            </div>
          )}
          {activeConflictCount > 0 && (
            <div className="banner warn-box" role="status" data-testid="conflict-banner">
              <span>
                {activeConflictCount} {activeConflictCount === 1 ? 'item has' : 'items have'} sync
                conflicts. Both versions were kept — swipe to delete extras or tap Keep.
              </span>
            </div>
          )}
          {swUpdateWaiting && (
            <div className="banner pale-box" role="status">
              <span>A new version of ListCub is ready.</span>
              <button
                type="button"
                className="btn primary"
                disabled={totalPendingChanges > 0 || quickInput.trim().length > 0}
                onClick={() => {
                  swUpdateWaiting.postMessage({ type: 'SKIP_WAITING' });
                  window.location.reload();
                }}
              >
                Update now
              </button>
            </div>
          )}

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
                  <p>Keep groceries and errands synced across your family.</p>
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

              <div className="composer-wrap">
                {voiceBanner && (
                  <div className="warn-box" role="status" data-testid="voice-banner" style={{ marginBottom: 8 }}>
                    {voiceBanner}
                  </div>
                )}
                {voiceActive && (
                  <div className="recording-bar" role="status" data-testid="recording-bar">
                    <div className="row" style={{ gap: 8 }}>
                      <span className="recording-dot" aria-hidden="true" />
                      <span>Recording {formatAudioDuration(recordingMs)} / 1:00</span>
                    </div>
                    <div className="row" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="btn secondary"
                        style={{ minHeight: 36, padding: '0 10px' }}
                        data-testid="cancel-record-btn"
                        onClick={() => {
                          voiceSessionRef.current?.cancel();
                          voiceSessionRef.current = null;
                          setVoiceActive(false);
                        }}
                      >
                        <X size={16} /> Cancel
                      </button>
                      <button
                        type="button"
                        className="btn danger-btn"
                        style={{ minHeight: 36, padding: '0 12px' }}
                        data-testid="stop-record-btn"
                        onClick={() => voiceSessionRef.current?.stop()}
                      >
                        <Square size={14} /> Stop &amp; save
                      </button>
                    </div>
                  </div>
                )}
                <div className="composer">
                  <button
                    type="button"
                    className="primary add-btn"
                    aria-label="Add item"
                    data-testid="quick-add-btn"
                    onClick={handleQuickAddSubmit}
                  >
                    <Plus size={22} />
                  </button>
                  <textarea
                    value={quickInput}
                    placeholder="Add an item…"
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
                      if (!file || !activeList || !cachePartition) return;
                      try {
                        const compressed = await compressPhotoFile(file);
                        const itemId = generateId('itm');
                        const rawName = quickInput.trim();
                        const isUntitled = rawName.length === 0;
                        const maxPos = activeList.items.reduce((m, i) => Math.max(m, i.position), 0);

                        await saveLocalMedia({
                          partition: cachePartition,
                          listId: activeList.id,
                          itemId,
                          kind: 'photo',
                          action: 'put',
                          pendingUpload: true,
                          blob: compressed.blob,
                          mime: compressed.mime,
                        });
                        const cacheKey = `${itemId}:1`;
                        const url = URL.createObjectURL(compressed.blob);
                        photoUrlsRef.current[cacheKey] = url;
                        setPhotoUrls((prev) => ({ ...prev, [cacheKey]: url }));

                        const newItem: ItemDto = {
                          id: itemId,
                          listId: activeList.id,
                          name: isUntitled ? formatUntitledItemName() : rawName.slice(0, 200),
                          isUntitled,
                          note: null,
                          unit: null,
                          quantity: null,
                          bought: null,
                          checked: false,
                          unavailable: false,
                          position: maxPos + 1000,
                          revision: 1,
                          hasPhoto: true,
                          photoRevision: 1,
                          hasAudio: false,
                          audioRevision: null,
                          audioDurationMs: null,
                        };
                        setQuickInput('');
                        await commitLocalMutation([...activeList.items, newItem]);
                        await refreshAllSyncStates(cachePartition);
                      } catch (err) {
                        setVoiceBanner(err instanceof Error ? err.message : 'Photo could not be saved.');
                      }
                    }}
                  />
                  <button
                    type="button"
                    aria-label="Add item with photo"
                    data-testid="quick-photo-btn"
                    onClick={() => quickPhotoInputRef.current?.click()}
                  >
                    <Camera size={20} />
                  </button>
                  {isAudioRecordingSupported() && (
                    <button
                      type="button"
                      aria-label={voiceActive ? 'Stop recording voice note' : 'Record voice note'}
                      data-testid="quick-audio-btn"
                      onClick={async () => {
                        if (voiceActive) {
                          voiceSessionRef.current?.stop();
                          return;
                        }
                        if (!activeList || !cachePartition) return;
                        setVoiceBanner('');
                        setRecordingMs(0);
                        setVoiceActive(true);
                        const session = await startAudioRecording({
                          onTick: (ms) => setRecordingMs(ms),
                          onComplete: async (result: AudioRecordingResult) => {
                            voiceSessionRef.current = null;
                            setVoiceActive(false);
                            try {
                              const itemId = generateId('itm');
                              const rawName = quickInput.trim();
                              const isUntitled = rawName.length === 0;
                              const maxPos = activeList.items.reduce(
                                (m, i) => Math.max(m, i.position),
                                0,
                              );

                              await saveLocalMedia({
                                partition: cachePartition,
                                listId: activeList.id,
                                itemId,
                                kind: 'audio',
                                action: 'put',
                                pendingUpload: true,
                                blob: result.blob,
                                mime: result.mime,
                                durationMs: result.durationMs,
                              });
                              const cacheKey = `${itemId}:1`;
                              audioUrlsRef.current[cacheKey] = URL.createObjectURL(result.blob);

                              const newItem: ItemDto = {
                                id: itemId,
                                listId: activeList.id,
                                name: isUntitled ? formatUntitledItemName() : rawName.slice(0, 200),
                                isUntitled,
                                note: null,
                                unit: null,
                                quantity: null,
                                bought: null,
                                checked: false,
                                unavailable: false,
                                position: maxPos + 1000,
                                revision: 1,
                                hasPhoto: false,
                                photoRevision: null,
                                hasAudio: true,
                                audioRevision: 1,
                                audioDurationMs: result.durationMs,
                              };
                              setQuickInput('');
                              await commitLocalMutation([...activeList.items, newItem]);
                              await refreshAllSyncStates(cachePartition);
                              if (result.truncated) {
                                setVoiceBanner(
                                  'Voice note reached the 1-minute limit and was saved automatically.',
                                );
                              }
                            } catch (err) {
                              setVoiceBanner(
                                err instanceof Error ? err.message : 'Could not save voice note.',
                              );
                            }
                          },
                          onError: (msg) => {
                            voiceSessionRef.current = null;
                            setVoiceActive(false);
                            setVoiceBanner(msg);
                          },
                        });
                        if (session) {
                          voiceSessionRef.current = session;
                        } else {
                          setVoiceActive(false);
                        }
                      }}
                    >
                      {voiceActive ? <Square size={18} /> : <Mic size={20} />}
                    </button>
                  )}
                </div>
              </div>

              <div className="spread section-head">
                <div className="row" style={{ gap: 4 }}>
                  <h2>To buy</h2>
                  <span className="section-count">{pendingItems.length}</span>
                </div>
                <button
                  type="button"
                  className="finish-btn"
                  disabled={progress.total === 0}
                  data-testid="finish-shopping-btn"
                  onClick={() => {
                    setFinishError('');
                    setFinishModalOpen(true);
                  }}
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

      <Modal
        open={mobileNavOpen}
        title="My lists"
        onClose={() => setMobileNavOpen(false)}
        testId="mobile-lists-sheet"
      >
        {renderListNavItems(() => setMobileNavOpen(false), true)}
      </Modal>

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

      <QuantityEditorModal
        item={qtyEditItem}
        offline={false}
        onClose={() => setQtyEditItem(null)}
        onSave={async (bought, unavailable) => {
          if (!qtyEditItem) return;
          await updateItemProgress(qtyEditItem, { bought, unavailable });
        }}
      />

      <FinishShoppingModal
        open={finishModalOpen}
        preview={finishPreview}
        busy={finishBusy}
        error={finishError}
        onClose={() => setFinishModalOpen(false)}
        onConfirm={handleConfirmFinish}
      />

      <EditItemModal
        item={editItem}
        photoUrl={
          editItem?.hasPhoto ? (photoUrls[`${editItem.id}:${editItem.photoRevision ?? 1}`] ?? null) : null
        }
        isAudioPlaying={!!editItem && playingAudioItemId === editItem.id}
        canMoveUp={
          !!editItem && !!activeList && activeList.items.findIndex((i) => i.id === editItem.id) > 0
        }
        canMoveDown={
          !!editItem &&
          !!activeList &&
          activeList.items.findIndex((i) => i.id === editItem.id) < activeList.items.length - 1
        }
        onClose={() => setEditItem(null)}
        onSave={async (payload) => {
          if (!activeList || !editItem) return;
          const nextQty = payload.quantity;
          let nextBought: string | null = editItem.bought;
          let nextChecked = editItem.checked;

          if (nextQty === null) {
            nextBought = null;
            nextChecked = payload.adjustedChecked ?? (editItem.quantity === null ? editItem.checked : false);
          } else {
            nextChecked = false;
            const targetParsed = parseQuantityToMilli(nextQty);
            const curBoughtParsed =
              editItem.bought !== null
                ? parseQuantityToMilli(editItem.bought, { allowZero: true })
                : { ok: true as const, value: 0 };
            if (targetParsed.ok && curBoughtParsed.ok) {
              const clamped = Math.min(curBoughtParsed.value, targetParsed.value);
              nextBought = formatMilli(clamped);
            } else {
              nextBought = '0';
            }
          }

          const purchasedNow = nextQty === null ? nextChecked : nextBought === nextQty;
          const nextUnavailable = purchasedNow ? false : editItem.unavailable;
          const nextIsUntitled =
            payload.name.trim() === '' ||
            (editItem.isUntitled && payload.name === editItem.name);

          const updatedItems = activeList.items.map((i) =>
            i.id === editItem.id
              ? {
                  ...i,
                  name: nextIsUntitled ? editItem.name : payload.name,
                  isUntitled: nextIsUntitled,
                  note: payload.note,
                  quantity: nextQty,
                  unit: payload.unit,
                  bought: nextBought,
                  checked: nextChecked,
                  unavailable: nextUnavailable,
                }
              : i,
          );

          // Editing an item resolves any conflict marker on it
          const nextConflicts = { ...activeConflicts };
          delete nextConflicts[editItem.id];

          await commitLocalMutation(updatedItems, { conflicts: nextConflicts });
        }}
        onDelete={async () => {
          if (!editItem) return;
          await handleDeleteItem(editItem.id);
        }}
        onUploadPhoto={async (file) => {
          if (!activeList || !editItem || !cachePartition) return;
          const compressed = await compressPhotoFile(file);
          const nextRev = (editItem.photoRevision ?? 0) + 1;
          await saveLocalMedia({
            partition: cachePartition,
            listId: activeList.id,
            itemId: editItem.id,
            kind: 'photo',
            action: 'put',
            pendingUpload: true,
            blob: compressed.blob,
            mime: compressed.mime,
          });
          const cacheKey = `${editItem.id}:${nextRev}`;
          const url = URL.createObjectURL(compressed.blob);
          photoUrlsRef.current[cacheKey] = url;
          setPhotoUrls((prev) => ({ ...prev, [cacheKey]: url }));

          const updatedItem: ItemDto = {
            ...editItem,
            hasPhoto: true,
            photoRevision: nextRev,
          };
          const updatedItems = activeList.items.map((i) =>
            i.id === editItem.id ? updatedItem : i,
          );
          setEditItem(updatedItem);
          await commitLocalMutation(updatedItems, { incrementPending: false });
          await refreshAllSyncStates(cachePartition);
        }}
        onRemovePhoto={async () => {
          if (!activeList || !editItem || !cachePartition) return;
          if (editItem.isUntitled && !editItem.hasAudio) {
            throw new Error('Add a name first before removing the only photo.');
          }
          await saveLocalMedia({
            partition: cachePartition,
            listId: activeList.id,
            itemId: editItem.id,
            kind: 'photo',
            action: 'delete',
            pendingUpload: true,
          });
          const updatedItem: ItemDto = {
            ...editItem,
            hasPhoto: false,
            photoRevision: null,
          };
          const updatedItems = activeList.items.map((i) =>
            i.id === editItem.id ? updatedItem : i,
          );
          setEditItem(updatedItem);
          await commitLocalMutation(updatedItems, { incrementPending: false });
          await refreshAllSyncStates(cachePartition);
        }}
        onToggleAudioPlay={() => {
          if (editItem) void togglePlayAudio(editItem);
        }}
        onSaveAudio={async (result) => {
          if (!activeList || !editItem || !cachePartition) return;
          if (playingAudioItemId === editItem.id) stopAudioPlayback();
          const nextRev = (editItem.audioRevision ?? 0) + 1;
          await saveLocalMedia({
            partition: cachePartition,
            listId: activeList.id,
            itemId: editItem.id,
            kind: 'audio',
            action: 'put',
            pendingUpload: true,
            blob: result.blob,
            mime: result.mime,
            durationMs: result.durationMs,
          });
          const cacheKey = `${editItem.id}:${nextRev}`;
          audioUrlsRef.current[cacheKey] = URL.createObjectURL(result.blob);

          const updatedItem: ItemDto = {
            ...editItem,
            hasAudio: true,
            audioRevision: nextRev,
            audioDurationMs: result.durationMs,
          };
          const updatedItems = activeList.items.map((i) =>
            i.id === editItem.id ? updatedItem : i,
          );
          setEditItem(updatedItem);
          await commitLocalMutation(updatedItems, { incrementPending: false });
          await refreshAllSyncStates(cachePartition);
        }}
        onRemoveAudio={async () => {
          if (!activeList || !editItem || !cachePartition) return;
          if (editItem.isUntitled && !editItem.hasPhoto) {
            throw new Error('Add a name first before removing the only voice note.');
          }
          if (playingAudioItemId === editItem.id) stopAudioPlayback();
          await saveLocalMedia({
            partition: cachePartition,
            listId: activeList.id,
            itemId: editItem.id,
            kind: 'audio',
            action: 'delete',
            pendingUpload: true,
          });
          const updatedItem: ItemDto = {
            ...editItem,
            hasAudio: false,
            audioRevision: null,
            audioDurationMs: null,
          };
          const updatedItems = activeList.items.map((i) =>
            i.id === editItem.id ? updatedItem : i,
          );
          setEditItem(updatedItem);
          await commitLocalMutation(updatedItems, { incrementPending: false });
          await refreshAllSyncStates(cachePartition);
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
          let nextPos = activeList.items.reduce((m, i) => Math.max(m, i.position), 0) + 1000;
          const created: ItemDto[] = items.map((i) => {
            const pos = nextPos;
            nextPos += 1000;
            return {
              id: generateId('itm'),
              listId: activeList.id,
              name: i.name,
              isUntitled: false,
              note: null,
              unit: i.unit,
              quantity: i.quantity,
              bought: i.quantity !== null ? '0' : null,
              checked: false,
              unavailable: false,
              position: pos,
              revision: 1,
              hasPhoto: false,
              photoRevision: null,
              hasAudio: false,
              audioRevision: null,
              audioDurationMs: null,
            };
          });
          setQuickInput('');
          await commitLocalMutation([...activeList.items, ...created]);
        }}
      />

      <NewListModal
        open={newListOpen}
        defaultRetentionDays={defaultRetentionDays}
        onClose={() => setNewListOpen(false)}
        onCreate={async ({ name, retentionDays }) => {
          const { data } = await api.request<{ id: string }>('/api/v1/lists', {
            method: 'POST',
            body: {
              id: generateId('lst'),
              name,
              retentionDays,
            },
          });
          await fetchDirectory(cachePartition);
          await openList(data.id, { forceRemote: true });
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
            body: {
              expectedRevision: activeList.revision,
              name,
              retentionDays,
              confirmImmediateExpiry,
            },
          });
          await fetchDirectory(cachePartition);
          await openList(activeList.id, { forceRemote: true });
        }}
        onDuplicate={async ({ name }) => {
          if (!activeList) return;
          const { data } = await api.request<{ id: string }>(
            `/api/v1/lists/${activeList.id}/duplicate`,
            {
              method: 'POST',
              body: {
                sourceRevision: activeList.revision,
                targetId: generateId('lst'),
                name,
              },
            },
          );
          await fetchDirectory(cachePartition);
          await openList(data.id, { forceRemote: true });
        }}
        onClear={async () => {
          if (!activeList) return;
          await commitLocalMutation([], { bumpedRound: true, conflicts: {} });
        }}
        onDelete={async () => {
          if (!activeList) return;
          const deletedId = activeList.id;
          await api.request(`/api/v1/lists/${deletedId}`, {
            method: 'DELETE',
            body: { expectedRevision: activeList.revision },
          });
          if (cachePartition) {
            await deleteOrdinaryListSnapshot(cachePartition, deletedId).catch(() => undefined);
          }
          setActiveList(null);
          setActiveListId(null);
          const lists = await fetchDirectory(cachePartition);
          if (lists[0]) {
            await openList(lists[0].id);
          }
        }}
      />

      <SettingsModal
        open={settingsOpen}
        offline={!online}
        pendingCount={totalPendingChanges}
        wakeLockEnabled={wakeLockEnabled}
        defaultRetentionDays={defaultRetentionDays}
        directory={directory}
        onClose={() => setSettingsOpen(false)}
        onToggleWakeLock={async (next) => {
          setWakeLockEnabled(next);
          await wakeLockRef.current.setEnabled(next);
        }}
        onLockApp={async () => {
          revokeAllPhotos();
          wakeLockRef.current.release();
          await setMetaValue('lockedFlag', true).catch(() => undefined);
          if (online) {
            await api.request('/api/v1/auth/lock', { method: 'POST' }).catch(() => undefined);
            await refreshPreSessionState();
          }
          setPhase('locked');
          setUnlockMessage('ListCub is locked.');
        }}
        onSignOut={async () => {
          revokeAllPhotos();
          wakeLockRef.current.release();
          if (online) {
            await api.request('/api/v1/auth/logout', { method: 'POST' }).catch(() => undefined);
            await refreshPreSessionState();
          }
          await clearAllOfflineData().catch(() => undefined);
          setSyncStates({});
          setDirectory([]);
          setActiveList(null);
          setActiveListId(null);
          setPhase('locked');
          setUnlockMessage('Signed out of this device.');
        }}
        onDefaultRetentionChanged={(days) => setDefaultRetentionDays(days)}
        onDataChanged={async () => {
          const lists = await fetchDirectory(cachePartition);
          if (activeListId && lists.some((l) => l.id === activeListId)) {
            await openList(activeListId, { forceRemote: true });
          } else if (lists[0]) {
            await openList(lists[0].id, { forceRemote: true });
          } else {
            setActiveList(null);
            setActiveListId(null);
          }
        }}
        onForceRelogin={async (msg) => {
          revokeAllPhotos();
          await clearAllOfflineData().catch(() => undefined);
          await refreshPreSessionState();
          setSyncStates({});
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
