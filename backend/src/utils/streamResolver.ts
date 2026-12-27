import {
  getYtMusic,
  getYtVisionOs,
  getYtIos,
  getYtAndroidVr,
  getYtAndroid,
  getYtTv,
  getClientUserAgent,
} from '../yt';
import { getCached, setCached, deleteCached } from './cache';
import {
  isSaavnTrackId,
  resolveJioSaavnStream,
  resolveJioSaavnStreamById,
  SaavnStreamMatch,
  stripSaavnPrefix,
  TrackMatchTarget,
  withTimeout,
} from './jiosaavn';
import { TrackItem, WorkerEnv } from '../types';

export type AudioFormatPref = 'mp4' | 'webm' | 'auto';
export type AudioQualityPref = 'auto' | 'high' | 'medium';
export type StreamClientType = 'VISIONOS' | 'IOS' | 'ANDROID_VR' | 'ANDROID' | 'TV' | 'JIOSAAVN';
export type StreamSourceMode = 'auto' | 'youtube' | 'fallback-first';

export interface AudioFormatLike {
  has_audio?: boolean;
  has_video?: boolean;
  url?: string;
  signature_cipher?: string;
  cipher?: string;
  mime_type?: string;
  bitrate?: number;
  itag?: number;
  audio_quality?: string;
  content_length?: number | string;
  decipher?: (player?: any) => Promise<string>;
}

export interface ResolvedAudioStream {
  id: string;
  url: string;
  mimeType: string;
  bitrate: number;
  itag: number;
  audioQuality: string;
  durationSeconds?: number;
  contentLength?: number;
  userAgent: string;
  clientType: StreamClientType;
  source: 'youtube' | 'jiosaavn';
  matchedTitle?: string;
  matchedArtist?: string;
}

export interface ClientResolveResult {
  formats: AudioFormatLike[];
  muxedFormats?: AudioFormatLike[];
  durationSeconds?: number;
  userAgent: string;
  playabilityStatus?: string;
  playabilityReason?: string;
  hasHls?: boolean;
  player?: any;
}

export interface StreamClientCandidate {
  clientType: Exclude<StreamClientType, 'JIOSAAVN'>;
  resolve: (videoId: string) => Promise<ClientResolveResult>;
}

export interface ClientDiagnostic {
  clientType: Exclude<StreamClientType, 'JIOSAAVN'>;
  error?: string;
  playabilityStatus?: string;
  playabilityReason?: string;
  adaptiveCount?: number;
  directAudioCount?: number;
  cipherAudioCount?: number;
  muxedDirectCount?: number;
  hasHls?: boolean;
}

const STREAM_CACHE_OPTIONS = { inMemoryOnly: true } as const;
const DEFAULT_TTL_SECONDS = 300;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 1800;
const EXPIRE_SAFETY_MARGIN_SECONDS = 300;
const UNPLAYABLE_TTL_SECONDS = 600; // 10 min negative cache (mirrors BitChord)
const SAAVN_TTL_SECONDS = 1800; // 30 min cache for decrypted CDN URLs

export function normalizeFormatPref(raw?: string | null): AudioFormatPref {
  const val = (raw || '').toLowerCase();
  if (val === 'webm') return 'webm';
  if (val === 'auto') return 'auto';
  return 'mp4';
}

export function normalizeQualityPref(raw?: string | null): AudioQualityPref {
  const val = (raw || '').toLowerCase();
  if (val === 'medium') return 'medium';
  if (val === 'auto') return 'auto';
  return 'high';
}

export function normalizeSourceMode(
  fallbackParam?: string | null,
  preferParam?: string | null
): StreamSourceMode {
  if (fallbackParam === '0' || fallbackParam === 'false') return 'youtube';
  if ((preferParam || '').toLowerCase() === 'fallback') return 'fallback-first';
  return 'auto';
}

/**
 * Largest single byte range googlevideo reliably serves without pacing down to ~15-32 KB/s.
 * Mirrors BitChord's PlayerClient.rangeBytesFor(url) in PlayerClient.kt.
 */
export function getUpstreamChunkBytes(streamUrl: string): number {
  try {
    const parsed = new URL(streamUrl);
    if (!parsed.hostname.endsWith('googlevideo.com')) return 0;
    const client = (parsed.searchParams.get('c') || '').toUpperCase();
    return client === 'ANDROID_VR' || client.startsWith('TVHTML5_SIMPLY')
      ? 512 * 1024
      : 1024 * 1024;
  } catch {
    return 0;
  }
}

