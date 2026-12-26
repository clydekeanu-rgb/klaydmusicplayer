import { jsonResponse, errorResponse, corsHeaders } from '../utils/cors';
import {
  resolveAudioStream,
  inspectAudioClients,
  invalidateAudioStreamCache,
  normalizeFormatPref,
  normalizeQualityPref,
  normalizeSourceMode,
  normalizeAudioContentType,
  resolveRequestOrigin,
  getUpstreamChunkBytes,
  ResolvedAudioStream,
  StreamClientCandidate,
} from '../utils/streamResolver';
import { SaavnStreamMatch, TrackMatchTarget } from '../utils/jiosaavn';
import { StreamResponse, WorkerEnv } from '../types';

export interface ProxyDependencies {
  fetchFn?: typeof fetch;
  clients?: StreamClientCandidate[];
  saavnResolver?: (target: TrackMatchTarget) => Promise<SaavnStreamMatch | null>;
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

function parseTrackHints(reqUrl: URL): Partial<TrackMatchTarget> {
  const title = reqUrl.searchParams.get('title')?.trim();
  const artist = reqUrl.searchParams.get('artist')?.trim();
  const durRaw = reqUrl.searchParams.get('duration');
  const durationNum = durRaw ? Number(durRaw) : NaN;
  return {
    ...(title ? { title } : {}),
    ...(artist ? { artist } : {}),
    ...(Number.isFinite(durationNum) && durationNum > 0 ? { durationSeconds: durationNum } : {}),
  };
}

interface ParsedRange {
  hasRange: boolean;
  start: number;
  end: number | null;
  passthrough: boolean;
}

function parseClientRange(rangeHeader: string | null, totalLength: number | null): ParsedRange {
  if (!rangeHeader) {
    return { hasRange: false, start: 0, end: totalLength ? totalLength - 1 : null, passthrough: false };
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    return { hasRange: true, start: 0, end: null, passthrough: true };
  }
  const [, startStr, endStr] = match;
  if (!startStr && endStr) {
    // Suffix range: bytes=-N
    if (totalLength === null) {
      return { hasRange: true, start: 0, end: null, passthrough: true };
    }
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0) {
      return { hasRange: true, start: 0, end: null, passthrough: true };
    }
    return {
      hasRange: true,
      start: Math.max(0, totalLength - suffix),
      end: totalLength - 1,
      passthrough: false,
    };
  }
  const start = startStr ? Number(startStr) : 0;
  const end = endStr ? Number(endStr) : totalLength ? totalLength - 1 : null;
  if (!Number.isFinite(start) || start < 0 || (end !== null && (!Number.isFinite(end) || end < start))) {
    return { hasRange: true, start: 0, end: null, passthrough: true };
  }
  return { hasRange: true, start, end, passthrough: false };
}

