import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pickBestAudioFormat,
  parseExpireTtl,
  resolveRequestOrigin,
  normalizeAudioContentType,
  resolveAudioStream,
  invalidateAudioStreamCache,
} from '../src/utils/streamResolver';
import { handleAudioProxy, handleStream } from '../src/routes/stream';

test('pickBestAudioFormat prefers audio/mp4 AAC over higher-bitrate audio/webm for iOS compatibility', () => {
  const formats = [
    { has_audio: true, has_video: false, mime_type: 'audio/webm; codecs="opus"', bitrate: 160000, itag: 251, url: 'https://example.com/opus' },
    { has_audio: true, has_video: false, mime_type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, itag: 140, url: 'https://example.com/aac-hi' },
    { has_audio: true, has_video: false, mime_type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 48000, itag: 139, url: 'https://example.com/aac-lo' },
    { has_audio: true, has_video: true, mime_type: 'video/mp4', bitrate: 500000, itag: 18, url: 'https://example.com/muxed' },
  ];

  assert.equal(pickBestAudioFormat(formats, 'mp4', 'high')?.itag, 140);
  assert.equal(pickBestAudioFormat(formats, 'auto', 'auto')?.itag, 140);
  assert.equal(pickBestAudioFormat(formats, 'mp4', 'medium')?.itag, 139);
  assert.equal(pickBestAudioFormat(formats, 'webm', 'high')?.itag, 251);
});

test('pickBestAudioFormat falls back to available audio-only format if preferred container is missing', () => {
  const formats = [
    { has_audio: true, has_video: false, mime_type: 'audio/webm; codecs="opus"', bitrate: 128000, itag: 251, url: 'https://example.com/opus' },
  ];
  assert.equal(pickBestAudioFormat(formats, 'mp4', 'high')?.itag, 251);
});

test('parseExpireTtl applies 5-minute safety margin and clamps bounds', () => {
  const now = 1_700_000_000;
  assert.equal(parseExpireTtl(`https://g.test/v?expire=${now + 1000}`, now), 700);
  assert.equal(parseExpireTtl(`https://g.test/v?expire=${now + 100}`, now), 60);
  assert.equal(parseExpireTtl(`https://g.test/v?expire=${now + 10000}`, now), 1800);
  assert.equal(parseExpireTtl('https://g.test/v', now), 300);
});

test('resolveRequestOrigin handles comma-separated x-forwarded-proto and x-forwarded-host', () => {
  const req = new Request('http://127.0.0.1:8787/api/stream/abc', {
    headers: {
      'x-forwarded-proto': 'https, http',
      'x-forwarded-host': 'api.example.com, internal.local',
    },
  });
  assert.equal(resolveRequestOrigin(req), 'https://api.example.com');
});

test('normalizeAudioContentType strips codecs and avoids application/octet-stream', () => {
  assert.equal(normalizeAudioContentType('audio/mp4; codecs="mp4a.40.2"'), 'audio/mp4');
  assert.equal(normalizeAudioContentType('application/octet-stream', 'audio/mp4'), 'audio/mp4');
  assert.equal(normalizeAudioContentType(null, 'audio/webm; codecs="opus"'), 'audio/webm');
});

test('resolveAudioStream falls back from IOS to ANDROID and skips KV writes', async () => {
  let kvWrites = 0;
  const env = {
    MUSIC_CACHE: {
      get: async () => null,
      put: async () => {
        kvWrites++;
      },
      delete: async () => {},
    },
  };

  const clients = [
    {
      clientType: 'IOS' as const,
      resolve: async () => {
        throw new Error('IOS blocked');
      },
    },
    {
      clientType: 'ANDROID' as const,
      resolve: async () => ({
        formats: [
          { has_audio: true, has_video: false, mime_type: 'audio/mp4', bitrate: 128000, itag: 140, url: 'https://g.test/android?expire=2000000000', content_length: 12345 },
        ],
        durationSeconds: 180,
        userAgent: 'AndroidTestUA/1.0',
      }),
    },
  ];

  await invalidateAudioStreamCache('vid-fallback', env, 'mp4', 'high');
  const resolved = await resolveAudioStream('vid-fallback', env, { clients, formatPref: 'mp4', quality: 'high' });
  assert.equal(resolved.clientType, 'ANDROID');
  assert.equal(resolved.userAgent, 'AndroidTestUA/1.0');
  assert.equal(resolved.contentLength, 12345);
  assert.equal(kvWrites, 0);
});