export function resolveRequestOrigin(request: Request): string {
  const url = new URL(request.url);
  // x-forwarded-proto / x-forwarded-host may be comma-separated behind chained proxies
  const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const forwardedHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  const protocol = forwardedProto ? `${forwardedProto.replace(/:$/, '')}:` : url.protocol;
  const host = forwardedHost || url.host;
  return `${protocol}//${host}`;
}

export function normalizeAudioContentType(
  rawContentType?: string | null,
  fallback = 'audio/mp4'
): string {
  const candidate = (rawContentType || '').trim();
  if (candidate && candidate.toLowerCase().startsWith('audio/')) {
    return candidate.split(';')[0].trim();
  }
  const fb = (fallback || 'audio/mp4').trim();
  if (fb.toLowerCase().startsWith('audio/')) {
    return fb.split(';')[0].trim();
  }
  return 'audio/mp4';
}

export function parseExpireTtl(
  streamUrl: string,
  nowUnixSeconds = Math.floor(Date.now() / 1000)
): number {
  try {
    const parsed = new URL(streamUrl);
    const expireRaw = parsed.searchParams.get('expire');
    if (!expireRaw) return DEFAULT_TTL_SECONDS;
    const expireUnix = Number(expireRaw);
    if (!Number.isFinite(expireUnix) || expireUnix <= 0) return DEFAULT_TTL_SECONDS;
    const remaining = Math.floor(expireUnix - nowUnixSeconds - EXPIRE_SAFETY_MARGIN_SECONDS);
    return Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, remaining));
  } catch {
    return DEFAULT_TTL_SECONDS;
  }
}

function selectFromPool(
  candidates: AudioFormatLike[],
  formatPref: AudioFormatPref,
  quality: AudioQualityPref
): AudioFormatLike | null {
  if (candidates.length === 0) return null;

  const mp4Formats = candidates.filter((f) => (f.mime_type || '').toLowerCase().includes('audio/mp4'));
  const webmFormats = candidates.filter((f) => (f.mime_type || '').toLowerCase().includes('audio/webm'));

  let pool = candidates;
  if ((formatPref === 'mp4' || formatPref === 'auto') && mp4Formats.length > 0) {
    pool = mp4Formats;
  } else if (formatPref === 'webm' && webmFormats.length > 0) {
    pool = webmFormats;
  }

  const sorted = [...pool].sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  if (quality === 'medium' && sorted.length > 1) {
    return sorted[Math.min(1, sorted.length - 1)];
  }
  return sorted[0] || null;
}

export function pickBestAudioFormat(
  formats: AudioFormatLike[],
  formatPref: AudioFormatPref = 'mp4',
  quality: AudioQualityPref = 'high',
  allowCipher = false
): AudioFormatLike | null {
  const usable = formats.filter((f) =>
    allowCipher ? Boolean(f.url || f.signature_cipher || f.cipher) : Boolean(f.url)
  );
  const audioOnly = usable.filter((f) => f.has_audio && !f.has_video);
  const candidates = audioOnly.length > 0 ? audioOnly : usable.filter((f) => f.has_audio);
  return selectFromPool(candidates, formatPref, quality);
}

function buildClientDiagnostic(
  clientType: Exclude<StreamClientType, 'JIOSAAVN'>,
  info: ClientResolveResult
): ClientDiagnostic {
  const adaptive = info.formats || [];
  const muxed = info.muxedFormats || [];
  return {
    clientType,
    playabilityStatus: info.playabilityStatus,
    playabilityReason: info.playabilityReason,
    adaptiveCount: adaptive.length,
    directAudioCount: adaptive.filter((f) => f.has_audio && Boolean(f.url)).length,
    cipherAudioCount: adaptive.filter(
      (f) => f.has_audio && !f.url && Boolean(f.signature_cipher || f.cipher)
    ).length,
    muxedDirectCount: muxed.filter((f) => f.has_audio && Boolean(f.url)).length,
    hasHls: Boolean(info.hasHls),
  };
}

function formatDiagnosticSummary(diagnostics: ClientDiagnostic[]): string {
  return diagnostics
    .map((d) => {
      if (d.error) return `${d.clientType}: ${d.error}`;
      return `${d.clientType}: ${d.playabilityStatus || 'UNKNOWN'} (${d.directAudioCount || 0} direct, ${d.cipherAudioCount || 0} cipher, ${d.muxedDirectCount || 0} muxed, hls=${d.hasHls ? 'yes' : 'no'})`;
    })
    .join('; ');
}

