import {
  AudioQuality,
  StreamRequestOptions,
  getAudioProxyUrl,
  clearStreamPrefetchCache,
} from '../services/api';
import { ensurePlaybackAudioSession } from './mediaSession';

export interface Html5TrackHints {
  title?: string;
  artist?: string;
  durationSeconds?: number;
}

export interface Html5AudioEvents {
  onTimeUpdate: (currentTime: number, duration: number) => void;
  onEnded: () => void;
  onTrackNearEnd: () => void;
  onPlayStateChange: (isPlaying: boolean, isBuffering: boolean) => void;
  onError: (videoId: string, reason: string) => void;
  onAutoplayBlocked: (videoId: string, reason: string) => void;
  onDurationChange: (duration: number) => void;
  onAirPlayStateChange?: (info: { supported: boolean; available: boolean; active: boolean }) => void;
}

function detectIsIOS(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  // iPadOS 13+ reports Macintosh with touch points
  return navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1;
}

function createAudioElement(): HTMLAudioElement {
  const el = new Audio();
  el.preload = 'auto';
  (el as any).playsInline = true;
  el.setAttribute('playsinline', 'true');
  el.setAttribute('webkit-playsinline', 'true');
  el.setAttribute('x-webkit-airplay', 'allow');
  // Intentionally omit crossOrigin='anonymous' because we do not route through Web Audio API;
  // keeping native decoding maximizes iOS AVPlayer / Android background playback compatibility.
  return el;
}

function describeMediaError(el: HTMLAudioElement): string {
  const code = el.error?.code;
  switch (code) {
    case 1:
      return 'Audio loading aborted';
    case 2:
      return 'Network error while streaming audio';
    case 3:
      return 'Audio decode error';
    case 4:
      return 'Audio format or stream URL unsupported';
    default:
      return 'Direct audio stream unavailable';
  }
}

export class Html5AudioEngine {
  private audioA: HTMLAudioElement | null = null;
  private audioB: HTMLAudioElement | null = null;
  private activeChannel: 'A' | 'B' = 'A';
  private hasPlayedB = false;

  private events: Html5AudioEvents;
  private currentVolume = 0.85;
  private crossfadeDuration = 4;
  private audioQuality: AudioQuality = 'high';
  private enableFallbackMirror = true;
  private preferFallbackMirror = false;
  private activeHints: Html5TrackHints = {};
  private isFading = false;
  private isNearEndDispatched = false;
  private fadeTimer: ReturnType<typeof setInterval> | null = null;

  private activeLoadId = 0;
  private activeVideoId: string | null = null;
  private retriedLoadId: number | null = null;
  private isActive = false;
  private readonly isIOS = detectIsIOS();
  private airPlaySupported = false;
  private airPlayAvailable = false;
  private airPlayActive = false;

  constructor(events: Html5AudioEvents) {
    this.events = events;
    if (typeof window !== 'undefined' && typeof Audio !== 'undefined') {
      this.audioA = createAudioElement();
      this.audioB = createAudioElement();
      this.airPlaySupported =
        typeof (this.audioA as any).webkitShowPlaybackTargetPicker === 'function';
      this.bindEvents('A', this.audioA);
      this.bindEvents('B', this.audioB);
      this.applyVolume(this.audioA, this.currentVolume);
      this.applyVolume(this.audioB, this.currentVolume);
      this.emitAirPlayState();
    }
  }

  private emitAirPlayState(): void {
    this.events.onAirPlayStateChange?.({
      supported: this.airPlaySupported,
      available: this.airPlayAvailable,
      active: this.airPlayActive,
    });
  }

  public getAirPlayState(): { supported: boolean; available: boolean; active: boolean } {
    return {
      supported: this.airPlaySupported,
      available: this.airPlayAvailable,
      active: this.airPlayActive,
    };
  }

