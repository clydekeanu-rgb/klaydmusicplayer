import { getYtMusic } from '../yt';
import { jsonResponse, errorResponse } from '../utils/cors';
import { getCached, setCached } from '../utils/cache';
import {
  searchJioSaavnTracks,
  upgradeThumbnailUrl,
  withTimeout,
} from '../utils/jiosaavn';
import { TrackItem, WorkerEnv } from '../types';

const YT_SEARCH_TIMEOUT_MS = 4500;
const YT_SEARCH_BLOCKED_KEY = 'yt-search-blocked';
const YT_SEARCH_BLOCKED_TTL_SECONDS = 600; // 10 min cooldown when YouTube 403s or hangs

export async function handleSearch(request: Request, env: WorkerEnv): Promise<Response> {
  const url = new URL(request.url);
  const query = url.searchParams.get('q')?.trim();

  if (!query) {
    return errorResponse('Missing search query parameter "q"', 400);
  }

  const cacheKey = `search:${query.toLowerCase()}`;
  const cached = await getCached<TrackItem[]>(env, cacheKey);
  if (cached) {
    return jsonResponse({ results: cached, cached: true });
  }

  const ytBlocked = await getCached<boolean>(env, YT_SEARCH_BLOCKED_KEY, { inMemoryOnly: true });
  let ytError: string | null = null;

  if (!ytBlocked) {
    try {
      const yt = await withTimeout(getYtMusic(), YT_SEARCH_TIMEOUT_MS, 'YouTube Music init');
      const searchResults = await withTimeout(
        yt.music.search(query, { type: 'song' }),
        YT_SEARCH_TIMEOUT_MS,
        'YouTube Music search'
      );

      const tracks: TrackItem[] = [];

      if (searchResults.contents && searchResults.contents.length > 0) {
        for (const shelf of searchResults.contents) {
          const items = (shelf as any).contents || [];
          for (const item of items) {
            if (!item.id && !item.endpoint?.payload?.videoId) continue;

            const id = item.id || item.endpoint?.payload?.videoId;
            const title = item.title?.toString() || 'Unknown Title';
            const artist = Array.isArray(item.artists)
              ? item.artists.map((a: any) => a.name).join(', ')
              : item.artist?.name || item.author?.name || 'Unknown Artist';
            const album = item.album?.name || undefined;
            const duration = item.duration?.text || undefined;
            const durationSeconds = item.duration?.seconds || undefined;

            const thumbnails = item.thumbnails || item.thumbnail?.thumbnails || [];
            let bestThumbnail = '';
            if (Array.isArray(thumbnails) && thumbnails.length > 0) {
              bestThumbnail = thumbnails[thumbnails.length - 1]?.url || '';
            }
            if (!bestThumbnail && id) {
              bestThumbnail = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
            }
            bestThumbnail = upgradeThumbnailUrl(bestThumbnail);

            tracks.push({
              id,
              title,
              artist,
              album,
              duration,
              durationSeconds,
              thumbnail: bestThumbnail,
              thumbnails,
            });
          }
        }
      }

      if (tracks.length > 0) {
        await setCached(env, cacheKey, tracks, 900);
        return jsonResponse({ results: tracks, cached: false, source: 'youtube' });
      }
    } catch (err: any) {
      ytError = err?.message || String(err);
      console.warn('YouTube search failed, falling back to JioSaavn:', ytError);
      await setCached(env, YT_SEARCH_BLOCKED_KEY, true, YT_SEARCH_BLOCKED_TTL_SECONDS, {
        inMemoryOnly: true,
      });
    }
  }

  try {
    const saavnTracks = await searchJioSaavnTracks(query, 20);
    if (saavnTracks.length > 0) {
      await setCached(env, cacheKey, saavnTracks, 900);
      return jsonResponse({ results: saavnTracks, cached: false, source: 'jiosaavn' });
    }
    return jsonResponse({ results: [], cached: false, source: 'jiosaavn' });
  } catch (saavnErr: any) {
    console.error('JioSaavn search fallback failed:', saavnErr);
    return errorResponse(
      `Failed to perform search (YouTube: ${ytError || 'cooldown'}; JioSaavn: ${saavnErr?.message || saavnErr})`,
      500
    );
  }
}
