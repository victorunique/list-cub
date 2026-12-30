/**
 * Cross-platform browser audio recording helper using MediaRecorder.
 * - Prefers audio/mp4 (AAC) for iOS Safari + Android Chrome + Desktop compatibility,
 *   falling back to audio/webm (Opus) / audio/ogg.
 * - Enforces a strict 1-minute (60,000 ms) duration cap with automatic truncation.
 */

export const MAX_AUDIO_DURATION_MS = 60_000;
export const MAX_AUDIO_BYTES = 512 * 1024;

export interface AudioRecordingResult {
  blob: Blob;
  mime: string;
  durationMs: number;
  truncated: boolean;
}

export interface AudioRecorderSession {
  stop: () => void;
  cancel: () => void;
}

export function isAudioRecordingSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    typeof MediaRecorder !== 'undefined'
  );
}

export function pickBestAudioMime(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  const candidates = [
    'audio/mp4;codecs=mp4a.40.2',
    'audio/mp4',
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

export function formatAudioDuration(ms: number | null | undefined): string {
  const totalSec = Math.max(0, Math.round((ms ?? 0) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export async function startAudioRecording(callbacks: {
  onTick: (elapsedMs: number) => void;
  onComplete: (result: AudioRecordingResult) => void;
  onError: (message: string) => void;
  maxDurationMs?: number;
}): Promise<AudioRecorderSession | null> {
  if (!isAudioRecordingSupported()) {
    callbacks.onError('Audio recording is not supported in this browser.');
    return null;
  }

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err: any) {
    const name = String(err?.name ?? '');
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      callbacks.onError('Microphone access was blocked. Allow microphone permission to record voice notes.');
    } else if (name === 'NotFoundError') {
      callbacks.onError('No microphone was found on this device.');
    } else {
      callbacks.onError('Could not access the microphone.');
    }
    return null;
  }

  const maxDurationMs = callbacks.maxDurationMs ?? MAX_AUDIO_DURATION_MS;
  const preferredMime = pickBestAudioMime();
  let recorder: MediaRecorder;
  try {
    const opts: MediaRecorderOptions = { audioBitsPerSecond: 32_000 };
    if (preferredMime) opts.mimeType = preferredMime;
    recorder = new MediaRecorder(stream, opts);
  } catch {
    try {
      recorder = new MediaRecorder(stream);
    } catch {
      for (const t of stream.getTracks()) t.stop();
      callbacks.onError('Could not start audio recorder on this device.');
      return null;
    }
  }

  const chunks: BlobPart[] = [];
  const startedAt = Date.now();
  let cancelled = false;
  let truncated = false;
  let finished = false;
  let tickTimer: number | null = null;
  let maxTimer: number | null = null;

  const cleanup = () => {
    if (tickTimer !== null) {
      window.clearInterval(tickTimer);
      tickTimer = null;
    }
    if (maxTimer !== null) {
      window.clearTimeout(maxTimer);
      maxTimer = null;
    }
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // ignore
      }
    }
  };

  recorder.ondataavailable = (ev: BlobEvent) => {
    if (ev.data && ev.data.size > 0) {
      chunks.push(ev.data);
    }
  };

  recorder.onerror = () => {
    if (finished) return;
    finished = true;
    cleanup();
    if (!cancelled) {
      callbacks.onError('Recording failed. Please try again.');
    }
  };

  recorder.onstop = () => {
    if (finished) return;
    finished = true;
    const elapsedMs = Math.min(maxDurationMs, Math.max(200, Date.now() - startedAt));
    cleanup();
    if (cancelled) return;

    const rawMime = (recorder.mimeType || preferredMime || 'audio/webm').split(';')[0]!.trim();
    const blob = new Blob(chunks, { type: rawMime });
    if (blob.size === 0) {
      callbacks.onError('Recording was empty. Please try again.');
      return;
    }
    if (blob.size > MAX_AUDIO_BYTES) {
      callbacks.onError('Voice note exceeded the 512 KiB size limit. Please record a shorter clip.');
      return;
    }
    callbacks.onComplete({
      blob,
      mime: rawMime,
      durationMs: truncated ? maxDurationMs : elapsedMs,
      truncated,
    });
  };

  recorder.start(250);
  callbacks.onTick(0);

  tickTimer = window.setInterval(() => {
    const elapsed = Math.min(maxDurationMs, Date.now() - startedAt);
    callbacks.onTick(elapsed);
  }, 200);

  maxTimer = window.setTimeout(() => {
    if (recorder.state === 'recording') {
      truncated = true;
      try {
        recorder.stop();
      } catch {
        // ignore
      }
    }
  }, maxDurationMs);

  return {
    stop: () => {
      if (recorder.state === 'recording') {
        try {
          recorder.stop();
        } catch {
          // ignore
        }
      }
    },
    cancel: () => {
      cancelled = true;
      if (recorder.state === 'recording') {
        try {
          recorder.stop();
        } catch {
          cleanup();
        }
      } else {
        cleanup();
      }
    },
  };
}
