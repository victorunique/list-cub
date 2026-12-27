import React, { useMemo, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import {
  PBKDF2_SCHEME_VERSION,
  isValidAccessPasscode,
  isValidAdminPasscode,
} from '@contracts/index';
import { api, ApiClientError } from '../lib/api.js';
import { derivePasswordKey, generateRecoveryCode, generateSalt } from '../lib/crypto.js';
import { Modal } from './Modal.js';

interface UnlockScreenProps {
  pbkdf2Iterations: number;
  message?: string;
  onUnlocked: (session: {
    csrfToken: string;
    cachePartition: string;
    sessionExpiresAt: number;
    defaultRetentionDays: number | null;
  }) => void;
}

export function UnlockScreen({ pbkdf2Iterations, message, onUnlocked }: UnlockScreenProps) {
  const [passcode, setPasscode] = useState('');
  const [useLetters, setUseLetters] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  // Recovery modals
  const [recoveryMode, setRecoveryMode] = useState<'none' | 'reset-access' | 'recover-admin'>('none');
  const [adminInput, setAdminInput] = useState('');
  const [newAccess, setNewAccess] = useState('');
  const [newAccessConfirm, setNewAccessConfirm] = useState('');
  const [oldRecoveryCode, setOldRecoveryCode] = useState('');
  const [newAdmin, setNewAdmin] = useState('');
  const [newAdminConfirm, setNewAdminConfirm] = useState('');
  const freshRecoveryCode = useMemo(() => generateRecoveryCode(), [recoveryMode]);
  const [savedFreshCode, setSavedFreshCode] = useState(false);
  const [copiedFresh, setCopiedFresh] = useState(false);
  const [recoveryError, setRecoveryError] = useState('');
  const [recoverySuccess, setRecoverySuccess] = useState('');

  async function handleUnlock(e: React.FormEvent) {
    e.preventDefault();
    if (!passcode) return;
    setError('');
    setSubmitting(true);
    try {
      const { data: params } = await api.request<{
        salt: string;
        schemeVersion: number;
        iterations: number;
      }>('/api/v1/auth/parameters', {
        method: 'POST',
        body: { purpose: 'access' },
      });

      const derivedKey = await derivePasswordKey(passcode, params.salt, params.iterations);
      const { data } = await api.request<{
        csrfToken: string;
        cachePartition: string;
        sessionExpiresAt: number;
        defaultRetentionDays: number | null;
      }>('/api/v1/auth/session', {
        method: 'POST',
        body: { derivedKey, schemeVersion: params.schemeVersion },
      });
      setPasscode('');
      onUnlocked(data);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError(err.message);
      } else {
        setError('Couldn’t unlock ListCub. Check your connection and try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleResetAccess(e: React.FormEvent) {
    e.preventDefault();
    if (!isValidAccessPasscode(newAccess)) {
      setRecoveryError('Use 6 digits or 6–12 letters and numbers.');
      return;
    }
    if (newAccess !== newAccessConfirm) {
      setRecoveryError('New family passcodes do not match.');
      return;
    }
    setRecoveryError('');
    setSubmitting(true);
    try {
      const { data: params } = await api.request<{
        salt: string;
        schemeVersion: number;
        iterations: number;
      }>('/api/v1/auth/parameters', {
        method: 'POST',
        body: { purpose: 'admin' },
      });
      const adminDerivedKey = await derivePasswordKey(adminInput, params.salt, params.iterations);
      const nextSalt = generateSalt();
      const nextDerived = await derivePasswordKey(newAccess, nextSalt, pbkdf2Iterations);

      await api.request('/api/v1/auth/reset-access', {
        method: 'POST',
        body: {
          adminDerivedKey,
          schemeVersion: params.schemeVersion,
          newAccess: {
            salt: nextSalt,
            derivedKey: nextDerived,
            schemeVersion: PBKDF2_SCHEME_VERSION,
          },
        },
      });
      setRecoveryMode('none');
      setAdminInput('');
      setNewAccess('');
      setNewAccessConfirm('');
      setRecoverySuccess('Family passcode updated. Sign in with your new passcode.');
    } catch (err) {
      setRecoveryError(err instanceof ApiClientError ? err.message : 'Could not reset passcode.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRecoverAdmin(e: React.FormEvent) {
    e.preventDefault();
    if (!isValidAdminPasscode(newAdmin)) {
      setRecoveryError('Admin passcode must be 12–128 characters.');
      return;
    }
    if (newAdmin !== newAdminConfirm) {
      setRecoveryError('Admin passcodes do not match.');
      return;
    }
    if (!savedFreshCode) {
      setRecoveryError('Please confirm that you have saved your new recovery code.');
      return;
    }
    setRecoveryError('');
    setSubmitting(true);
    try {
      const nextSalt = generateSalt();
      const nextDerived = await derivePasswordKey(newAdmin, nextSalt, pbkdf2Iterations);
      await api.request('/api/v1/auth/recover-admin', {
        method: 'POST',
        body: {
          recoveryCode: oldRecoveryCode.trim(),
          newAdmin: {
            salt: nextSalt,
            derivedKey: nextDerived,
            schemeVersion: PBKDF2_SCHEME_VERSION,
          },
          newRecoveryCode: freshRecoveryCode,
        },
      });
      setRecoveryMode('none');
      setOldRecoveryCode('');
      setNewAdmin('');
      setNewAdminConfirm('');
      setRecoverySuccess('Admin passcode updated and new recovery code saved.');
    } catch (err) {
      setRecoveryError(err instanceof ApiClientError ? err.message : 'Could not recover admin access.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="lockpage">
      <div className="lockbox">
        <div className="brand">
          <span className="mark">
            <img src="/listcub.svg" alt="" />
          </span>
          <span>ListCub</span>
        </div>

        <img className="cub" src="/cub.png" alt="" />

        <h1 style={{ fontSize: 32 }}>Welcome back</h1>
        <p style={{ margin: '10px auto 20px', color: 'var(--muted)' }}>
          {message || 'Enter your family passcode to open your shopping lists.'}
        </p>

        {recoverySuccess && (
          <div className="pale-box" role="status" style={{ marginBottom: 14, color: 'var(--green)', fontWeight: 700 }}>
            {recoverySuccess}
          </div>
        )}

        {error && (
          <div className="error-box" role="alert" style={{ marginBottom: 14 }}>
            {error}
          </div>
        )}

        <form onSubmit={handleUnlock} style={{ display: 'grid', gap: 12 }}>
          <input
            type="password"
            inputMode={useLetters ? 'text' : 'numeric'}
            className="text-input pin-input"
            aria-label="Family passcode"
            placeholder={useLetters ? 'Passcode' : '••••••'}
            value={passcode}
            onChange={(e) => setPasscode(e.target.value)}
            autoComplete="current-password"
            data-testid="unlock-passcode-input"
            required
          />
          <button
            type="submit"
            className="btn primary full"
            disabled={submitting || !passcode}
            data-testid="unlock-submit-btn"
          >
            {submitting ? 'Unlocking…' : 'Unlock'}
          </button>
        </form>

        <div className="spread" style={{ marginTop: 14 }}>
          <button
            type="button"
            className="small"
            style={{ padding: '0 8px' }}
            onClick={() => setUseLetters((v) => !v)}
          >
            {useLetters ? 'Use numbers' : 'Use letters'}
          </button>
          <button
            type="button"
            className="small"
            style={{ padding: '0 8px' }}
            onClick={() => {
              setRecoveryError('');
              setRecoveryMode('reset-access');
            }}
          >
            Admin recovery
          </button>
        </div>
      </div>

      <Modal
        open={recoveryMode === 'reset-access'}
        title="Reset family passcode"
        onClose={() => setRecoveryMode('none')}
      >
        <p className="small" style={{ marginBottom: 14 }}>
          Use your admin passcode to set a new family passcode. All devices will need to sign in again.
        </p>
        {recoveryError && (
          <div className="error-box" role="alert" style={{ marginBottom: 12 }}>
            {recoveryError}
          </div>
        )}
        <form onSubmit={handleResetAccess} style={{ display: 'grid', gap: 12 }}>
          <label className="field">
            Admin passcode
            <input
              type="password"
              value={adminInput}
              onChange={(e) => setAdminInput(e.target.value)}
              required
            />
          </label>
          <label className="field">
            New family passcode
            <input
              type="password"
              value={newAccess}
              onChange={(e) => setNewAccess(e.target.value)}
              placeholder="6 digits or 6–12 letters & numbers"
              required
            />
          </label>
          <label className="field">
            Confirm new family passcode
            <input
              type="password"
              value={newAccessConfirm}
              onChange={(e) => setNewAccessConfirm(e.target.value)}
              required
            />
          </label>
          <button type="submit" className="btn primary full" disabled={submitting}>
            {submitting ? 'Updating…' : 'Update family passcode'}
          </button>
          <button
            type="button"
            className="small"
            onClick={() => {
              setRecoveryError('');
              setSavedFreshCode(false);
              setRecoveryMode('recover-admin');
            }}
          >
            Forgot admin passcode? Use recovery code
          </button>
        </form>
      </Modal>

      <Modal
        open={recoveryMode === 'recover-admin'}
        title="Recover admin access"
        onClose={() => setRecoveryMode('none')}
      >
        <p className="small" style={{ marginBottom: 14 }}>
          Enter your saved recovery code to set a new admin passcode. Private list PINs are not changed.
        </p>
        {recoveryError && (
          <div className="error-box" role="alert" style={{ marginBottom: 12 }}>
            {recoveryError}
          </div>
        )}
        <form onSubmit={handleRecoverAdmin} style={{ display: 'grid', gap: 12 }}>
          <label className="field">
            Current recovery code
            <input
              type="text"
              value={oldRecoveryCode}
              onChange={(e) => setOldRecoveryCode(e.target.value)}
              required
            />
          </label>
          <label className="field">
            New admin passcode
            <input
              type="password"
              value={newAdmin}
              onChange={(e) => setNewAdmin(e.target.value)}
              placeholder="12–128 characters"
              required
            />
          </label>
          <label className="field">
            Confirm new admin passcode
            <input
              type="password"
              value={newAdminConfirm}
              onChange={(e) => setNewAdminConfirm(e.target.value)}
              required
            />
          </label>
          <div className="pale-box">
            <p className="small" style={{ marginBottom: 6 }}>
              Your new one-time recovery code (replaces the old one):
            </p>
            <div style={{ fontFamily: 'monospace', fontWeight: 700, fontSize: 14, wordBreak: 'break-all' }}>
              {freshRecoveryCode}
            </div>
            <button
              type="button"
              className="btn secondary full"
              style={{ marginTop: 8 }}
              onClick={async () => {
                await navigator.clipboard?.writeText(freshRecoveryCode).catch(() => undefined);
                setCopiedFresh(true);
                setTimeout(() => setCopiedFresh(false), 2000);
              }}
            >
              {copiedFresh ? <Check size={16} /> : <Copy size={16} />}
              {copiedFresh ? 'Copied' : 'Copy new code'}
            </button>
          </div>
          <label className="row" style={{ fontWeight: 700, fontSize: 14 }}>
            <input
              type="checkbox"
              checked={savedFreshCode}
              onChange={(e) => setSavedFreshCode(e.target.checked)}
            />
            <span>I’ve saved my new recovery code</span>
          </label>
          <button type="submit" className="btn primary full" disabled={submitting || !savedFreshCode}>
            {submitting ? 'Recovering…' : 'Set new admin passcode'}
          </button>
        </form>
      </Modal>
    </div>
  );
}
