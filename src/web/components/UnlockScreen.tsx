import React, { useEffect, useState } from 'react';
import { ErrorCode, type BootstrapResponse, type LoginThrottleStatus } from '@contracts/index';
import { api, ApiClientError } from '../lib/api.js';

interface UnlockScreenProps {
  message?: string;
  initialThrottle?: LoginThrottleStatus;
  onUnlocked: (session: {
    csrfToken: string;
    cachePartition: string;
    sessionExpiresAt: number;
    defaultRetentionDays: number | null;
  }) => void;
}

function formatCountdown(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function UnlockScreen({ message, initialThrottle, onUnlocked }: UnlockScreenProps) {
  const [passcode, setPasscode] = useState('');
  const [useLetters, setUseLetters] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [remainingAttempts, setRemainingAttempts] = useState<number | null>(
    initialThrottle && initialThrottle.remainingAttempts < initialThrottle.maxAttempts
      ? initialThrottle.remainingAttempts
      : null,
  );
  const [countdownSec, setCountdownSec] = useState<number>(initialThrottle?.retryAfter ?? 0);

  useEffect(() => {
    if (!initialThrottle) return;
    if (initialThrottle.retryAfter > 0) {
      setCountdownSec(initialThrottle.retryAfter);
      setRemainingAttempts(0);
    } else if (initialThrottle.remainingAttempts < initialThrottle.maxAttempts) {
      setRemainingAttempts(initialThrottle.remainingAttempts);
    }
  }, [initialThrottle]);

  useEffect(() => {
    if (countdownSec <= 0) return;
    const timer = window.setInterval(() => {
      setCountdownSec((prev) => {
        if (prev <= 1) {
          window.clearInterval(timer);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [countdownSec > 0]);

  const isLockedOut = countdownSec > 0;

  async function submitPasscode() {
    return api.request<{
      csrfToken: string;
      cachePartition: string;
      sessionExpiresAt: number;
      defaultRetentionDays: number | null;
    }>('/api/v1/auth/session', {
      method: 'POST',
      body: { passcode },
    });
  }

  async function handleUnlock(e: React.FormEvent) {
    e.preventDefault();
    if (!passcode || isLockedOut) return;
    setError('');
    setSubmitting(true);
    try {
      let res;
      try {
        res = await submitPasscode();
      } catch (firstErr) {
        // If ACCESS_PASSCODE was rotated or the PWA sat idle past the CSRF TTL,
        // the pre-session CSRF token is rejected with 403 (wrong passcode returns 401).
        // Refresh /api/v1/bootstrap silently and retry once without requiring a page reload.
        if (firstErr instanceof ApiClientError && firstErr.status === 403) {
          const { data: boot } = await api.request<BootstrapResponse>('/api/v1/bootstrap');
          api.setCsrfToken(boot.csrfToken);
          if (boot.loginThrottle && boot.loginThrottle.retryAfter > 0) {
            setCountdownSec(boot.loginThrottle.retryAfter);
            setRemainingAttempts(0);
            setPasscode('');
            setError('');
            return;
          }
          res = await submitPasscode();
        } else {
          throw firstErr;
        }
      }
      setPasscode('');
      setRemainingAttempts(null);
      setCountdownSec(0);
      onUnlocked(res.data);
    } catch (err) {
      if (err instanceof ApiClientError) {
        const rem =
          typeof err.details?.remainingAttempts === 'number'
            ? err.details.remainingAttempts
            : null;
        if (err.code === ErrorCode.RATE_LIMITED || err.status === 429) {
          const wait = err.retryAfter && err.retryAfter > 0 ? err.retryAfter : 900;
          setCountdownSec(wait);
          setRemainingAttempts(0);
          setPasscode('');
          setError('');
        } else if (err.code === ErrorCode.NOT_AUTHORISED && rem !== null) {
          setRemainingAttempts(rem);
          setError(
            `Incorrect passcode. ${rem} ${rem === 1 ? 'attempt' : 'attempts'} left.`,
          );
        } else {
          setError(err.message);
        }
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

        {isLockedOut ? (
          <div
            className="error-box"
            role="alert"
            aria-live="polite"
            data-testid="lockout-banner"
            style={{ marginBottom: 14 }}
          >
            Too many incorrect attempts. Try again in{' '}
            <strong data-testid="lockout-countdown">{formatCountdown(countdownSec)}</strong>.
          </div>
        ) : error ? (
          <div
            className="error-box"
            role="alert"
            data-testid="unlock-error-box"
            style={{ marginBottom: 14 }}
          >
            {error}
          </div>
        ) : remainingAttempts !== null && remainingAttempts > 0 ? (
          <div
            className="warn-box"
            role="status"
            data-testid="remaining-attempts-banner"
            style={{ marginBottom: 14 }}
          >
            {remainingAttempts} {remainingAttempts === 1 ? 'attempt' : 'attempts'} left before temporary lockout.
          </div>
        ) : null}

        <form onSubmit={handleUnlock} style={{ display: 'grid', gap: 12 }}>
          <input
            type="password"
            inputMode={useLetters ? 'text' : 'numeric'}
            className="text-input pin-input"
            aria-label="Family passcode"
            placeholder={useLetters ? 'Passcode' : '••••••'}
            value={passcode}
            disabled={isLockedOut || submitting}
            onChange={(e) => setPasscode(e.target.value)}
            autoComplete="current-password"
            data-testid="unlock-passcode-input"
            required
          />
          <button
            type="submit"
            className="btn primary full"
            disabled={isLockedOut || submitting || !passcode}
            data-testid="unlock-submit-btn"
          >
            {isLockedOut
              ? `Locked (${formatCountdown(countdownSec)})`
              : submitting
                ? 'Unlocking…'
                : 'Unlock'}
          </button>
        </form>

        <div style={{ marginTop: 14, display: 'flex', justifyContent: 'center' }}>
          <button
            type="button"
            className="small"
            style={{ padding: '0 8px' }}
            disabled={isLockedOut}
            onClick={() => setUseLetters((v) => !v)}
          >
            {useLetters ? 'Use numbers' : 'Use letters'}
          </button>
        </div>
      </div>
    </div>
  );
}