function isHardUnplayable(diag?: ClientDiagnostic): boolean {
  if (!diag || diag.error) return false;
  if ((diag.directAudioCount || 0) > 0 || (diag.cipherAudioCount || 0) > 0 || (diag.muxedDirectCount || 0) > 0) {
    return false;
  }
  const st = (diag.playabilityStatus || '').toUpperCase();
  return st === 'UNPLAYABLE' || st === 'LOGIN_REQUIRED' || st === 'ERROR';
}

function streamCacheKey(
  videoId: string,
  formatPref: AudioFormatPref,
  quality: AudioQualityPref,
  sourceMode: StreamSourceMode
): string {
  return `stream:${videoId}:${formatPref}:${quality}:${sourceMode}`;
}

function unplayableCacheKey(videoId: string): string {
  return `yt-unplayable:${videoId}`;
}

function saavnCacheKey(videoId: string): string {
  return `stream-saavn:${videoId}`;
}

function getWorkerDefaultCache(): any | null {
  const cachesObj = (globalThis as any).caches;
  return cachesObj && cachesObj.default ? cachesObj.default : null;
}

function cacheRequestForKey(key: string): Request {
  return new Request(`https://stream-cache.internal/${encodeURIComponent(key)}`);
}

async function readStreamCache(env: WorkerEnv, key: string): Promise<ResolvedAudioStream | null> {
  const mem = await getCached<ResolvedAudioStream>(env, key, STREAM_CACHE_OPTIONS);
  if (mem) return mem;

  const workerCache = getWorkerDefaultCache();
  if (workerCache) {
    try {
      const hit = await workerCache.match(cacheRequestForKey(key));
      if (hit) {
        return (await hit.json()) as ResolvedAudioStream;
      }
    } catch {
      // ignore Cache API errors
    }
  }

  return null;
}

async function writeStreamCache(
  env: WorkerEnv,
  key: string,
  data: ResolvedAudioStream,
  ttlSeconds: number
): Promise<void> {
  await setCached(env, key, data, ttlSeconds, STREAM_CACHE_OPTIONS);

  const workerCache = getWorkerDefaultCache();
  if (workerCache) {
    try {
      const res = new Response(JSON.stringify(data), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': `public, max-age=${Math.max(MIN_TTL_SECONDS, ttlSeconds)}`,
        },
      });
      await workerCache.put(cacheRequestForKey(key), res);
    } catch {
      // ignore Cache API errors
    }
  }
}

export async function invalidateAudioStreamCache(
  videoId: string,
  env: WorkerEnv,
  formatPref: AudioFormatPref = 'mp4',
  quality: AudioQualityPref = 'high'
): Promise<void> {
  const keys = [
    streamCacheKey(videoId, formatPref, quality, 'auto'),
    streamCacheKey(videoId, formatPref, quality, 'youtube'),
    streamCacheKey(videoId, formatPref, quality, 'fallback-first'),
    unplayableCacheKey(videoId),
    saavnCacheKey(videoId),
  ];
  const workerCache = getWorkerDefaultCache();
  for (const key of keys) {
    await deleteCached(env, key, STREAM_CACHE_OPTIONS);
    if (workerCache) {
      try {
        await workerCache.delete(cacheRequestForKey(key));
      } catch {
        // ignore Cache API errors
      }
    }
  }
}

function makeInnertubeCandidate(
  clientType: Exclude<StreamClientType, 'JIOSAAVN'>,
  getClient: (cookie?: string) => Promise<any>,
  cookie?: string
): StreamClientCandidate {
  return {
    clientType,
    resolve: async (videoId: string): Promise<ClientResolveResult> => {
      const yt = await getClient(cookie);
      const info = await yt.getBasicInfo(videoId);
      return {
        formats: (info.streaming_data?.adaptive_formats || []) as AudioFormatLike[],
        muxedFormats: (info.streaming_data?.formats || []) as AudioFormatLike[],
        durationSeconds: info.basic_info?.duration,
        userAgent: getClientUserAgent(yt),
        playabilityStatus: info.playability_status?.status,
        playabilityReason: info.playability_status?.reason,
        hasHls: Boolean(info.streaming_data?.hls_manifest_url),
        player: yt.session?.player,
      };
    },
  };
}

