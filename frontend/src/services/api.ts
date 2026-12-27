import { Track, LyricsData, StreamInfo } from '../types';

export type AudioQuality = 'auto' | 'high' | 'medium';

const STREAM_CACHE_TTL_MS = 20 * 60 * 1000; // 20 minutes
const streamPrefetchCache = new Map<string, { data: StreamInfo; expiresAt: number }>();
const inFlightPrefetches = new Map<string, Promise<StreamInfo | null>>();

function normalizeApiBase(url: string): string {
  const trimmed = url.trim().replace(/\/$/, '');
  return trimmed.endsWith('/api') ? trimmed : `${trimmed}/api`;
}

export function getApiBase(): string {
  if (typeof window !== 'undefined') {
    const custom = localStorage.getItem('ytm_api_base');
    if (custom && custom.trim()) {
      return normalizeApiBase(custom);
    }
  }
  const envApi = (import.meta as any).env?.VITE_API_BASE;
  if (envApi && envApi.trim()) {
    return normalizeApiBase(envApi);
  }
  return '/api';
}

export function setCustomApiBase(url: string | null): void {
  if (typeof window === 'undefined') return;
  clearStreamPrefetchCache();
  if (!url || !url.trim()) {
    localStorage.removeItem('ytm_api_base');
  } else {
    localStorage.setItem('ytm_api_base', url.trim());
  }
}

export interface ApiHealthResult {
  ok: boolean;
  hasStreaming: boolean;
  message: string;
}

