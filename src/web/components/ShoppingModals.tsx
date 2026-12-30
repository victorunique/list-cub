import React, { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Camera, ChevronDown, Mic, Minus, Pause, Play, Plus, Square, Trash2 } from 'lucide-react';
import type { FinishPreviewDto, ItemDto, ListSnapshotDto } from '@contracts/index';
import {
  PRESET_RETENTION_DAYS,
  PRESET_UNITS,
  formatMilli,
  parseQuantityToMilli,
  remainingMilli,
  type ParsedDraftItem,
} from '@domain/index';
import {
  formatAudioDuration,
  isAudioRecordingSupported,
  startAudioRecording,
  type AudioRecorderSession,
  type AudioRecordingResult,
} from '../lib/audio.js';
import { Modal } from './Modal.js';
import type { QueuedProgressOp } from '../offline/db.js';

// --- 1. Quantity Editor Modal (UX-04) ---
export function QuantityEditorModal({
  item,
  offline,
  onClose,
  onSave,
}: {
  item: ItemDto | null;
  offline: boolean;
  onClose: () => void;
  onSave: (bought: string, unavailable: boolean) => Promise<void>;
}) {
  const [boughtStr, setBoughtStr] = useState('0');
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (item) {
      setBoughtStr(item.bought ?? '0');
      setUnavailable(item.unavailable);
      setError('');
    }
  }, [item]);

  if (!item || item.quantity === null) return null;

  const targetParsed = parseQuantityToMilli(item.quantity);
  const targetMilli = targetParsed.ok ? targetParsed.value : 0;
  const currentParsed = parseQuantityToMilli(boughtStr, { allowZero: true });
  const currentMilli = currentParsed.ok ? currentParsed.value : 0;
  const remMilli = currentParsed.ok && currentMilli <= targetMilli ? remainingMilli(targetMilli, currentMilli) : 0;
  const isComplete = currentParsed.ok && currentMilli >= targetMilli;

  function stepBy(deltaWhole: number) {
    const base = currentParsed.ok ? currentMilli : 0;
    const next = Math.max(0, Math.min(targetMilli, base + deltaWhole * 1000));
    setBoughtStr(formatMilli(next));
    setError('');
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const parsed = parseQuantityToMilli(boughtStr, { allowZero: true });
    if (!parsed.ok || parsed.value < 0 || parsed.value > targetMilli) {
      setError(`Enter a number between 0 and ${item!.quantity} (up to 3 decimal places).`);
      return;
    }
    setSaving(true);
    setError('');
    try {
      await onSave(formatMilli(parsed.value), isComplete ? false : unavailable);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Couldn’t save quantity.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal open={!!item} title={item.name} onClose={onClose} testId="quantity-modal">
      <form onSubmit={handleSubmit} style={{ display: 'grid', gap: 14 }}>
        <div className="pale-box spread">
          <span>On your list</span>
          <strong>
            {item.quantity}
            {item.unit ? ` ${item.unit}` : ''}
          </strong>
        </div>

        <div style={{ textAlign: 'center' }}>
          <p className="small" style={{ marginBottom: 4 }}>
            How many did you get?
          </p>
          <div className="stepper">
            <button
              type="button"
              className="secondary"
              aria-label="Decrease bought quantity"
              disabled={currentMilli <= 0}
              onClick={() => stepBy(-1)}
            >
              <Minus size={22} />
            </button>
            <input
              type="text"
              inputMode="decimal"
              aria-label="Bought quantity"
              value={boughtStr}
              onChange={(e) => {
                setBoughtStr(e.target.value);
                setError('');
              }}
              data-testid="bought-qty-input"
            />
            <button
              type="button"
              className="secondary"
              aria-label="Increase bought quantity"
              disabled={currentMilli >= targetMilli}
              onClick={() => stepBy(1)}
            >
              <Plus size={22} />
            </button>
          </div>
          <p style={{ fontWeight: 700, color: 'var(--green)', fontSize: 15 }}>
            {currentParsed.ok && currentMilli <= targetMilli
              ? remMilli === 0
                ? 'All bought'
                : `${formatMilli(remMilli)}${item.unit ? ` ${item.unit}` : ''} left`
              : `Max ${item.quantity}`}
          </p>
        </div>

        {!isComplete && !offline && (
          <label className="row" style={{ fontWeight: 700, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={unavailable}
              onChange={(e) => setUnavailable(e.target.checked)}
              data-testid="rest-unavailable-checkbox"
            />
            <span>The rest is unavailable</span>
          </label>
        )}

        {error && (
          <div className="error-box" role="alert">
            {error}
          </div>
        )}

        <button
          type="submit"
          className="btn primary full"
          disabled={saving}
          data-testid="update-qty-submit"
        >
          {saving ? 'Updating…' : 'Update quantity'}
        </button>
      </form>
    </Modal>
  );
}

// --- 2. Finish Shopping Modal (UX-05) ---
export function FinishShoppingModal({
  open,
  preview,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  open: boolean;
  preview: {
    removeCount: number;
    keepCount: number;
    unavailableCount: number;
    totalCount: number;
    partialRemainders: FinishPreviewDto['partialRemainders'];
  } | null;
  busy: boolean;
  error: string;
  onClose: () => void;
  onConfirm: (clearUnavailable: boolean) => void;
}) {
  const [clearUnavailable, setClearUnavailable] = useState(false);

  useEffect(() => {
    if (open) {
      setClearUnavailable(false);
    }
  }, [open]);

  const effectiveRemove = preview
    ? clearUnavailable
      ? preview.totalCount
      : preview.removeCount
    : 0;
  const effectiveKeep = preview ? (clearUnavailable ? 0 : preview.keepCount) : 0;

  return (
    <Modal open={open} title="Finish shopping?" onClose={onClose} testId="finish-modal">
      <div style={{ display: 'grid', gap: 14 }}>
        <p className="small">
          Mark all remaining items as bought and clear them from your list.
          {preview && preview.unavailableCount > 0
            ? ' Items marked unavailable stay on your list for next time unless you choose to clear them too.'
            : ' Cleared items cannot be restored afterwards.'}
        </p>

        {error && (
          <div className="error-box" role="alert">
            {error}
          </div>
        )}

        {preview && (
          <>
            <div className="pale-box">
              <div className="spread">
                <span>Clear as bought</span>
                <strong>{effectiveRemove} {effectiveRemove === 1 ? 'item' : 'items'}</strong>
              </div>
              <div className="spread" style={{ marginTop: 6 }}>
                <span>Keep for next time</span>
                <strong>{effectiveKeep} {effectiveKeep === 1 ? 'item' : 'items'}</strong>
              </div>
            </div>

            {!clearUnavailable && preview.partialRemainders.length > 0 && (
              <div style={{ display: 'grid', gap: 6 }}>
                {preview.partialRemainders.map((p) => (
                  <div className="spread" key={p.itemId} style={{ fontSize: 15 }}>
                    <strong>{p.name}</strong>
                    <span style={{ color: 'var(--green)', fontWeight: 700 }}>
                      {p.remaining}
                      {p.unit ? ` ${p.unit}` : ''} left
                    </span>
                  </div>
                ))}
              </div>
            )}

            {preview.unavailableCount > 0 && (
              <label className="row" style={{ fontWeight: 700, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={clearUnavailable}
                  onChange={(e) => setClearUnavailable(e.target.checked)}
                  data-testid="finish-clear-unavailable-checkbox"
                />
                <span>Also clear unavailable items ({preview.unavailableCount})</span>
              </label>
            )}
          </>
        )}

        <div className="row">
          <button type="button" className="btn secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary fill"
            disabled={busy || !preview || preview.totalCount === 0}
            onClick={() => onConfirm(clearUnavailable)}
            data-testid="confirm-finish-btn"
          >
            {busy ? 'Finishing…' : 'Finish shopping'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// --- 3. Edit Item Modal (UX-03) ---
export function EditItemModal({
  item,
  photoUrl,
  isAudioPlaying,
  canMoveUp,
  canMoveDown,
  onClose,
  onSave,
  onDelete,
  onUploadPhoto,
  onRemovePhoto,
  onToggleAudioPlay,
  onSaveAudio,
  onRemoveAudio,
  onToggleUnavailable,
  onMove,
}: {
  item: ItemDto | null;
  photoUrl: string | null;
  isAudioPlaying: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onClose: () => void;
  onSave: (payload: {
    name: string;
    note: string | null;
    quantity: string | null;
    unit: string | null;
    confirmProgressAdjustment?: boolean;
    adjustedBought?: string | null;
    adjustedChecked?: boolean;
  }) => Promise<void>;
  onDelete: () => Promise<void>;
  onUploadPhoto: (file: File) => Promise<void>;
  onRemovePhoto: () => Promise<void>;
  onToggleAudioPlay: () => void;
  onSaveAudio: (recording: AudioRecordingResult) => Promise<void>;
  onRemoveAudio: () => Promise<void>;
  onToggleUnavailable: (next: boolean) => Promise<void>;
  onMove: (dir: -1 | 1) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [quantity, setQuantity] = useState('');
  const [unit, setUnit] = useState('');
  const [unitPickerOpen, setUnitPickerOpen] = useState(false);
  const [needsAdjust, setNeedsAdjust] = useState(false);
  const [adjustedBought, setAdjustedBought] = useState('0');
  const [adjustedChecked, setAdjustedChecked] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordingMs, setRecordingMs] = useState(0);
  const [audioNotice, setAudioNotice] = useState('');
  const recorderRef = useRef<AudioRecorderSession | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (item) {
      setName(item.isUntitled ? '' : item.name);
      setNote(item.note ?? '');
      setQuantity(item.quantity ?? '');
      setUnit(item.unit ?? '');
      setUnitPickerOpen(false);
      setNeedsAdjust(false);
      setAdjustedBought(item.bought ?? '0');
      setAdjustedChecked(item.checked);
      setConfirmDelete(false);
      setAudioNotice('');
      setError('');
    }
    return () => {
      recorderRef.current?.cancel();
      recorderRef.current = null;
      setRecording(false);
    };
  }, [item]);

  if (!item) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName && !item!.hasPhoto && !item!.hasAudio) {
      setError('Enter an item name, photo, or voice note.');
      return;
    }
    if (quantity.trim()) {
      const q = parseQuantityToMilli(quantity);
      if (!q.ok) {
        setError('Quantity must be a positive number with up to 3 decimal places.');
        return;
      }
    }
    setBusy(true);
    setError('');
    try {
      await onSave({
        name: trimmedName || item!.name,
        note: note.trim() || null,
        quantity: quantity.trim() || null,
        unit: unit.trim() || null,
        ...(needsAdjust
          ? {
              confirmProgressAdjustment: true,
              adjustedBought: quantity.trim() ? adjustedBought : null,
              adjustedChecked: !quantity.trim() ? adjustedChecked : false,
            }
          : {}),
      });
      onClose();
    } catch (err: any) {
      if (err?.code === 'PROGRESS_ADJUSTMENT_REQUIRED') {
        setNeedsAdjust(true);
        setAdjustedBought('0');
        setAdjustedChecked(false);
        setError('This item already has bought progress. Confirm the updated progress below.');
      } else {
        setError(err instanceof Error ? err.message : 'Couldn’t save changes.');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={!!item} title="Edit item" onClose={onClose} testId="edit-item-modal">
      <form onSubmit={handleSubmit} style={{ display: 'grid', gap: 13 }}>
        <label className="field">
          Item name
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={item.hasPhoto || item.hasAudio ? item.name : 'e.g. Whole milk'}
            data-testid="edit-item-name"
          />
        </label>

        <div className="two-col">
          <label className="field">
            Quantity
            <input
              type="text"
              inputMode="decimal"
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
              placeholder="Optional"
              data-testid="edit-item-quantity"
            />
          </label>
          <div className="field">
            <label htmlFor="edit-item-unit-input">Unit</label>
            <div className="unit-combobox">
              <input
                id="edit-item-unit-input"
                type="text"
                value={unit}
                onChange={(e) => setUnit(e.target.value)}
                placeholder="e.g. bottle, kg"
                data-testid="edit-item-unit"
              />
              <button
                type="button"
                className={`unit-combobox-toggle${unitPickerOpen ? ' open' : ''}`}
                aria-label="Choose preset unit"
                aria-expanded={unitPickerOpen}
                data-testid="unit-picker-toggle"
                onClick={() => setUnitPickerOpen((v) => !v)}
              >
                <ChevronDown size={20} />
              </button>
            </div>
          </div>
        </div>

        {unitPickerOpen && (
          <div className="unit-picker-grid" role="listbox" aria-label="Preset units" data-testid="unit-picker-grid">
            {PRESET_UNITS.map((u) => {
              const selected = unit.trim().toLowerCase() === u.toLowerCase();
              return (
                <button
                  key={u}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`unit-chip${selected ? ' selected' : ''}`}
                  onClick={() => {
                    setUnit(u);
                    setUnitPickerOpen(false);
                  }}
                >
                  {u}
                </button>
              );
            })}
            {unit.trim() !== '' && (
              <button
                type="button"
                className="unit-chip clear-chip"
                onClick={() => {
                  setUnit('');
                  setUnitPickerOpen(false);
                }}
              >
                Clear
              </button>
            )}
          </div>
        )}

        <label className="field">
          Note
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Brand, size, flavour…"
            data-testid="edit-item-note"
          />
        </label>

        {needsAdjust && (
          <div className="warn-box" style={{ display: 'grid', gap: 8 }}>
            <span>Confirm updated bought progress:</span>
            {quantity.trim() ? (
              <input
                type="text"
                inputMode="decimal"
                className="text-input"
                value={adjustedBought}
                onChange={(e) => setAdjustedBought(e.target.value)}
                aria-label="Updated bought amount"
              />
            ) : (
              <label className="row">
                <input
                  type="checkbox"
                  checked={adjustedChecked}
                  onChange={(e) => setAdjustedChecked(e.target.checked)}
                />
                <span>Keep marked as bought</span>
              </label>
            )}
          </div>
        )}

        {/* Reference Photo */}
        <div className="pale-box" style={{ display: 'grid', gap: 10 }}>
          <div className="spread">
            <strong>Reference photo</strong>
            <label
              className="btn secondary"
              style={{
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                minHeight: 40,
                padding: '0 12px',
              }}
            >
              <Camera size={18} />
              <span>{item.hasPhoto ? 'Replace' : 'Add photo'}</span>
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp"
                style={{ display: 'none' }}
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (!file) return;
                  setBusy(true);
                  setError('');
                  try {
                    await onUploadPhoto(file);
                  } catch (err) {
                    setError(err instanceof Error ? err.message : 'Photo upload failed.');
                  } finally {
                    setBusy(false);
                  }
                }}
              />
            </label>
          </div>
          {photoUrl && (
            <div className="spread">
              <img
                src={photoUrl}
                alt={item.name}
                style={{ height: 72, borderRadius: 12, objectFit: 'cover' }}
              />
              <button
                type="button"
                className="btn secondary danger-text"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError('');
                  try {
                    await onRemovePhoto();
                  } catch (err) {
                    setError(
                      err instanceof Error
                        ? err.message
                        : 'Add a name first before removing the only photo.',
                    );
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Remove photo
              </button>
            </div>
          )}
        </div>

        {/* Voice Note */}
        <div className="pale-box" style={{ display: 'grid', gap: 10 }}>
          <div className="spread">
            <strong>Voice note</strong>
            {isAudioRecordingSupported() && (
              <div className="row" style={{ gap: 6 }}>
                {recording ? (
                  <>
                    <span style={{ color: 'var(--danger)', fontWeight: 700, fontSize: 13 }}>
                      {formatAudioDuration(recordingMs)} / 1:00
                    </span>
                    <button
                      type="button"
                      className="btn secondary"
                      style={{ minHeight: 40, padding: '0 10px' }}
                      onClick={() => {
                        recorderRef.current?.cancel();
                        recorderRef.current = null;
                        setRecording(false);
                      }}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn danger-btn"
                      style={{ minHeight: 40, padding: '0 12px' }}
                      onClick={() => recorderRef.current?.stop()}
                    >
                      <Square size={15} /> Stop
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn secondary"
                    disabled={busy}
                    style={{ minHeight: 40, padding: '0 12px' }}
                    onClick={async () => {
                      setError('');
                      setAudioNotice('');
                      setRecordingMs(0);
                      setRecording(true);
                      const session = await startAudioRecording({
                        onTick: (ms) => setRecordingMs(ms),
                        onComplete: async (result) => {
                          recorderRef.current = null;
                          setRecording(false);
                          setBusy(true);
                          try {
                            await onSaveAudio(result);
                            if (result.truncated) {
                              setAudioNotice('Voice note reached the 1-minute limit and was saved automatically.');
                            }
                          } catch (err) {
                            setError(err instanceof Error ? err.message : 'Could not save voice note.');
                          } finally {
                            setBusy(false);
                          }
                        },
                        onError: (msg) => {
                          recorderRef.current = null;
                          setRecording(false);
                          setError(msg);
                        },
                      });
                      if (session) {
                        recorderRef.current = session;
                      } else {
                        setRecording(false);
                      }
                    }}
                  >
                    <Mic size={18} />
                    <span>{item.hasAudio ? 'Re-record' : 'Record'}</span>
                  </button>
                )}
              </div>
            )}
          </div>
          {audioNotice && (
            <div className="warn-box" role="status">
              {audioNotice}
            </div>
          )}
          {item.hasAudio && (
            <div className="spread">
              <button
                type="button"
                className={`audio-play-btn${isAudioPlaying ? ' playing' : ''}`}
                onClick={onToggleAudioPlay}
              >
                {isAudioPlaying ? <Pause size={16} /> : <Play size={16} />}
                <span>{formatAudioDuration(item.audioDurationMs)}</span>
              </button>
              <button
                type="button"
                className="btn secondary danger-text"
                disabled={busy || recording}
                onClick={async () => {
                  setBusy(true);
                  setError('');
                  try {
                    await onRemoveAudio();
                  } catch (err) {
                    setError(
                      err instanceof Error
                        ? err.message
                        : 'Add a name first before removing the only voice note.',
                    );
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Remove audio
              </button>
            </div>
          )}
        </div>

        {/* Unavailable toggle for unpurchased items */}
        {!(item.quantity === null ? item.checked : item.bought === item.quantity) && (
          <label className="row" style={{ fontWeight: 700, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={item.unavailable}
              onChange={(e) => onToggleUnavailable(e.target.checked)}
            />
            <span>Mark as unavailable</span>
          </label>
        )}

        {/* Keyboard-accessible reorder controls (UX-03) */}
        <div className="row">
          <button
            type="button"
            className="btn secondary fill"
            disabled={!canMoveUp || busy}
            onClick={() => onMove(-1)}
          >
            <ArrowUp size={18} /> Move up
          </button>
          <button
            type="button"
            className="btn secondary fill"
            disabled={!canMoveDown || busy}
            onClick={() => onMove(1)}
          >
            <ArrowDown size={18} /> Move down
          </button>
        </div>

        {error && (
          <div className="error-box" role="alert">
            {error}
          </div>
        )}

        <button type="submit" className="btn primary full" disabled={busy} data-testid="save-item-btn">
          {busy ? 'Saving…' : 'Save changes'}
        </button>

        {!confirmDelete ? (
          <button
            type="button"
            className="btn secondary full danger-text"
            disabled={busy}
            onClick={() => setConfirmDelete(true)}
          >
            <Trash2 size={18} /> Delete item
          </button>
        ) : (
          <div className="error-box" style={{ display: 'grid', gap: 10 }}>
            <span>Delete “{item.name}” and its photo permanently?</span>
            <div className="row">
              <button
                type="button"
                className="btn secondary fill"
                onClick={() => setConfirmDelete(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn danger-btn fill"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  await onDelete();
                  onClose();
                }}
              >
                Delete
              </button>
            </div>
          </div>
        )}
      </form>
    </Modal>
  );
}

// --- 4. Batch Preview & Duplicate Resolution Modal (UX-03) ---
export function BatchPreviewModal({
  open,
  rawText,
  initialDrafts,
  existingNames,
  onClose,
  onConfirm,
  onEditExisting,
}: {
  open: boolean;
  rawText: string;
  initialDrafts: ParsedDraftItem[];
  existingNames: Map<string, ItemDto>;
  onClose: () => void;
  onConfirm: (items: Array<{ name: string; quantity: string | null; unit: string | null }>) => Promise<void>;
  onEditExisting: (item: ItemDto) => void;
}) {
  const [rows, setRows] = useState<Array<ParsedDraftItem & { key: string; skip?: boolean }>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setRows(initialDrafts.map((d, idx) => ({ ...d, key: `${idx}-${d.raw}` })));
      setError('');
    }
  }, [open, initialDrafts]);

  const activeRows = rows.filter((r) => !r.skip && r.name.trim().length > 0);

  return (
    <Modal open={open} title={`Add ${activeRows.length} items`} onClose={onClose} testId="batch-preview-modal">
      <div style={{ display: 'grid', gap: 12 }}>
        <div className="spread">
          <p className="small">Review and edit before adding.</p>
          {rows.length > 1 && (
            <button
              type="button"
              className="small"
              style={{ color: 'var(--green)', fontWeight: 700, padding: '0 6px' }}
              onClick={() =>
                setRows([{ raw: rawText.trim(), name: rawText.trim(), quantity: null, unit: null, key: 'single' }])
              }
            >
              Keep as one item
            </button>
          )}
        </div>

        <div style={{ display: 'grid', gap: 10, maxHeight: '46dvh', overflowY: 'auto' }}>
          {rows.map((row, idx) => {
            const dupKey = row.name.trim().toLowerCase();
            const existing = existingNames.get(dupKey);
            return (
              <div
                key={row.key}
                className="pale-box"
                style={{
                  padding: 12,
                  opacity: row.skip ? 0.5 : 1,
                  display: 'grid',
                  gap: 8,
                }}
              >
                <div className="row">
                  <input
                    type="text"
                    className="text-input fill"
                    value={row.name}
                    aria-label={`Item ${idx + 1} name`}
                    onChange={(e) => {
                      const val = e.target.value;
                      setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, name: val } : r)));
                    }}
                  />
                  <button
                    type="button"
                    aria-label="Remove item from batch"
                    onClick={() => setRows((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    <Trash2 size={18} />
                  </button>
                </div>
                <div className="two-col">
                  <input
                    type="text"
                    inputMode="decimal"
                    className="text-input"
                    placeholder="Qty"
                    aria-label={`Item ${idx + 1} quantity`}
                    value={row.quantity ?? ''}
                    onChange={(e) => {
                      const val = e.target.value || null;
                      setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, quantity: val } : r)));
                    }}
                  />
                  <input
                    type="text"
                    className="text-input"
                    placeholder="Unit"
                    aria-label={`Item ${idx + 1} unit`}
                    value={row.unit ?? ''}
                    onChange={(e) => {
                      const val = e.target.value || null;
                      setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, unit: val } : r)));
                    }}
                  />
                </div>
                {existing && (
                  <div className="warn-box" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                    <span>Already on your list</span>
                    <button
                      type="button"
                      className="small"
                      style={{ color: 'var(--ink)', fontWeight: 700, padding: '0 6px', minHeight: 34 }}
                      onClick={() => {
                        onClose();
                        onEditExisting(existing);
                      }}
                    >
                      Edit existing
                    </button>
                    <button
                      type="button"
                      className="small"
                      style={{ color: 'var(--ink)', fontWeight: 700, padding: '0 6px', minHeight: 34 }}
                      onClick={() =>
                        setRows((prev) =>
                          prev.map((r, i) => (i === idx ? { ...r, skip: !r.skip } : r)),
                        )
                      }
                    >
                      {row.skip ? 'Add anyway' : 'Skip'}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {error && (
          <div className="error-box" role="alert">
            {error}
          </div>
        )}

        <div className="row">
          <button type="button" className="btn secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary fill"
            disabled={busy || activeRows.length === 0}
            data-testid="confirm-batch-add-btn"
            onClick={async () => {
              setBusy(true);
              setError('');
              try {
                await onConfirm(
                  activeRows.map((r) => ({
                    name: r.name.trim(),
                    quantity: r.quantity?.trim() || null,
                    unit: r.unit?.trim() || null,
                  })),
                );
                onClose();
              } catch (err) {
                setError(err instanceof Error ? err.message : 'Couldn’t add items.');
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? 'Adding…' : `Add ${activeRows.length} item${activeRows.length === 1 ? '' : 's'}`}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// --- 5. New List Modal (UX-02) ---
export function NewListModal({
  open,
  defaultRetentionDays,
  onClose,
  onCreate,
}: {
  open: boolean;
  defaultRetentionDays: number | null;
  onClose: () => void;
  onCreate: (input: { name: string; retentionDays: number | null }) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [retChoice, setRetChoice] = useState<string>(
    defaultRetentionDays === null ? 'never' : String(defaultRetentionDays),
  );
  const [customDays, setCustomDays] = useState('14');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setName('');
      setRetChoice(defaultRetentionDays === null ? 'never' : String(defaultRetentionDays));
      setError('');
    }
  }, [open, defaultRetentionDays]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) {
      setError('Enter a list name.');
      return;
    }
    let retentionDays: number | null = null;
    if (retChoice === 'never') {
      retentionDays = null;
    } else if (retChoice === 'custom') {
      const n = Number(customDays);
      if (!Number.isInteger(n) || n < 1 || n > 3650) {
        setError('Enter a custom number of days between 1 and 3650.');
        return;
      }
      retentionDays = n;
    } else {
      retentionDays = Number(retChoice);
    }

    setBusy(true);
    setError('');
    try {
      await onCreate({ name: name.trim(), retentionDays });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Couldn’t create list.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} title="New list" onClose={onClose} testId="new-list-modal">
      <form onSubmit={handleSubmit} style={{ display: 'grid', gap: 14 }}>
        <label className="field">
          List name
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Weekly shop"
            data-testid="new-list-name-input"
            required
          />
        </label>

        <label className="field">
          Keep for
          <select value={retChoice} onChange={(e) => setRetChoice(e.target.value)}>
            {PRESET_RETENTION_DAYS.map((d) => (
              <option key={d} value={String(d)}>
                {d} {d === 1 ? 'day' : 'days'}
              </option>
            ))}
            <option value="custom">Custom days</option>
            <option value="never">Never expire</option>
          </select>
        </label>

        {retChoice === 'custom' && (
          <label className="field">
            Number of days
            <input
              type="number"
              min={1}
              max={3650}
              value={customDays}
              onChange={(e) => setCustomDays(e.target.value)}
            />
          </label>
        )}

        {error && (
          <div className="error-box" role="alert">
            {error}
          </div>
        )}

        <button type="submit" className="btn primary full" disabled={busy} data-testid="create-list-submit">
          {busy ? 'Creating…' : 'Create list'}
        </button>
      </form>
    </Modal>
  );
}

// --- 6. List Settings & Actions Modal (UX-02) ---
export function ListSettingsModal({
  open,
  list,
  onClose,
  onUpdate,
  onDuplicate,
  onClear,
  onDelete,
}: {
  open: boolean;
  list: ListSnapshotDto | null;
  onClose: () => void;
  onUpdate: (input: { name: string; retentionDays: number | null; confirmImmediateExpiry?: boolean }) => Promise<void>;
  onDuplicate: (input: { name: string }) => Promise<void>;
  onClear: () => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const [mode, setMode] = useState<'menu' | 'edit' | 'duplicate' | 'clear' | 'delete'>('menu');
  const [name, setName] = useState('');
  const [retChoice, setRetChoice] = useState('14');
  const [customDays, setCustomDays] = useState('14');
  const [dupName, setDupName] = useState('');
  const [needImmediateConfirm, setNeedImmediateConfirm] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open && list) {
      setMode('menu');
      setName(list.name);
      const isPreset =
        list.retentionDays !== null &&
        (PRESET_RETENTION_DAYS as readonly number[]).includes(list.retentionDays);
      setRetChoice(
        list.retentionDays === null ? 'never' : isPreset ? String(list.retentionDays) : 'custom',
      );
      setCustomDays(String(list.retentionDays ?? 14));
      setDupName(`${list.name} (copy)`);
      setNeedImmediateConfirm(false);
      setError('');
    }
  }, [open, list]);

  if (!list) return null;

  return (
    <Modal
      open={open}
      title={
        mode === 'menu'
          ? 'List options'
          : mode === 'edit'
            ? 'List settings'
            : mode === 'duplicate'
              ? 'Duplicate list'
              : mode === 'clear'
                ? 'Clear list?'
                : 'Delete list?'
      }
      onClose={onClose}
      testId="list-settings-modal"
    >
      {error && (
        <div className="error-box" role="alert" style={{ marginBottom: 12 }}>
          {error}
        </div>
      )}

      {mode === 'menu' && (
        <div className="menu-list">
          <button type="button" onClick={() => setMode('edit')}>
            Rename & retention
            <small>{list.retentionDays ? `${list.retentionDays}d` : 'Never'}</small>
          </button>
          <button type="button" onClick={() => setMode('duplicate')}>
            Duplicate list
          </button>
          <button type="button" className="danger-text" onClick={() => setMode('clear')}>
            Clear list
          </button>
          <button type="button" className="danger-text" onClick={() => setMode('delete')}>
            Delete list
          </button>
        </div>
      )}

      {mode === 'edit' && (
        <form
          style={{ display: 'grid', gap: 13 }}
          onSubmit={async (e) => {
            e.preventDefault();
            const retentionDays =
              retChoice === 'never'
                ? null
                : retChoice === 'custom'
                  ? Number(customDays)
                  : Number(retChoice);
            setBusy(true);
            setError('');
            try {
              await onUpdate({
                name: name.trim(),
                retentionDays,
                confirmImmediateExpiry: needImmediateConfirm,
              });
              onClose();
            } catch (err: any) {
              if (err?.code === 'IMMEDIATE_EXPIRY_CONFIRM') {
                setNeedImmediateConfirm(true);
                setError('Changing retention to this value will expire the list immediately. Submit again to confirm.');
              } else {
                setError(err instanceof Error ? err.message : 'Couldn’t update list.');
              }
            } finally {
              setBusy(false);
            }
          }}
        >
          <label className="field">
            List name
            <input type="text" value={name} onChange={(e) => setName(e.target.value)} required />
          </label>
          <label className="field">
            Keep for
            <select value={retChoice} onChange={(e) => setRetChoice(e.target.value)}>
              {PRESET_RETENTION_DAYS.map((d) => (
                <option key={d} value={String(d)}>
                  {d} {d === 1 ? 'day' : 'days'}
                </option>
              ))}
              <option value="custom">Custom days</option>
              <option value="never">Never expire</option>
            </select>
          </label>
          {retChoice === 'custom' && (
            <label className="field">
              Custom days
              <input
                type="number"
                min={1}
                max={3650}
                value={customDays}
                onChange={(e) => setCustomDays(e.target.value)}
              />
            </label>
          )}
          {list.expiresAt && (
            <p className="small">
              Current expiry: {new Date(list.expiresAt * 1000).toLocaleString()}
            </p>
          )}
          <div className="row">
            <button type="button" className="btn secondary" onClick={() => setMode('menu')}>
              Back
            </button>
            <button type="submit" className="btn primary fill" disabled={busy}>
              {needImmediateConfirm ? 'Confirm immediate expiry' : busy ? 'Saving…' : 'Save'}
            </button>
          </div>
        </form>
      )}

      {mode === 'duplicate' && (
        <form
          style={{ display: 'grid', gap: 13 }}
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError('');
            try {
              await onDuplicate({ name: dupName.trim() });
              onClose();
            } catch (err) {
              setError(err instanceof Error ? err.message : 'Couldn’t duplicate list.');
            } finally {
              setBusy(false);
            }
          }}
        >
          <p className="small">
            Copies all items, notes, photos, and order with bought progress reset to zero.
          </p>
          <label className="field">
            New list name
            <input type="text" value={dupName} onChange={(e) => setDupName(e.target.value)} required />
          </label>
          <div className="row">
            <button type="button" className="btn secondary" onClick={() => setMode('menu')}>
              Back
            </button>
            <button type="submit" className="btn primary fill" disabled={busy}>
              {busy ? 'Duplicating…' : 'Duplicate list'}
            </button>
          </div>
        </form>
      )}

      {mode === 'clear' && (
        <div style={{ display: 'grid', gap: 14 }}>
          <p className="small">
            Remove every item and photo from “{list.name}”, including unbought and unavailable items. The list name and retention setting stay.
          </p>
          <div className="row">
            <button type="button" className="btn secondary fill" onClick={() => setMode('menu')}>
              Cancel
            </button>
            <button
              type="button"
              className="btn danger-btn fill"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                await onClear();
                onClose();
              }}
            >
              {busy ? 'Clearing…' : 'Clear list'}
            </button>
          </div>
        </div>
      )}

      {mode === 'delete' && (
        <div style={{ display: 'grid', gap: 14 }}>
          <p className="small">
            Permanently delete “{list.name}” and all of its items and photos. There is no recycle bin.
          </p>
          <div className="row">
            <button type="button" className="btn secondary fill" onClick={() => setMode('menu')}>
              Cancel
            </button>
            <button
              type="button"
              className="btn danger-btn fill"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                await onDelete();
                onClose();
              }}
            >
              {busy ? 'Deleting…' : 'Delete list'}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

