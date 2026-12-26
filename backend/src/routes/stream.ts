import { jsonResponse, errorResponse, corsHeaders } from '../utils/cors';
import {
  resolveAudioStream,
  inspectAudioClients,
  invalidateAudioStreamCache,
  normalizeFormatPref,
  normalizeQualityPref,
  normalizeAudioContentType,
  resolveRequestOrigin,
  ResolvedAudioStream,
  StreamClientCandidate,
} from '../utils/streamResolver';
import { StreamResponse, WorkerEnv } from '../types';

export interface ProxyDependencies {
  fetchFn?: typeof fetch;
  clients?: StreamClientCandidate[];
}

function buildUpstreamHeaders(userAgent: string, rangeHeader?: string | null): Headers {
  const headers = new Headers();
  if (rangeHeader) {
    headers.set('Range', rangeHeader);
  }
  if (userAgent) {
    headers.set('User-Agent', userAgent);
  }
  return headers;
}

function parseTotalLengthFromContentRange(contentRange: string | null): string | null {
  if (!contentRange) return null;
  const match = contentRange.match(/\/(\d+)$/);
  return match ? match[1] : null;
}

function buildAudioResponseHeaders(
  upstreamResponse: Response,
  fallbackMimeType: string,
  overrideContentLength?: string | null
): Headers {
  const status = upstreamResponse.status;
  const responseHeaders = new Headers(corsHeaders);

  if (status !== 416) {
    responseHeaders.set(
      'Content-Type',
      normalizeAudioContentType(upstreamResponse.headers.get('content-type'), fallbackMimeType)
    );
  }
  responseHeaders.set('Accept-Ranges', 'bytes');
  responseHeaders.set('Content-Disposition', 'inline');
  responseHeaders.set('Vary', 'Range');

  const contentLength = overrideContentLength ?? upstreamResponse.headers.get('content-length');
  if (contentLength) {
    responseHeaders.set('Content-Length', contentLength);
  }

  // Only emit Content-Range on actual partial or unsatisfiable range responses
  if (status === 206 || status === 416) {
    const contentRange = upstreamResponse.headers.get('content-range');
    if (contentRange) {
      responseHeaders.set('Content-Range', contentRange);
    }
  }

  const etag = upstreamResponse.headers.get('etag');
  if (etag) {
    responseHeaders.set('ETag', etag);
  }

  if (status === 206 || status === 416 || status >= 400) {
    responseHeaders.set('Cache-Control', 'private, no-store');
  } else {
    responseHeaders.set('Cache-Control', 'public, max-age=60');
  }

  return responseHeaders;
}

export async function handleStream(
  videoId: string,
  request: Request,
  env: WorkerEnv,
  deps: ProxyDependencies = {}
): Promise<Response> {
  if (!videoId) {
    return errorResponse('Missing videoId', 400);
  }

  const reqUrl = new URL(request.url);
  if (reqUrl.searchParams.get('debug') === '1') {
    const clients = await inspectAudioClients(videoId, deps.clients);
    return jsonResponse({ id: videoId, clients });
  }

  const formatPref = normalizeFormatPref(reqUrl.searchParams.get('format'));
  const quality = normalizeQualityPref(reqUrl.searchParams.get('quality'));
  const forceRefresh = reqUrl.searchParams.get('refresh') === '1';

  try {
    const resolved = await resolveAudioStream(videoId, env, {
      formatPref,
      quality,
      forceRefresh,
      clients: deps.clients,
    });

    const origin = resolveRequestOrigin(request);
    const params = new URLSearchParams({ format: formatPref, quality });
    const proxyUrl = `${origin}/api/stream/${encodeURIComponent(videoId)}/audio?${params.toString()}`;

    const data: StreamResponse = {
      id: videoId,
      // Note: streamUrl is IP-bound to the backend that resolved it; browsers should use proxyUrl.
      streamUrl: resolved.url,
      proxyUrl,
      mimeType: resolved.mimeType,
      bitrate: resolved.bitrate,
      itag: resolved.itag,
      audioQuality: resolved.audioQuality,
      durationSeconds: resolved.durationSeconds,
    };

    return jsonResponse(data);
  } catch (err: any) {
    console.error(`Stream error for ${videoId}:`, err);
    return errorResponse(`Failed to extract audio stream: ${err?.message || err}`, 500);
  }
}

