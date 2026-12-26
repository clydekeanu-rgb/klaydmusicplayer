export interface Track {
  id: string;
  title: string;
  artist: string;
  album?: string;
  duration?: string;
  durationSeconds?: number;
  thumbnail: string;
  streamUrl?: string;
  proxyUrl?: string;
}

export interface LyricLine {
  time: number;
  text: string;
}

export interface LyricsData {
  trackName: string;
  artistName: string;
  albumName?: string;
  duration?: number;
  instrumental: boolean;
  plainLyrics?: string;
  syncedLyrics?: string;
  parsedLines: LyricLine[];
  found: boolean;
}

export type RepeatMode = 'off' | 'all' | 'one';

export type PlaybackEngineMode = 'auto' | 'html5' | 'youtube';

export interface StreamInfo {
  id: string;
  streamUrl?: string;
  directUrl?: string;
  proxyUrl: string;
  mimeType: string;
  bitrate: number;
  itag?: number;
  audioQuality?: string;
  durationSeconds?: number;
  source?: 'youtube' | 'jiosaavn';
  matchedTitle?: string;
  matchedArtist?: string;
}

export interface PlayerSettings {
  crossfadeDuration: number; // in seconds (0 to 12)
  audioQuality: 'auto' | 'high' | 'medium';
  volume: number; // 0 to 1
  autoQueueRadio: boolean;
  playbackEngine: PlaybackEngineMode;
  enableFallbackMirror: boolean;
  preferFallbackMirror: boolean;
}
