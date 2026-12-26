import { PlaybackEngineMode } from '../types';
import { AudioQuality, prefetchTrackStream } from '../services/api';
import { Html5AudioEngine } from './Html5AudioEngine';
import { ensurePlaybackAudioSession } from './mediaSession';

export interface PlayerEngineEvents {
  onTimeUpdate: (currentTime: number, duration: number) => void;
  onEnded: () => void;
  onTrackNearEnd: () => void;
  onPlayStateChange: (isPlaying: boolean, isBuffering: boolean) => void;
  onError: (error: string) => void;
  onDurationChange?: (duration: number) => void;
  onEngineModeChange?: (activeEngine: 'html5' | 'youtube', reason?: string) => void;
  onAutoplayBlocked?: (reason: string) => void;
}

declare global {
  interface Window {
    onYouTubeIframeAPIReady?: () => void;
    YT?: any;
  }
}

let engineInstance: PlayerEngine | null = null;

export function getPlayerEngine(events: PlayerEngineEvents): PlayerEngine {
  if (!engineInstance) {
    engineInstance = new PlayerEngine(events);
  } else {
    engineInstance.updateEvents(events);
  }
  return engineInstance;
}

export class PlayerEngine {
  private html5: Html5AudioEngine;
  private playerA: any = null;
  private playerB: any = null;
  private activeChannel: 'A' | 'B' = 'A';

  private mode: PlaybackEngineMode = 'auto';
  private activeEngine: 'html5' | 'youtube' = 'html5';
  private audioQuality: AudioQuality = 'high';
  private enableFallbackMirror = true;
  private preferFallbackMirror = false;
  private currentVideoId: string | null = null;
  private playSeq = 0;

  private events: PlayerEngineEvents;
  private crossfadeDuration = 4; // seconds
  private currentVolume = 0.85; // 0 to 1
  private isNearEndDispatched = false;
  private isFading = false;
  private timeUpdateTimer: ReturnType<typeof setInterval> | null = null;
  private fadeTimer: ReturnType<typeof setInterval> | null = null;
  private autoplayWatchdog: ReturnType<typeof setTimeout> | null = null;
  private pendingTrackId: string | null = null;
  private pendingEnableCrossfade = false;

  constructor(events: PlayerEngineEvents) {
    this.events = events;
    this.html5 = new Html5AudioEngine({
      onTimeUpdate: (cur, dur) => {
        if (this.activeEngine === 'html5') {
          this.events.onTimeUpdate(cur, dur);
        }
      },
      onDurationChange: (dur) => {
        if (this.activeEngine === 'html5') {
          this.events.onDurationChange?.(dur);
        }
      },
      onEnded: () => {
        if (this.activeEngine === 'html5') {
          this.events.onEnded();
        }
      },
      onTrackNearEnd: () => {
        if (this.activeEngine === 'html5') {
          this.events.onTrackNearEnd();
        }
      },
      onPlayStateChange: (playing, buffering) => {
        if (this.activeEngine === 'html5') {
          this.events.onPlayStateChange(playing, buffering);
        }
      },
      onAutoplayBlocked: (videoId, reason) => {
        if (this.activeEngine === 'html5' && videoId === this.currentVideoId) {
          this.events.onAutoplayBlocked?.(reason);
        }
      },
      onFallbackRequired: (videoId, reason) => {
        if (this.activeEngine !== 'html5' || videoId !== this.currentVideoId) return;
        if (this.mode === 'html5') {
          this.events.onPlayStateChange(false, false);
          this.events.onError(reason);
          return;
        }
        // Automatic fallback to YouTube IFrame embed (may require tap on mobile if gesture expired)
        this.switchToYouTubeFallback(videoId, reason);
      },
    });
    this.initYouTubeApi();
  }

  public updateEvents(events: PlayerEngineEvents): void {
    this.events = events;
  }

