import { AudioQuality, prefetchTrackStream } from '../services/api';
import { Html5AudioEngine, Html5TrackHints } from './Html5AudioEngine';
import { ensurePlaybackAudioSession } from './mediaSession';

export interface PlayerEngineEvents {
  onTimeUpdate: (currentTime: number, duration: number) => void;
  onEnded: () => void;
  onTrackNearEnd: () => void;
  onPlayStateChange: (isPlaying: boolean, isBuffering: boolean) => void;
  onError: (error: string) => void;
  onDurationChange?: (duration: number) => void;
  onAutoplayBlocked?: (reason: string) => void;
  onAirPlayStateChange?: (info: { supported: boolean; available: boolean; active: boolean }) => void;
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
  private audioQuality: AudioQuality = 'high';
  private enableFallbackMirror = true;
  private preferFallbackMirror = false;
  private currentVideoId: string | null = null;
  private events: PlayerEngineEvents;

  constructor(events: PlayerEngineEvents) {
    this.events = events;
    this.html5 = new Html5AudioEngine({
      onTimeUpdate: (cur, dur) => {
        this.events.onTimeUpdate(cur, dur);
      },
      onDurationChange: (dur) => {
        this.events.onDurationChange?.(dur);
      },
      onEnded: () => {
        this.events.onEnded();
      },
      onTrackNearEnd: () => {
        this.events.onTrackNearEnd();
      },
      onPlayStateChange: (playing, buffering) => {
        this.events.onPlayStateChange(playing, buffering);
      },
      onAutoplayBlocked: (videoId, reason) => {
        if (videoId === this.currentVideoId) {
          this.events.onAutoplayBlocked?.(reason);
        }
      },
      onError: (videoId, reason) => {
        if (videoId !== this.currentVideoId) return;
        this.events.onPlayStateChange(false, false);
        this.events.onError(reason);
      },
      onAirPlayStateChange: (info) => {
        this.events.onAirPlayStateChange?.(info);
      },
    });
  }

  public updateEvents(events: PlayerEngineEvents): void {
    this.events = events;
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

  public prefetchNext(videoId: string, hints?: Html5TrackHints): void {
    if (!videoId) return;
    prefetchTrackStream(videoId, {
      quality: this.audioQuality,
      title: hints?.title,
      artist: hints?.artist,
      durationSeconds: hints?.durationSeconds,
      enableFallbackMirror: this.enableFallbackMirror,
      preferFallbackMirror: this.preferFallbackMirror,
    });
  }

  public unlock(): void {
    ensurePlaybackAudioSession();
    this.html5.unlock();
  }

  public getAirPlayState(): { supported: boolean; available: boolean; active: boolean } {
    return this.html5.getAirPlayState();
  }

  public promptAirPlay(): boolean {
    return this.html5.promptAirPlay();
  }

  public setCrossfadeDuration(seconds: number): void {
    this.html5.setCrossfadeDuration(seconds);
  }

  public setVolume(volume: number): void {
    this.html5.setVolume(volume);
  }

  public playTrack(
    videoId: string,
    enableCrossfade = false,
    hints?: Html5TrackHints
  ): void {
    this.currentVideoId = videoId;
    // Start native HTML5 <audio> synchronously inside the user gesture
    this.html5.playTrack(videoId, { enableCrossfade, quality: this.audioQuality, hints });
  }

  public pause(): void {
    this.html5.pause();
  }

  public resume(): void {
    ensurePlaybackAudioSession();
    this.html5.resume();
  }

  public seek(seconds: number): void {
    this.html5.seek(seconds);
  }

  public getCurrentTime(): number {
    return this.html5.getCurrentTime();
  }

  public getDuration(): number {
    return this.html5.getDuration();
  }

  public destroy(): void {
    this.html5.destroy();
  }
}