function buildAudioResponseHeaders(
  upstreamResponse: Response,
  fallbackMimeType: string,
  source: 'youtube' | 'jiosaavn',
  overrideContentLength?: string | null,
  overrideContentRange?: string | null,
  forcePartial?: boolean
): Headers {
  const status = forcePartial ? 206 : upstreamResponse.status;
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
  responseHeaders.set('X-Audio-Source', source);

  const contentLength = overrideContentLength ?? upstreamResponse.headers.get('content-length');
  if (contentLength) {
    responseHeaders.set('Content-Length', contentLength);
  }

  // Only emit Content-Range on actual partial or unsatisfiable range responses
  if (status === 206 || status === 416) {
    const contentRange = overrideContentRange ?? upstreamResponse.headers.get('content-range');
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
  const hints = parseTrackHints(reqUrl);

  if (reqUrl.searchParams.get('debug') === '1') {
    const report = await inspectAudioClients(videoId, env, {
      clients: deps.clients,
      hints,
      saavnResolver: deps.saavnResolver,
    });
    return jsonResponse({ id: videoId, ...report });
  }

  const formatPref = normalizeFormatPref(reqUrl.searchParams.get('format'));
  const quality = normalizeQualityPref(reqUrl.searchParams.get('quality'));
  const sourceMode = normalizeSourceMode(
    reqUrl.searchParams.get('fallback'),
    reqUrl.searchParams.get('prefer')
  );
  const forceRefresh = reqUrl.searchParams.get('refresh') === '1';

  try {
    const resolved = await resolveAudioStream(videoId, env, {
      formatPref,
      quality,
      sourceMode,
      forceRefresh,
      clients: deps.clients,
      hints,
      saavnResolver: deps.saavnResolver,
    });

    const origin = resolveRequestOrigin(request);
    const params = new URLSearchParams({ format: formatPref, quality });
    if (hints.title) params.set('title', hints.title);
    if (hints.artist) params.set('artist', hints.artist);
    if (hints.durationSeconds) params.set('duration', String(Math.round(hints.durationSeconds)));
    if (sourceMode === 'youtube') params.set('fallback', '0');
    if (sourceMode === 'fallback-first') params.set('prefer', 'fallback');
    const proxyUrl = `${origin}/api/stream/${encodeURIComponent(videoId)}/audio?${params.toString()}`;

    const data: StreamResponse = {
      id: videoId,
      ...(resolved.source === 'jiosaavn'
        ? { directUrl: resolved.url }
        : { streamUrl: resolved.url }),
      proxyUrl,
      mimeType: resolved.mimeType,
      bitrate: resolved.bitrate,
      itag: resolved.itag,
      audioQuality: resolved.audioQuality,
      durationSeconds: resolved.durationSeconds,
      source: resolved.source,
      matchedTitle: resolved.matchedTitle,
      matchedArtist: resolved.matchedArtist,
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
  const sourceMode = normalizeSourceMode(
    reqUrl.searchParams.get('fallback'),
    reqUrl.searchParams.get('prefer')
  );
  const hints = parseTrackHints(reqUrl);
  const initialRefresh = reqUrl.searchParams.get('refresh') === '1';
  const forceProxy = reqUrl.searchParams.get('proxy') === '1';
  const isHead = request.method === 'HEAD';
  const rangeHeader = request.headers.get('range');

  const resolve = (forceRefresh: boolean): Promise<ResolvedAudioStream> =>
    resolveAudioStream(videoId, env, {
      formatPref,
      quality,
      sourceMode,
      forceRefresh,
      clients: deps.clients,
      hints,
      saavnResolver: deps.saavnResolver,
    });

  try {
    let resolved = await resolve(initialRefresh);
    let hasRetried = initialRefresh;

    // JioSaavn CDN supports CORS (*), Range/206, and audio/mp4 directly without IP binding.
    // Redirecting saves Render free-tier bandwidth and streams at full CDN speed.
    if (resolved.source === 'jiosaavn' && !forceProxy) {
      const headers = new Headers(corsHeaders);
      headers.set('Location', resolved.url);
      headers.set('Cache-Control', 'private, max-age=300');
      headers.set('X-Audio-Source', 'jiosaavn');
      return new Response(null, { status: 302, headers });
    }

    const doFetch = (target: ResolvedAudioStream, method: 'GET' | 'HEAD', range?: string | null) =>
      fetchImpl(target.url, {
        method,
        headers: buildUpstreamHeaders(target.userAgent, range),
        signal: request.signal,
      });

    if (isHead) {
      let upstreamResponse = await doFetch(resolved, 'HEAD', null);
      if ((upstreamResponse.status === 403 || upstreamResponse.status === 410) && !hasRetried) {
        hasRetried = true;
        await upstreamResponse.body?.cancel().catch(() => {});
        await invalidateAudioStreamCache(videoId, env, formatPref, quality);
        resolved = await resolve(true);
        if (resolved.source === 'jiosaavn' && !forceProxy) {
          const headers = new Headers(corsHeaders);
          headers.set('Location', resolved.url);
          headers.set('Cache-Control', 'private, max-age=300');
          headers.set('X-Audio-Source', 'jiosaavn');
          return new Response(null, { status: 302, headers });
        }
        upstreamResponse = await doFetch(resolved, 'HEAD', null);
      }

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
          headers.set('X-Audio-Source', resolved.source);
          headers.set('Content-Length', String(resolved.contentLength));
          headers.set('Cache-Control', 'public, max-age=60');
          return new Response(null, { status: 200, headers });
        }

        const probeRes = await doFetch(resolved, 'GET', 'bytes=0-0');
        const totalLength = parseTotalLengthFromContentRange(probeRes.headers.get('content-range'));
        const headers = buildAudioResponseHeaders(probeRes, resolved.mimeType, resolved.source, totalLength);
        headers.delete('Content-Range');
        await probeRes.body?.cancel().catch(() => {});
        return new Response(null, {
          status: probeRes.ok || probeRes.status === 206 ? 200 : probeRes.status,
          headers,
        });
      }

      const headers = buildAudioResponseHeaders(upstreamResponse, resolved.mimeType, resolved.source);
      await upstreamResponse.body?.cancel().catch(() => {});
      return new Response(null, {
        status: upstreamResponse.status === 206 ? 200 : upstreamResponse.status,
        statusText: upstreamResponse.statusText,
        headers,
      });
    }

    // Bounded Range chunking for googlevideo.com (mirrors BitChord ChunkedDataSource)
    // avoids Google's ~15-32 KB/s throttling on continuous full-file reads.
    const chunkBytes = resolved.source === 'youtube' ? getUpstreamChunkBytes(resolved.url) : 0;
    const knownTotal = resolved.contentLength ?? null;
    const parsedRange = parseClientRange(rangeHeader, knownTotal);
    const shouldChunk =
      chunkBytes > 0 &&
      !parsedRange.passthrough &&
      (parsedRange.end === null || parsedRange.end - parsedRange.start + 1 > chunkBytes);

    if (shouldChunk) {
      const firstEnd =
        parsedRange.end !== null
          ? Math.min(parsedRange.start + chunkBytes - 1, parsedRange.end)
          : parsedRange.start + chunkBytes - 1;
      let firstRes = await doFetch(resolved, 'GET', `bytes=${parsedRange.start}-${firstEnd}`);

      if ((firstRes.status === 403 || firstRes.status === 410) && !hasRetried) {
        hasRetried = true;
        await firstRes.body?.cancel().catch(() => {});
        await invalidateAudioStreamCache(videoId, env, formatPref, quality);
        resolved = await resolve(true);
        if (resolved.source === 'jiosaavn' && !forceProxy) {
          const headers = new Headers(corsHeaders);
          headers.set('Location', resolved.url);
          headers.set('Cache-Control', 'private, max-age=300');
          headers.set('X-Audio-Source', 'jiosaavn');
          return new Response(null, { status: 302, headers });
        }
        firstRes = await doFetch(resolved, 'GET', `bytes=${parsedRange.start}-${firstEnd}`);
      }

      if (firstRes.status !== 206) {
        const headers = buildAudioResponseHeaders(firstRes, resolved.mimeType, resolved.source);
        return new Response(firstRes.body, {
          status: firstRes.status,
          statusText: firstRes.statusText,
          headers,
        });
      }

      const detectedTotalRaw = parseTotalLengthFromContentRange(firstRes.headers.get('content-range'));
      const totalLength = detectedTotalRaw ? Number(detectedTotalRaw) : knownTotal;
      if (!totalLength || !Number.isFinite(totalLength)) {
        const headers = buildAudioResponseHeaders(firstRes, resolved.mimeType, resolved.source);
        return new Response(firstRes.body, {
          status: firstRes.status,
          statusText: firstRes.statusText,
          headers,
        });
      }

      const responseStart = parsedRange.start;
      const responseEnd =
        parsedRange.hasRange && parsedRange.end !== null
          ? Math.min(parsedRange.end, totalLength - 1)
          : totalLength - 1;
      const responseLength = responseEnd - responseStart + 1;
      const responseStatus = parsedRange.hasRange ? 206 : 200;
      const responseHeaders = buildAudioResponseHeaders(
        firstRes,
        resolved.mimeType,
        resolved.source,
        String(responseLength),
        `bytes ${responseStart}-${responseEnd}/${totalLength}`,
        parsedRange.hasRange
      );

      let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      let canceled = false;
      const firstBody = firstRes.body;
      const initialCursor = Math.min(responseEnd + 1, firstEnd + 1);

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          let cursor = initialCursor;
          let currentBody: ReadableStream<Uint8Array> | null = firstBody;
          let currentResolved = resolved;
          let retriedMidStream = hasRetried;

          try {
            while (!canceled && !request.signal.aborted) {
              if (currentBody) {
                activeReader = currentBody.getReader();
                while (!canceled && !request.signal.aborted) {
                  const { done, value } = await activeReader.read();
                  if (done) break;
                  if (value && value.byteLength > 0) {
                    controller.enqueue(value);
                  }
                }
                await activeReader.cancel().catch(() => {});
                activeReader = null;
                currentBody = null;
              }

              if (cursor > responseEnd || canceled || request.signal.aborted) {
                break;
              }

              const nextEnd = Math.min(cursor + chunkBytes - 1, responseEnd);
              let chunkRes = await doFetch(currentResolved, 'GET', `bytes=${cursor}-${nextEnd}`);
              if ((chunkRes.status === 403 || chunkRes.status === 410) && !retriedMidStream) {
                retriedMidStream = true;
                await chunkRes.body?.cancel().catch(() => {});
                await invalidateAudioStreamCache(videoId, env, formatPref, quality);
                currentResolved = await resolve(true);
                chunkRes = await doFetch(currentResolved, 'GET', `bytes=${cursor}-${nextEnd}`);
              }

              if (!chunkRes.ok && chunkRes.status !== 206) {
                await chunkRes.body?.cancel().catch(() => {});
                controller.error(new Error(`Upstream chunk failed with status ${chunkRes.status}`));
                return;
              }

              currentBody = chunkRes.body;
              cursor = nextEnd + 1;
            }
            if (!canceled) {
              controller.close();
            }
          } catch (err) {
            if (!canceled) {
              controller.error(err);
            }
          }
        },
        async cancel() {
          canceled = true;
          if (activeReader) {
            await activeReader.cancel().catch(() => {});
            activeReader = null;
          } else {
            await firstBody?.cancel().catch(() => {});
          }
        },
      });

      return new Response(stream, { status: responseStatus, headers: responseHeaders });
    }

    // Standard single-request path (small Range probes like bytes=0-1, or proxied JioSaavn)
    let upstreamResponse = await doFetch(resolved, 'GET', rangeHeader);
    if ((upstreamResponse.status === 403 || upstreamResponse.status === 410) && !hasRetried) {
      hasRetried = true;
      await upstreamResponse.body?.cancel().catch(() => {});
      await invalidateAudioStreamCache(videoId, env, formatPref, quality);
      resolved = await resolve(true);
      if (resolved.source === 'jiosaavn' && !forceProxy) {
        const headers = new Headers(corsHeaders);
        headers.set('Location', resolved.url);
        headers.set('Cache-Control', 'private, max-age=300');
        headers.set('X-Audio-Source', 'jiosaavn');
        return new Response(null, { status: 302, headers });
      }
      upstreamResponse = await doFetch(resolved, 'GET', rangeHeader);
    }

    const responseHeaders = buildAudioResponseHeaders(upstreamResponse, resolved.mimeType, resolved.source);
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
