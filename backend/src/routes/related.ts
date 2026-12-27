import { getYtMusic } from '../yt';
import { jsonResponse, errorResponse } from '../utils/cors';
import { getCached, setCached } from '../utils/cache';
import {
  getJioSaavnRelatedTracks,
  isSaavnTrackId,
  stripSaavnPrefix,
  upgradeThumbnailUrl,
  withTimeout,
} from '../utils/jiosaavn';
import { TrackItem, WorkerEnv } from '../types';

const YT_RELATED_TIMEOUT_MS = 4500;

export async function handleRelated(videoId: string, env: WorkerEnv): Promise<Response> {
  if (!videoId) {
    return errorResponse('Missing videoId', 400);
  }

  const cacheKey = `related:${videoId}`;
  const cached = await getCached<TrackItem[]>(env, cacheKey);
  if (cached) {
    return jsonResponse({ results: cached, cached: true });
  }

  if (isSaavnTrackId(videoId)) {
    try {
      const tracks = await getJioSaavnRelatedTracks(stripSaavnPrefix(videoId));
      await setCached(env, cacheKey, tracks, 1800);
      return jsonResponse({ results: tracks, cached: false, source: 'jiosaavn' });
    } catch (err: any) {
      console.warn(`JioSaavn related error for ${videoId}:`, err);
      return jsonResponse({ results: [], cached: false, source: 'jiosaavn' });
    }
  }

  try {
    const yt = await withTimeout(getYtMusic(), YT_RELATED_TIMEOUT_MS, 'YouTube related init');
    const upNext = await withTimeout(
      yt.music.getUpNext(videoId),
      YT_RELATED_TIMEOUT_MS,
      'YouTube related'
    );

    const tracks: TrackItem[] = [];
    const contents = upNext.contents || [];

    for (const rawItem of contents) {
      const it = rawItem as any;
      if (!it.id && !it.endpoint?.payload?.videoId) continue;
      const id = it.id || it.endpoint?.payload?.videoId;
      if (id === videoId) continue;

      const title = it.title?.toString() || 'Unknown Title';
      const artist = Array.isArray(it.artists)
        ? it.artists.map((a: any) => a.name).join(', ')
        : it.artist?.name || it.author?.name || 'Unknown Artist';
      const album = it.album?.name || undefined;
      const duration = it.duration?.text || undefined;
      const durationSeconds = it.duration?.seconds || undefined;

      const thumbnails = it.thumbnails || it.thumbnail?.thumbnails || [];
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

    await setCached(env, cacheKey, tracks, 1800);

    return jsonResponse({ results: tracks, cached: false, source: 'youtube' });
  } catch (err: any) {
    console.warn(`Related error for ${videoId}:`, err?.message || err);
    return jsonResponse({ results: [], cached: false });
  }
}
