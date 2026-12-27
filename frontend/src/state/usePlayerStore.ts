import { useState, useEffect, useRef } from 'react';
import { Track, LyricsData, RepeatMode, PlayerSettings } from '../types';
import { PlayerEngine, getPlayerEngine } from '../audio/PlayerEngine';
import { CastManager, getCastManager } from '../audio/castManager';
import { CastUIState } from '../components/CastButton';
import { getTrackMetadata, getTrackLyrics, getRelatedTracks, prefetchTrackStream } from '../services/api';
import {
  updateMediaSession,
  updatePlaybackState,
  updatePositionState,
  ensurePlaybackAudioSession,
} from '../audio/mediaSession';
import {
  addToHistory,
  getSavedSettings,
  saveSettings,
  toggleFavorite,
  isFavorite,
} from '../services/storage';

export function usePlayer() {
  const [settings, setSettings] = useState<PlayerSettings>(getSavedSettings);
  const [currentTrack, setCurrentTrack] = useState<Track | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [queue, setQueue] = useState<Track[]>([]);
  const [originalQueue, setOriginalQueue] = useState<Track[]>([]);
  const [currentIndex, setCurrentIndex] = useState(-1);
  const [isShuffle, setIsShuffle] = useState(false);
  const [repeatMode, setRepeatMode] = useState<RepeatMode>('off');
  const [lyrics, setLyrics] = useState<LyricsData | null>(null);
  const [isLyricsLoading, setIsLyricsLoading] = useState(false);
  const [isFav, setIsFav] = useState(false);

  // Playback diagnostics
  const [activeStreamSource, setActiveStreamSource] = useState<'youtube' | 'jiosaavn' | null>(null);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [needsTapToPlay, setNeedsTapToPlay] = useState(false);

  // Remote playback (Google Cast / AirPlay)
  const [castInfo, setCastInfo] = useState({
    sdkReady: false,
    hasDevices: false,
    isConnecting: false,
    isConnected: false,
    deviceName: null as string | null,
  });
  const [airPlayInfo, setAirPlayInfo] = useState({
    supported: false,
    available: false,
    active: false,
  });

  // UI state
  const [isFullPlayerOpen, setIsFullPlayerOpen] = useState(false);
  const [isQueueOpen, setIsQueueOpen] = useState(false);
  const [isLyricsOpen, setIsLyricsOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  const engineRef = useRef<PlayerEngine | null>(null);
  const castManagerRef = useRef<CastManager | null>(null);
  const isCastingRef = useRef(false);
  const wasAirPlayActiveRef = useRef(false);
  const queueRef = useRef<Track[]>([]);
  const currentIndexRef = useRef(-1);
  const repeatModeRef = useRef<RepeatMode>('off');
  const settingsRef = useRef<PlayerSettings>(settings);
  const currentTrackRef = useRef<Track | null>(null);
  const isPlayingRef = useRef(false);
  const prefetchedRadioForRef = useRef<string | null>(null);

  queueRef.current = queue;
  currentIndexRef.current = currentIndex;
  repeatModeRef.current = repeatMode;
  settingsRef.current = settings;
  currentTrackRef.current = currentTrack;
  isPlayingRef.current = isPlaying;

  // Initialize PlayerEngine & Google Cast sender
  useEffect(() => {
    const engine = getPlayerEngine({
      onTimeUpdate: (cur, dur) => {
        if (isCastingRef.current) return;
        setCurrentTime(cur);
        if (dur > 0) setDuration(dur);
        updatePositionState(dur, 1, cur, false);
      },
      onDurationChange: (dur) => {
        if (isCastingRef.current) return;
        if (dur > 0) {
          setDuration(dur);
          updatePositionState(dur, 1, engine.getCurrentTime(), true);
        }
      },
      onEnded: () => {
        if (isCastingRef.current) return;
        handleTrackEnded();
      },
      onTrackNearEnd: () => {
        if (isCastingRef.current) return;
        handleTrackNearEnd();
      },
      onPlayStateChange: (playing, buffering) => {
        if (isCastingRef.current) return;
        setIsPlaying(playing);
        setIsBuffering(buffering);
        if (playing && !buffering) {
          setNeedsTapToPlay(false);
        }
        updatePlaybackState(playing ? 'playing' : 'paused');
        updatePositionState(engine.getDuration(), 1, engine.getCurrentTime(), true);
      },
      onAutoplayBlocked: (reason) => {
        if (isCastingRef.current) return;
        setNeedsTapToPlay(true);
        setPlaybackError((prev) => prev || reason);
        setIsBuffering(false);
        setIsPlaying(false);
      },
      onError: (err) => {
        if (isCastingRef.current) return;
        console.error('Player engine error:', err);
        setIsBuffering(false);
        setPlaybackError(err);
      },
      onAirPlayStateChange: (info) => {
        const wasActive = wasAirPlayActiveRef.current;
        wasAirPlayActiveRef.current = info.active;
        setAirPlayInfo(info);
        if (info.active && !wasActive) {
          setIsLyricsOpen(true);
          setIsQueueOpen(false);
          if (currentTrackRef.current) {
            setIsFullPlayerOpen(true);
          }
        }
      },
    });

    engine.setVolume(settings.volume);
    engine.setCrossfadeDuration(settings.crossfadeDuration);
    engine.setAudioQuality(settings.audioQuality);
    engine.setFallbackMirrorOptions(settings.enableFallbackMirror, settings.preferFallbackMirror);
    setAirPlayInfo(engine.getAirPlayState());
    engineRef.current = engine;

    const castManager = getCastManager({
      onAvailabilityChange: (info) => {
        setCastInfo(info);
      },
      onSessionChange: (connected, _deviceName) => {
        const wasCasting = isCastingRef.current;
        isCastingRef.current = connected;

        if (connected && !wasCasting) {
          const resumePos = engine.getCurrentTime() || 0;
          engine.pause();
          setNeedsTapToPlay(false);
          setPlaybackError(null);
          setIsLyricsOpen(true);
          setIsQueueOpen(false);

          const activeTrack = currentTrackRef.current;
          if (activeTrack) {
            setIsFullPlayerOpen(true);
            const q = queueRef.current.length > 0 ? queueRef.current : [activeTrack];
            const idx = Math.max(
              0,
              currentIndexRef.current >= 0
                ? currentIndexRef.current
                : q.findIndex((t) => t.id === activeTrack.id)
            );
            setIsBuffering(true);
            castManager.loadQueue(q, idx, resumePos, {
              quality: settingsRef.current.audioQuality,
              enableFallbackMirror: settingsRef.current.enableFallbackMirror,
              preferFallbackMirror: settingsRef.current.preferFallbackMirror,
              repeatMode: repeatModeRef.current,
            });
          }
        } else if (!connected && wasCasting) {
          const lastTime = castManager.getLastKnownTime();
          setCurrentTime(lastTime);
          setIsPlaying(false);
          setIsBuffering(false);
          updatePlaybackState('paused');
        }
      },
      onPlaybackUpdate: (update) => {
        if (!isCastingRef.current) return;

        if (update.trackId && update.trackId !== currentTrackRef.current?.id) {
          const existingIdx = queueRef.current.findIndex((t) => t.id === update.trackId);
          if (existingIdx !== -1) {
            setCurrentIndex(existingIdx);
            setCurrentTrack(queueRef.current[existingIdx]);
          } else if (update.title) {
            const restored: Track = {
              id: update.trackId,
              title: update.title,
              artist: update.artist || '',
              thumbnail: update.thumbnail || '',
              durationSeconds: update.duration > 0 ? Math.round(update.duration) : undefined,
            };
            setCurrentTrack(restored);
            if (queueRef.current.length === 0) {
              setQueue([restored]);
              setCurrentIndex(0);
            }
          }
        }

        setCurrentTime(update.currentTime);
        if (update.duration > 0) setDuration(update.duration);
        setIsPlaying(update.isPlaying);
        setIsBuffering(update.isBuffering);
        updatePlaybackState(update.isPlaying ? 'playing' : 'paused');
        updatePositionState(update.duration, 1, update.currentTime, false);
      },
      onError: (message) => {
        setPlaybackError(message);
        setIsBuffering(false);
      },
    });
    castManagerRef.current = castManager;
  }, []);

  // Re-sync MediaSession position and iOS audio session when returning from background
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && engineRef.current) {
        if (isPlayingRef.current && !isCastingRef.current) {
          ensurePlaybackAudioSession();
        }
        if (!isCastingRef.current) {
          updatePositionState(
            engineRef.current.getDuration(),
            1,
            engineRef.current.getCurrentTime(),
            true
          );
        }
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, []);

  // Update MediaSession metadata & handlers
  useEffect(() => {
    updateMediaSession(currentTrack, {
      onPlay: () => resume(),
      onPause: () => pause(),
      onStop: () => pause(),
      onPrevious: () => previousTrack(),
      onNext: () => nextTrack(true),
      onSeek: (details) => {
        if (details.seekTime !== undefined) {
          seek(details.seekTime);
        }
      },
      onSeekBackward: (offset) => {
        const cur = engineRef.current?.getCurrentTime() || 0;
        seek(Math.max(0, cur - offset));
      },
      onSeekForward: (offset) => {
        const cur = engineRef.current?.getCurrentTime() || 0;
        const dur = engineRef.current?.getDuration() || 0;
        seek(dur > 0 ? Math.min(dur, cur + offset) : cur + offset);
      },
    });

    if (currentTrack) {
      isFavorite(currentTrack.id).then(setIsFav);
      addToHistory(currentTrack);
      loadLyrics(currentTrack);
    } else {
      setLyrics(null);
      setIsFav(false);
    }
  }, [currentTrack]);

  // Pre-fetch next track stream URL (and upcoming radio tracks when at end of queue)
  // so locked-screen 'ended' transitions execute synchronously without waiting on InnerTube.
  useEffect(() => {
    if (!currentTrack || !engineRef.current) return;

    if (currentIndex + 1 < queue.length) {
      const next = queue[currentIndex + 1];
      engineRef.current.prefetchNext(next.id, {
        title: next.title,
        artist: next.artist,
        durationSeconds: next.durationSeconds,
      });
      return;
    }

    if (repeatMode === 'all' && queue.length > 0) {
      const first = queue[0];
      engineRef.current.prefetchNext(first.id, {
        title: first.title,
        artist: first.artist,
        durationSeconds: first.durationSeconds,
      });
      return;
    }

    if (settings.autoQueueRadio && prefetchedRadioForRef.current !== currentTrack.id) {
      prefetchedRadioForRef.current = currentTrack.id;
      getRelatedTracks(currentTrack.id)
        .then((related) => {
          if (related.length === 0) return;
          const existingIds = new Set(queueRef.current.map((t) => t.id));
          const newTracks = related.filter((r) => !existingIds.has(r.id));
          if (newTracks.length > 0) {
            setQueue((prev) => {
              const prevIds = new Set(prev.map((t) => t.id));
              const additions = newTracks.filter((t) => !prevIds.has(t.id));
              return additions.length > 0 ? [...prev, ...additions] : prev;
            });
            const next = newTracks[0];
            engineRef.current?.prefetchNext(next.id, {
              title: next.title,
              artist: next.artist,
              durationSeconds: next.durationSeconds,
            });
          }
        })
        .catch(() => {});
    }
  }, [
    currentTrack?.id,
    queue,
    currentIndex,
    repeatMode,
    settings.autoQueueRadio,
    settings.audioQuality,
    settings.enableFallbackMirror,
    settings.preferFallbackMirror,
  ]);

  // Load lyrics helper
  const loadLyrics = async (track: Track) => {
    setIsLyricsLoading(true);
    try {
      const data = await getTrackLyrics(track.title, track.artist, track.durationSeconds);
      setLyrics(data);
    } catch (e) {
      console.warn('Lyrics load failed:', e);
      setLyrics({
        trackName: track.title,
        artistName: track.artist,
        instrumental: false,
        parsedLines: [],
        found: false,
      });
    } finally {
      setIsLyricsLoading(false);
    }
  };

  // Play a specific track (must stay synchronous before calling engineRef.playTrack to preserve gesture token)
  const playTrack = (
    track: Track,
    queueIndex?: number,
    enableCrossfade = false
  ) => {
    try {
      ensurePlaybackAudioSession();
      setNeedsTapToPlay(false);
      setPlaybackError(null);
      setActiveStreamSource(null);
      setIsBuffering(true);
      setCurrentTrack(track);
      setCurrentTime(0);
      setDuration(track.durationSeconds || 0);

      let nextQueue = queueRef.current;
      let nextIdx = 0;

      if (queueIndex !== undefined) {
        nextIdx = queueIndex;
        setCurrentIndex(queueIndex);
      } else {
        const q = queueRef.current;
        const existingIdx = q.findIndex((t) => t.id === track.id);
        if (existingIdx !== -1) {
          nextIdx = existingIdx;
          setCurrentIndex(existingIdx);
        } else {
          nextQueue = [...q, track];
          nextIdx = nextQueue.length - 1;
          setQueue(nextQueue);
          setCurrentIndex(nextIdx);
        }
      }

      const hints = {
        title: track.title,
        artist: track.artist,
        durationSeconds: track.durationSeconds,
      };

      if (isCastingRef.current && castManagerRef.current) {
        const castQueue = nextQueue.length > 0 ? nextQueue : [track];
        castManagerRef.current.loadQueue(castQueue, nextIdx, 0, {
          quality: settingsRef.current.audioQuality,
          enableFallbackMirror: settingsRef.current.enableFallbackMirror,
          preferFallbackMirror: settingsRef.current.preferFallbackMirror,
          repeatMode: repeatModeRef.current,
        });
      } else if (engineRef.current) {
        engineRef.current.playTrack(track.id, enableCrossfade, hints);
      }

      // Resolve source label non-blockingly for FullPlayer badge
      prefetchTrackStream(track.id, {
        quality: settingsRef.current.audioQuality,
        ...hints,
        enableFallbackMirror: settingsRef.current.enableFallbackMirror,
        preferFallbackMirror: settingsRef.current.preferFallbackMirror,
      })
        .then((info) => {
          if (info?.source && currentTrackRef.current?.id === track.id) {
            setActiveStreamSource(info.source);
          }
        })
        .catch(() => {});

      // Enrich metadata in the background (non-blocking)
      getTrackMetadata(track.id)
        .then((meta) => {
          if (meta && meta.durationSeconds && currentTrackRef.current?.id === track.id) {
            if (!track.durationSeconds) {
              track.durationSeconds = meta.durationSeconds;
              setDuration((prev) => (prev > 0 ? prev : meta.durationSeconds!));
            }
          }
        })
        .catch(() => {});
    } catch (err) {
      console.error('Failed to play track:', err);
      setIsBuffering(false);
    }
  };

  const togglePlay = () => {
    if (!currentTrackRef.current) return;
    if (!isCastingRef.current && !engineRef.current) return;
    if (isPlayingRef.current) {
      pause();
    } else {
      resume();
    }
  };

  const pause = () => {
    if (isCastingRef.current && castManagerRef.current) {
      castManagerRef.current.pause();
      return;
    }
    engineRef.current?.pause();
  };

  const resume = () => {
    if (isCastingRef.current && castManagerRef.current) {
      setNeedsTapToPlay(false);
      setPlaybackError(null);
      castManagerRef.current.play();
      return;
    }
    ensurePlaybackAudioSession();
    setNeedsTapToPlay(false);
    setPlaybackError(null);
    engineRef.current?.resume();
  };

  const seek = (seconds: number) => {
    const dur = isCastingRef.current ? duration : engineRef.current?.getDuration() || duration;
    const clamped = dur > 0 ? Math.max(0, Math.min(seconds, dur)) : Math.max(0, seconds);
    if (isCastingRef.current && castManagerRef.current) {
      castManagerRef.current.seek(clamped);
    } else {
      engineRef.current?.seek(clamped);
    }
    setCurrentTime(clamped);
    updatePositionState(dur, 1, clamped, true);
  };

  const updateSettings = (partial: Partial<PlayerSettings>) => {
    setSettings((prev) => {
      const updated: PlayerSettings = { ...prev, ...partial };
      settingsRef.current = updated;
      saveSettings(updated);

      if (partial.volume !== undefined) {
        engineRef.current?.setVolume(updated.volume);
        if (isCastingRef.current) {
          castManagerRef.current?.setVolume(updated.volume);
        }
      }
      if (partial.crossfadeDuration !== undefined) {
        engineRef.current?.setCrossfadeDuration(updated.crossfadeDuration);
      }
      if (partial.audioQuality !== undefined) {
        engineRef.current?.setAudioQuality(updated.audioQuality);
      }
      if (
        partial.enableFallbackMirror !== undefined ||
        partial.preferFallbackMirror !== undefined
      ) {
        engineRef.current?.setFallbackMirrorOptions(
          updated.enableFallbackMirror,
          updated.preferFallbackMirror
        );
      }
      return updated;
    });
  };

  const setVolume = (val: number) => updateSettings({ volume: val });
  const setCrossfadeDuration = (seconds: number) => updateSettings({ crossfadeDuration: seconds });
  const setAutoQueueRadio = (enabled: boolean) => updateSettings({ autoQueueRadio: enabled });
  const setAudioQuality = (quality: PlayerSettings['audioQuality']) =>
    updateSettings({ audioQuality: quality });

  // Next track
  const nextTrack = (manual = false, enableCrossfade = false) => {
    const q = queueRef.current;
    const curIdx = currentIndexRef.current;
    const rep = repeatModeRef.current;

    if (rep === 'one' && !manual) {
      if (currentTrackRef.current) {
        seek(0);
        resume();
        return;
      }
    }

    if (curIdx + 1 < q.length) {
      const nextIdx = curIdx + 1;
      playTrack(q[nextIdx], nextIdx, enableCrossfade);
    } else if (rep === 'all' && q.length > 0) {
      playTrack(q[0], 0, enableCrossfade);
    } else if (settingsRef.current.autoQueueRadio && currentTrackRef.current) {
      getRelatedTracks(currentTrackRef.current.id).then((related) => {
        if (related.length > 0) {
          const newTracks = related.filter((r) => !q.some((existing) => existing.id === r.id));
          if (newTracks.length > 0) {
            const updatedQueue = [...q, ...newTracks];
            setQueue(updatedQueue);
            playTrack(newTracks[0], q.length, enableCrossfade);
          }
        }
      });
    }
  };

  // Previous track (reads live engine/cast time to avoid stale React state inside MediaSession callbacks)
  const previousTrack = () => {
    const liveTime = isCastingRef.current
      ? castManagerRef.current?.getLastKnownTime() || 0
      : engineRef.current?.getCurrentTime() || 0;
    if (liveTime > 3) {
      seek(0);
      return;
    }
    const q = queueRef.current;
    const curIdx = currentIndexRef.current;
    if (curIdx > 0) {
      const prevIdx = curIdx - 1;
      playTrack(q[prevIdx], prevIdx, false);
    } else {
      seek(0);
    }
  };

  const handleTrackEnded = () => {
    nextTrack(false, false);
  };

  const handleTrackNearEnd = () => {
    if (settingsRef.current.crossfadeDuration > 0) {
      const q = queueRef.current;
      const curIdx = currentIndexRef.current;
      if (curIdx + 1 < q.length) {
        nextTrack(false, true);
      }
    }
  };

  // Shuffle toggle (Fisher-Yates)
  const toggleShuffle = () => {
    if (!isShuffle) {
      setOriginalQueue([...queue]);
      const current = currentTrackRef.current;
      const remaining = queue.filter((t) => t.id !== current?.id);

      for (let i = remaining.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [remaining[i], remaining[j]] = [remaining[j], remaining[i]];
      }

      const shuffled = current ? [current, ...remaining] : remaining;
      setQueue(shuffled);
      setCurrentIndex(0);
      setIsShuffle(true);
    } else {
      const current = currentTrackRef.current;
      const restored = [...originalQueue];
      const newIdx = current ? restored.findIndex((t) => t.id === current.id) : 0;
      setQueue(restored);
      setCurrentIndex(newIdx !== -1 ? newIdx : 0);
      setIsShuffle(false);
    }
  };

  // Repeat cycle: off -> all -> one -> off
  const cycleRepeat = () => {
    const modes: RepeatMode[] = ['off', 'all', 'one'];
    const nextMode = modes[(modes.indexOf(repeatMode) + 1) % modes.length];
    setRepeatMode(nextMode);
  };

  // Queue actions
  const addToQueue = (tracks: Track | Track[]) => {
    const toAdd = Array.isArray(tracks) ? tracks : [tracks];
    setQueue((prev) => [...prev, ...toAdd]);
    if (!currentTrack && toAdd.length > 0) {
      playTrack(toAdd[0], 0);
    }
  };

  const playNext = (track: Track) => {
    const q = [...queue];
    const curIdx = currentIndexRef.current;
    q.splice(curIdx + 1, 0, track);
    setQueue(q);
  };

  const removeFromQueue = (index: number) => {
    const q = [...queue];
    q.splice(index, 1);
    setQueue(q);
    if (index < currentIndex) {
      setCurrentIndex(currentIndex - 1);
    }
  };

  const clearQueue = () => {
    if (currentTrack) {
      setQueue([currentTrack]);
      setCurrentIndex(0);
    } else {
      setQueue([]);
      setCurrentIndex(-1);
    }
  };

  const toggleFav = async () => {
    if (!currentTrack) return;
    const newState = await toggleFavorite(currentTrack);
    setIsFav(newState);
  };

  const cast: CastUIState =
    castInfo.isConnected || castInfo.isConnecting || castInfo.sdkReady
      ? {
          kind: 'cast',
          canPrompt: castInfo.sdkReady,
          hasDevices: castInfo.hasDevices,
          isConnecting: castInfo.isConnecting,
          isConnected: castInfo.isConnected,
          deviceName: castInfo.deviceName,
        }
      : airPlayInfo.supported
      ? {
          kind: 'airplay',
          canPrompt: true,
          hasDevices: airPlayInfo.available,
          isConnecting: false,
          isConnected: airPlayInfo.active,
          deviceName: airPlayInfo.active ? 'AirPlay' : null,
        }
      : {
          kind: 'none',
          canPrompt: false,
          hasDevices: false,
          isConnecting: false,
          isConnected: false,
          deviceName: null,
        };

  const triggerCast = () => {
    if (castInfo.sdkReady && castManagerRef.current) {
      castManagerRef.current.requestSession();
      return;
    }
    if (airPlayInfo.supported && engineRef.current) {
      engineRef.current.promptAirPlay();
    }
  };

  return {
    currentTrack,
    isPlaying,
    isBuffering,
    currentTime,
    duration,
    queue,
    currentIndex,
    isShuffle,
    repeatMode,
    lyrics,
    isLyricsLoading,
    isFav,
    settings,
    activeStreamSource,
    playbackError,
    needsTapToPlay,
    cast,

    // UI state toggles
    isFullPlayerOpen,
    setIsFullPlayerOpen,
    isQueueOpen,
    setIsQueueOpen,
    isLyricsOpen,
    setIsLyricsOpen,
    isSettingsOpen,
    setIsSettingsOpen,

    // Controls
    playTrack,
    togglePlay,
    pause,
    resume,
    seek,
    updateSettings,
    setVolume,
    setCrossfadeDuration,
    setAudioQuality,
    setAutoQueueRadio,
    nextTrack: () => nextTrack(true, false),
    previousTrack,
    toggleShuffle,
    cycleRepeat,
    addToQueue,
    playNext,
    removeFromQueue,
    clearQueue,
    toggleFavorite: toggleFav,
    triggerCast,
    unlock: () => engineRef.current?.unlock(),
  };
}

export type PlayerContextType = ReturnType<typeof usePlayer>;