  public setMode(mode: PlaybackEngineMode): void {
    this.mode = mode;
    if (mode === 'html5' && this.activeEngine === 'youtube') {
      this.stopYouTube();
      this.setActiveEngine('html5');
    } else if (mode === 'youtube' && this.activeEngine === 'html5') {
      this.html5.stop();
      this.setActiveEngine('youtube');
    }
  }

  public setAudioQuality(quality: AudioQuality): void {
    this.audioQuality = quality;
    this.html5.setAudioQuality(quality);
  }

  public setFallbackMirrorOptions(enableFallbackMirror: boolean, preferFallbackMirror: boolean): void {
    this.enableFallbackMirror = enableFallbackMirror;
    this.preferFallbackMirror = preferFallbackMirror;
    this.html5.setFallbackMirrorOptions(enableFallbackMirror, preferFallbackMirror);
  }

  public getActiveEngine(): 'html5' | 'youtube' {
    return this.activeEngine;
  }

  public prefetchNext(
    videoId: string,
    hints?: { title?: string; artist?: string; durationSeconds?: number }
  ): void {
    if (!videoId || this.mode === 'youtube') return;
    prefetchTrackStream(videoId, {
      quality: this.audioQuality,
      title: hints?.title,
      artist: hints?.artist,
      durationSeconds: hints?.durationSeconds,
      enableFallbackMirror: this.enableFallbackMirror,
      preferFallbackMirror: this.preferFallbackMirror,
    });
  }

  private setActiveEngine(next: 'html5' | 'youtube', reason?: string): void {
    const changed = this.activeEngine !== next || Boolean(reason);
    this.activeEngine = next;
    if (next === 'youtube') {
      this.startYouTubeTimeUpdater();
    } else {
      this.stopYouTubeTimeUpdater();
    }
    if (changed) {
      this.events.onEngineModeChange?.(next, reason);
    }
  }

  private clearAutoplayWatchdog(): void {
    if (this.autoplayWatchdog) {
      clearTimeout(this.autoplayWatchdog);
      this.autoplayWatchdog = null;
    }
  }

  private switchToYouTubeFallback(videoId: string, reason: string): void {
    this.html5.stop();
    this.setActiveEngine('youtube', reason);
    const seq = ++this.playSeq;
    this.playYouTubeTrack(videoId, false);

    // Async fallback happens after the user gesture may have expired on mobile browsers
    this.clearAutoplayWatchdog();
    this.autoplayWatchdog = setTimeout(() => {
      if (seq !== this.playSeq || this.activeEngine !== 'youtube' || this.currentVideoId !== videoId) {
        return;
      }
      const yt = this.getActiveYouTubePlayer();
      let state = -1;
      try {
        if (yt && typeof yt.getPlayerState === 'function') {
          state = yt.getPlayerState();
        }
      } catch {}
      if (state !== 1 && state !== 3) {
        this.events.onPlayStateChange(false, false);
        this.events.onAutoplayBlocked?.('Embed playback needs a tap to start on this device.');
      }
    }, 3500);
  }

