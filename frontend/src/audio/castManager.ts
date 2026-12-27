import { RepeatMode, Track } from '../types';
import { AudioQuality, getAbsoluteAudioProxyUrl } from '../services/api';

const CAST_SDK_URL = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
const DEFAULT_MEDIA_RECEIVER_ID = 'CC1AD845';
const MAX_CAST_QUEUE_ITEMS = 25;

declare global {
  interface Window {
    __onGCastApiAvailable?: (isAvailable: boolean) => void;
    cast?: any;
    chrome?: any;
  }
}

export interface CastPlaybackUpdate {
  currentTime: number;
  duration: number;
  isPlaying: boolean;
  isBuffering: boolean;
  trackId?: string;
  title?: string;
  artist?: string;
  thumbnail?: string;
}

export interface CastManagerEvents {
  onAvailabilityChange: (info: {
    sdkReady: boolean;
    hasDevices: boolean;
    isConnecting: boolean;
    isConnected: boolean;
    deviceName: string | null;
  }) => void;
  onSessionChange: (connected: boolean, deviceName: string | null) => void;
  onPlaybackUpdate: (update: CastPlaybackUpdate) => void;
  onError: (message: string) => void;
}

export interface CastQueueOptions {
  quality: AudioQuality;
  enableFallbackMirror: boolean;
  preferFallbackMirror: boolean;
  repeatMode: RepeatMode;
}

function isSafariOrIOS(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  if (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1) return true;
  return /Safari/.test(ua) && !/Chrome|Chromium|Edg|OPR|Android/.test(ua);
}

function mapRepeatMode(repeatMode: RepeatMode): string {
  const chromeRepeat = window.chrome?.cast?.media?.RepeatMode;
  if (repeatMode === 'all') return chromeRepeat?.ALL || 'REPEAT_ALL';
  if (repeatMode === 'one') return chromeRepeat?.SINGLE || 'REPEAT_SINGLE';
  return chromeRepeat?.OFF || 'REPEAT_OFF';
}

function buildQueueSlice(tracks: Track[], startIndex: number, repeatMode: RepeatMode): Track[] {
  if (tracks.length === 0) return [];
  const safeStart = Math.max(0, Math.min(startIndex, tracks.length - 1));
  if (repeatMode === 'all') {
    return [...tracks.slice(safeStart), ...tracks.slice(0, safeStart)].slice(0, MAX_CAST_QUEUE_ITEMS);
  }
  return tracks.slice(safeStart, safeStart + MAX_CAST_QUEUE_ITEMS);
}

function formatCastError(err: any): string {
  if (!err) return 'unknown error';
  if (typeof err === 'string') return err;
  return err.code || err.description || err.message || 'unknown error';
}

export class CastManager {
  private events: CastManagerEvents;
  private initialized = false;
  private sdkReady = false;
  private hasDevices = false;
  private isConnecting = false;
  private isConnectedState = false;
  private deviceName: string | null = null;
  private loadSeq = 0;

  private player: any = null;
  private controller: any = null;
  private lastKnownTime = 0;
  private lastIdleErrorKey: string | null = null;

  constructor(events: CastManagerEvents) {
    this.events = events;
    this.init();
  }

  public updateEvents(events: CastManagerEvents): void {
    this.events = events;
  }

  public isSdkReady(): boolean {
    return this.sdkReady;
  }

  public isConnected(): boolean {
    return this.isConnectedState;
  }

  public getDeviceName(): string | null {
    return this.deviceName;
  }

  public getLastKnownTime(): number {
    return this.lastKnownTime;
  }

  private emitAvailability(): void {
    this.events.onAvailabilityChange({
      sdkReady: this.sdkReady,
      hasDevices: this.hasDevices,
      isConnecting: this.isConnecting,
      isConnected: this.isConnectedState,
      deviceName: this.deviceName,
    });
  }

