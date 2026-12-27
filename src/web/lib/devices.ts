/**
 * Optional browser SpeechRecognition wrapper (FR-VOICE-01) & Screen Wake Lock helper (NFR-PWA-02).
 */

interface SpeechRecognitionInstance {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: any) => void) | null;
  onerror: ((ev: any) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionInstance;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as Record<string, unknown>;
  return (w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null) as SpeechRecognitionCtor | null;
}

export function isWebSpeechSupported(): boolean {
  return getSpeechRecognitionCtor() !== null;
}

export interface VoiceSession {
  stop: () => void;
  cancel: () => void;
}

export function startVoiceDictation(callbacks: {
  onResult: (transcript: string) => void;
  onError: (message: string) => void;
  onEnd: () => void;
}): VoiceSession | null {
  const Ctor = getSpeechRecognitionCtor();
  if (!Ctor) return null;

  const rec = new Ctor();
  rec.continuous = false;
  rec.interimResults = false;
  rec.lang = navigator.language || 'en-GB';

  let cancelled = false;

  rec.onresult = (event: any) => {
    if (cancelled) return;
    const parts: string[] = [];
    for (let i = 0; i < event.results.length; i++) {
      const r = event.results[i];
      if (r?.[0]?.transcript) {
        parts.push(String(r[0].transcript));
      }
    }
    const text = parts.join(' ').trim();
    if (text) {
      callbacks.onResult(text);
    }
  };

  rec.onerror = (event: any) => {
    if (cancelled) return;
    const err = String(event?.error ?? '');
    if (err === 'not-allowed' || err === 'service-not-allowed') {
      callbacks.onError('Microphone access was blocked. You can still type or use keyboard dictation.');
    } else if (err === 'network') {
      callbacks.onError('Voice dictation needs a connection. You can still type.');
    } else if (err !== 'aborted') {
      callbacks.onError('Could not recognise speech. You can still type.');
    }
  };

  rec.onend = () => {
    callbacks.onEnd();
  };

  try {
    rec.start();
  } catch {
    callbacks.onError('Could not start voice dictation.');
    return null;
  }

  return {
    stop: () => {
      try {
        rec.stop();
      } catch {
        // ignore
      }
    },
    cancel: () => {
      cancelled = true;
      try {
        rec.abort();
      } catch {
        // ignore
      }
    },
  };
}

export function isWakeLockSupported(): boolean {
  return typeof navigator !== 'undefined' && 'wakeLock' in navigator;
}

export class WakeLockController {
  private sentinel: WakeLockSentinel | null = null;
  private enabled = false;

  isEnabled(): boolean {
    return this.enabled;
  }

  async setEnabled(next: boolean): Promise<boolean> {
    this.enabled = next;
    if (!next) {
      await this.release();
      return false;
    }
    return this.acquire();
  }

  async acquire(): Promise<boolean> {
    if (!this.enabled || !isWakeLockSupported() || document.visibilityState !== 'visible') {
      return false;
    }
    try {
      this.sentinel = await navigator.wakeLock.request('screen');
      this.sentinel.addEventListener('release', () => {
        this.sentinel = null;
      });
      return true;
    } catch {
      this.sentinel = null;
      return false;
    }
  }

  async release(): Promise<void> {
    if (this.sentinel) {
      try {
        await this.sentinel.release();
      } catch {
        // ignore
      }
      this.sentinel = null;
    }
  }
}
