import {
  getYtVisionOs,
  getYtIos,
  getYtAndroidVr,
  getYtAndroid,
  getYtTv,
  getClientUserAgent,
} from '../yt';
import { getCached, setCached, deleteCached } from './cache';
import { WorkerEnv } from '../types';

export type AudioFormatPref = 'mp4' | 'webm' | 'auto';
export type AudioQualityPref = 'auto' | 'high' | 'medium';
export type StreamClientType = 'VISIONOS' | 'IOS' | 'ANDROID_VR' | 'ANDROID' | 'TV';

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
  clientType: StreamClientType;
  resolve: (videoId: string) => Promise<ClientResolveResult>;
}

export interface ClientDiagnostic {
  clientType: StreamClientType;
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
  clientType: StreamClientType,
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

function streamCacheKey(
  videoId: string,
  formatPref: AudioFormatPref,
  quality: AudioQualityPref
): string {
  return `stream:${videoId}:${formatPref}:${quality}`;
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
  const key = streamCacheKey(videoId, formatPref, quality);
  await deleteCached(env, key, STREAM_CACHE_OPTIONS);

  const workerCache = getWorkerDefaultCache();
  if (workerCache) {
    try {
      await workerCache.delete(cacheRequestForKey(key));
    } catch {
      // ignore Cache API errors
    }
  }
}

function makeInnertubeCandidate(
  clientType: StreamClientType,
  getClient: () => Promise<any>
): StreamClientCandidate {
  return {
    clientType,
    resolve: async (videoId: string): Promise<ClientResolveResult> => {
      const yt = await getClient();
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

function defaultClientCandidates(): StreamClientCandidate[] {
  return [
    makeInnertubeCandidate('VISIONOS', getYtVisionOs),
    makeInnertubeCandidate('IOS', getYtIos),
    makeInnertubeCandidate('ANDROID_VR', getYtAndroidVr),
    makeInnertubeCandidate('ANDROID', getYtAndroid),
    makeInnertubeCandidate('TV', getYtTv),
  ];
}

export async function inspectAudioClients(
  videoId: string,
  clients?: StreamClientCandidate[]
): Promise<ClientDiagnostic[]> {
  const candidates = clients || defaultClientCandidates();
  const results: ClientDiagnostic[] = [];
  for (const candidate of candidates) {
    try {
      const info = await candidate.resolve(videoId);
      results.push(buildClientDiagnostic(candidate.clientType, info));
    } catch (err: any) {
      results.push({
        clientType: candidate.clientType,
        error: err?.message || String(err),
      });
    }
  }
  return results;
}

export interface ResolveStreamOptions {
  formatPref?: AudioFormatPref;
  quality?: AudioQualityPref;
  forceRefresh?: boolean;
  clients?: StreamClientCandidate[];
}

export async function resolveAudioStream(
  videoId: string,
  env: WorkerEnv,
  options: ResolveStreamOptions = {}
): Promise<ResolvedAudioStream> {
  const formatPref = options.formatPref ?? 'mp4';
  const quality = options.quality ?? 'high';
  const forceRefresh = Boolean(options.forceRefresh);
  const key = streamCacheKey(videoId, formatPref, quality);

  if (!forceRefresh) {
    const cached = await readStreamCache(env, key);
    if (cached) return cached;
  }

  const clients = options.clients || defaultClientCandidates();
  const diagnostics: ClientDiagnostic[] = [];

  for (const candidate of clients) {
    try {
      const info = await candidate.resolve(videoId);
      diagnostics.push(buildClientDiagnostic(candidate.clientType, info));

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

      if (!best || !resolvedUrl) {
        continue;
      }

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
      };

      const ttlSeconds = parseExpireTtl(resolvedUrl);
      await writeStreamCache(env, key, resolved, ttlSeconds);
      return resolved;
    } catch (err: any) {
      diagnostics.push({
        clientType: candidate.clientType,
        error: err?.message || String(err),
      });
    }
  }

  throw new Error(`No playable direct audio format (${formatDiagnosticSummary(diagnostics)})`);
}