export async function checkApiHealth(urlToTest?: string, timeoutMs = 20000): Promise<ApiHealthResult> {
  const base = urlToTest && urlToTest.trim() ? normalizeApiBase(urlToTest) : getApiBase();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${base}/health`, { signal: controller.signal });
    if (!res.ok) {
      return {
        ok: false,
        hasStreaming: false,
        message: `HTTP ${res.status} ${res.statusText || ''}`.trim(),
      };
    }

    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      return {
        ok: false,
        hasStreaming: false,
        message: 'API returned HTML instead of JSON. Point to your Node.js or Worker backend.',
      };
    }

    const data = await res.json();
    const endpoints: unknown[] = Array.isArray(data?.endpoints) ? data.endpoints : [];
    const hasStreaming = endpoints.some(
      (entry) => typeof entry === 'string' && entry.includes('/stream/')
    );

    if (!hasStreaming) {
      return {
        ok: true,
        hasStreaming: false,
        message: 'Connected, but this backend does not expose /api/stream/* for background audio.',
      };
    }

    return {
      ok: true,
      hasStreaming: true,
      message: 'Connected with background audio streaming enabled.',
    };
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      return {
        ok: false,
        hasStreaming: false,
        message: 'Timed out waiting for backend (Render free tier can take 30-60s to wake).',
      };
    }
    return {
      ok: false,
      hasStreaming: false,
      message: err?.message || 'Backend unreachable.',
    };
  } finally {
    clearTimeout(timer);
  }
}

export type ServerWakeStatus = 'idle' | 'waking' | 'ready';

let wakeServerSent = false;
let serverWakeStatus: ServerWakeStatus = 'idle';
const serverStatusListeners = new Set<(status: ServerWakeStatus) => void>();

function setServerWakeStatus(next: ServerWakeStatus): void {
  if (serverWakeStatus === next) return;
  serverWakeStatus = next;
  for (const listener of serverStatusListeners) {
    try {
      listener(next);
    } catch {}
  }
}

export function getServerStatus(): ServerWakeStatus {
  return serverWakeStatus;
}

export function subscribeServerStatus(listener: (status: ServerWakeStatus) => void): () => void {
  serverStatusListeners.add(listener);
  return () => {
    serverStatusListeners.delete(listener);
  };
}

export function wakeServer(timeoutMs = 60000): void {
  if (wakeServerSent || typeof window === 'undefined' || typeof fetch !== 'function') return;
  wakeServerSent = true;
  setServerWakeStatus('waking');

  const base = getApiBase();
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  fetch(`${base}/health`, {
    method: 'GET',
    cache: 'no-store',
    keepalive: true,
    ...(controller ? { signal: controller.signal } : {}),
  })
    .then((res) => {
      if (res.ok) {
        setServerWakeStatus('ready');
      } else if (serverWakeStatus === 'waking') {
        setServerWakeStatus('idle');
      }
    })
    .catch(() => {
      if (serverWakeStatus === 'waking') {
        setServerWakeStatus('idle');
      }
    })
    .finally(() => {
      if (timer) clearTimeout(timer);
    });
}

export async function searchTracks(query: string): Promise<Track[]> {
  if (!query.trim()) return [];
  const base = getApiBase();
  const res = await fetch(`${base}/search?q=${encodeURIComponent(query)}`);
  if (!res.ok) {
    throw new Error(`Search failed: HTTP ${res.status} ${res.statusText}`);
  }
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    throw new Error('API returned an HTML response instead of JSON. Ensure your API backend is running or set the API base URL in Settings.');
  }
  setServerWakeStatus('ready');
  const data = await res.json();
  return data.results || [];
}

export interface StreamRequestOptions {
  quality?: AudioQuality;
  refresh?: boolean;
  title?: string;
  artist?: string;
  durationSeconds?: number;
  enableFallbackMirror?: boolean;
  preferFallbackMirror?: boolean;
  proxy?: boolean;
}

function buildStreamParams(options: StreamRequestOptions = {}): URLSearchParams {
  const params = new URLSearchParams({
    format: 'mp4',
    quality: options.quality || 'high',
  });
  if (options.refresh) params.set('refresh', '1');
  if (options.title) params.set('title', options.title);
  if (options.artist) params.set('artist', options.artist);
  if (options.durationSeconds && Number.isFinite(options.durationSeconds) && options.durationSeconds > 0) {
    params.set('duration', String(Math.round(options.durationSeconds)));
  }
  if (options.enableFallbackMirror === false) params.set('fallback', '0');
  if (options.enableFallbackMirror !== false && options.preferFallbackMirror) {
    params.set('prefer', 'fallback');
  }
  if (options.proxy) params.set('proxy', '1');
  return params;
}

export function getAudioProxyUrl(
  videoId: string,
  qualityOrOptions: AudioQuality | StreamRequestOptions = 'high',
  refresh = false
): string {
  const base = getApiBase();
  const options: StreamRequestOptions =
    typeof qualityOrOptions === 'string'
      ? { quality: qualityOrOptions, refresh }
      : qualityOrOptions;
  const params = buildStreamParams(options);
  return `${base}/stream/${encodeURIComponent(videoId)}/audio?${params.toString()}`;
}

export function getAbsoluteAudioProxyUrl(
  videoId: string,
  qualityOrOptions: AudioQuality | StreamRequestOptions = 'high',
  refresh = false
): string {
  const url = getAudioProxyUrl(videoId, qualityOrOptions, refresh);
  if (/^https?:\/\//i.test(url)) return url;
  if (typeof window !== 'undefined' && window.location?.origin) {
    return new URL(url, window.location.origin).href;
  }
  return url;
}

export function clearStreamPrefetchCache(videoId?: string): void {
  if (!videoId) {
    streamPrefetchCache.clear();
    inFlightPrefetches.clear();
    return;
  }
  for (const key of Array.from(streamPrefetchCache.keys())) {
    if (key.includes(`|${videoId}|`)) streamPrefetchCache.delete(key);
  }
  for (const key of Array.from(inFlightPrefetches.keys())) {
    if (key.includes(`|${videoId}|`)) inFlightPrefetches.delete(key);
  }
}

export async function getTrackStream(
  id: string,
  qualityOrOptions: AudioQuality | StreamRequestOptions = 'high',
  refresh = false
): Promise<StreamInfo> {
  const base = getApiBase();
  const options: StreamRequestOptions =
    typeof qualityOrOptions === 'string'
      ? { quality: qualityOrOptions, refresh }
      : qualityOrOptions;
  const params = buildStreamParams(options);

  const res = await fetch(`${base}/stream/${encodeURIComponent(id)}?${params.toString()}`);
  if (!res.ok) {
    throw new Error(`Stream lookup failed: HTTP ${res.status} ${res.statusText}`.trim());
  }
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    throw new Error('Stream endpoint returned non-JSON response (streaming backend unavailable).');
  }
  return (await res.json()) as StreamInfo;
}

export function prefetchTrackStream(
  id: string,
  qualityOrOptions: AudioQuality | StreamRequestOptions = 'high'
): Promise<StreamInfo | null> {
  if (!id) return Promise.resolve(null);
  const base = getApiBase();
  const options: StreamRequestOptions =
    typeof qualityOrOptions === 'string'
      ? { quality: qualityOrOptions }
      : qualityOrOptions;
  const quality = options.quality || 'high';
  const modeKey =
    options.enableFallbackMirror === false
      ? 'yt'
      : options.preferFallbackMirror
      ? 'fb'
      : 'auto';
  const key = `${base}|${id}|${quality}|${modeKey}`;
  const cached = streamPrefetchCache.get(key);
  if (cached && Date.now() < cached.expiresAt) {
    return Promise.resolve(cached.data);
  }

  const existing = inFlightPrefetches.get(key);
  if (existing) return existing;

  const req = getTrackStream(id, options)
    .then((data) => {
      streamPrefetchCache.set(key, {
        data,
        expiresAt: Date.now() + STREAM_CACHE_TTL_MS,
      });
      if (streamPrefetchCache.size > 100) {
        const now = Date.now();
        for (const [k, v] of streamPrefetchCache.entries()) {
          if (now >= v.expiresAt) streamPrefetchCache.delete(k);
        }
      }
      return data;
    })
    .catch(() => null)
    .finally(() => {
      inFlightPrefetches.delete(key);
    });

  inFlightPrefetches.set(key, req);
  return req;
}

export async function getTrackMetadata(id: string): Promise<Track> {
  const base = getApiBase();
  const res = await fetch(`${base}/metadata/${id}`);
  if (!res.ok) throw new Error(`Metadata lookup failed: ${res.statusText}`);
  const data = await res.json();
  return data.metadata;
}

export async function getTrackLyrics(title: string, artist?: string, duration?: number): Promise<LyricsData> {
  const base = getApiBase();
  let url = `${base}/lyrics?title=${encodeURIComponent(title)}`;
  if (artist) url += `&artist=${encodeURIComponent(artist)}`;
  if (duration) url += `&duration=${encodeURIComponent(Math.round(duration))}`;

  try {
    const res = await fetch(url);
    if (res.ok) {
      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        return await res.json();
      }
    }
  } catch (e) {
    console.warn('Backend lyrics fetch failed, trying direct LRCLIB fallback...', e);
  }

  // Direct client fallback to LRCLIB
  try {
    const cleanTitle = title
      .replace(/\s*\([^)]*(?:official|video|audio|lyrics|feat|ft|remastered)[^)]*\)/gi, '')
      .replace(/\s*\[[^\]]*(?:official|video|audio|lyrics|feat|ft|remastered)[^\]]*\]/gi, '')
      .trim();
    let lrcUrl = `https://lrclib.net/api/get?track_name=${encodeURIComponent(cleanTitle)}`;
    if (artist) lrcUrl += `&artist_name=${encodeURIComponent(artist)}`;
    if (duration) lrcUrl += `&duration=${encodeURIComponent(Math.round(duration))}`;

    const res = await fetch(lrcUrl);
    if (res.ok) {
      const data = await res.json();
      const lines = data.syncedLyrics ? parseLrc(data.syncedLyrics) : [];
      return {
        trackName: data.trackName || cleanTitle,
        artistName: data.artistName || artist || '',
        albumName: data.albumName,
        duration: data.duration,
        instrumental: !!data.instrumental,
        plainLyrics: data.plainLyrics,
        syncedLyrics: data.syncedLyrics,
        parsedLines: lines,
        found: !!(data.syncedLyrics || data.plainLyrics),
      };
    }
  } catch (err) {
    console.warn('Direct LRCLIB fetch failed:', err);
  }

  return {
    trackName: title,
    artistName: artist || '',
    instrumental: false,
    parsedLines: [],
    found: false,
  };
}

function parseLrc(lrcText: string): Array<{ time: number; text: string }> {
  const lines = lrcText.split(/\r?\n/);
  const result: Array<{ time: number; text: string }> = [];
  const timeRegex = /\[(\d{2}):(\d{2})\.(\d{2,3})\]/g;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    timeRegex.lastIndex = 0;
    const matches = [...trimmed.matchAll(timeRegex)];
    if (matches.length > 0) {
      const text = trimmed.replace(timeRegex, '').trim();
      for (const match of matches) {
        const minutes = parseInt(match[1], 10);
        const seconds = parseInt(match[2], 10);
        const msPart = match[3];
        const ms = msPart.length === 2 ? parseInt(msPart, 10) * 10 : parseInt(msPart, 10);
        result.push({ time: minutes * 60 + seconds + ms / 1000, text });
      }
    }
  }
  result.sort((a, b) => a.time - b.time);
  return result;
}

export async function getRelatedTracks(id: string): Promise<Track[]> {
  const base = getApiBase();
  const res = await fetch(`${base}/related/${id}`);
  if (!res.ok) return [];
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) return [];
  const data = await res.json();
  return data.results || [];
}