function defaultClientCandidates(env: WorkerEnv): StreamClientCandidate[] {
  const cookie = env.YT_COOKIE;
  return [
    makeInnertubeCandidate('VISIONOS', getYtVisionOs, cookie),
    makeInnertubeCandidate('IOS', getYtIos, cookie),
    makeInnertubeCandidate('ANDROID_VR', getYtAndroidVr, cookie),
    makeInnertubeCandidate('ANDROID', getYtAndroid, cookie),
    makeInnertubeCandidate('TV', getYtTv, cookie),
  ];
}

async function resolveTrackHints(
  videoId: string,
  env: WorkerEnv,
  hints?: Partial<TrackMatchTarget>
): Promise<TrackMatchTarget | null> {
  if (hints?.title && hints.title.trim()) {
    return {
      title: hints.title.trim(),
      artist: hints.artist?.trim(),
      durationSeconds: hints.durationSeconds,
    };
  }

  // Reuse metadata cache populated by /api/metadata/:videoId when available
  const cachedMeta = await getCached<TrackItem>(env, `metadata:${videoId}`);
  if (cachedMeta?.title) {
    return {
      title: cachedMeta.title,
      artist: cachedMeta.artist,
      durationSeconds: cachedMeta.durationSeconds,
    };
  }

  try {
    const yt = await withTimeout(getYtMusic(env.YT_COOKIE), 4000, 'YouTube hints init');
    const info = await withTimeout(yt.getBasicInfo(videoId), 4000, 'YouTube hints');
    const title = info.basic_info?.title;
    if (!title) return null;
    return {
      title,
      artist: info.basic_info?.author,
      durationSeconds: info.basic_info?.duration,
    };
  } catch {
    return null;
  }
}

export async function inspectAudioClients(
  videoId: string,
  env: WorkerEnv = {},
  options: {
    clients?: StreamClientCandidate[];
    hints?: Partial<TrackMatchTarget>;
    saavnResolver?: (target: TrackMatchTarget) => Promise<SaavnStreamMatch | null>;
  } = {}
): Promise<{ clients: ClientDiagnostic[]; jiosaavnPreview: Record<string, unknown> | null }> {
  if (isSaavnTrackId(videoId)) {
    let jiosaavnPreview: Record<string, unknown> | null = null;
    try {
      const match = await resolveJioSaavnStreamById(stripSaavnPrefix(videoId));
      jiosaavnPreview = match
        ? {
            found: true,
            directId: true,
            matchedTitle: match.matchedTitle,
            matchedArtist: match.matchedArtist,
            kbps: match.kbps,
            mimeType: match.mimeType,
            durationSeconds: match.durationSeconds,
          }
        : { found: false, directId: true };
    } catch (err: any) {
      jiosaavnPreview = { found: false, directId: true, error: err?.message || String(err) };
    }
    return { clients: [], jiosaavnPreview };
  }

  const candidates = options.clients || defaultClientCandidates(env);
  const results: ClientDiagnostic[] = [];
  for (const candidate of candidates) {
    try {
      const info = await withTimeout(
        candidate.resolve(videoId),
        5000,
        `${candidate.clientType} resolve`
      );
      results.push(buildClientDiagnostic(candidate.clientType, info));
    } catch (err: any) {
      results.push({
        clientType: candidate.clientType,
        error: err?.message || String(err),
      });
    }
  }

  let jiosaavnPreview: Record<string, unknown> | null = null;
  const hints = await resolveTrackHints(videoId, env, options.hints);
  if (hints) {
    try {
      const match = await (options.saavnResolver || resolveJioSaavnStream)(hints);
      jiosaavnPreview = match
        ? {
            found: true,
            matchedTitle: match.matchedTitle,
            matchedArtist: match.matchedArtist,
            kbps: match.kbps,
            mimeType: match.mimeType,
            durationSeconds: match.durationSeconds,
          }
        : { found: false, searchedTitle: hints.title, searchedArtist: hints.artist || '' };
    } catch (err: any) {
      jiosaavnPreview = { found: false, error: err?.message || String(err) };
    }
  }

  return { clients: results, jiosaavnPreview };
}

export interface ResolveStreamOptions {
  formatPref?: AudioFormatPref;
  quality?: AudioQualityPref;
  sourceMode?: StreamSourceMode;
  forceRefresh?: boolean;
  clients?: StreamClientCandidate[];
  hints?: Partial<TrackMatchTarget>;
  saavnResolver?: (target: TrackMatchTarget) => Promise<SaavnStreamMatch | null>;
}