  private initYouTubeApi(): void {
    if (typeof window === 'undefined') return;

    const setupPlayers = () => {
      this.createPlayers();
    };

    if (window.YT && window.YT.Player) {
      setupPlayers();
    } else {
      const prevCallback = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        if (prevCallback) prevCallback();
        setupPlayers();
      };
    }
  }

  private createPlayers(): void {
    if (!window.YT || !window.YT.Player) return;

    const slotA = document.getElementById('yt-player-slot-a');
    const slotB = document.getElementById('yt-player-slot-b');
    if (!slotA || !slotB) return;

    const config = (channel: 'A' | 'B') => ({
      height: '200',
      width: '200',
      playerVars: {
        autoplay: 0,
        controls: 0,
        disablekb: 1,
        enablejsapi: 1,
        fs: 0,
        modestbranding: 1,
        playsinline: 1,
        rel: 0,
        iv_load_policy: 3,
      },
      events: {
        onReady: (e: any) => {
          if (channel === 'A') {
            this.playerA = e.target;
          } else {
            this.playerB = e.target;
          }

          try {
            if (typeof e.target?.setVolume === 'function') {
              e.target.setVolume(Math.round(this.currentVolume * 100));
            }
          } catch {}

          if (this.pendingTrackId && this.activeEngine === 'youtube') {
            const id = this.pendingTrackId;
            const xfade = this.pendingEnableCrossfade;
            this.pendingTrackId = null;
            this.playYouTubeTrack(id, xfade);
          }
        },
        onStateChange: (event: any) => {
          this.handleYouTubeStateChange(channel, event.data);
        },
        onError: (event: any) => {
          if (this.activeEngine !== 'youtube') return;
          if (event.data === 150 || event.data === 101) {
            this.events.onError('This track restricts embedded playback. Skipping to next track...');
            setTimeout(() => {
              if (this.activeEngine === 'youtube') {
                this.events.onEnded();
              }
            }, 1200);
          } else if (event.data !== 2) {
            this.events.onError(`Playback error (code ${event.data})`);
          }
        },
      },
    });

    try {
      if (!this.playerA) {
        this.playerA = new window.YT.Player('yt-player-slot-a', config('A'));
      }
      if (!this.playerB) {
        this.playerB = new window.YT.Player('yt-player-slot-b', config('B'));
      }
    } catch (e) {
      console.error('Error instantiating YT.Player:', e);
    }
  }

  private handleYouTubeStateChange(channel: 'A' | 'B', state: number): void {
    if (this.activeEngine !== 'youtube') return;
    if (this.activeChannel !== channel && !this.isFading) return;

    // YT.PlayerState: 0 (ENDED), 1 (PLAYING), 2 (PAUSED), 3 (BUFFERING)
    switch (state) {
      case 0: // ENDED
        this.clearAutoplayWatchdog();
        if (this.activeChannel === channel && !this.isFading) {
          this.events.onEnded();
        }
        break;
      case 1: // PLAYING
        this.clearAutoplayWatchdog();
        if (this.activeChannel === channel) {
          this.events.onPlayStateChange(true, false);
        }
        break;
      case 2: // PAUSED
        if (this.activeChannel === channel && !this.isFading) {
          this.events.onPlayStateChange(false, false);
        }
        break;
      case 3: // BUFFERING
        this.clearAutoplayWatchdog();
        if (this.activeChannel === channel) {
          this.events.onPlayStateChange(true, true);
        }
        break;
    }
  }

  private startYouTubeTimeUpdater(): void {
    if (this.timeUpdateTimer) return;
    this.timeUpdateTimer = setInterval(() => {
      if (this.activeEngine !== 'youtube') return;
      const activePlayer = this.getActiveYouTubePlayer();
      if (!activePlayer || typeof activePlayer.getCurrentTime !== 'function') return;

      try {
        const cur = activePlayer.getCurrentTime() || 0;
        const dur = activePlayer.getDuration() || 0;
        this.events.onTimeUpdate(cur, dur);

        const triggerTime = Math.max(1, this.crossfadeDuration + 1);
        if (dur > 0 && dur - cur <= triggerTime && !this.isNearEndDispatched && !this.isFading) {
          this.isNearEndDispatched = true;
          this.events.onTrackNearEnd();
        }
      } catch {
        // Player not ready
      }
    }, 200);
  }

  private stopYouTubeTimeUpdater(): void {
    if (this.timeUpdateTimer) {
      clearInterval(this.timeUpdateTimer);
      this.timeUpdateTimer = null;
    }
  }

  private stopYouTube(): void {
    this.pendingTrackId = null;
    this.clearAutoplayWatchdog();
    this.stopYouTubeTimeUpdater();
    if (this.fadeTimer) {
      clearInterval(this.fadeTimer);
      this.fadeTimer = null;
      this.isFading = false;
    }
    try {
      if (typeof this.playerA?.stopVideo === 'function') this.playerA.stopVideo();
      if (typeof this.playerB?.stopVideo === 'function') this.playerB.stopVideo();
    } catch {}
  }

  private getActiveYouTubePlayer(): any {
    return this.activeChannel === 'A' ? this.playerA : this.playerB;
  }

  public unlock(): void {
    ensurePlaybackAudioSession();
    this.html5.unlock();
    if (this.activeEngine === 'youtube') {
      const active = this.getActiveYouTubePlayer();
      if (active && typeof active.playVideo === 'function') {
        try {
          active.playVideo();
        } catch {}
      }
    }
  }

  public setCrossfadeDuration(seconds: number): void {
    this.crossfadeDuration = Math.max(0, Math.min(12, seconds));
    this.html5.setCrossfadeDuration(this.crossfadeDuration);
  }

  public setVolume(volume: number): void {
    const vol = Math.max(0, Math.min(1, volume));
    this.currentVolume = vol;
    this.html5.setVolume(vol);

    const ytVol = Math.round(vol * 100);
    try {
      if (typeof this.playerA?.setVolume === 'function') this.playerA.setVolume(ytVol);
      if (typeof this.playerB?.setVolume === 'function') this.playerB.setVolume(ytVol);
    } catch {}
  }

  public async playTrack(
    videoId: string,
    enableCrossfade = false,
    hints?: { title?: string; artist?: string; durationSeconds?: number }
  ): Promise<void> {
    this.currentVideoId = videoId;
    this.playSeq++;
    this.clearAutoplayWatchdog();

    if (this.mode === 'youtube') {
      this.html5.stop();
      this.setActiveEngine('youtube');
      this.playYouTubeTrack(videoId, enableCrossfade);
      return;
    }

    // 'auto' or 'html5': start native HTML5 <audio> synchronously inside user gesture
    this.stopYouTube();
    this.setActiveEngine('html5');
    this.html5.playTrack(videoId, { enableCrossfade, quality: this.audioQuality, hints });
  }

  private playYouTubeTrack(videoId: string, enableCrossfade = false): void {
    if (this.fadeTimer) {
      clearInterval(this.fadeTimer);
      this.fadeTimer = null;
      this.isFading = false;
    }

    const currentChannel = this.activeChannel;
    const otherChannel = currentChannel === 'A' ? 'B' : 'A';
    const activePlayer = this.getActiveYouTubePlayer();
    const otherPlayer = otherChannel === 'A' ? this.playerA : this.playerB;

    let isOldPlaying = false;
    try {
      isOldPlaying =
        activePlayer &&
        typeof activePlayer.getPlayerState === 'function' &&
        activePlayer.getPlayerState() === 1;
    } catch {}

    const shouldCrossfade =
      enableCrossfade &&
      this.crossfadeDuration > 0 &&
      isOldPlaying &&
      otherPlayer &&
      typeof otherPlayer.loadVideoById === 'function';

    if (shouldCrossfade) {
      this.isFading = true;
      this.activeChannel = otherChannel;
      this.isNearEndDispatched = false;

      const targetVol = Math.round(this.currentVolume * 100);
      try {
        if (typeof otherPlayer.setVolume === 'function') otherPlayer.setVolume(0);
        otherPlayer.loadVideoById(videoId, 0);
        otherPlayer.playVideo();
      } catch (e) {
        console.error('Crossfade loadVideoById error:', e);
      }

      const startTime = Date.now();
      const fadeMs = this.crossfadeDuration * 1000;

      this.fadeTimer = setInterval(() => {
        const elapsed = Date.now() - startTime;
        const progress = Math.min(1, elapsed / fadeMs);
        const oldVol = Math.round(targetVol * (1 - progress));
        const newVol = Math.round(targetVol * progress);

        try {
          if (typeof activePlayer?.setVolume === 'function') activePlayer.setVolume(oldVol);
          if (typeof otherPlayer?.setVolume === 'function') otherPlayer.setVolume(newVol);
        } catch {}

        if (progress >= 1) {
          if (this.fadeTimer) clearInterval(this.fadeTimer);
          this.fadeTimer = null;
          this.isFading = false;
          try {
            activePlayer?.stopVideo();
            if (typeof activePlayer?.setVolume === 'function') activePlayer.setVolume(targetVol);
          } catch {}
        }
      }, 50);
      return;
    }

    let targetChannel: 'A' | 'B' = currentChannel;
    let targetPlayer = activePlayer;
    const isActiveReady = activePlayer && typeof activePlayer.loadVideoById === 'function';
    const isOtherReady = otherPlayer && typeof otherPlayer.loadVideoById === 'function';

    if (!isActiveReady && isOtherReady) {
      targetChannel = otherChannel;
      targetPlayer = otherPlayer;
    }

    if (!targetPlayer || typeof targetPlayer.loadVideoById !== 'function') {
      this.pendingTrackId = videoId;
      this.pendingEnableCrossfade = enableCrossfade;
      if (!this.playerA || !this.playerB) {
        this.createPlayers();
      }
      return;
    }

    this.activeChannel = targetChannel;
    this.isNearEndDispatched = false;

    const inactivePlayer = targetChannel === 'A' ? this.playerB : this.playerA;
    try {
      if (typeof inactivePlayer?.stopVideo === 'function') {
        inactivePlayer.stopVideo();
      }
    } catch {}

    const targetVol = Math.round(this.currentVolume * 100);
    try {
      if (typeof targetPlayer.setVolume === 'function') {
        targetPlayer.setVolume(targetVol);
      }
      targetPlayer.loadVideoById(videoId, 0);
      targetPlayer.playVideo();
    } catch (e) {
      console.error('Error starting video playback:', e);
    }
  }

  public pause(): void {
    this.clearAutoplayWatchdog();
    if (this.activeEngine === 'html5') {
      this.html5.pause();
      return;
    }
    const active = this.getActiveYouTubePlayer();
    if (active && typeof active.pauseVideo === 'function') {
      active.pauseVideo();
    }
  }

  public resume(): void {
    ensurePlaybackAudioSession();
    this.clearAutoplayWatchdog();
    if (this.activeEngine === 'html5') {
      this.html5.resume();
      return;
    }
    const active = this.getActiveYouTubePlayer();
    if (active && typeof active.playVideo === 'function') {
      active.playVideo();
    }
  }

  public seek(seconds: number): void {
    if (this.activeEngine === 'html5') {
      this.html5.seek(seconds);
      return;
    }
    const active = this.getActiveYouTubePlayer();
    if (active && typeof active.seekTo === 'function') {
      active.seekTo(seconds, true);
      this.isNearEndDispatched = false;
    }
  }

  public getCurrentTime(): number {
    if (this.activeEngine === 'html5') {
      return this.html5.getCurrentTime();
    }
    const active = this.getActiveYouTubePlayer();
    if (active && typeof active.getCurrentTime === 'function') {
      return active.getCurrentTime() || 0;
    }
    return 0;
  }

  public getDuration(): number {
    if (this.activeEngine === 'html5') {
      return this.html5.getDuration();
    }
    const active = this.getActiveYouTubePlayer();
    if (active && typeof active.getDuration === 'function') {
      return active.getDuration() || 0;
    }
    return 0;
  }

  public destroy(): void {
    this.clearAutoplayWatchdog();
    this.stopYouTubeTimeUpdater();
    if (this.fadeTimer) clearInterval(this.fadeTimer);
    this.html5.destroy();
    try {
      this.playerA?.destroy();
      this.playerB?.destroy();
    } catch {}
  }
}