  public promptAirPlay(): boolean {
    const active = this.getActiveElement();
    if (!active) return false;
    try {
      if (typeof (active as any).webkitShowPlaybackTargetPicker === 'function') {
        (active as any).webkitShowPlaybackTargetPicker();
        return true;
      }
      const remote = (active as any).remote;
      if (remote && typeof remote.prompt === 'function') {
        remote.prompt().catch(() => {});
        return true;
      }
    } catch {}
    return false;
  }

  public updateEvents(events: Html5AudioEvents): void {
    this.events = events;
  }

  public setVolume(volume: number): void {
    const vol = Math.max(0, Math.min(1, volume));
    this.currentVolume = vol;
    if (!this.isFading) {
      if (this.audioA) this.applyVolume(this.audioA, vol);
      if (this.audioB) this.applyVolume(this.audioB, vol);
    }
  }

  public setCrossfadeDuration(seconds: number): void {
    this.crossfadeDuration = Math.max(0, Math.min(12, seconds));
  }

  public setAudioQuality(quality: AudioQuality): void {
    this.audioQuality = quality;
  }

  public setFallbackMirrorOptions(enableFallbackMirror: boolean, preferFallbackMirror: boolean): void {
    this.enableFallbackMirror = enableFallbackMirror;
    this.preferFallbackMirror = preferFallbackMirror;
  }

  private buildStreamOptions(refresh: boolean): StreamRequestOptions {
    return {
      quality: this.audioQuality,
      refresh,
      title: this.activeHints.title,
      artist: this.activeHints.artist,
      durationSeconds: this.activeHints.durationSeconds,
      enableFallbackMirror: this.enableFallbackMirror,
      preferFallbackMirror: this.preferFallbackMirror,
    };
  }

  private applyVolume(el: HTMLAudioElement, vol: number): void {
    try {
      // On iOS Safari, volume is read-only and controlled by hardware buttons.
      el.volume = Math.max(0, Math.min(1, vol));
    } catch {
      // Ignore read-only volume errors
    }
  }

  private getActiveElement(): HTMLAudioElement | null {
    return this.activeChannel === 'A' ? this.audioA : this.audioB;
  }

  private getInactiveElement(): HTMLAudioElement | null {
    return this.activeChannel === 'A' ? this.audioB : this.audioA;
  }

  private clearFadeTimer(): void {
    if (this.fadeTimer) {
      clearInterval(this.fadeTimer);
      this.fadeTimer = null;
    }
    this.isFading = false;
  }