  private init(): void {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (this.initialized) return;
    // Google Cast Web Sender SDK is not supported in Safari/iOS WebKit (AirPlay handles those).
    if (isSafariOrIOS()) return;

    this.initialized = true;

    const prevCallback = window.__onGCastApiAvailable;
    window.__onGCastApiAvailable = (isAvailable: boolean) => {
      if (typeof prevCallback === 'function') {
        try {
          prevCallback(isAvailable);
        } catch {}
      }
      if (isAvailable) {
        this.setupCastContext();
      }
    };

    if (window.cast?.framework?.CastContext) {
      this.setupCastContext();
      return;
    }

    if (!document.querySelector(`script[src="${CAST_SDK_URL}"]`)) {
      const script = document.createElement('script');
      script.src = CAST_SDK_URL;
      script.async = true;
      script.onerror = () => {
        // Blocked by adblocker or offline — fail silently without disturbing local playback
      };
      document.head.appendChild(script);
    }
  }

  private setupCastContext(): void {
    const framework = window.cast?.framework;
    const chromeCast = window.chrome?.cast;
    if (!framework || !chromeCast || this.sdkReady) return;

    try {
      const context = framework.CastContext.getInstance();
      const receiverId =
        chromeCast.media?.DEFAULT_MEDIA_RECEIVER_APP_ID || DEFAULT_MEDIA_RECEIVER_ID;

      context.setOptions({
        receiverApplicationId: receiverId,
        autoJoinPolicy: chromeCast.AutoJoinPolicy?.ORIGIN_SCOPED || 'origin_scoped',
        resumeSavedSession: true,
      });

      this.sdkReady = true;

      const handleCastState = (state: string) => {
        const CastState = framework.CastState;
        this.hasDevices = state !== CastState.NO_DEVICES_AVAILABLE;
        this.isConnecting = state === CastState.CONNECTING;
        const connected = state === CastState.CONNECTED;
        const wasConnected = this.isConnectedState;
        this.isConnectedState = connected;
        this.deviceName = connected ? this.readDeviceName(context) : null;

        this.emitAvailability();

        if (connected !== wasConnected) {
          if (!connected) {
            this.lastIdleErrorKey = null;
          }
          this.events.onSessionChange(connected, this.deviceName);
          if (connected) {
            this.emitPlaybackSnapshot();
          }
        }
      };

      context.addEventListener(
        framework.CastContextEventType.CAST_STATE_CHANGED,
        (event: any) => {
          handleCastState(event.castState);
        }
      );

      this.player = new framework.RemotePlayer();
      this.controller = new framework.RemotePlayerController(this.player);

      const EventType = framework.RemotePlayerEventType;
      const syncHandler = () => {
        if (!this.isConnectedState) return;
        this.emitPlaybackSnapshot();
      };

      this.controller.addEventListener(EventType.IS_CONNECTED_CHANGED, syncHandler);
      this.controller.addEventListener(EventType.IS_PAUSED_CHANGED, syncHandler);
      this.controller.addEventListener(EventType.PLAYER_STATE_CHANGED, syncHandler);
      this.controller.addEventListener(EventType.CURRENT_TIME_CHANGED, syncHandler);
      this.controller.addEventListener(EventType.DURATION_CHANGED, syncHandler);
      this.controller.addEventListener(EventType.MEDIA_INFO_CHANGED, syncHandler);

      handleCastState(context.getCastState());
    } catch (err) {
      console.warn('Google Cast initialization failed:', err);
    }
  }

  private readDeviceName(context: any): string | null {
    try {
      const session = context.getCurrentSession();
      return session?.getCastDevice?.()?.friendlyName || 'TV / Speaker';
    } catch {
      return 'TV / Speaker';
    }
  }

