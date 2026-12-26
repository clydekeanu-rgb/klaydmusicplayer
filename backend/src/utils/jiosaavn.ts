import { decryptDesEcbBase64 } from './des';

const SAAVN_API_URL = 'https://www.jiosaavn.com/api.php';
const SAAVN_DES_KEY = '38346591';
const MIN_USABLE_KBPS = 96; // BitChord threshold: refuse 48/96 kbps downgrades
const SAAVN_TIMEOUT_MS = 6000;

const SAAVN_HEADERS: Record<string, string> = {
  Accept: 'application/json',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  'X-Forwarded-For': '49.36.0.1',
  'X-Real-IP': '49.36.0.1',
  'Accept-Language': 'en-IN,en;q=0.9',
  Cookie: 'explicit_content=1',
};

const MISMATCH_TAGS = [
  'remix',
  'cover',
  'karaoke',
  'instrumental',
  'slowed',
  'reverb',
  'nightcore',
  'sped up',
  '8d',
  'live',
  'acoustic',
  'mashup',
  'lofi',
  'lo-fi',
  'tribute',
  'piano',
];

export interface SaavnArtistItem {
  id?: string;
  name?: string;
}

export interface SaavnRawSong {
  id?: string;
  title?: string;
  explicit_content?: string | boolean;
  more_info?: {
    album?: string;
    encrypted_media_url?: string;
    duration?: string | number;
    '320kbps'?: string | boolean;
    artistMap?: {
      primary_artists?: SaavnArtistItem[];
    };
  };
}

export interface SaavnStreamMatch {
  url: string;
  kbps: number | null;
  bitrate: number;
  mimeType: string;
  matchedId: string;
  matchedTitle: string;
  matchedArtist: string;
  durationSeconds?: number;
  explicit: boolean;
}

export interface TrackMatchTarget {
  title: string;
  artist?: string;
  durationSeconds?: number;
}

