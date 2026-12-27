import { useState } from 'react';
import { Download, Lock, LogOut, Trash2, Upload } from 'lucide-react';
import type { ListDirectoryEntry } from '@contracts/index';
import { PRESET_RETENTION_DAYS } from '@domain/index';
import { api } from '../lib/api.js';
import { generateId } from '../lib/crypto.js';
import { isWakeLockSupported } from '../lib/devices.js';
import { Modal } from './Modal.js';

interface SettingsModalProps {
  open: boolean;
  offline: boolean;
  pendingCount: number;
  wakeLockEnabled: boolean;
  defaultRetentionDays: number | null;
  directory: ListDirectoryEntry[];
  onClose: () => void;
  onToggleWakeLock: (next: boolean) => void;
  onLockApp: () => void;
  onSignOut: () => void;
  onDefaultRetentionChanged: (days: number | null) => void;
  onDataChanged: () => void;
  onForceRelogin: (message: string) => void;
}

export function SettingsModal({
  open,
  offline,
  pendingCount,
  wakeLockEnabled,
  defaultRetentionDays,
  directory,
  onClose,
  onToggleWakeLock,
  onLockApp,
  onSignOut,
  onDefaultRetentionChanged,
  onDataChanged,
  onForceRelogin,
}: SettingsModalProps) {
  const [view, setView] = useState<'main' | 'signout-confirm' | 'export' | 'import' | 'purge'>('main');
  const [error, setError] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const [retChoice, setRetChoice] = useState(
    defaultRetentionDays === null ? 'never' : String(defaultRetentionDays),
  );

  // Export state
  const [selectedExportIds, setSelectedExportIds] = useState<string[]>([]);

  // Import state
  const [importDoc, setImportDoc] = useState<unknown>(null);
  const [importPreview, setImportPreview] = useState<
    Array<{
      index: number;
      name: string;
      itemCount: number;
      expired: boolean;
      duplicateName: boolean;
      untitledCount: number;
    }>
  >([]);
  const [importRenames, setImportRenames] = useState<Record<number, string>>({});

  function resetAndClose() {
    setView('main');
    setError('');
    setStatusMsg('');
    setImportDoc(null);
    setImportPreview([]);
    onClose();
  }

  return (
    <Modal
      open={open}
      title={
        view === 'main'
          ? 'Settings'
          : view === 'signout-confirm'
            ? 'Sign out?'
            : view === 'export'
              ? 'Export lists (JSON)'
              : view === 'import'
                ? 'Import lists (JSON)'
                : 'Clear all data'
      }
      onClose={resetAndClose}
      testId="settings-modal"
    >
      {error && (
        <div className="error-box" role="alert" style={{ marginBottom: 12 }}>
          {error}
        </div>
      )}
      {statusMsg && (
        <div
          className="pale-box"
          role="status"
          style={{ marginBottom: 12, color: 'var(--green)', fontWeight: 700 }}
        >
          {statusMsg}
        </div>
      )}

      {view === 'main' && (
        <div style={{ display: 'grid', gap: 16 }}>
          <div className="menu-list">
            <div className="spread" style={{ padding: '10px 6px' }}>
              <strong>Connection</strong>
              <small>
                {offline ? 'Offline' : pendingCount > 0 ? `${pendingCount} pending` : 'Synced'}
              </small>
            </div>

            {isWakeLockSupported() && (
              <label
                className="spread"
                style={{ padding: '10px 6px', cursor: 'pointer', fontWeight: 700 }}
              >
                <span>Keep screen awake</span>
                <input
                  type="checkbox"
                  checked={wakeLockEnabled}
                  onChange={(e) => onToggleWakeLock(e.target.checked)}
                />
              </label>
            )}
          </div>

          {/* Default expiry */}
          <div className="pale-box" style={{ display: 'grid', gap: 10 }}>
            <strong>Default expiry for new lists</strong>
            <div className="row">
              <select
                className="text-input fill"
                disabled={offline}
                value={retChoice}
                onChange={(e) => setRetChoice(e.target.value)}
              >
                {PRESET_RETENTION_DAYS.map((d) => (
                  <option key={d} value={String(d)}>
                    {d} {d === 1 ? 'day' : 'days'}
                  </option>
                ))}
                <option value="never">Never expire</option>
              </select>
              <button
                type="button"
                className="btn primary"
                disabled={busy || offline}
                onClick={async () => {
                  setBusy(true);
                  setError('');
                  try {
                    const days = retChoice === 'never' ? null : Number(retChoice);
                    await api.request('/api/v1/settings', {
                      method: 'PATCH',
                      body: { defaultRetentionDays: days },
                    });
                    onDefaultRetentionChanged(days);
                    setStatusMsg('Default expiry updated for new lists.');
                  } catch (err) {
                    setError(err instanceof Error ? err.message : 'Update failed.');
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Save
              </button>
            </div>
          </div>

          {/* Data transfer & session controls */}
          <div className="menu-list">
            <button
              type="button"
              disabled={offline}
              onClick={() => {
                setSelectedExportIds(directory.map((l) => l.id));
                setError('');
                setView('export');
              }}
              data-testid="export-lists-btn"
            >
              <Download size={18} /> Export lists (JSON)
              {offline && <small>Online only</small>}
            </button>

            <button
              type="button"
              disabled={offline}
              onClick={() => {
                setImportDoc(null);
                setImportPreview([]);
                setError('');
                setView('import');
              }}
              data-testid="import-lists-btn"
            >
              <Upload size={18} /> Import lists (JSON)
              {offline && <small>Online only</small>}
            </button>

            <button
              type="button"
              onClick={() => {
                resetAndClose();
                onLockApp();
              }}
            >
              <Lock size={19} /> Lock app
            </button>

            <button
              type="button"
              className="danger-text"
              onClick={() => {
                if (pendingCount > 0) {
                  setView('signout-confirm');
                } else {
                  resetAndClose();
                  onSignOut();
                }
              }}
              data-testid="sign-out-btn"
            >
              <LogOut size={19} /> Sign out
            </button>
          </div>

          {/* Danger zone */}
          <div style={{ display: 'grid', gap: 8 }}>
            <strong className="danger-text">Danger zone</strong>
            <button
              type="button"
              className="btn secondary full danger-text"
              disabled={busy || offline}
              onClick={async () => {
                setBusy(true);
                setError('');
                try {
                  await api.request('/api/v1/sessions/revoke-all', { method: 'POST' });
                  resetAndClose();
                  onForceRelogin('All devices have been signed out.');
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Couldn’t revoke sessions.');
                } finally {
                  setBusy(false);
                }
              }}
            >
              Sign out all devices
            </button>
            <button
              type="button"
              className="btn secondary full danger-text"
              disabled={offline}
              onClick={() => {
                setError('');
                setView('purge');
              }}
            >
              <Trash2 size={18} /> Clear all lists & data
            </button>
          </div>
        </div>
      )}

      {view === 'signout-confirm' && (
        <div style={{ display: 'grid', gap: 14 }}>
          <div className="warn-box">
            You have {pendingCount} unsynced change{pendingCount === 1 ? '' : 's'} on this device. Signing out will discard them.
          </div>
          <div className="row">
            <button type="button" className="btn secondary fill" onClick={() => setView('main')}>
              Cancel
            </button>
            <button
              type="button"
              className="btn danger-btn fill"
              onClick={() => {
                resetAndClose();
                onSignOut();
              }}
            >
              Discard & sign out
            </button>
          </div>
        </div>
      )}

      {view === 'export' && (
        <div style={{ display: 'grid', gap: 12 }}>
          <div className="warn-box">
            Exported JSON is plain text and excludes photos and passcodes.
          </div>
          <div style={{ display: 'grid', gap: 8 }}>
            {directory.map((l) => (
              <label key={l.id} className="row" style={{ fontWeight: 700 }}>
                <input
                  type="checkbox"
                  checked={selectedExportIds.includes(l.id)}
                  onChange={(e) =>
                    setSelectedExportIds((prev) =>
                      e.target.checked ? [...prev, l.id] : prev.filter((id) => id !== l.id),
                    )
                  }
                />
                <span>{l.name}</span>
              </label>
            ))}
          </div>
          <div className="row">
            <button type="button" className="btn secondary" onClick={() => setView('main')}>
              Back
            </button>
            <button
              type="button"
              className="btn primary fill"
              disabled={busy || selectedExportIds.length === 0}
              data-testid="confirm-export-download-btn"
              onClick={async () => {
                setBusy(true);
                setError('');
                try {
                  const { data } = await api.request<{ document: unknown; untitledCount: number }>(
                    '/api/v1/transfer/export',
                    {
                      method: 'POST',
                      body: { listIds: selectedExportIds },
                    },
                  );
                  const blob = new Blob([JSON.stringify(data.document, null, 2)], {
                    type: 'application/json',
                  });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = `listcub-export-${new Date().toISOString().slice(0, 10)}.json`;
                  a.click();
                  URL.revokeObjectURL(url);
                  setStatusMsg(
                    `Exported ${selectedExportIds.length} list(s).${data.untitledCount > 0 ? ` (${data.untitledCount} untitled photo item(s) kept without images.)` : ''}`,
                  );
                  setView('main');
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Export failed.');
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? 'Exporting…' : 'Download JSON'}
            </button>
          </div>
        </div>
      )}

      {view === 'import' && (
        <div style={{ display: 'grid', gap: 12 }}>
          <label className="field">
            Choose ListCub JSON export file
            <input
              type="file"
              accept="application/json,.json"
              onChange={async (e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (!file) return;
                setBusy(true);
                setError('');
                try {
                  const text = await file.text();
                  const { data } = await api.request<{ valid: boolean; lists: typeof importPreview }>(
                    '/api/v1/transfer/import/validate',
                    {
                      method: 'POST',
                      rawBody: text,
                      headers: { 'Content-Type': 'application/json' },
                    },
                  );
                  setImportDoc(JSON.parse(text));
                  setImportPreview(data.lists);
                  const renames: Record<number, string> = {};
                  for (const l of data.lists) {
                    if (l.duplicateName) renames[l.index] = `${l.name} (imported)`;
                  }
                  setImportRenames(renames);
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Invalid import file.');
                  setImportDoc(null);
                  setImportPreview([]);
                } finally {
                  setBusy(false);
                }
              }}
            />
          </label>

          {importPreview.length > 0 && (
            <div style={{ display: 'grid', gap: 10, maxHeight: '42dvh', overflowY: 'auto' }}>
              {importPreview.map((entry) => (
                <div key={entry.index} className="pale-box" style={{ display: 'grid', gap: 6 }}>
                  <div className="spread">
                    <strong>{entry.name}</strong>
                    <small>
                      {entry.itemCount} item{entry.itemCount === 1 ? '' : 's'}
                      {entry.expired ? ' · Expired (skipped)' : ''}
                    </small>
                  </div>
                  {entry.untitledCount > 0 && (
                    <small>
                      {entry.untitledCount} photo-only item(s) will import as “Untitled item” without photos.
                    </small>
                  )}
                  {!entry.expired && entry.duplicateName && (
                    <label className="field">
                      Rename (already exists)
                      <input
                        type="text"
                        value={importRenames[entry.index] ?? ''}
                        onChange={(e) =>
                          setImportRenames((prev) => ({ ...prev, [entry.index]: e.target.value }))
                        }
                      />
                    </label>
                  )}
                </div>
              ))}
            </div>
          )}

          <div className="row">
            <button type="button" className="btn secondary" onClick={() => setView('main')}>
              Back
            </button>
            <button
              type="button"
              className="btn primary fill"
              disabled={busy || importPreview.length === 0}
              onClick={async () => {
                setBusy(true);
                setError('');
                try {
                  const jobKey = generateId('imp');
                  let imported = 0;
                  let skipped = 0;
                  for (const entry of importPreview) {
                    if (entry.expired) {
                      skipped += 1;
                      continue;
                    }
                    await api.request('/api/v1/transfer/import', {
                      method: 'POST',
                      body: {
                        jobKey,
                        listIndex: entry.index,
                        overrideName: importRenames[entry.index]?.trim() || undefined,
                        document: importDoc,
                      },
                    });
                    imported += 1;
                  }
                  onDataChanged();
                  setStatusMsg(`Imported ${imported} list(s), skipped ${skipped} expired.`);
                  setView('main');
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Import failed.');
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? 'Importing…' : 'Confirm import'}
            </button>
          </div>
        </div>
      )}

      {view === 'purge' && (
        <div style={{ display: 'grid', gap: 12 }}>
          <div className="error-box">
            This permanently deletes ALL lists, items, and photos. There is no recycle bin.
          </div>
          <div className="row">
            <button type="button" className="btn secondary fill" onClick={() => setView('main')}>
              Cancel
            </button>
            <button
              type="button"
              className="btn danger-btn fill"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError('');
                try {
                  await api.request('/api/v1/data/purge', { method: 'POST' });
                  onDataChanged();
                  setStatusMsg('All lists and photos have been cleared.');
                  setView('main');
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Purge failed.');
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? 'Clearing…' : 'Clear all data'}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
