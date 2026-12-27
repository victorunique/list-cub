import React, { useState } from 'react';
import { Download, Lock, LogOut, Shield, Trash2, Upload } from 'lucide-react';
import {
  PBKDF2_SCHEME_VERSION,
  isValidAccessPasscode,
  isValidAdminPasscode,
  isValidListPin,
  type ListDirectoryEntry,
} from '@contracts/index';
import { PRESET_RETENTION_DAYS } from '@domain/index';
import { api, ApiClientError } from '../lib/api.js';
import { derivePasswordKey, generateId, generateSalt } from '../lib/crypto.js';
import { isWakeLockSupported } from '../lib/devices.js';
import { Modal } from './Modal.js';

interface SettingsModalProps {
  open: boolean;
  offline: boolean;
  pendingCount: number;
  wakeLockEnabled: boolean;
  defaultRetentionDays: number | null;
  pbkdf2Iterations: number;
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
  pbkdf2Iterations,
  directory,
  onClose,
  onToggleWakeLock,
  onLockApp,
  onSignOut,
  onDefaultRetentionChanged,
  onDataChanged,
  onForceRelogin,
}: SettingsModalProps) {
  const [view, setView] = useState<
    'main' | 'signout-confirm' | 'admin-auth' | 'admin-home' | 'export' | 'import' | 'destroy-private' | 'purge'
  >('main');
  const [adminGrant, setAdminGrant] = useState<string | null>(null);
  const [adminPassInput, setAdminPassInput] = useState('');
  const [error, setError] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [busy, setBusy] = useState(false);

  // Admin: change access / admin passcode
  const [newAccess, setNewAccess] = useState('');
  const [newAccessConfirm, setNewAccessConfirm] = useState('');
  const [reverifyPass, setReverifyPass] = useState('');
  const [retChoice, setRetChoice] = useState(
    defaultRetentionDays === null ? 'never' : String(defaultRetentionDays),
  );

  // Export state
  const [selectedExportIds, setSelectedExportIds] = useState<string[]>([]);
  const [privateExportGrants, setPrivateExportGrants] = useState<Record<string, string>>({});
  const [unlockingExportId, setUnlockingExportId] = useState<string | null>(null);
  const [exportPinInput, setExportPinInput] = useState('');

  // Import state
  const [importDoc, setImportDoc] = useState<unknown>(null);
  const [importPreview, setImportPreview] = useState<
    Array<{
      index: number;
      name: string;
      private: boolean;
      itemCount: number;
      expired: boolean;
      duplicateName: boolean;
      untitledCount: number;
    }>
  >([]);
  const [importRenames, setImportRenames] = useState<Record<number, string>>({});
  const [importPins, setImportPins] = useState<Record<number, string>>({});

  // Destroy private list state
  const [destroyTargetId, setDestroyTargetId] = useState<string>('');
  const [destroyStep2, setDestroyStep2] = useState(false);

  function resetAndClose() {
    setView('main');
    setAdminGrant(null);
    setAdminPassInput('');
    setReverifyPass('');
    setError('');
    setStatusMsg('');
    setPrivateExportGrants({});
    setImportDoc(null);
    setImportPreview([]);
    setDestroyTargetId('');
    setDestroyStep2(false);
    onClose();
  }

  async function verifyAdminAndEnter(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const { data: params } = await api.request<{ salt: string; schemeVersion: number; iterations: number }>(
        '/api/v1/auth/parameters',
        { method: 'POST', body: { purpose: 'admin' } },
      );
      const derivedKey = await derivePasswordKey(adminPassInput, params.salt, params.iterations);
      const { data } = await api.request<{ adminGrant: string }>('/api/v1/admin/verify', {
        method: 'POST',
        body: { derivedKey, schemeVersion: params.schemeVersion },
      });
      setAdminGrant(data.adminGrant);
      setAdminPassInput('');
      setView('admin-home');
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Admin verification failed.');
    } finally {
      setBusy(false);
    }
  }

  async function getOneTimeActionGrant(
    action: string,
    passcode: string,
    targetListId?: string,
  ): Promise<string> {
    const { data: params } = await api.request<{ salt: string; schemeVersion: number; iterations: number }>(
      '/api/v1/auth/parameters',
      { method: 'POST', body: { purpose: 'admin' } },
    );
    const derivedKey = await derivePasswordKey(passcode, params.salt, params.iterations);
    const { data } = await api.request<{ actionGrant: string }>('/api/v1/admin/confirm', {
      method: 'POST',
      body: { derivedKey, schemeVersion: params.schemeVersion, action, targetListId },
    });
    return data.actionGrant;
  }

  const privateLists = directory.filter((d) => d.privacy === 'private');
  const ordinaryLists = directory.filter((d) => d.privacy === 'ordinary');

  return (
    <Modal
      open={open}
      title={
        view === 'main'
          ? 'Settings'
          : view === 'signout-confirm'
            ? 'Sign out?'
            : view === 'admin-auth'
              ? 'Administration'
              : view === 'export'
                ? 'Export lists (JSON)'
                : view === 'import'
                  ? 'Import lists (JSON)'
                  : view === 'destroy-private'
                    ? 'Destroy private list'
                    : view === 'purge'
                      ? 'Clear all data'
                      : 'Administration'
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
        <div className="pale-box" role="status" style={{ marginBottom: 12, color: 'var(--green)', fontWeight: 700 }}>
          {statusMsg}
        </div>
      )}

      {view === 'main' && (
        <div className="menu-list">
          <div className="spread" style={{ padding: '10px 6px' }}>
            <strong>Connection</strong>
            <small>{offline ? 'Offline' : pendingCount > 0 ? `${pendingCount} pending` : 'Synced'}</small>
          </div>

          {isWakeLockSupported() && (
            <label className="spread" style={{ padding: '10px 6px', cursor: 'pointer', fontWeight: 700 }}>
              <span>Keep screen awake</span>
              <input
                type="checkbox"
                checked={wakeLockEnabled}
                onChange={(e) => onToggleWakeLock(e.target.checked)}
              />
            </label>
          )}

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
            disabled={offline}
            onClick={() => {
              setError('');
              setStatusMsg('');
              setView('admin-auth');
            }}
            data-testid="open-admin-btn"
          >
            <Shield size={19} /> Administration
            {offline && <small>Online only</small>}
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

      {view === 'admin-auth' && (
        <form onSubmit={verifyAdminAndEnter} style={{ display: 'grid', gap: 14 }}>
          <p className="small">Enter your admin passcode to manage family access, expiry, and data transfer.</p>
          <label className="field">
            Admin passcode
            <input
              type="password"
              value={adminPassInput}
              onChange={(e) => setAdminPassInput(e.target.value)}
              data-testid="admin-verify-input"
              required
            />
          </label>
          <div className="row">
            <button type="button" className="btn secondary" onClick={() => setView('main')}>
              Back
            </button>
            <button type="submit" className="btn primary fill" disabled={busy} data-testid="admin-verify-submit">
              {busy ? 'Verifying…' : 'Continue'}
            </button>
          </div>
        </form>
      )}

      {view === 'admin-home' && adminGrant && (
        <div style={{ display: 'grid', gap: 18 }}>
          {/* Default expiry */}
          <div className="pale-box" style={{ display: 'grid', gap: 10 }}>
            <strong>Default expiry for new lists</strong>
            <div className="row">
              <select
                className="text-input fill"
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
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError('');
                  try {
                    const days = retChoice === 'never' ? null : Number(retChoice);
                    await api.request('/api/v1/admin/settings', {
                      method: 'PATCH',
                      adminGrant,
                      body: { defaultRetentionDays: days },
                    });
                    onDefaultRetentionChanged(days);
                    setStatusMsg('Default retention updated for future lists.');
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

          {/* Change Family Passcode */}
          <form
            className="pale-box"
            style={{ display: 'grid', gap: 10 }}
            onSubmit={async (e) => {
              e.preventDefault();
              if (!isValidAccessPasscode(newAccess)) {
                setError('Use 6 digits or 6–12 letters and numbers.');
                return;
              }
              if (newAccess !== newAccessConfirm) {
                setError('New family passcodes do not match.');
                return;
              }
              setBusy(true);
              setError('');
              try {
                const actionGrant = await getOneTimeActionGrant('change_access', reverifyPass);
                const salt = generateSalt();
                const derivedKey = await derivePasswordKey(newAccess, salt, pbkdf2Iterations);
                await api.request('/api/v1/admin/change-access', {
                  method: 'POST',
                  actionGrant,
                  body: { salt, derivedKey, schemeVersion: PBKDF2_SCHEME_VERSION },
                });
                resetAndClose();
                onForceRelogin('Family passcode changed. All devices must sign in with the new passcode.');
              } catch (err) {
                setError(err instanceof Error ? err.message : 'Couldn’t change passcode.');
              } finally {
                setBusy(false);
              }
            }}
          >
            <strong>Change family passcode</strong>
            <p className="small">All devices, including this one, will be signed out.</p>
            <input
              type="password"
              className="text-input"
              placeholder="New family passcode"
              value={newAccess}
              onChange={(e) => setNewAccess(e.target.value)}
              data-testid="admin-new-access"
              required
            />
            <input
              type="password"
              className="text-input"
              placeholder="Confirm new family passcode"
              value={newAccessConfirm}
              onChange={(e) => setNewAccessConfirm(e.target.value)}
              data-testid="admin-new-access-confirm"
              required
            />
            <input
              type="password"
              className="text-input"
              placeholder="Re-enter admin passcode to confirm"
              value={reverifyPass}
              onChange={(e) => setReverifyPass(e.target.value)}
              data-testid="admin-reverify-access"
              required
            />
            <button type="submit" className="btn primary full" disabled={busy} data-testid="admin-change-access-submit">
              Update family passcode
            </button>
          </form>

          {/* Data transfer */}
          <div className="menu-list">
            <button
              type="button"
              onClick={() => {
                setSelectedExportIds(ordinaryLists.map((l) => l.id));
                setPrivateExportGrants({});
                setError('');
                setView('export');
              }}
              data-testid="admin-export-btn"
            >
              <Download size={18} /> Export lists (JSON)
            </button>
            <button
              type="button"
              onClick={() => {
                setImportDoc(null);
                setImportPreview([]);
                setError('');
                setView('import');
              }}
              data-testid="admin-import-btn"
            >
              <Upload size={18} /> Import lists (JSON)
            </button>
          </div>

          {/* Danger zone */}
          <div style={{ display: 'grid', gap: 8 }}>
            <strong className="danger-text">Danger zone</strong>
            {privateLists.length > 0 && (
              <button
                type="button"
                className="btn secondary full danger-text"
                onClick={() => {
                  setDestroyTargetId('');
                  setDestroyStep2(false);
                  setReverifyPass('');
                  setError('');
                  setView('destroy-private');
                }}
              >
                <Trash2 size={18} /> Destroy a locked private list
              </button>
            )}
            <button
              type="button"
              className="btn secondary full danger-text"
              onClick={() => {
                setReverifyPass('');
                setError('');
                setView('purge');
              }}
            >
              Clear all business data
            </button>
          </div>
        </div>
      )}

      {/* Export View */}
      {view === 'export' && adminGrant && (
        <div style={{ display: 'grid', gap: 12 }}>
          <div className="warn-box">
            Exported JSON is plain text and excludes photos, passcodes, and PINs. Any private lists you include will not be PIN-protected inside the downloaded file.
          </div>

          <div style={{ display: 'grid', gap: 8 }}>
            {ordinaryLists.map((l) => (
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

            {privateLists.map((l) => {
              const unlocked = !!privateExportGrants[l.id];
              return (
                <div key={l.id} className="pale-box" style={{ padding: 10 }}>
                  <div className="spread">
                    <strong>Private list</strong>
                    {unlocked ? (
                      <span className="small" style={{ color: 'var(--green)', fontWeight: 700 }}>
                        PIN verified
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn secondary"
                        style={{ minHeight: 36, padding: '0 10px', fontSize: 14 }}
                        onClick={() => {
                          setUnlockingExportId(l.id);
                          setExportPinInput('');
                        }}
                      >
                        Verify PIN to include
                      </button>
                    )}
                  </div>
                  {unlockingExportId === l.id && (
                    <div className="row" style={{ marginTop: 8 }}>
                      <input
                        type="password"
                        inputMode="numeric"
                        maxLength={6}
                        className="text-input fill"
                        placeholder="6-digit PIN"
                        value={exportPinInput}
                        onChange={(e) => setExportPinInput(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn primary"
                        disabled={busy || !isValidListPin(exportPinInput)}
                        onClick={async () => {
                          setBusy(true);
                          setError('');
                          try {
                            const { data: params } = await api.request<{
                              salt: string;
                              schemeVersion: number;
                              iterations: number;
                            }>('/api/v1/auth/parameters', {
                              method: 'POST',
                              body: { purpose: 'list', listId: l.id },
                            });
                            const derivedKey = await derivePasswordKey(
                              exportPinInput,
                              params.salt,
                              params.iterations,
                            );
                            const { data } = await api.request<{ listGrant: string }>(
                              `/api/v1/lists/${l.id}/unlock`,
                              {
                                method: 'POST',
                                body: { derivedKey, schemeVersion: params.schemeVersion },
                              },
                            );
                            setPrivateExportGrants((prev) => ({ ...prev, [l.id]: data.listGrant }));
                            setSelectedExportIds((prev) =>
                              prev.includes(l.id) ? prev : [...prev, l.id],
                            );
                            setUnlockingExportId(null);
                            setExportPinInput('');
                          } catch (err) {
                            setError(err instanceof Error ? err.message : 'Incorrect PIN.');
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        Verify
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="row">
            <button type="button" className="btn secondary" onClick={() => setView('admin-home')}>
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
                    '/api/v1/admin/export',
                    {
                      method: 'POST',
                      adminGrant,
                      body: {
                        listIds: selectedExportIds,
                        privateGrants: privateExportGrants,
                      },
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
                  setView('admin-home');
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

      {/* Import View */}
      {view === 'import' && adminGrant && (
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
                    '/api/v1/admin/import/validate',
                    {
                      method: 'POST',
                      adminGrant,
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
                  setImportPins({});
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
                  {!entry.expired && entry.private && (
                    <label className="field">
                      New 6-digit PIN (required)
                      <input
                        type="password"
                        inputMode="numeric"
                        maxLength={6}
                        value={importPins[entry.index] ?? ''}
                        onChange={(e) =>
                          setImportPins((prev) => ({ ...prev, [entry.index]: e.target.value }))
                        }
                      />
                    </label>
                  )}
                </div>
              ))}
            </div>
          )}

          <div className="row">
            <button type="button" className="btn secondary" onClick={() => setView('admin-home')}>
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
                    let pinPayload:
                      | { salt: string; derivedKey: string; schemeVersion: number }
                      | undefined;
                    if (entry.private) {
                      const p = importPins[entry.index] ?? '';
                      if (!isValidListPin(p)) {
                        throw new Error(`Enter a 6-digit PIN for private list "${entry.name}".`);
                      }
                      const salt = generateSalt();
                      const derivedKey = await derivePasswordKey(p, salt, pbkdf2Iterations);
                      pinPayload = { salt, derivedKey, schemeVersion: PBKDF2_SCHEME_VERSION };
                    }
                    await api.request('/api/v1/admin/import', {
                      method: 'POST',
                      adminGrant,
                      body: {
                        jobKey,
                        listIndex: entry.index,
                        overrideName: importRenames[entry.index]?.trim() || undefined,
                        pin: pinPayload,
                        document: importDoc,
                      },
                    });
                    imported += 1;
                  }
                  onDataChanged();
                  setStatusMsg(`Imported ${imported} list(s), skipped ${skipped} expired.`);
                  setView('admin-home');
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

      {/* Destroy Private List View (FR-PRIV-02 #4) */}
      {view === 'destroy-private' && (
        <div style={{ display: 'grid', gap: 12 }}>
          <p className="small">
            If a private list’s PIN is forgotten, you can permanently destroy it without viewing its contents. Never guess if multiple locked lists exist.
          </p>
          <div style={{ display: 'grid', gap: 6 }}>
            {privateLists.map((l, idx) => (
              <label key={l.id} className="row pale-box" style={{ cursor: 'pointer' }}>
                <input
                  type="radio"
                  name="destroy-target"
                  checked={destroyTargetId === l.id}
                  onChange={() => {
                    setDestroyTargetId(l.id);
                    setDestroyStep2(false);
                  }}
                />
                <strong>Private list #{idx + 1}</strong>
              </label>
            ))}
          </div>
          {destroyTargetId && (
            <>
              <label className="field">
                Re-enter admin passcode
                <input
                  type="password"
                  value={reverifyPass}
                  onChange={(e) => setReverifyPass(e.target.value)}
                />
              </label>
              <label className="row" style={{ fontWeight: 700 }}>
                <input
                  type="checkbox"
                  checked={destroyStep2}
                  onChange={(e) => setDestroyStep2(e.target.checked)}
                />
                <span>I understand this permanently destroys the selected private list and its photos.</span>
              </label>
            </>
          )}
          <div className="row">
            <button type="button" className="btn secondary fill" onClick={() => setView('admin-home')}>
              Cancel
            </button>
            <button
              type="button"
              className="btn danger-btn fill"
              disabled={busy || !destroyTargetId || !destroyStep2 || !reverifyPass}
              onClick={async () => {
                setBusy(true);
                setError('');
                try {
                  const actionGrant = await getOneTimeActionGrant(
                    'destroy_private',
                    reverifyPass,
                    destroyTargetId,
                  );
                  await api.request(`/api/v1/admin/lists/${destroyTargetId}/destroy`, {
                    method: 'POST',
                    actionGrant,
                  });
                  onDataChanged();
                  setStatusMsg('Private list permanently destroyed.');
                  setView('admin-home');
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Destroy failed.');
                } finally {
                  setBusy(false);
                }
              }}
            >
              Destroy private list
            </button>
          </div>
        </div>
      )}

      {/* Purge All Data View */}
      {view === 'purge' && (
        <div style={{ display: 'grid', gap: 12 }}>
          <div className="error-box">
            This permanently deletes ALL ordinary lists AND all locked private lists ({privateLists.length} private), items, and photos. Passcodes remain intact, and all devices will be signed out.
          </div>
          <label className="field">
            Re-enter admin passcode
            <input
              type="password"
              value={reverifyPass}
              onChange={(e) => setReverifyPass(e.target.value)}
            />
          </label>
          <div className="row">
            <button type="button" className="btn secondary fill" onClick={() => setView('admin-home')}>
              Cancel
            </button>
            <button
              type="button"
              className="btn danger-btn fill"
              disabled={busy || !isValidAdminPasscode(reverifyPass)}
              onClick={async () => {
                setBusy(true);
                setError('');
                try {
                  const actionGrant = await getOneTimeActionGrant('purge_all', reverifyPass);
                  await api.request('/api/v1/admin/purge', {
                    method: 'POST',
                    actionGrant,
                  });
                  resetAndClose();
                  onForceRelogin('All business data has been cleared.');
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Purge failed.');
                } finally {
                  setBusy(false);
                }
              }}
            >
              Purge all data
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