export function decodeHtmlEntities(input: string): string {
  return (input || '')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

export function cleanTrackTitle(rawTitle: string): string {
  return decodeHtmlEntities(rawTitle)
    .replace(/\s*\([^)]*(?:official|music video|video|audio|lyric|lyrics|visualizer|visualiser|hd|4k|remastered|feat\.?|ft\.?)[^)]*\)/gi, '')
    .replace(/\s*\[[^\]]*(?:official|music video|video|audio|lyric|lyrics|visualizer|visualiser|hd|4k|remastered|feat\.?|ft\.?)[^\]]*\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function cleanArtistName(rawArtist?: string): string {
  if (!rawArtist) return '';
  return decodeHtmlEntities(rawArtist)
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/VEVO$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeTokens(text: string): string[] {
  return decodeHtmlEntities(text)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function tokenJaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersect = 0;
  for (const token of setA) {
    if (setB.has(token)) intersect++;
  }
  const union = setA.size + setB.size - intersect;
  return union > 0 ? intersect / union : 0;
}

function hasTag(normalizedText: string, tag: string): boolean {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`, 'i').test(normalizedText);
}

function extractPrimaryArtists(song: SaavnRawSong): string[] {
  const list = song.more_info?.artistMap?.primary_artists || [];
  return list
    .map((a) => cleanArtistName(a?.name || ''))
    .filter(Boolean);
}

function isExplicitSong(song: SaavnRawSong): boolean {
  return song.explicit_content === '1' || song.explicit_content === true || String(song.explicit_content).toLowerCase() === 'true';
}

/**
 * Selects the highest JioSaavn rendition without dropping query parameters.
 * Mirrors BitChord's selectBestSaavnStream() in JioSaavnService.kt.
 */
export function selectBestSaavnStream(
  decryptedUrl: string,
  supports320: boolean
): { url: string; kbps: number | null } | null {
  const cleanUrl = (decryptedUrl || '').trim().replace(/^http:\/\//i, 'https://');
  if (!cleanUrl) return null;

  const regex = /_(48|96|160|320)\.(mp4|aac|mp3)(?=[?#]|$)/i;
  const match = regex.exec(cleanUrl);
  if (!match) {
    return { url: cleanUrl, kbps: null };
  }

  const offered = Number(match[1]);
  if (!supports320) {
    return { url: cleanUrl, kbps: Number.isFinite(offered) ? offered : null };
  }

  const ext = match[2];
  const upgraded =
    cleanUrl.slice(0, match.index) +
    `_320.${ext}` +
    cleanUrl.slice(match.index + match[0].length);

  return { url: upgraded, kbps: 320 };
}

export function rankSaavnCandidates(
  target: TrackMatchTarget,
  candidates: SaavnRawSong[]
): SaavnRawSong[] {
  const cleanedTargetTitle = cleanTrackTitle(target.title);
  const targetTitleTokens = normalizeTokens(cleanedTargetTitle);
  const targetFullTitleNorm = normalizeTokens(target.title).join(' ');
  const cleanedTargetArtist = cleanArtistName(target.artist);
  const targetArtistTokens = normalizeTokens(cleanedTargetArtist);
  const targetDur = target.durationSeconds && target.durationSeconds > 0 ? target.durationSeconds : 0;

  if (targetTitleTokens.length === 0) return [];

  const scored: Array<{ song: SaavnRawSong; score: number }> = [];

  for (const song of candidates) {
    if (!song?.id || !song?.title) continue;

    const rawCandTitle = decodeHtmlEntities(song.title);
    const candTitleNorm = normalizeTokens(rawCandTitle).join(' ');
    const candCleanTitleTokens = normalizeTokens(cleanTrackTitle(rawCandTitle));

    // Reject edition mismatches (e.g., remix/karaoke/slowed/live when target isn't one)
    let editionMismatch = false;
    for (const tag of MISMATCH_TAGS) {
      if (hasTag(candTitleNorm, tag) && !hasTag(targetFullTitleNorm, tag)) {
        editionMismatch = true;
        break;
      }
    }
    if (editionMismatch) continue;

    const exactTitle =
      candCleanTitleTokens.length > 0 &&
      candCleanTitleTokens.join(' ') === targetTitleTokens.join(' ');
    const titleOverlap = tokenJaccard(targetTitleTokens, candCleanTitleTokens);

    if (!exactTitle && titleOverlap < 0.5) continue;

    const candDurRaw = song.more_info?.duration;
    const candDur = candDurRaw !== undefined ? Number(candDurRaw) : 0;
    if (targetDur > 0 && candDur > 0 && Math.abs(candDur - targetDur) > 12) {
      continue;
    }

    let score = exactTitle ? 55 : titleOverlap * 45;
    if (!exactTitle && candCleanTitleTokens.join(' ').startsWith(targetTitleTokens.join(' '))) {
      score += 8;
    }

    // Artist overlap check
    const candArtists = extractPrimaryArtists(song);
    const candArtistTokens = normalizeTokens(candArtists.join(' '));
    if (targetArtistTokens.length > 0 && candArtistTokens.length > 0) {
      const targetArtistSet = new Set(targetArtistTokens);
      const matches = candArtistTokens.filter((t) => targetArtistSet.has(t)).length;
      if (matches > 0) {
        score += 25;
      } else {
        score -= 20;
      }
    }

    // Duration proximity
    if (targetDur > 0 && candDur > 0) {
      const delta = Math.abs(candDur - targetDur);
      if (delta <= 3) score += 20;
      else if (delta <= 7) score += 12;
      else score += 4;
    }

    // BitChord tie-breaker: prefer uncensored explicit editions
    if (isExplicitSong(song)) {
      score += 2;
    }

    if (score >= 50) {
      scored.push({ song, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map((entry) => entry.song);
}

async function fetchWithTimeout(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs = SAAVN_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, {
      headers: SAAVN_HEADERS,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSaavnDetails(songId: string, fetchFn: typeof fetch): Promise<SaavnRawSong | null> {
  const params = new URLSearchParams({
    __call: 'song.getDetails',
    _format: 'json',
    _marker: '0',
    api_version: '4',
    ctx: 'android',
    pids: songId,
  });

  const res = await fetchWithTimeout(`${SAAVN_API_URL}?${params.toString()}`, fetchFn);
  if (!res.ok) return null;

  const root = (await res.json()) as any;
  if (!root || typeof root !== 'object') return null;

  // song.getDetails may return either {"songs":[...]} or {"<id>": {...}} (per BitChord)
  if (Array.isArray(root.songs) && root.songs.length > 0) {
    return root.songs[0] as SaavnRawSong;
  }
  const values = Object.values(root);
  const firstObj = values.find((v) => v && typeof v === 'object' && !Array.isArray(v));
  return (firstObj as SaavnRawSong) || null;
}

export async function resolveJioSaavnStream(
  target: TrackMatchTarget,
  fetchFn: typeof fetch = fetch
): Promise<SaavnStreamMatch | null> {
  const cleanTitle = cleanTrackTitle(target.title);
  if (!cleanTitle) return null;

  const cleanArtist = cleanArtistName(target.artist);
  const primaryArtist = cleanArtist.split(/,|&|\bfeat\.?\b|\bft\.?\b/i)[0]?.trim() || '';
  const query = `${cleanTitle} ${primaryArtist}`.trim();

  const params = new URLSearchParams({
    __call: 'search.getResults',
    _format: 'json',
    _marker: '0',
    api_version: '4',
    ctx: 'android',
    q: query,
    p: '1',
    n: '8',
  });

  const searchRes = await fetchWithTimeout(`${SAAVN_API_URL}?${params.toString()}`, fetchFn);
  if (!searchRes.ok) return null;

  const searchData = (await searchRes.json()) as { results?: SaavnRawSong[] };
  const results = Array.isArray(searchData?.results) ? searchData.results : [];
  if (results.length === 0) return null;

  const ranked = rankSaavnCandidates(target, results);
  for (const candidate of ranked.slice(0, 3)) {
    const id = candidate.id;
    if (!id) continue;

    let songData = candidate;
    if (!songData.more_info?.encrypted_media_url) {
      const detailed = await fetchSaavnDetails(id, fetchFn);
      if (detailed) songData = detailed;
    }

    const encrypted = songData.more_info?.encrypted_media_url;
    if (!encrypted) continue;

    let decrypted = '';
    try {
      decrypted = decryptDesEcbBase64(encrypted, SAAVN_DES_KEY);
    } catch {
      continue;
    }
    if (!decrypted) continue;

    const raw320 = songData.more_info?.['320kbps'];
    const supports320 = raw320 === true || String(raw320).toLowerCase() === 'true';
    const best = selectBestSaavnStream(decrypted, supports320);
    if (!best || !best.url) continue;

    if (best.kbps !== null && best.kbps <= MIN_USABLE_KBPS) {
      continue;
    }

    const artists = extractPrimaryArtists(songData);
    const durNum = Number(songData.more_info?.duration);

    return {
      url: best.url,
      kbps: best.kbps,
      bitrate: (best.kbps || 160) * 1000,
      mimeType: best.url.toLowerCase().includes('.mp3') ? 'audio/mpeg' : 'audio/mp4',
      matchedId: id,
      matchedTitle: decodeHtmlEntities(songData.title || target.title),
      matchedArtist: artists.join(', ') || cleanArtist,
      durationSeconds: Number.isFinite(durNum) && durNum > 0 ? durNum : target.durationSeconds,
      explicit: isExplicitSong(songData),
    };
  }

  return null;
}