  private bindEvents(channel: 'A' | 'B', el: HTMLAudioElement): void {
    el.addEventListener('timeupdate', () => {
      if (!this.isActive || this.activeChannel !== channel) return;
      const cur = Number.isFinite(el.currentTime) ? el.currentTime : 0;
      const dur = Number.isFinite(el.duration) ? el.duration : 0;
      this.events.onTimeUpdate(cur, dur);

      // Background/locked transitions and iOS rely strictly on the native 'ended' event
      // to reuse the OS-blessed active element without autoplay rejections.
      const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible';
      if (
        isVisible &&
        !this.isIOS &&
        this.crossfadeDuration > 0 &&
        dur > 0 &&
        dur - cur <= Math.max(1, this.crossfadeDuration + 1) &&
        !this.isNearEndDispatched &&
        !this.isFading
      ) {
        this.isNearEndDispatched = true;
        this.events.onTrackNearEnd();
      }
    });

    el.addEventListener('loadedmetadata', () => {
      if (!this.isActive || this.activeChannel !== channel) return;
      if (Number.isFinite(el.duration) && el.duration > 0) {
        this.events.onDurationChange(el.duration);
      }
    });

    el.addEventListener('durationchange', () => {
      if (!this.isActive || this.activeChannel !== channel) return;
      if (Number.isFinite(el.duration) && el.duration > 0) {
        this.events.onDurationChange(el.duration);
      }
    });

    el.addEventListener('playing', () => {
      if (!this.isActive || this.activeChannel !== channel) return;
      if (channel === 'B') this.hasPlayedB = true;
      this.events.onPlayStateChange(true, false);
    });

    el.addEventListener('waiting', () => {
      if (!this.isActive || this.activeChannel !== channel) return;
      this.events.onPlayStateChange(true, true);
    });

    el.addEventListener('pause', () => {
      if (!this.isActive || this.activeChannel !== channel || this.isFading) return;
      if (!el.ended) {
        this.events.onPlayStateChange(false, false);
      }
    });

    el.addEventListener('ended', () => {
      if (!this.isActive || this.activeChannel !== channel || this.isFading) return;
      this.events.onEnded();
    });

    el.addEventListener('error', () => {
      if (!this.isActive || this.activeChannel !== channel) return;
      const loadId = this.activeLoadId;
      const videoId = this.activeVideoId;
      if (!videoId || !el.getAttribute('src')) return;
      this.retryOrFail(loadId, videoId, el);
    });

    el.addEventListener('webkitplaybacktargetavailabilitychanged', (e: any) => {
      const available = e?.availability === 'available';
      if (channel === this.activeChannel || available) {
        this.airPlayAvailable = available;
        this.emitAirPlayState();
      }
    });

    el.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', () => {
      if (channel !== this.activeChannel) return;
      this.airPlayActive = Boolean((el as any).webkitCurrentPlaybackTargetIsWireless);
      this.emitAirPlayState();
    });
  }

  private retryOrFail(loadId: number, videoId: string, el: HTMLAudioElement): void {
    // Generation guard: ignore late errors from previously skipped tracks
    if (!this.isActive || loadId !== this.activeLoadId || videoId !== this.activeVideoId) {
      return;
    }

    if (this.retriedLoadId !== loadId) {
      this.retriedLoadId = loadId;
      clearStreamPrefetchCache(videoId);
      const refreshUrl = getAudioProxyUrl(videoId, this.buildStreamOptions(true));
      el.src = refreshUrl;
      el.load();
      this.attemptPlay(el, loadId, videoId);
      return;
    }

    const reason = describeMediaError(el);
    this.events.onError(videoId, reason);
  }

  private attemptPlay(el: HTMLAudioElement, loadId: number, videoId: string): void {
    let playPromise: Promise<void> | undefined;
    try {
      playPromise = el.play();
    } catch (err: any) {
      if (loadId !== this.activeLoadId) return;
      if (err?.name === 'NotAllowedError') {
        this.events.onPlayStateChange(false, false);
        this.events.onAutoplayBlocked(videoId, 'Tap play to start background audio.');
      } else {
        this.retryOrFail(loadId, videoId, el);
      }
      return;
    }

    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch((err: any) => {
        if (!this.isActive || loadId !== this.activeLoadId || videoId !== this.activeVideoId) {
          return;
        }
        // AbortError happens naturally when switching tracks rapidly
        if (err?.name === 'AbortError') return;
        if (err?.name === 'NotAllowedError') {
          this.events.onPlayStateChange(false, false);
          this.events.onAutoplayBlocked(videoId, 'Tap play to resume audio playback.');
          return;
        }
        // Avoid double-invoking retry when the element's 'error' event handles it
        if (!el.error) {
          this.retryOrFail(loadId, videoId, el);
        }
      });
    }
  }

  public unlock(): void {
    ensurePlaybackAudioSession();
  }

  public playTrack(
    videoId: string,
    options: { enableCrossfade?: boolean; quality?: AudioQuality; hints?: Html5TrackHints } = {}
  ): void {
    if (!this.audioA || !this.audioB) {
      this.events.onError(videoId, 'HTML5 Audio is unavailable in this browser.');
      return;
    }

    if (options.quality) {
      this.audioQuality = options.quality;
    }
    this.activeHints = options.hints || {};

    ensurePlaybackAudioSession();
    this.clearFadeTimer();

    const loadId = ++this.activeLoadId;
    this.activeVideoId = videoId;
    this.isActive = true;
    this.isNearEndDispatched = false;

    const currentEl = this.getActiveElement()!;
    const otherChannel: 'A' | 'B' = this.activeChannel === 'A' ? 'B' : 'A';
    const otherEl = this.getInactiveElement()!;
    const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible';
    const isOldPlaying = !currentEl.paused && !currentEl.ended;
    const canCrossfade =
      Boolean(options.enableCrossfade) &&
      this.crossfadeDuration > 0 &&
      isVisible &&
      !this.isIOS &&
      !this.airPlayActive &&
      isOldPlaying &&
      (otherChannel === 'A' || this.hasPlayedB);

    const streamUrl = getAudioProxyUrl(videoId, this.buildStreamOptions(false));

    if (canCrossfade) {
      this.isFading = true;
      this.activeChannel = otherChannel;
      this.applyVolume(otherEl, 0);
      otherEl.src = streamUrl;
      otherEl.load();
      this.attemptPlay(otherEl, loadId, videoId);

      const targetVol = this.currentVolume;
      const startTime = Date.now();
      const fadeMs = this.crossfadeDuration * 1000;

      this.fadeTimer = setInterval(() => {
        if (loadId !== this.activeLoadId || !this.isActive) {
          this.clearFadeTimer();
          return;
        }
        const elapsed = Date.now() - startTime;
        const progress = Math.min(1, elapsed / fadeMs);
        this.applyVolume(currentEl, targetVol * (1 - progress));
        this.applyVolume(otherEl, targetVol * progress);

        if (progress >= 1) {
          this.clearFadeTimer();
          try {
            currentEl.pause();
            currentEl.removeAttribute('src');
            currentEl.load();
          } catch {}
          this.applyVolume(currentEl, targetVol);
        }
      }, 50);
      return;
    }

    // Reuse the active element (critical for iOS/Android background playback stability)
    try {
      otherEl.pause();
      if (otherEl.getAttribute('src')) {
        otherEl.removeAttribute('src');
        otherEl.load();
      }
    } catch {}

    this.applyVolume(currentEl, this.currentVolume);
    currentEl.src = streamUrl;
    currentEl.load();
    this.attemptPlay(currentEl, loadId, videoId);
  }

  public pause(): void {
    this.clearFadeTimer();
    const active = this.getActiveElement();
    if (active) {
      try {
        active.pause();
      } catch {}
    }
  }

  public resume(): void {
    const active = this.getActiveElement();
    if (!active || !this.activeVideoId) return;
    ensurePlaybackAudioSession();
    this.isActive = true;
    this.attemptPlay(active, this.activeLoadId, this.activeVideoId);
  }

  public seek(seconds: number): void {
    const active = this.getActiveElement();
    if (!active) return;
    const dur = Number.isFinite(active.duration) && active.duration > 0 ? active.duration : seconds;
    const target = Math.max(0, Math.min(seconds, dur));
    try {
      active.currentTime = target;
      this.isNearEndDispatched = false;
    } catch {
      // Ignore seek before metadata is loaded
    }
  }

  public getCurrentTime(): number {
    const active = this.getActiveElement();
    return active && Number.isFinite(active.currentTime) ? active.currentTime : 0;
  }

  public getDuration(): number {
    const active = this.getActiveElement();
    return active && Number.isFinite(active.duration) ? active.duration : 0;
  }

  public stop(): void {
    this.activeLoadId++;
    this.activeVideoId = null;
    this.isActive = false;
    this.isNearEndDispatched = false;
    this.clearFadeTimer();

    for (const el of [this.audioA, this.audioB]) {
      if (!el) continue;
      try {
        el.pause();
        if (el.getAttribute('src')) {
          el.removeAttribute('src');
          el.load();
        }
      } catch {}
    }
  }

  public destroy(): void {
    this.stop();
    this.audioA = null;
    this.audioB = null;
  }
}