  private emitPlaybackSnapshot(): void {
    if (!this.player) return;

    const currentTime =
      typeof this.player.currentTime === 'number' && Number.isFinite(this.player.currentTime)
        ? Math.max(0, this.player.currentTime)
        : 0;
    const duration =
      typeof this.player.duration === 'number' && Number.isFinite(this.player.duration)
        ? Math.max(0, this.player.duration)
        : 0;

    this.lastKnownTime = currentTime;

    const playerState = String(this.player.playerState || '').toUpperCase();
    const isBuffering = playerState === 'BUFFERING' || playerState === 'LOADING';
    const isPlaying =
      !this.player.isPaused && (playerState === 'PLAYING' || playerState === 'BUFFERING');

    const mediaInfo = this.player.mediaInfo;
    const customData = mediaInfo?.customData || {};
    const metadata = mediaInfo?.metadata || {};
    const firstImage = Array.isArray(metadata.images) ? metadata.images[0]?.url : undefined;
    const trackId = typeof customData.trackId === 'string' ? customData.trackId : undefined;

    try {
      const context = window.cast?.framework?.CastContext?.getInstance?.();
      const mediaSession = context?.getCurrentSession?.()?.getMediaSession?.();
      const idleReason = String(mediaSession?.idleReason || '').toUpperCase();
      if (playerState === 'IDLE' && idleReason === 'ERROR') {
        const key = `${trackId || 'unknown'}|${this.loadSeq}`;
        if (this.lastIdleErrorKey !== key) {
          this.lastIdleErrorKey = key;
          this.events.onError('TV could not load this audio stream. Try skipping to another track.');
        }
      } else if (playerState === 'PLAYING') {
        this.lastIdleErrorKey = null;
      }
    } catch {}

    this.events.onPlaybackUpdate({
      currentTime,
      duration,
      isPlaying,
      isBuffering,
      trackId,
      title: metadata.title || customData.title,
      artist: metadata.artist || customData.artist,
      thumbnail: firstImage || customData.thumbnail,
    });
  }

  public async requestSession(): Promise<boolean> {
    const context = window.cast?.framework?.CastContext?.getInstance?.();
    if (!context) {
      this.events.onError('Google Cast is unavailable in this browser.');
      return false;
    }

    try {
      await context.requestSession();
      return true;
    } catch (err: any) {
      // 'cancel' fires naturally when the user closes the device picker without choosing a TV
      if (err === 'cancel' || err?.code === 'cancel') {
        return false;
      }
      if (err === 'receiver_unavailable' || err?.code === 'receiver_unavailable') {
        this.events.onError('No Google Cast TVs or speakers found on this Wi-Fi network.');
        return false;
      }
      this.events.onError('Could not connect to Cast device.');
      return false;
    }
  }

  public stopSession(): void {
    try {
      const context = window.cast?.framework?.CastContext?.getInstance?.();
      context?.endCurrentSession?.(true);
    } catch {}
  }

  private buildMediaInfo(track: Track, url: string, mimeType: string): any {
    const chromeCast = window.chrome.cast;
    const mediaInfo = new chromeCast.media.MediaInfo(url, mimeType || 'audio/mp4');
    mediaInfo.contentUrl = url;
    mediaInfo.streamType = chromeCast.media.StreamType.BUFFERED;
    if (track.durationSeconds && track.durationSeconds > 0) {
      mediaInfo.duration = track.durationSeconds;
    }

    const metadata = new chromeCast.media.MusicTrackMediaMetadata();
    metadata.metadataType = chromeCast.media.MetadataType.MUSIC_TRACK;
    metadata.title = track.title;
    metadata.artist = track.artist;
    if (track.album) {
      metadata.albumName = track.album;
    }
    if (track.thumbnail && /^https:\/\//i.test(track.thumbnail)) {
      metadata.images = [new chromeCast.Image(track.thumbnail)];
    }
    mediaInfo.metadata = metadata;
    mediaInfo.customData = {
      trackId: track.id,
      title: track.title,
      artist: track.artist,
      thumbnail: track.thumbnail,
    };
    return mediaInfo;
  }

  private buildCastTrackUrl(track: Track, options: CastQueueOptions): string {
    // Always route Cast TV playback through our backend proxy (?proxy=1) so the receiver gets
    // clean CORS headers (OPTIONS -> 204, no conflicting Allow-Credentials) and no 302 hops.
    // Direct aac.saavncdn.com returns 403 on CORS OPTIONS preflight with Range headers.
    return getAbsoluteAudioProxyUrl(track.id, {
      quality: options.quality,
      title: track.title,
      artist: track.artist,
      durationSeconds: track.durationSeconds,
      enableFallbackMirror: options.enableFallbackMirror,
      preferFallbackMirror: options.preferFallbackMirror,
      proxy: true,
    });
  }

