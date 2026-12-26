import { Track } from '../types';

let lastPositionUpdateMs = 0;
const POSITION_UPDATE_INTERVAL_MS = 1000;

/**
 * Hints iOS Safari / WebKit (16.4+ / iOS 17+) to use the 'playback' audio session
 * so audio plays through the Ring/Silent switch and stays eligible for background playback.
 */
export function ensurePlaybackAudioSession(forceCycle = false): void {
  if (typeof navigator === 'undefined') return;
  const session = (navigator as any).audioSession;
  if (!session) return;
  try {
    if (forceCycle && session.type === 'playback') {
      session.type = 'ambient';
    }
    if (session.type !== 'playback') {
      session.type = 'playback';
    }
  } catch {
    // Ignore on browsers exposing read-only or unsupported audioSession
  }
}

function inferImageMimeType(url: string): string | undefined {
  const clean = url.split('?')[0].split('#')[0].toLowerCase();
  if (clean.endsWith('.png')) return 'image/png';
  if (clean.endsWith('.webp')) return 'image/webp';
  if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg';
  // Omit type when unknown (e.g., lh3.googleusercontent.com sizing URLs) so the OS sniffs format
  return undefined;
}

function safeSetActionHandler(
  action: MediaSessionAction,
  handler: MediaSessionActionHandler | null
): void {
  try {
    navigator.mediaSession.setActionHandler(action, handler);
  } catch {
    // Some Safari/Android versions throw on unsupported action names
  }
}

export interface MediaSessionHandlers {
  onPlay: () => void;
  onPause: () => void;
  onStop?: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onSeek: (details: MediaSessionActionDetails) => void;
  onSeekBackward?: (offsetSeconds: number) => void;
  onSeekForward?: (offsetSeconds: number) => void;
}

export function updateMediaSession(
  track: Track | null,
  handlers: MediaSessionHandlers
): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;

  if (!track) {
    navigator.mediaSession.metadata = null;
    lastPositionUpdateMs = 0;
    safeSetActionHandler('play', null);
    safeSetActionHandler('pause', null);
    safeSetActionHandler('stop', null);
    safeSetActionHandler('previoustrack', null);
    safeSetActionHandler('nexttrack', null);
    safeSetActionHandler('seekto', null);
    safeSetActionHandler('seekbackward', null);
    safeSetActionHandler('seekforward', null);
    return;
  }

  const mimeType = track.thumbnail ? inferImageMimeType(track.thumbnail) : undefined;
  const artwork: MediaImage[] = track.thumbnail
    ? [
        { src: track.thumbnail, sizes: '96x96', ...(mimeType ? { type: mimeType } : {}) },
        { src: track.thumbnail, sizes: '128x128', ...(mimeType ? { type: mimeType } : {}) },
        { src: track.thumbnail, sizes: '192x192', ...(mimeType ? { type: mimeType } : {}) },
        { src: track.thumbnail, sizes: '256x256', ...(mimeType ? { type: mimeType } : {}) },
        { src: track.thumbnail, sizes: '512x512', ...(mimeType ? { type: mimeType } : {}) },
      ]
    : [];

  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist,
      album: track.album || 'klyd',
      artwork,
    });
  } catch {
    // Ignore metadata errors on older browsers
  }

  lastPositionUpdateMs = 0;

  safeSetActionHandler('play', () => {
    ensurePlaybackAudioSession();
    handlers.onPlay();
  });
  safeSetActionHandler('pause', handlers.onPause);
  safeSetActionHandler('stop', handlers.onStop || handlers.onPause);
  safeSetActionHandler('previoustrack', handlers.onPrevious);
  safeSetActionHandler('nexttrack', handlers.onNext);
  safeSetActionHandler('seekto', handlers.onSeek);
  safeSetActionHandler('seekbackward', (details) => {
    const offset = details.seekOffset && details.seekOffset > 0 ? details.seekOffset : 10;
    if (handlers.onSeekBackward) {
      handlers.onSeekBackward(offset);
    }
  });
  safeSetActionHandler('seekforward', (details) => {
    const offset = details.seekOffset && details.seekOffset > 0 ? details.seekOffset : 10;
    if (handlers.onSeekForward) {
      handlers.onSeekForward(offset);
    }
  });
}

export function updatePlaybackState(state: 'playing' | 'paused' | 'none'): void {
  if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
    try {
      navigator.mediaSession.playbackState = state;
    } catch {
      // ignore
    }
  }
  if (state === 'playing') {
    ensurePlaybackAudioSession();
  }
}

export function updatePositionState(
  duration: number,
  playbackRate = 1,
  position = 0,
  force = false
): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  if (typeof navigator.mediaSession.setPositionState !== 'function') return;
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position)) return;

  const now = Date.now();
  if (!force && now - lastPositionUpdateMs < POSITION_UPDATE_INTERVAL_MS) {
    return;
  }

  const clampedPosition = Math.min(Math.max(0, position), duration);
  const safeRate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;

  try {
    navigator.mediaSession.setPositionState({
      duration,
      playbackRate: safeRate,
      position: clampedPosition,
    });
    lastPositionUpdateMs = now;
  } catch {
    // Ignore out-of-bounds position errors on WebKit/Chromium
  }
}
