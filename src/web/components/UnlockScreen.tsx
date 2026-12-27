import React, { useState } from 'react';
import { api, ApiClientError } from '../lib/api.js';

interface UnlockScreenProps {
  message?: string;
  onUnlocked: (session: {
    csrfToken: string;
    cachePartition: string;
    sessionExpiresAt: number;
    defaultRetentionDays: number | null;
  }) => void;
}

export function UnlockScreen({ message, onUnlocked }: UnlockScreenProps) {
  const [passcode, setPasscode] = useState('');
  const [useLetters, setUseLetters] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  async function handleUnlock(e: React.FormEvent) {
    e.preventDefault();
    if (!passcode) return;
    setError('');
    setSubmitting(true);
    try {
      const { data } = await api.request<{
        csrfToken: string;
        cachePartition: string;
        sessionExpiresAt: number;
        defaultRetentionDays: number | null;
      }>('/api/v1/auth/session', {
        method: 'POST',
        body: { passcode },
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

        <div style={{ marginTop: 14, display: 'flex', justifyContent: 'center' }}>
          <button
            type="button"
            className="small"
            style={{ padding: '0 8px' }}
            onClick={() => setUseLetters((v) => !v)}
          >
            {useLetters ? 'Use numbers' : 'Use letters'}
          </button>
        </div>
      </div>
    </div>
  );
}
