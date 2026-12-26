import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { decryptDesEcbBase64 } from '../src/utils/des';
import {
  decodeHtmlEntities,
  cleanTrackTitle,
  cleanArtistName,
  selectBestSaavnStream,
  rankSaavnCandidates,
  resolveJioSaavnStream,
} from '../src/utils/jiosaavn';

function encryptDesEcbWithOpenSsl(plaintext: string, keyAscii: string): string {
  const keyHex = Buffer.from(keyAscii, 'utf8').toString('hex');
  return execFileSync(
    'openssl',
    ['enc', '-e', '-des-ecb', '-provider', 'legacy', '-provider', 'default', '-K', keyHex, '-base64', '-A'],
    { input: Buffer.from(plaintext, 'utf8') }
  )
    .toString('utf8')
    .trim();
}

test('decryptDesEcbBase64 matches OpenSSL legacy DES-ECB encryption across multiple blocks', () => {
  const sampleUrl = 'https://aac.saavncdn.com/396/abc123def456_96.mp4?token=xyz';
  const encrypted = encryptDesEcbWithOpenSsl(sampleUrl, '38346591');
  assert.equal(decryptDesEcbBase64(encrypted, '38346591'), sampleUrl);
});

test('selectBestSaavnStream upgrades to _320 only when supports320 is true and preserves query params', () => {
  assert.deepEqual(
    selectBestSaavnStream('http://aac.saavncdn.com/1/song_96.mp4?a=1', true),
    { url: 'https://aac.saavncdn.com/1/song_320.mp4?a=1', kbps: 320 }
  );
  assert.deepEqual(
    selectBestSaavnStream('https://aac.saavncdn.com/1/song_160.mp4?a=1', false),
    { url: 'https://aac.saavncdn.com/1/song_160.mp4?a=1', kbps: 160 }
  );
  assert.deepEqual(
    selectBestSaavnStream('https://aac.saavncdn.com/1/song_96.mp4', false),
    { url: 'https://aac.saavncdn.com/1/song_96.mp4', kbps: 96 }
  );
});

test('decodeHtmlEntities and cleaners normalize YouTube Topic metadata', () => {
  assert.equal(decodeHtmlEntities('Pavazha Malli (From &quot;Think Indie&quot;)'), 'Pavazha Malli (From "Think Indie")');
  assert.equal(cleanTrackTitle('Starboy (Official Video) [4K]'), 'Starboy');
  assert.equal(cleanArtistName('The Weeknd - Topic'), 'The Weeknd');
});

test('rankSaavnCandidates rejects remix/karaoke/duration mismatches and prefers explicit studio match', () => {
  const candidates = [
    {
      id: 'remix',
      title: 'Starboy (Remix)',
      explicit_content: '0',
      more_info: { duration: '230', artistMap: { primary_artists: [{ name: 'The Weeknd' }] } },
    },
    {
      id: 'wrong-dur',
      title: 'Starboy',
      explicit_content: '0',
      more_info: { duration: '310', artistMap: { primary_artists: [{ name: 'The Weeknd' }] } },
    },
    {
      id: 'clean',
      title: 'Starboy',
      explicit_content: '0',
      more_info: { duration: '230', artistMap: { primary_artists: [{ name: 'The Weeknd' }] } },
    },
    {
      id: 'explicit',
      title: 'Starboy',
      explicit_content: '1',
      more_info: { duration: '230', artistMap: { primary_artists: [{ name: 'The Weeknd' }] } },
    },
  ];

  const ranked = rankSaavnCandidates(
    { title: 'Starboy (Official Audio)', artist: 'The Weeknd - Topic', durationSeconds: 230 },
    candidates
  );
  assert.deepEqual(
    ranked.map((s) => s.id),
    ['explicit', 'clean']
  );
});

test('resolveJioSaavnStream handles map-shaped song.getDetails and skips <= 96kbps tracks', async () => {
  const enc96 = encryptDesEcbWithOpenSsl('https://aac.saavncdn.com/1/low_96.mp4', '38346591');
  const enc320 = encryptDesEcbWithOpenSsl('https://aac.saavncdn.com/2/hi_96.mp4', '38346591');

  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('search.getResults')) {
      return new Response(
        JSON.stringify({
          results: [
            {
              id: 'low1',
              title: 'Starboy',
              explicit_content: '1',
              more_info: {
                duration: '230',
                '320kbps': 'false',
                encrypted_media_url: enc96,
                artistMap: { primary_artists: [{ name: 'The Weeknd' }] },
              },
            },
            {
              id: 'hi2',
              title: 'Starboy',
              explicit_content: '0',
              more_info: {
                duration: '230',
                '320kbps': 'true',
                artistMap: { primary_artists: [{ name: 'The Weeknd' }] },
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Map-shaped song.getDetails response ({"<id>": {...}})
    return new Response(
      JSON.stringify({
        hi2: {
          id: 'hi2',
          title: 'Starboy',
          explicit_content: '0',
          more_info: {
            duration: '230',
            '320kbps': 'true',
            encrypted_media_url: enc320,
            artistMap: { primary_artists: [{ name: 'The Weeknd' }] },
          },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const result = await resolveJioSaavnStream(
    { title: 'Starboy', artist: 'The Weeknd - Topic', durationSeconds: 230 },
    fakeFetch
  );
  assert.ok(result);
  assert.equal(result.matchedId, 'hi2');
  assert.equal(result.kbps, 320);
  assert.equal(result.url, 'https://aac.saavncdn.com/2/hi_320.mp4');
});