export async function handleAudioProxy(
  videoId: string,
  request: Request,
  env: WorkerEnv,
  deps: ProxyDependencies = {}
): Promise<Response> {
  if (!videoId) {
    return errorResponse('Missing videoId', 400);
  }

  const fetchImpl = deps.fetchFn || fetch;
  const reqUrl = new URL(request.url);
  const formatPref = normalizeFormatPref(reqUrl.searchParams.get('format'));
  const quality = normalizeQualityPref(reqUrl.searchParams.get('quality'));
  const initialRefresh = reqUrl.searchParams.get('refresh') === '1';
  const isHead = request.method === 'HEAD';
  const rangeHeader = request.headers.get('range');

  const resolve = (forceRefresh: boolean): Promise<ResolvedAudioStream> =>
    resolveAudioStream(videoId, env, {
      formatPref,
      quality,
      forceRefresh,
      clients: deps.clients,
    });

  try {
    let resolved = await resolve(initialRefresh);
    let hasRetried = initialRefresh;

    const doFetch = (target: ResolvedAudioStream, method: 'GET' | 'HEAD', range?: string | null) =>
      fetchImpl(target.url, {
        method,
        headers: buildUpstreamHeaders(target.userAgent, range),
        signal: request.signal,
      });

    let upstreamResponse = await doFetch(resolved, isHead ? 'HEAD' : 'GET', isHead ? null : rangeHeader);

    if ((upstreamResponse.status === 403 || upstreamResponse.status === 410) && !hasRetried) {
      hasRetried = true;
      await upstreamResponse.body?.cancel().catch(() => {});
      await invalidateAudioStreamCache(videoId, env, formatPref, quality);
      resolved = await resolve(true);
      upstreamResponse = await doFetch(resolved, isHead ? 'HEAD' : 'GET', isHead ? null : rangeHeader);
    }

    if (isHead) {
      if (
        upstreamResponse.status === 403 ||
        upstreamResponse.status === 405 ||
        upstreamResponse.status === 400
      ) {
        await upstreamResponse.body?.cancel().catch(() => {});
        if (resolved.contentLength) {
          const headers = new Headers(corsHeaders);
          headers.set('Content-Type', resolved.mimeType);
          headers.set('Accept-Ranges', 'bytes');
          headers.set('Content-Disposition', 'inline');
          headers.set('Vary', 'Range');
          headers.set('Content-Length', String(resolved.contentLength));
          headers.set('Cache-Control', 'public, max-age=60');
          return new Response(null, { status: 200, headers });
        }

        // Probe first byte via GET so HEAD returns accurate Content-Length on strict Google Video URLs
        const probeRes = await doFetch(resolved, 'GET', 'bytes=0-0');
        const totalLength = parseTotalLengthFromContentRange(probeRes.headers.get('content-range'));
        const headers = buildAudioResponseHeaders(probeRes, resolved.mimeType, totalLength);
        headers.delete('Content-Range');
        await probeRes.body?.cancel().catch(() => {});
        return new Response(null, {
          status: probeRes.ok || probeRes.status === 206 ? 200 : probeRes.status,
          headers,
        });
      }

      const headers = buildAudioResponseHeaders(upstreamResponse, resolved.mimeType);
      await upstreamResponse.body?.cancel().catch(() => {});
      return new Response(null, {
        status: upstreamResponse.status === 206 ? 200 : upstreamResponse.status,
        statusText: upstreamResponse.statusText,
        headers,
      });
    }

    const responseHeaders = buildAudioResponseHeaders(upstreamResponse, resolved.mimeType);
    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  } catch (err: any) {
    console.error(`Audio proxy error for ${videoId}:`, err);
    return errorResponse(`Failed to proxy audio: ${err?.message || err}`, 500);
  }
}
