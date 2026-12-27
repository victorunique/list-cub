import React, { useMemo, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import {
  PBKDF2_SCHEME_VERSION,
  isValidAccessPasscode,
  isValidAdminPasscode,
} from '@contracts/index';
import { api, ApiClientError } from '../lib/api.js';
import { derivePasswordKey, generateRecoveryCode, generateSalt } from '../lib/crypto.js';

interface SetupWizardProps {
  pbkdf2Iterations: number;
  onComplete: () => void;
}

export function SetupWizard({ pbkdf2Iterations, onComplete }: SetupWizardProps) {
  const [step, setStep] = useState<'token' | 'access' | 'admin' | 'recovery'>('token');
  const [setupToken, setSetupToken] = useState('');
  const [accessPass, setAccessPass] = useState('');
  const [accessConfirm, setAccessConfirm] = useState('');
  const [adminPass, setAdminPass] = useState('');
  const [adminConfirm, setAdminConfirm] = useState('');
  const recoveryCode = useMemo(() => generateRecoveryCode(), []);
  const [copied, setCopied] = useState(false);
  const [savedChecked, setSavedChecked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  async function handleFinish(e: React.FormEvent) {
    e.preventDefault();
    if (!savedChecked) {
      setError('Please confirm that you have saved your recovery code.');
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      const accessSalt = generateSalt();
      const adminSalt = generateSalt();
      const [accessDerived, adminDerived] = await Promise.all([
        derivePasswordKey(accessPass, accessSalt, pbkdf2Iterations),
        derivePasswordKey(adminPass, adminSalt, pbkdf2Iterations),
      ]);

      await api.request('/api/v1/setup', {
        method: 'POST',
        body: {
          setupToken: setupToken.trim(),
          access: {
            salt: accessSalt,
            derivedKey: accessDerived,
            schemeVersion: PBKDF2_SCHEME_VERSION,
          },
          admin: {
            salt: adminSalt,
            derivedKey: adminDerived,
            schemeVersion: PBKDF2_SCHEME_VERSION,
          },
          recoveryCode,
        },
      });
      onComplete();
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError(err.message);
      } else {
        setError('Setup could not be completed. Check your connection and try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="lockpage">
      <div className="lockbox" style={{ maxWidth: 440, textAlign: 'left' }}>
        <div className="brand" style={{ justifyContent: 'center', marginBottom: 16 }}>
          <span className="mark">
            <img src="/listcub.svg" alt="" />
          </span>
          <span>ListCub</span>
        </div>

        <div
          style={{
            background: 'var(--surface)',
            border: '1px solid var(--line)',
            borderRadius: 24,
            padding: 24,
            boxShadow: 'var(--shadow)',
          }}
        >
          <h1 style={{ fontSize: 26, marginBottom: 6 }}>Set up ListCub</h1>
          <p className="small" style={{ marginBottom: 18 }}>
            {step === 'token' && 'Step 1 of 4 · Verify your one-time setup token from deployment.'}
            {step === 'access' && 'Step 2 of 4 · Create the shared family passcode everyone uses.'}
            {step === 'admin' && 'Step 3 of 4 · Create a separate admin passcode for settings.'}
            {step === 'recovery' && 'Step 4 of 4 · Save your one-time admin recovery code.'}
          </p>

          {error && (
            <div className="error-box" role="alert" style={{ marginBottom: 14 }}>
              {error}
            </div>
          )}

          {step === 'token' && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (setupToken.trim().length < 16) {
                  setError('Enter the full one-time setup token.');
                  return;
                }
                setError('');
                setStep('access');
              }}
              style={{ display: 'grid', gap: 14 }}
            >
              <label className="field">
                Setup token
                <input
                  type="password"
                  value={setupToken}
                  onChange={(e) => setSetupToken(e.target.value)}
                  placeholder="Paste one-time setup token"
                  autoComplete="off"
                  required
                />
              </label>
              <button type="submit" className="btn primary full">
                Continue
              </button>
            </form>
          )}

          {step === 'access' && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!isValidAccessPasscode(accessPass)) {
                  setError('Use 6 digits (e.g. 042815) or 6–12 letters and numbers.');
                  return;
                }
                if (accessPass !== accessConfirm) {
                  setError('Family passcodes do not match.');
                  return;
                }
                setError('');
                setStep('admin');
              }}
              style={{ display: 'grid', gap: 14 }}
            >
              <label className="field">
                Family passcode
                <input
                  type="password"
                  value={accessPass}
                  onChange={(e) => setAccessPass(e.target.value)}
                  placeholder="6 digits or 6–12 letters & numbers"
                  autoComplete="new-password"
                  required
                />
              </label>
              <label className="field">
                Confirm family passcode
                <input
                  type="password"
                  value={accessConfirm}
                  onChange={(e) => setAccessConfirm(e.target.value)}
                  placeholder="Enter family passcode again"
                  autoComplete="new-password"
                  required
                />
              </label>
              <div className="row">
                <button type="button" className="btn secondary" onClick={() => setStep('token')}>
                  Back
                </button>
                <button type="submit" className="btn primary fill">
                  Continue
                </button>
              </div>
            </form>
          )}

          {step === 'admin' && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!isValidAdminPasscode(adminPass)) {
                  setError('Admin passcode must be 12–128 characters.');
                  return;
                }
                if (adminPass !== adminConfirm) {
                  setError('Admin passcodes do not match.');
                  return;
                }
                if (adminPass === accessPass) {
                  setError('Admin passcode should be different from the family passcode.');
                  return;
                }
                setError('');
                setStep('recovery');
              }}
              style={{ display: 'grid', gap: 14 }}
            >
              <label className="field">
                Admin passcode
                <input
                  type="password"
                  value={adminPass}
                  onChange={(e) => setAdminPass(e.target.value)}
                  placeholder="At least 12 characters"
                  autoComplete="new-password"
                  required
                />
              </label>
              <label className="field">
                Confirm admin passcode
                <input
                  type="password"
                  value={adminConfirm}
                  onChange={(e) => setAdminConfirm(e.target.value)}
                  placeholder="Enter admin passcode again"
                  autoComplete="new-password"
                  required
                />
              </label>
              <div className="row">
                <button type="button" className="btn secondary" onClick={() => setStep('access')}>
                  Back
                </button>
                <button type="submit" className="btn primary fill">
                  Continue
                </button>
              </div>
            </form>
          )}

          {step === 'recovery' && (
            <form onSubmit={handleFinish} style={{ display: 'grid', gap: 14 }}>
              <div className="pale-box">
                <p className="small" style={{ marginBottom: 8 }}>
                  Store this code safely offline (for example in a password manager). It is shown only once and lets you recover admin access if you forget the admin passcode.
                </p>
                <div
                  data-testid="recovery-code-display"
                  style={{
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                    fontSize: 15,
                    fontWeight: 700,
                    background: 'var(--surface)',
                    padding: '12px 10px',
                    borderRadius: 10,
                    border: '1px solid var(--line)',
                    wordBreak: 'break-all',
                    textAlign: 'center',
                  }}
                >
                  {recoveryCode}
                </div>
                <button
                  type="button"
                  className="btn secondary full"
                  style={{ marginTop: 10 }}
                  onClick={async () => {
                    await navigator.clipboard?.writeText(recoveryCode).catch(() => undefined);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 2000);
                  }}
                >
                  {copied ? <Check size={18} /> : <Copy size={18} />}
                  {copied ? 'Copied' : 'Copy recovery code'}
                </button>
              </div>

              <label className="row" style={{ cursor: 'pointer', fontWeight: 700, fontSize: 15 }}>
                <input
                  type="checkbox"
                  checked={savedChecked}
                  onChange={(e) => setSavedChecked(e.target.checked)}
                />
                <span>I’ve saved my code</span>
              </label>

              <div className="row">
                <button
                  type="button"
                  className="btn secondary"
                  disabled={submitting}
                  onClick={() => setStep('admin')}
                >
                  Back
                </button>
                <button
                  type="submit"
                  className="btn primary fill"
                  disabled={submitting || !savedChecked}
                >
                  {submitting ? 'Setting up…' : 'Complete setup'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