async function tryResolveYouTube(
  videoId: string,
  env: WorkerEnv,
  formatPref: AudioFormatPref,
  quality: AudioQualityPref,
  forceRefresh: boolean,
  clients?: StreamClientCandidate[]
): Promise<{ stream: ResolvedAudioStream | null; summary: string }> {
  if (!forceRefresh) {
    const negHit = await getCached<string>(env, unplayableCacheKey(videoId), STREAM_CACHE_OPTIONS);
    if (negHit) {
      return { stream: null, summary: `cached-unplayable (${negHit})` };
    }
  }

  const candidates = clients || defaultClientCandidates(env);
  const diagnostics: ClientDiagnostic[] = [];

  for (const candidate of candidates) {
    try {
      const info = await withTimeout(
        candidate.resolve(videoId),
        5000,
        `${candidate.clientType} resolve`
      );
      const diag = buildClientDiagnostic(candidate.clientType, info);
      diagnostics.push(diag);

      // 1. Prefer direct URLs from adaptive_formats
      let best = pickBestAudioFormat(info.formats, formatPref, quality, false);
      let resolvedUrl = best?.url;

      // 2. Fallback to direct progressive muxed formats if adaptive had none
      if (!resolvedUrl && info.muxedFormats && info.muxedFormats.length > 0) {
        const muxed = pickBestAudioFormat(info.muxedFormats, formatPref, quality, false);
        if (muxed?.url) {
          best = muxed;
          resolvedUrl = muxed.url;
        }
      }

      // 3. Fallback to deciphering ciphered adaptive formats (if player eval is available)
      if (!resolvedUrl) {
        const cipherCandidate = pickBestAudioFormat(info.formats, formatPref, quality, true);
        if (cipherCandidate && typeof cipherCandidate.decipher === 'function' && info.player) {
          try {
            const deciphered = await cipherCandidate.decipher(info.player);
            if (deciphered) {
              best = cipherCandidate;
              resolvedUrl = deciphered;
            }
          } catch {
            // Ignore decipher failure on runtimes without JS eval support (e.g. strict CF Workers)
          }
        }
      }

      if (best && resolvedUrl) {
        const contentLengthRaw =
          typeof best.content_length === 'string'
            ? Number(best.content_length)
            : best.content_length;
        const contentLength =
          typeof contentLengthRaw === 'number' && Number.isFinite(contentLengthRaw) && contentLengthRaw > 0
            ? contentLengthRaw
            : undefined;

        const resolved: ResolvedAudioStream = {
          id: videoId,
          url: resolvedUrl,
          mimeType: normalizeAudioContentType(best.mime_type, 'audio/mp4'),
          bitrate: best.bitrate || 128000,
          itag: best.itag || 0,
          audioQuality: best.audio_quality || 'AUDIO_QUALITY_MEDIUM',
          durationSeconds: info.durationSeconds,
          contentLength,
          userAgent: info.userAgent,
          clientType: candidate.clientType,
          source: 'youtube',
        };
        return { stream: resolved, summary: '' };
      }

      // Short-circuit: if the first two primary clients return the exact same hard UNPLAYABLE
      // status + reason, skip the remaining clients (avoids 1.5-2s wasted latency per track).
      if (
        diagnostics.length === 2 &&
        isHardUnplayable(diagnostics[0]) &&
        isHardUnplayable(diagnostics[1]) &&
        diagnostics[0].playabilityStatus === diagnostics[1].playabilityStatus &&
        (diagnostics[0].playabilityReason || '') === (diagnostics[1].playabilityReason || '')
      ) {
        const summary = formatDiagnosticSummary(diagnostics);
        await setCached(env, unplayableCacheKey(videoId), summary, UNPLAYABLE_TTL_SECONDS, STREAM_CACHE_OPTIONS);
        return { stream: null, summary };
      }
    } catch (err: any) {
      diagnostics.push({
        clientType: candidate.clientType,
        error: err?.message || String(err),
      });
    }
  }

  const summary = formatDiagnosticSummary(diagnostics);
  if (diagnostics.length > 0 && diagnostics.every((d) => isHardUnplayable(d))) {
    await setCached(env, unplayableCacheKey(videoId), summary, UNPLAYABLE_TTL_SECONDS, STREAM_CACHE_OPTIONS);
  }
  return { stream: null, summary };
}