// --- 7. Offline Conflict Resolution Modal (UX-06) ---
export function ConflictModal({
  op,
  itemName,
  onClose,
  onKeepMine,
  onUseLatest,
}: {
  op: QueuedProgressOp | null;
  itemName: string;
  onClose: () => void;
  onKeepMine: () => Promise<void>;
  onUseLatest: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  if (!op || !op.conflictServerItem) return null;

  const srv = op.conflictServerItem;
  const mineText =
    op.desiredBought !== null
      ? `${formatMilli(op.desiredBought)} bought`
      : op.desiredChecked
        ? 'Bought'
        : 'Not bought';
  const latestText =
    srv.target !== null
      ? `${formatMilli(srv.bought)} of ${formatMilli(srv.target)} bought`
      : srv.checked
        ? 'Bought'
        : 'Not bought';

  return (
    <Modal
      open={!!op}
      title={
        op.conflictKind === 'round_or_target'
          ? 'Review the new quantity'
          : 'This quantity changed on another device'
      }
      onClose={onClose}
      testId="conflict-modal"
    >
      <div style={{ display: 'grid', gap: 14 }}>
        <p className="small">
          <strong>{itemName}</strong> was updated on another device while you were offline.
        </p>
        <div className="pale-box">
          <div className="spread">
            <span>On this device</span>
            <strong>{mineText}</strong>
          </div>
          <div className="spread" style={{ marginTop: 6 }}>
            <span>On the list</span>
            <strong>{latestText}</strong>
          </div>
        </div>
        <div className="row">
          <button
            type="button"
            className="btn secondary fill"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await onUseLatest();
              setBusy(false);
            }}
          >
            Use latest
          </button>
          {op.conflictKind === 'progress' && (
            <button
              type="button"
              className="btn primary fill"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                await onKeepMine();
                setBusy(false);
              }}
            >
              Keep mine
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