  public async loadQueue(
    tracks: Track[],
    startIndex: number,
    startTimeSeconds: number,
    options: CastQueueOptions
  ): Promise<void> {
    const context = window.cast?.framework?.CastContext?.getInstance?.();
    const session = context?.getCurrentSession?.();
    const chromeCast = window.chrome?.cast;
    if (!session || !chromeCast || tracks.length === 0) return;

    const seq = ++this.loadSeq;
    this.lastIdleErrorKey = null;
    const slice = buildQueueSlice(tracks, startIndex, options.repeatMode);
    if (slice.length === 0) return;

    const startTime = startTimeSeconds > 0 ? startTimeSeconds : 0;
    const activeMedia = this.buildMediaInfo(
      slice[0],
      this.buildCastTrackUrl(slice[0], options),
      'audio/mp4'
    );

    const loadSingle = async (): Promise<void> => {
      if (seq !== this.loadSeq || !this.isConnectedState) return;
      const singleReq = new chromeCast.media.LoadRequest(activeMedia);
      singleReq.autoplay = true;
      if (startTime > 0) {
        singleReq.currentTime = startTime;
      }
      try {
        await session.loadMedia(singleReq);
      } catch (err) {
        if (seq !== this.loadSeq) return;
        console.warn('Cast loadMedia failed:', err);
        this.events.onError(`Failed to cast track (${formatCastError(err)}).`);
      }
    };

    // Prefer CAF v3 session.loadMedia with queueData when queuing multiple tracks;
    // fall back to a clean single-track LoadRequest if the TV rejects queueData.
    if (slice.length > 1 && chromeCast.media.QueueData && chromeCast.media.QueueItem) {
      const items = slice.map((track, idx) => {
        const media =
          idx === 0
            ? activeMedia
            : this.buildMediaInfo(track, this.buildCastTrackUrl(track, options), 'audio/mp4');
        const item = new chromeCast.media.QueueItem(media);
        item.autoplay = true;
        item.preloadTime = 10;
        if (idx === 0 && startTime > 0) {
          item.startTime = startTime;
        }
        return item;
      });

      const queueData = new chromeCast.media.QueueData();
      queueData.items = items;
      queueData.startIndex = 0;
      queueData.repeatMode = mapRepeatMode(options.repeatMode);

      const loadReq = new chromeCast.media.LoadRequest(activeMedia);
      loadReq.autoplay = true;
      if (startTime > 0) {
        loadReq.currentTime = startTime;
      }
      loadReq.queueData = queueData;

      try {
        await session.loadMedia(loadReq);
        return;
      } catch (err) {
        if (seq !== this.loadSeq || !this.isConnectedState) return;
        console.warn('Cast queue loadMedia failed, retrying single track:', err);
      }
    }

    await loadSingle();
  }

  public play(): void {
    if (!this.player || !this.controller || !this.isConnectedState) return;
    if (this.player.isPaused) {
      this.controller.playOrPause();
    }
  }

  public pause(): void {
    if (!this.player || !this.controller || !this.isConnectedState) return;
    if (!this.player.isPaused) {
      this.controller.playOrPause();
    }
  }

  public seek(seconds: number): void {
    if (!this.player || !this.controller || !this.isConnectedState) return;
    const dur =
      typeof this.player.duration === 'number' && this.player.duration > 0
        ? this.player.duration
        : seconds;
    const target = Math.max(0, Math.min(seconds, dur));
    this.player.currentTime = target;
    this.lastKnownTime = target;
    this.controller.seek();
  }

  public setVolume(volume: number): void {
    if (!this.player || !this.controller || !this.isConnectedState) return;
    if (!this.player.canControlVolume) return;
    const clamped = Math.max(0, Math.min(1, volume));
    this.player.volumeLevel = clamped;
    this.controller.setVolumeLevel();
  }

  public destroy(): void {
    this.loadSeq++;
  }
}

let castManagerInstance: CastManager | null = null;

export function getCastManager(events: CastManagerEvents): CastManager {
  if (!castManagerInstance) {
    castManagerInstance = new CastManager(events);
  } else {
    castManagerInstance.updateEvents(events);
  }
  return castManagerInstance;
}