function saavnMatchToResolved(
  videoId: string,
  match: SaavnStreamMatch,
  fallbackDuration?: number
): ResolvedAudioStream {
  return {
    id: videoId,
    url: match.url,
    mimeType: match.mimeType,
    bitrate: match.bitrate,
    itag: 0,
    audioQuality: match.kbps && match.kbps >= 256 ? 'AUDIO_QUALITY_HIGH' : 'AUDIO_QUALITY_MEDIUM',
    durationSeconds: match.durationSeconds ?? fallbackDuration,
    userAgent: '',
    clientType: 'JIOSAAVN',
    source: 'jiosaavn',
    matchedTitle: match.matchedTitle,
    matchedArtist: match.matchedArtist,
  };
}

async function tryResolveJioSaavn(
  videoId: string,
  env: WorkerEnv,
  forceRefresh: boolean,
  hints?: Partial<TrackMatchTarget>,
  saavnResolver?: (target: TrackMatchTarget) => Promise<SaavnStreamMatch | null>
): Promise<ResolvedAudioStream | null> {
  const key = saavnCacheKey(videoId);
  if (!forceRefresh) {
    const cached = await readStreamCache(env, key);
    if (cached) return cached;
  }

  if (isSaavnTrackId(videoId)) {
    const match = await resolveJioSaavnStreamById(stripSaavnPrefix(videoId));
    if (!match) return null;
    const resolved = saavnMatchToResolved(videoId, match, hints?.durationSeconds);
    await writeStreamCache(env, key, resolved, SAAVN_TTL_SECONDS);
    return resolved;
  }

  const target = await resolveTrackHints(videoId, env, hints);
  if (!target) return null;

  const match = await (saavnResolver || resolveJioSaavnStream)(target);
  if (!match) return null;

  const resolved = saavnMatchToResolved(videoId, match, target.durationSeconds);
  await writeStreamCache(env, key, resolved, SAAVN_TTL_SECONDS);
  return resolved;
}

export async function resolveAudioStream(
  videoId: string,
  env: WorkerEnv,
  options: ResolveStreamOptions = {}
): Promise<ResolvedAudioStream> {
  const formatPref = options.formatPref ?? 'mp4';
  const quality = options.quality ?? 'high';
  const sourceMode = options.sourceMode ?? 'auto';
  const forceRefresh = Boolean(options.forceRefresh);
  const key = streamCacheKey(videoId, formatPref, quality, sourceMode);

  if (!forceRefresh) {
    const cached = await readStreamCache(env, key);
    if (cached) return cached;
  }

  // Tracks sourced from JioSaavn search resolve directly by ID with zero YouTube latency
  if (isSaavnTrackId(videoId)) {
    const saavn = await tryResolveJioSaavn(videoId, env, forceRefresh, options.hints, options.saavnResolver);
    if (saavn) {
      await writeStreamCache(env, key, saavn, SAAVN_TTL_SECONDS);
      return saavn;
    }
    throw new Error(`No playable JioSaavn stream found for ${videoId}`);
  }

  if (sourceMode === 'fallback-first') {
    const saavn = await tryResolveJioSaavn(videoId, env, forceRefresh, options.hints, options.saavnResolver);
    if (saavn) {
      await writeStreamCache(env, key, saavn, SAAVN_TTL_SECONDS);
      return saavn;
    }
    const ytAttempt = await tryResolveYouTube(videoId, env, formatPref, quality, forceRefresh, options.clients);
    if (ytAttempt.stream) {
      await writeStreamCache(env, key, ytAttempt.stream, parseExpireTtl(ytAttempt.stream.url));
      return ytAttempt.stream;
    }
    throw new Error(`No playable audio format (JioSaavn: no match; ${ytAttempt.summary})`);
  }

  const ytAttempt = await tryResolveYouTube(videoId, env, formatPref, quality, forceRefresh, options.clients);
  if (ytAttempt.stream) {
    await writeStreamCache(env, key, ytAttempt.stream, parseExpireTtl(ytAttempt.stream.url));
    return ytAttempt.stream;
  }

  if (sourceMode === 'auto') {
    const saavn = await tryResolveJioSaavn(videoId, env, forceRefresh, options.hints, options.saavnResolver);
    if (saavn) {
      await writeStreamCache(env, key, saavn, SAAVN_TTL_SECONDS);
      return saavn;
    }
    throw new Error(
      `No playable direct audio format (${ytAttempt.summary}; JioSaavn: no confident match)`
    );
  }

  throw new Error(`No playable direct audio format (${ytAttempt.summary})`);
}