test('handleAudioProxy retries on 403, cancels failed body, honors ?refresh=1, and passes 416 cleanly', async () => {
  let resolveCount = 0;
  let canceledFirstBody = false;
  const clients = [
    {
      clientType: 'IOS' as const,
      resolve: async () => {
        resolveCount++;
        return {
          formats: [
            {
              has_audio: true,
              has_video: false,
              mime_type: 'audio/mp4',
              bitrate: 128000,
              itag: 140,
              url: `https://g.test/audio-v${resolveCount}?expire=2000000000`,
              content_length: 5000,
            },
          ],
          userAgent: 'IosTestUA/20.0',
        };
      },
    },
  ];

  const fetchCalls: Array<{ url: string; ua: string | null; range: string | null; method: string }> = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    fetchCalls.push({
      url,
      ua: headers.get('user-agent'),
      range: headers.get('range'),
      method: init?.method || 'GET',
    });

    if (url.includes('audio-v1')) {
      const body = new ReadableStream({
        cancel() {
          canceledFirstBody = true;
        },
      });
      return new Response(body, { status: 403 });
    }

    if (headers.get('range') === 'bytes=99999-') {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': 'bytes */5000' },
      });
    }

    return new Response(new Uint8Array([1, 2]), {
      status: 206,
      headers: {
        'Content-Type': 'audio/mp4; codecs="mp4a.40.2"',
        'Content-Range': 'bytes 0-1/5000',
        'Content-Length': '2',
      },
    });
  };

  await invalidateAudioStreamCache('vid-retry', {}, 'mp4', 'high');

  const res = await handleAudioProxy(
    'vid-retry',
    new Request('http://localhost:8787/api/stream/vid-retry/audio?format=mp4&quality=high', {
      headers: { Range: 'bytes=0-1' },
    }),
    {},
    { fetchFn, clients }
  );

  assert.equal(res.status, 206);
  assert.equal(canceledFirstBody, true);
  assert.equal(resolveCount, 2);
  assert.equal(res.headers.get('content-type'), 'audio/mp4');
  assert.equal(res.headers.get('content-range'), 'bytes 0-1/5000');
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.equal(fetchCalls[0].ua, 'IosTestUA/20.0');

  // Verify ?refresh=1 forces re-resolution even with valid cache
  const resRefresh = await handleAudioProxy(
    'vid-retry',
    new Request('http://localhost:8787/api/stream/vid-retry/audio?format=mp4&quality=high&refresh=1', {
      headers: { Range: 'bytes=99999-' },
    }),
    {},
    { fetchFn, clients }
  );
  assert.equal(resolveCount, 3);
  assert.equal(resRefresh.status, 416);
  assert.equal(resRefresh.headers.get('content-range'), 'bytes */5000');
});

test('handleAudioProxy synthesizes HEAD response from contentLength when upstream rejects HEAD', async () => {
  const clients = [
    {
      clientType: 'IOS' as const,
      resolve: async () => ({
        formats: [
          {
            has_audio: true,
            has_video: false,
            mime_type: 'audio/mp4',
            bitrate: 128000,
            itag: 140,
            url: 'https://g.test/head-test?expire=2000000000',
            content_length: 987654,
          },
        ],
        userAgent: 'IosTestUA/20.0',
      }),
    },
  ];

  const fetchFn: typeof fetch = async () => new Response(null, { status: 405 });
  await invalidateAudioStreamCache('vid-head', {}, 'mp4', 'high');

  const res = await handleAudioProxy(
    'vid-head',
    new Request('http://localhost:8787/api/stream/vid-head/audio?format=mp4', { method: 'HEAD' }),
    {},
    { fetchFn, clients }
  );

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), '987654');
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('content-type'), 'audio/mp4');
  assert.equal(await res.text(), '');
});

test('handleStream builds HTTPS proxyUrl from forwarded headers and preserves query params', async () => {
  const clients = [
    {
      clientType: 'IOS' as const,
      resolve: async () => ({
        formats: [
          { has_audio: true, has_video: false, mime_type: 'audio/mp4', bitrate: 128000, itag: 140, url: 'https://g.test/meta?expire=2000000000' },
        ],
        userAgent: 'IosTestUA/20.0',
      }),
    },
  ];

  await invalidateAudioStreamCache('vid-meta', {}, 'mp4', 'medium');
  const res = await handleStream(
    'vid-meta',
    new Request('http://127.0.0.1:8787/api/stream/vid-meta?format=mp4&quality=medium', {
      headers: { 'x-forwarded-proto': 'https, http', 'x-forwarded-host': 'stream.example.com' },
    }),
    {},
    { clients }
  );
  assert.equal(res.status, 200);
  const json = (await res.json()) as any;
  assert.equal(json.proxyUrl, 'https://stream.example.com/api/stream/vid-meta/audio?format=mp4&quality=medium');
});

test('resolveAudioStream falls back to muxed formats and deciphered cipher formats, and reports diagnostics when all fail', async () => {
  await invalidateAudioStreamCache('vid-muxed', {}, 'mp4', 'high');
  const muxedResolved = await resolveAudioStream(
    'vid-muxed',
    {},
    {
      clients: [
        {
          clientType: 'VISIONOS',
          resolve: async () => ({
            formats: [],
            muxedFormats: [
              { has_audio: true, has_video: true, mime_type: 'video/mp4', bitrate: 500000, itag: 18, url: 'https://g.test/muxed?expire=2000000000' },
            ],
            userAgent: 'VisionTestUA/1.0',
          }),
        },
      ],
    }
  );
  assert.equal(muxedResolved.itag, 18);
  assert.equal(muxedResolved.clientType, 'VISIONOS');

  await invalidateAudioStreamCache('vid-cipher', {}, 'mp4', 'high');
  const cipherResolved = await resolveAudioStream(
    'vid-cipher',
    {},
    {
      clients: [
        {
          clientType: 'TV',
          resolve: async () => ({
            formats: [
              {
                has_audio: true,
                has_video: false,
                mime_type: 'audio/mp4',
                bitrate: 128000,
                itag: 140,
                signature_cipher: 's=abc&url=https://g.test/cipher',
                decipher: async () => 'https://g.test/deciphered?expire=2000000000',
              },
            ],
            player: {},
            userAgent: 'TvTestUA/1.0',
          }),
        },
      ],
    }
  );
  assert.equal(cipherResolved.url, 'https://g.test/deciphered?expire=2000000000');
  assert.equal(cipherResolved.clientType, 'TV');

  await invalidateAudioStreamCache('vid-none', {}, 'mp4', 'high');
  await assert.rejects(
    () =>
      resolveAudioStream(
        'vid-none',
        {},
        {
          sourceMode: 'youtube',
          clients: [
            {
              clientType: 'VISIONOS',
              resolve: async () => ({
                formats: [],
                playabilityStatus: 'OK',
                hasHls: true,
                userAgent: 'VisionTestUA/1.0',
              }),
            },
            {
              clientType: 'IOS',
              resolve: async () => ({
                formats: [{ has_audio: true, has_video: false, signature_cipher: 's=x' }],
                playabilityStatus: 'OK',
                userAgent: 'IosTestUA/20.0',
              }),
            },
          ],
        }
      ),
    /VISIONOS: OK \(0 direct, 0 cipher, 0 muxed, hls=yes\); IOS: OK \(0 direct, 1 cipher/
  );
});

test('handleStream ?debug=1 returns per-client diagnostics without resolving URLs', async () => {
  const res = await handleStream(
    'vid-dbg',
    new Request('http://127.0.0.1:8787/api/stream/vid-dbg?debug=1&title=TestSong'),
    {},
    {
      saavnResolver: async () => null,
      clients: [
        {
          clientType: 'VISIONOS',
          resolve: async () => ({
            formats: [],
            playabilityStatus: 'OK',
            hasHls: true,
            userAgent: 'VisionTestUA/1.0',
          }),
        },
      ],
    }
  );
  assert.equal(res.status, 200);
  const json = (await res.json()) as any;
  assert.equal(json.clients[0].clientType, 'VISIONOS');
  assert.equal(json.clients[0].hasHls, true);
  assert.equal(json.jiosaavnPreview?.found, false);
});

test('resolveAudioStream short-circuits identical UNPLAYABLE errors, caches negative hit, and falls back to JioSaavn', async () => {
  const called: string[] = [];
  const makeUnplayable = (clientType: 'VISIONOS' | 'IOS' | 'ANDROID_VR' | 'ANDROID' | 'TV') => ({
    clientType,
    resolve: async () => {
      called.push(clientType);
      return {
        formats: [],
        playabilityStatus: 'UNPLAYABLE',
        playabilityReason: 'This content isn’t available.',
        userAgent: `${clientType}UA`,
      };
    },
  });

  await invalidateAudioStreamCache('vid-sc', {}, 'mp4', 'high');
  const resolved = await resolveAudioStream(
    'vid-sc',
    {},
    {
      clients: [
        makeUnplayable('VISIONOS'),
        makeUnplayable('IOS'),
        makeUnplayable('ANDROID_VR'),
        makeUnplayable('ANDROID'),
        makeUnplayable('TV'),
      ],
      hints: { title: 'Starboy', artist: 'The Weeknd', durationSeconds: 230 },
      saavnResolver: async () => ({
        url: 'https://aac.saavncdn.com/396/starboy_320.mp4',
        kbps: 320,
        bitrate: 320000,
        mimeType: 'audio/mp4',
        matchedId: 'TcDP-KUl',
        matchedTitle: 'Starboy',
        matchedArtist: 'The Weeknd',
        durationSeconds: 230,
        explicit: true,
      }),
    }
  );

  // Should stop after VISIONOS + IOS instead of hitting ANDROID_VR/ANDROID/TV
  assert.deepEqual(called, ['VISIONOS', 'IOS']);
  assert.equal(resolved.source, 'jiosaavn');
  assert.equal(resolved.bitrate, 320000);

  // 302 redirect by default
  const redirectRes = await handleAudioProxy(
    'vid-sc',
    new Request('http://localhost:8787/api/stream/vid-sc/audio?title=Starboy&artist=The+Weeknd&duration=230'),
    {}
  );
  assert.equal(redirectRes.status, 302);
  assert.equal(redirectRes.headers.get('location'), 'https://aac.saavncdn.com/396/starboy_320.mp4');
  assert.equal(redirectRes.headers.get('x-audio-source'), 'jiosaavn');

  // ?proxy=1 streams through backend
  const proxiedRes = await handleAudioProxy(
    'vid-sc',
    new Request('http://localhost:8787/api/stream/vid-sc/audio?proxy=1&title=Starboy&artist=The+Weeknd&duration=230', {
      headers: { Range: 'bytes=0-1' },
    }),
    {},
    {
      fetchFn: async () =>
        new Response(new Uint8Array([9, 8]), {
          status: 206,
          headers: { 'Content-Type': 'audio/mp4', 'Content-Range': 'bytes 0-1/100', 'Content-Length': '2' },
        }),
    }
  );
  assert.equal(proxiedRes.status, 206);
  assert.equal(proxiedRes.headers.get('x-audio-source'), 'jiosaavn');

  // Strict youtube-only mode should hit negative cache without calling YouTube clients again
  called.length = 0;
  await assert.rejects(
    () =>
      resolveAudioStream(
        'vid-sc',
        {},
        {
          sourceMode: 'youtube',
          clients: [makeUnplayable('VISIONOS'), makeUnplayable('IOS')],
        }
      ),
    /cached-unplayable/
  );
  assert.equal(called.length, 0);
});

test('handleAudioProxy chunks unbounded googlevideo.com requests into bounded upstream ranges', async () => {
  const totalBytes = 2 * 1024 * 1024 + 500; // slightly over 2 MB -> 3 upstream 1MB chunks
  const sentRanges: string[] = [];
  const fullData = new Uint8Array(totalBytes);
  for (let i = 0; i < totalBytes; i++) fullData[i] = i % 251;

  await invalidateAudioStreamCache('vid-chunk', {}, 'mp4', 'high');
  const res = await handleAudioProxy(
    'vid-chunk',
    new Request('http://localhost:8787/api/stream/vid-chunk/audio?format=mp4&quality=high'),
    {},
    {
      clients: [
        {
          clientType: 'IOS',
          resolve: async () => ({
            formats: [
              {
                has_audio: true,
                has_video: false,
                mime_type: 'audio/mp4',
                bitrate: 128000,
                itag: 140,
                url: 'https://rr1---sn-test.googlevideo.com/videoplayback?c=IOS&expire=2000000000',
                content_length: totalBytes,
              },
            ],
            userAgent: 'IosUA',
          }),
        },
      ],
      fetchFn: async (_url, init) => {
        const range = new Headers(init?.headers).get('range') || '';
        sentRanges.push(range);
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        assert.ok(match, `Expected bounded range header, got ${range}`);
        const s = Number(match[1]);
        const e = Math.min(Number(match[2]), totalBytes - 1);
        return new Response(fullData.subarray(s, e + 1), {
          status: 206,
          headers: {
            'Content-Type': 'audio/mp4',
            'Content-Range': `bytes ${s}-${e}/${totalBytes}`,
            'Content-Length': String(e - s + 1),
          },
        });
      },
    }
  );

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), String(totalBytes));
  assert.equal(res.headers.get('x-audio-source'), 'youtube');
  const body = new Uint8Array(await res.arrayBuffer());
  assert.equal(body.byteLength, totalBytes);
  assert.equal(body[0], fullData[0]);
  assert.equal(body[totalBytes - 1], fullData[totalBytes - 1]);
  assert.deepEqual(sentRanges, [
    'bytes=0-1048575',
    'bytes=1048576-2097151',
    `bytes=2097152-${totalBytes - 1}`,
  ]);
});

