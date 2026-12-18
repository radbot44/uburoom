'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');

const { parseYouTubeUrl, isAllowedThumbnailUrl } = require('../server/sources/youtube/urls');
const {
  parseIsoDuration,
  fetchVideos,
  fetchPlaylist,
  fetchOEmbed,
  checkApiKey,
} = require('../server/sources/youtube/api');
const { YouTubeCache, safeCacheFile, versionAtLeast } = require('../server/sources/youtube/ytdlp');
const { YouTubeMedia, YOUTUBE_SERVER, UNKNOWN_EMBED_DURATION } = require('../server/sources/youtube/provider');
const { validateSources } = require('../server/sources');
const { loadConfig } = require('../server/config');
const { MediaChecks } = require('../server/media-check');
const { MediaPipeline } = require('../server/media-pipeline');
const { parseSidx } = require('../server/container-index');
const { dashProgress } = require('./helpers/dash-progress');
const { withActivity } = require('../server/sources/youtube/dash');
const subtitles = require('../server/subtitles');
const { fixture } = require('./helpers/account-app');

const VIDEO_BYTES = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz');
const VTT_TEXT = 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nBuilt-in yt-dlp caption\n';
const SECRET_API_KEY = 'YT_SECRET_KEY_TEST_999';

function dashBytes(version = 0) {
  const box = (type, data) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(header.length + data.length);
    header.write(type, 4);
    return Buffer.concat([header, data]);
  };
  const count = 30;
  const start = version ? 32 : 24;
  const data = Buffer.alloc(start + count * 12);
  data[0] = version;
  data.writeUInt32BE(1000, 8);
  if (version) data.writeBigUInt64BE(8n, 20);
  else data.writeUInt32BE(8, 16);
  data.writeUInt16BE(count, start - 2);
  for (let i = 0; i < count; i++) {
    data.writeUInt32BE(100, start + 12 * i);
    data.writeUInt32BE(2000, start + 12 * i + 4);
  }
  return Buffer.concat([
    box('ftyp', Buffer.alloc(0)),
    box('moov', Buffer.alloc(0)),
    box('sidx', data),
    box('free', Buffer.alloc(0)),
    Buffer.alloc(count * 100, 7),
  ]);
}

test('DASH indexes map direct references to exact ranges and reject nested indexes', () => {
  for (const version of [0, 1]) {
    const bytes = dashBytes(version);
    const parsed = parseSidx(bytes, bytes.length);
    assert.equal(parsed.duration, 60);
    assert.equal(parsed.segments[0].offset, parsed.initEnd + 8);
    assert.equal(parsed.index.secondsFor(parsed.segments[1].offset), 2);
    assert.equal(parsed.segments.at(-1).offset + parsed.segments.at(-1).size, bytes.length);
    assert.equal(parseSidx(bytes.subarray(0, parsed.initEnd - 1), bytes.length), undefined);
    bytes.writeUInt32BE(0x80000064, 24 + (version ? 32 : 24));
    assert.throws(() => parseSidx(bytes, bytes.length), /Invalid DASH segment range/);
  }
});

test('yt-dlp inactivity timeout aborts an unwritten transfer', async () => {
  await assert.rejects(
    withActivity(
      signal =>
        delay(1000, undefined, { signal }).catch(() => {
          throw signal.reason;
        }),
      () => 0,
      undefined,
      25,
    ),
    { status: 504 },
  );
});

test('an arriving YouTube generation serves exact ranges and stays pinned after the merged download is published', async t => {
  const binary = await stubYtDlp(t);
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'uburoom-youtube-dash-'));
  const id = 'dQw4w9WgXcQ';
  const bytes = { video: dashBytes(0), audio: dashBytes(1) };
  const writePrefix = dashProgress(
    t,
    [2, 5, 8].map(index =>
      Object.fromEntries(
        Object.entries(bytes).map(([kind, data]) => [kind, parseSidx(data, data.length).segments[index].offset]),
      ),
    ),
  );
  let finish;
  const releaseDownload = new Promise(resolve => {
    finish = resolve;
  });
  const prepares = [];
  const provider = new YouTubeMedia({
    delivery: 'ytdlp',
    cacheDirectory: directory,
    ytDlpPath: binary,
    ffmpegPath: process.execPath,
    ffprobePath: process.execPath,
    pipeline: { qualityOptions: [{ id: 'direct' }], av1: { logger: { info() {} } }, release() {} },
    runCommand: async (_bin, args, { signal, cwd } = {}) => {
      if (args.includes('--version')) return { code: 0, stdout: '2026.02.01' };
      if (args.includes('-J'))
        return {
          code: 0,
          stdout: JSON.stringify({
            id,
            title: 'Dual DASH',
            duration: 60,
            requested_formats: ['video', 'audio'].map(kind => ({
              format_id: kind === 'video' ? '137' : '140',
              ext: kind === 'video' ? 'mp4' : 'm4a',
              filesize: bytes[kind].length,
              url: 'https://r1.googlevideo.com/videoplayback',
              protocol: 'https',
              vcodec: kind === 'video' ? 'avc1.640028' : 'none',
              acodec: kind === 'audio' ? 'mp4a.40.2' : 'none',
            })),
          }),
        };
      if (args.includes('--load-info-json')) {
        const target = args.at(-1);
        const kind = target.endsWith('.m4a') ? 'audio' : 'video';
        assert.ok(args.includes('--no-part') && args.includes('never') && args.includes('--proxy'));
        const data = bytes[kind];
        if (kind === 'video') await fsp.writeFile(path.join(cwd, 'video.en.vtt'), VTT_TEXT);
        const offset = await writePrefix(kind, target, data, signal);
        const timeout = delay(10000, undefined, { signal, ref: false }).then(() => {
          throw new Error('Fixture did not release the transfer');
        });
        await Promise.race([releaseDownload, timeout]);
        await fsp.appendFile(target, data.subarray(offset));
        return { code: 0 };
      }
      if (args.includes('+faststart')) await fsp.writeFile(args.at(-1), VIDEO_BYTES);
      return { code: 0, stdout: '{}' };
    },
  });
  t.after(async () => {
    finish();
    await Promise.all(prepares.map(media => provider.stop(media)));
    await provider.close();
    await fsp.rm(directory, { recursive: true, force: true });
  });
  const prepare = async previous => {
    const media = await provider.prepare(id, 'direct', false, previous);
    prepares.push(media);
    return media;
  };
  const room = await prepare();
  assert.equal(room.format, 'hls');
  assert.equal(room.ingest.live, true);
  assert.ok(room.ingest.playableDuration() < room.duration);
  assert.equal(await provider.filePath(room), undefined);
  const master = await (await provider.request(room.start)).text();
  assert.match(master, /#EXT-X-MEDIA:TYPE=AUDIO/);
  const playlist = await (await provider.request(new URL('audio.m3u8', room.start))).text();
  assert.match(playlist, /#EXT-X-PLAYLIST-TYPE:VOD/);
  const { offset, size } = parseSidx(bytes.audio, bytes.audio.length).segments[20];
  const waiting = await provider.request(room.audioSourceStart, {
    headers: { Range: `bytes=${offset}-${offset + size - 1}` },
  });
  assert.equal(waiting.status, 206);
  assert.equal(waiting.headers.get('content-range'), `bytes ${offset}-${offset + size - 1}/${bytes.audio.length}`);
  let arrived = false;
  const pending = waiting.arrayBuffer().then(result => {
    arrived = true;
    return Buffer.from(result);
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(arrived, false, 'a response header does not mean the future fragment is already present');
  finish();
  assert.deepEqual(await pending, bytes.audio.subarray(offset, offset + size));
  const ready = await provider.cache.prepare(id);
  assert.equal(ready.filename, `${id}.mp4`);
  const late = await prepare(room);
  const fresh = await prepare();
  assert.equal(room.ingest.live, false);
  assert.equal(late.sourceKey, room.sourceKey);
  assert.equal(late.start, room.start);
  assert.equal(fresh.format, 'file');
  assert.notEqual(fresh.sourceKey, room.sourceKey);
  const captions = late.tracks.subtitles[0];
  assert.equal(await (await provider.request(captions.resources.text)).text(), VTT_TEXT);
  const raw = room.dashGeneration.directory;
  await provider.stop(room);
  assert.ok(fs.existsSync(raw), 'late viewer still owns a lease');
  await provider.stop(late);
  await Promise.all([...provider.cache.cleanups]);
  assert.equal(fs.existsSync(raw), false);
});

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function stubYtDlp(t) {
  const binDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'uburoom-ytbin-'));
  const file = path.join(binDir, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
  await fsp.writeFile(file, process.platform === 'win32' ? '' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const prevPath = process.env.PATH;
  process.env.PATH = binDir + path.delimiter + (prevPath || '');
  t.after(async () => {
    process.env.PATH = prevPath;
    await fsp.rm(binDir, { recursive: true, force: true });
  });
  return file;
}

function makeYoutubeRunner({
  failIds = new Set(),
  durationOffset = 0,
  delayMs = 15,
  missingYtDlp = false,
  version = '2026.02.01',
} = {}) {
  const calls = [];
  const downloads = [];

  const runner = async (bin, args, options = {}) => {
    calls.push({ bin, args: [...args], cwd: options.cwd });
    if (missingYtDlp) {
      throw Object.assign(new Error('yt-dlp not found'), { status: 500 });
    }
    if (bin.toLowerCase().includes('ffprobe')) {
      const targetFile = args[args.length - 1];
      const base = path.basename(targetFile, path.extname(targetFile));
      return {
        code: 0,
        stdout: JSON.stringify({
          format: { duration: String(42 + durationOffset), bit_rate: '2000000' },
          streams: [
            { index: 0, codec_type: 'video', codec_name: 'av1', width: 1280, height: 720 },
            { index: 1, codec_type: 'audio', codec_name: 'opus', channels: 2, disposition: { default: 1 } },
          ],
          file: base,
        }),
        stderr: '',
      };
    }

    if (args.includes('--version')) {
      return { code: 0, stdout: `${version}\n`, stderr: '' };
    }

    if (args.includes('--dump-single-json')) {
      const sep = args.indexOf('--');
      assert.ok(sep >= 0 && sep === args.length - 2, 'URL must follow -- separator');
      const url = args[sep + 1];
      if (url.includes('playlist?list=')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 'PLtest123',
            title: 'Builtin Playlist',
            channel: 'Playlist Owner',
            playlist_count: 3,
            thumbnails: [{ url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' }],
            entries: [
              { id: 'dQw4w9WgXcQ', title: 'Track One', uploader: 'Chan One', duration: 42 },
              { id: 'live1234567', title: 'Live Skip', is_live: true, duration: 0 },
              { id: 'jNQXAC9IVRw', title: 'Track Two', uploader: 'Jawed', duration: 19 },
            ],
          }),
          stderr: '',
        };
      }
      const vidMatch = /v=([A-Za-z0-9_-]{11})/.exec(url);
      const vid = vidMatch ? vidMatch[1] : 'dQw4w9WgXcQ';
      return {
        code: 0,
        stdout: JSON.stringify({
          id: vid,
          title: `Video ${vid}`,
          channel: 'Demo Creator',
          duration: 42,
          thumbnail: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
          upload_date: '20240301',
        }),
        stderr: '',
      };
    }

    if (args.includes('-o')) {
      const sep = args.indexOf('--');
      assert.ok(sep >= 0 && sep === args.length - 2, 'URL must follow -- separator');
      const url = args[sep + 1];
      const vidMatch = /v=([A-Za-z0-9_-]{11})/.exec(url);
      const vid = vidMatch ? vidMatch[1] : 'dQw4w9WgXcQ';
      downloads.push(vid);
      if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
      if (failIds.has(vid)) {
        return { code: 1, stdout: '', stderr: 'ERROR: Video unavailable\n' };
      }
      const stage = options.cwd;
      await fsp.writeFile(path.join(stage, `${vid}.mp4`), VIDEO_BYTES);
      await fsp.writeFile(path.join(stage, `${vid}.en.vtt`), VTT_TEXT, 'utf8');
      await fsp.writeFile(
        path.join(stage, `${vid}.info.json`),
        JSON.stringify({
          id: vid,
          title: `Video ${vid}`,
          channel: 'Demo Creator',
          duration: 42,
          thumbnail: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
          upload_date: '20240301',
        }),
        'utf8',
      );
      return { code: 0, stdout: '', stderr: '' };
    }

    return { code: 1, stdout: '', stderr: 'unexpected command' };
  };

  return { runner, calls, downloads };
}

function makeYoutubeFetch({ apiKey = SECRET_API_KEY, rejectKey = false, nonEmbeddableIds = new Set() } = {}) {
  return async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'www.googleapis.com') {
      if (rejectKey || url.searchParams.get('key') !== apiKey) {
        return jsonResponse({ error: { code: 403, errors: [{ reason: 'forbidden' }] } }, 403);
      }
      if (url.pathname.endsWith('/videos')) {
        const ids = (url.searchParams.get('id') || '').split(',').filter(Boolean);
        return jsonResponse({
          items: ids.map(id => ({
            id,
            snippet: {
              title: `API Title ${id}`,
              channelTitle: 'API Channel',
              publishedAt: '2024-03-01T00:00:00Z',
              thumbnails: { high: { url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` } },
              liveBroadcastContent: 'none',
            },
            contentDetails: { duration: 'PT42S' },
            status: { embeddable: !nonEmbeddableIds.has(id), privacyStatus: 'public' },
          })),
        });
      }
      if (url.pathname.endsWith('/playlists')) {
        const id = url.searchParams.get('id');
        return jsonResponse({
          items: [
            {
              id,
              snippet: {
                title: 'API Playlist Title',
                channelTitle: 'Playlist Channel',
                thumbnails: { high: { url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' } },
              },
              contentDetails: { itemCount: 2 },
            },
          ],
        });
      }
      if (url.pathname.endsWith('/playlistItems')) {
        return jsonResponse({
          items: [{ contentDetails: { videoId: 'dQw4w9WgXcQ' } }, { contentDetails: { videoId: 'jNQXAC9IVRw' } }],
        });
      }
    }
    if (url.hostname === 'www.youtube.com' && url.pathname === '/oembed') {
      const targetUrl = url.searchParams.get('url') || '';
      const vidMatch = /v=([A-Za-z0-9_-]{11})/.exec(targetUrl);
      const id = vidMatch ? vidMatch[1] : '';
      if (!id || id === 'MISSING1234') {
        return jsonResponse({ error: 'Not Found' }, 404);
      }
      if (nonEmbeddableIds.has(id)) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      return jsonResponse({
        title: `oEmbed Title ${id}`,
        author_name: 'oEmbed Author',
        thumbnail_url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      });
    }
    if (url.hostname === 'i.ytimg.com') {
      const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      return new Response(pngHeader, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }
    return fetch(input, init);
  };
}

test('parseYouTubeUrl and isAllowedThumbnailUrl accept valid YouTube URLs and reject SSRF/non-YouTube inputs', () => {
  assert.deepEqual(parseYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), {
    kind: 'video',
    videoId: 'dQw4w9WgXcQ',
    canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  });
  assert.deepEqual(parseYouTubeUrl('https://youtu.be/jNQXAC9IVRw?t=5'), {
    kind: 'video',
    videoId: 'jNQXAC9IVRw',
    canonicalUrl: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
  });
  assert.deepEqual(parseYouTubeUrl('m.youtube.com/shorts/abcdefghijk'), {
    kind: 'video',
    videoId: 'abcdefghijk',
    canonicalUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
  });
  assert.deepEqual(parseYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLtest123'), {
    kind: 'video',
    videoId: 'dQw4w9WgXcQ',
    playlistId: 'PLtest123',
    canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  });
  assert.deepEqual(parseYouTubeUrl('https://www.youtube.com/playlist?list=PLtest123'), {
    kind: 'playlist',
    playlistId: 'PLtest123',
    canonicalUrl: 'https://www.youtube.com/playlist?list=PLtest123',
  });

  for (const bad of [
    '',
    'https://vimeo.com/123456',
    'http://127.0.0.1:8780/health',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://www.youtube.com/@handle',
    'https://www.youtube.com/watch?v=short',
  ]) {
    assert.throws(() => parseYouTubeUrl(bad), { status: 400 });
  }

  assert.equal(isAllowedThumbnailUrl('https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg'), true);
  assert.equal(isAllowedThumbnailUrl('https://yt3.ggpht.com/avatar'), true);
  assert.equal(isAllowedThumbnailUrl('http://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg'), false);
  assert.equal(isAllowedThumbnailUrl('https://user@i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg'), false);
  assert.equal(isAllowedThumbnailUrl('https://evil.invalid/pic.jpg'), false);
});

test('validateSources enforces auto default, ytdlp/embed delivery modes, bounds, and single-source limit', () => {
  const autoDefault = validateSources([{ id: 'youtube', type: 'youtube' }], {
    base: path.resolve('c:/tmp-base'),
    dataDirectory: path.resolve('c:/tmp-base/data'),
    platform: process.platform,
  });
  assert.equal(autoDefault[0].delivery, 'auto');
  assert.equal(autoDefault[0].maxCacheGb, 20);
  assert.equal(autoDefault[0].maxConcurrent, 2);
  assert.equal(autoDefault[0].cacheDirectory, path.resolve('c:/tmp-base/data', 'youtube-cache'));
  assert.equal(autoDefault[0].apiKey, '');

  const embedOk = validateSources([{ id: 'yt', type: 'youtube', delivery: 'embed', api_key: 'AIza123' }]);
  assert.equal(embedOk[0].delivery, 'embed');
  assert.equal(embedOk[0].apiKey, 'AIza123');

  const embedKeyless = validateSources([{ id: 'yt', type: 'youtube', delivery: 'embed' }]);
  assert.equal(embedKeyless[0].delivery, 'embed');
  assert.equal(embedKeyless[0].apiKey, '');

  assert.throws(
    () => validateSources([{ id: 'yt', type: 'youtube', sidecar_url: 'http://127.0.0.1:8780' }]),
    /unknown youtube setting/,
  );
  assert.throws(() => validateSources([{ id: 'yt', type: 'youtube', max_cache_gb: 0.01 }]), /max_cache_gb/);
  assert.throws(() => validateSources([{ id: 'yt', type: 'youtube', max_concurrent: 9 }]), /max_concurrent/);
  assert.throws(
    () => validateSources([{ id: 'yt', type: 'youtube', po_token_url: 'http://user:pass@127.0.0.1:4416' }]),
    /without credentials/,
  );
  assert.throws(
    () =>
      validateSources([
        { id: 'yt1', type: 'youtube' },
        { id: 'yt2', type: 'youtube' },
      ]),
    /Only one youtube source/,
  );
});

test('YouTube Data API helper parses durations, batches video calls, and hides API keys on failure', async () => {
  assert.equal(parseIsoDuration('PT4M13S'), 253);
  assert.equal(parseIsoDuration('PT1H2M3S'), 3723);
  assert.equal(parseIsoDuration('PT45S'), 45);
  assert.equal(parseIsoDuration('P1DT1S'), 86401);
  assert.equal(parseIsoDuration(''), 0);

  let videoCalls = 0;
  const fetcher = async (input, init) => {
    const u = new URL(String(input));
    if (u.pathname.endsWith('/videos')) videoCalls++;
    return makeYoutubeFetch()(input, init);
  };
  const manyIds = Array.from({ length: 52 }, (_, i) => `vid${String(i).padStart(8, '0')}`);
  const result = await fetchVideos(manyIds, { apiKey: SECRET_API_KEY, fetch: fetcher });
  assert.equal(videoCalls, 2);
  assert.equal(result.size, 52);

  const pl = await fetchPlaylist('PLtest123', { apiKey: SECRET_API_KEY, fetch: makeYoutubeFetch() });
  assert.equal(pl.title, 'API Playlist Title');
  assert.deepEqual(
    pl.items.map(i => i.id),
    ['dQw4w9WgXcQ', 'jNQXAC9IVRw'],
  );

  await assert.rejects(
    () => checkApiKey({ apiKey: SECRET_API_KEY, fetch: makeYoutubeFetch({ rejectKey: true }) }),
    err => {
      assert.equal(err.message.includes(SECRET_API_KEY), false);
      assert.match(err.message, /rejected/i);
      return true;
    },
  );

  const oembedOk = await fetchOEmbed('dQw4w9WgXcQ', { fetch: makeYoutubeFetch() });
  assert.equal(oembedOk.title, 'oEmbed Title dQw4w9WgXcQ');
  assert.equal(oembedOk.channelTitle, 'oEmbed Author');
  assert.equal(oembedOk.embeddable, true);
  assert.equal(oembedOk.duration, 0);

  await assert.rejects(
    () => fetchOEmbed('NOEMBED1234', { fetch: makeYoutubeFetch({ nonEmbeddableIds: new Set(['NOEMBED1234']) }) }),
    { status: 400 },
  );
  await assert.rejects(() => fetchOEmbed('MISSING1234', { fetch: makeYoutubeFetch() }), { status: 404 });
});

test('YouTubeCache coalesces downloads, probes media, evicts LRU items, and blocks traversal/symlinks', async t => {
  await stubYtDlp(t);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'uburoom-yt-lru-'));
  const outsideDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'uburoom-yt-outside-'));
  t.after(() =>
    Promise.all([fsp.rm(dir, { recursive: true, force: true }), fsp.rm(outsideDir, { recursive: true, force: true })]),
  );

  const yt = makeYoutubeRunner({ delayMs: 25, durationOffset: 0.75 });
  // One cached entry (~122 bytes including VTT) fits in 180 bytes; two exceed 180 and evict LRU.
  const cache = new YouTubeCache({
    cacheDirectory: dir,
    maxCacheBytes: 180,
    maxConcurrent: 2,
    runCommand: yt.runner,
  });
  t.after(() => cache.close());

  const tools = await cache.checkTools();
  assert.equal(tools.ok, true);
  assert.equal(tools.ytdlp, '2026.02.01');

  // Coalesced concurrent prepare calls download once.
  const [r1, r2] = await Promise.all([cache.prepare('dQw4w9WgXcQ'), cache.prepare('dQw4w9WgXcQ')]);
  assert.equal(r1.filename, 'dQw4w9WgXcQ.mp4');
  assert.equal(r2.filename, 'dQw4w9WgXcQ.mp4');
  assert.equal(yt.downloads.filter(id => id === 'dQw4w9WgXcQ').length, 1);

  // Preparing a second video triggers LRU eviction of the first (including its .vtt and .meta.json).
  await cache.prepare('jNQXAC9IVRw');
  assert.equal(fs.existsSync(path.join(dir, 'dQw4w9WgXcQ.mp4')), false);
  assert.equal(fs.existsSync(path.join(dir, 'dQw4w9WgXcQ.en.vtt')), false);
  assert.equal(fs.existsSync(path.join(dir, 'dQw4w9WgXcQ.meta.json')), false);
  assert.equal(fs.existsSync(path.join(dir, 'jNQXAC9IVRw.mp4')), true);

  // Legacy .meta.json lacking streams self-heals via ffprobe without re-downloading.
  const legacyRec = cache.ready.get('jNQXAC9IVRw');
  delete legacyRec.streams;
  await cache.writeMeta(legacyRec);
  const downloadsBefore = yt.downloads.length;
  const healed = await cache.prepare('jNQXAC9IVRw');
  assert.equal(yt.downloads.length, downloadsBefore);
  assert.equal(healed.streams.length, 1);
  assert.equal(healed.streams[0].index, 1);
  assert.equal(healed.streams[0].codec_name, 'opus');

  // Path traversal and symlinks in cacheDirectory are refused.
  await fsp.writeFile(path.join(outsideDir, 'secret.mp4'), 'OUTSIDE');
  assert.equal(await safeCacheFile(dir, '../secret.mp4'), null);
  const linkPath = path.join(dir, 'LINK0000001.mp4');
  let symlinkCreated = false;
  try {
    await fsp.symlink(path.join(outsideDir, 'secret.mp4'), linkPath);
    symlinkCreated = true;
  } catch {
    /* Windows without developer mode may disallow file symlinks. */
  }
  if (symlinkCreated) {
    assert.equal(await safeCacheFile(dir, 'LINK0000001.mp4'), null);
  }
});

test('YouTubeMedia prepares disk downloads, serves Range & VTT subtitles, and refuses embed delivery', async t => {
  await stubYtDlp(t);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'uburoom-yt-media-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const yt = makeYoutubeRunner({ durationOffset: 0.75, failIds: new Set(['FAIL0000001']) });
  const provider = new YouTubeMedia({
    delivery: 'ytdlp',
    cacheDirectory: dir,
    pipeline: { release: async () => {} },
    fetch: makeYoutubeFetch(),
    runCommand: yt.runner,
    logger: { info() {}, warn() {} },
  });
  t.after(() => provider.close());

  // Built-in ytdlp resolve works without Data API key and passes --js-runtimes for modern yt-dlp.
  const resolved = await provider.resolveUrl('https://youtu.be/dQw4w9WgXcQ');
  assert.equal(resolved.kind, 'video');
  assert.equal(resolved.item.id, 'dQw4w9WgXcQ');
  assert.equal(resolved.item.type, 'movie');
  assert.equal(resolved.item.duration, 42);
  const metaCall = yt.calls.find(c => c.args.includes('--dump-single-json'));
  assert.ok(metaCall.args.includes('--js-runtimes'));
  assert.ok(metaCall.args.includes(`node:${process.execPath}`));

  // Playlist fallback via yt-dlp drops live entries.
  const pl = await provider.resolveUrl('https://www.youtube.com/playlist?list=PLtest123');
  assert.equal(pl.kind, 'playlist');
  assert.deepEqual(
    pl.items.map(i => i.id),
    ['dQw4w9WgXcQ', 'jNQXAC9IVRw'],
  );

  // Prepare populates disk cache, passes --js-runtimes, and serves byte ranges & subtitles.
  const { media } = await provider.source('dQw4w9WgXcQ', undefined, { subtitleId: 'x0', browserSubtitles: true });
  const dlCall = yt.calls.find(c => c.args.includes('-o'));
  assert.ok(dlCall.args.includes('--js-runtimes'));
  assert.ok(dlCall.args.includes(`node:${process.execPath}`));

  // Failed download rejects with status 502.
  await assert.rejects(() => provider.source('FAIL0000001'), { status: 502 });

  // Older yt-dlp (< 2025.10.22) omits --js-runtimes and reports outdated warning in doctor check().
  assert.equal(versionAtLeast('2025.10.22', '2025.10.22'), true);
  assert.equal(versionAtLeast('2025.07.21', '2025.10.22'), false);
  const oldYt = makeYoutubeRunner({ version: '2025.07.21' });
  const oldCache = new YouTubeCache({ cacheDirectory: path.join(dir, 'old'), runCommand: oldYt.runner });
  t.after(() => oldCache.close());
  const oldTools = await oldCache.checkTools();
  assert.equal(oldTools.outdated, true);
  await oldCache.metadata('https://youtu.be/dQw4w9WgXcQ');
  assert.equal(oldYt.calls.find(c => c.args.includes('--dump-single-json')).args.includes('--js-runtimes'), false);
  const oldChecks = await require('../server/sources/youtube').check(
    validateSources([{ id: 'youtube', type: 'youtube', cache_directory: path.join(dir, 'old') }])[0],
    { youtubeRunner: oldYt.runner },
  );
  assert.equal(oldChecks[0].status, 'warn');
  assert.match(oldChecks[0].message, /outdated/i);
  assert.equal(media.durationTolerance, 2);
  assert.equal(media.sourceBitrate, 2000);
  assert.equal(media.tracks.audio.length, 1);
  assert.equal(media.tracks.audio[0].index, 1);
  assert.equal(
    new MediaChecks().trackItem(media, [
      { index: 0, codec_type: 'video', codec_name: 'av1' },
      { index: 1, codec_type: 'audio', codec_name: 'opus' },
    ]).level,
    'ok',
  );
  assert.equal(media.tracks.subtitles.length, 1);
  assert.equal(media.tracks.subtitles[0].delivery, 'text');
  assert.equal(await provider.filePath(media), path.resolve(dir, 'dQw4w9WgXcQ.mp4'));

  const diskRangeRes = await provider.request(media.sourceStart, { headers: { Range: 'bytes=2-7' } });
  assert.equal(diskRangeRes.status, 206);
  assert.equal(await diskRangeRes.text(), '234567');

  await assert.rejects(() => provider.request(media.sourceStart, { headers: { Range: 'bytes=999-1000' } }), {
    status: 416,
  });

  const cues = await subtitles.load(media, new AbortController().signal);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].text, 'Built-in yt-dlp caption');

  const art = await provider.artwork('dQw4w9WgXcQ');
  assert.equal(art.type, 'image/png');
  assert.equal(art.bytes.subarray(1, 4).toString(), 'PNG');

  // Embed delivery validates metadata (and embeddable flag) and prepares youtube-embed media records.
  const embedProvider = new YouTubeMedia({
    delivery: 'embed',
    apiKey: SECRET_API_KEY,
    pipeline: { release: async () => {} },
    fetch: makeYoutubeFetch({ nonEmbeddableIds: new Set(['NOEMBED1234']) }),
  });
  await assert.rejects(() => embedProvider.resolveUrl('https://youtu.be/NOEMBED1234'), { status: 400 });
  const embedResolved = await embedProvider.resolveUrl('https://youtu.be/dQw4w9WgXcQ');
  assert.equal(embedResolved.item.duration, 42);
  assert.equal(Boolean(embedResolved.item.durationUnknown), false);
  const { media: embedMedia } = await embedProvider.source('dQw4w9WgXcQ');
  assert.equal(embedMedia.format, 'youtube-embed');
  assert.deepEqual(embedMedia.embed, {
    provider: 'youtube',
    videoId: 'dQw4w9WgXcQ',
    watchUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  });
  assert.equal(embedMedia.sourceKey, undefined);

  // Auto delivery uses yt-dlp when healthy and falls back to youtube-embed when yt-dlp fails.
  const autoProvider = new YouTubeMedia({
    delivery: 'auto',
    cacheDirectory: path.join(dir, 'auto'),
    pipeline: new MediaPipeline({}, { logger: { info() {}, warn() {} } }),
    fetch: makeYoutubeFetch({ nonEmbeddableIds: new Set(['NOEMBED1234']) }),
    runCommand: yt.runner,
    logger: { info() {}, warn() {} },
  });
  t.after(() => autoProvider.close());
  const autoCached = await autoProvider.prepare('dQw4w9WgXcQ', 'direct');
  assert.equal(autoCached.format, 'file');
  const autoFallback = await autoProvider.prepare('FAIL0000001', 'direct');
  assert.equal(autoFallback.format, 'youtube-embed');
  assert.equal(autoFallback.deliveryReason, 'youtube-embed-fallback');
  assert.equal(autoFallback.embed.videoId, 'FAIL0000001');

  // Auto delivery rejects when yt-dlp fails AND video is non-embeddable.
  const ytFailNoEmbed = makeYoutubeRunner({ failIds: new Set(['NOEMBED1234']) });
  const autoReject = new YouTubeMedia({
    delivery: 'auto',
    cacheDirectory: path.join(dir, 'auto-reject'),
    pipeline: { release: async () => {} },
    fetch: makeYoutubeFetch({ nonEmbeddableIds: new Set(['NOEMBED1234']) }),
    runCommand: ytFailNoEmbed.runner,
  });
  t.after(() => autoReject.close());
  await assert.rejects(() => autoReject.prepare('NOEMBED1234', 'direct'), { status: 400 });
});

test('library.resolve, playlist bulk queue, warmQueue, streaming, and Source Settings work without leaking secrets', async t => {
  await stubYtDlp(t);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'uburoom-yt-app-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'config.yaml');
  const yt = makeYoutubeRunner({ durationOffset: 0.75 });
  const initialConfig = {
    access: { password: true },
    secrets: { server_password: 'fixture-private-password' },
    operator: { identities: ['discord:100000000000000001'] },
    discord: {
      client_id: '100000000000000010',
      client_secret: 'fixture-private-client-secret',
      owner_id: '100000000000000001',
    },
    sources: [
      {
        id: 'youtube',
        type: 'youtube',
        name: 'YouTube',
        delivery: 'ytdlp',
        api_key: SECRET_API_KEY,
      },
    ],
  };
  await fsp.writeFile(configFile, YAML.stringify(initialConfig), 'utf8');

  const f = await fixture(
    t,
    undefined,
    {
      ...loadConfig(configFile),
      accountFile: undefined,
      credentialKeyFile: undefined,
      guildId: 'guild',
      channels: ['commands'],
    },
    { youtubeFetch: makeYoutubeFetch(), youtubeRunner: yt.runner },
  );

  // Unauthenticated client cannot resolve links.
  const anon = f.browser();
  const unauthRes = await anon.request(
    '/api/watch/library/resolve?url=' + encodeURIComponent('https://youtu.be/dQw4w9WgXcQ'),
  );
  assert.ok([401, 403].includes(unauthRes.status));

  // Authenticated viewer can list YouTube home card, resolve links & playlists, and queue bulk playlist.
  const host = f.browser();
  await host.discord('host');

  const home = await host.request('/api/watch/library');
  assert.equal(home.status, 200);
  const ytCard = home.body.items.find(s => s.serverId === YOUTUBE_SERVER);
  assert.equal(ytCard.source, 'link');
  assert.equal(ytCard.serverKind, 'youtube');

  const resolvedVideo = await host.request(
    '/api/watch/library/resolve?url=' + encodeURIComponent('https://youtu.be/dQw4w9WgXcQ'),
  );
  assert.equal(resolvedVideo.status, 200);
  assert.equal(resolvedVideo.body.item.serverId, YOUTUBE_SERVER);
  assert.doesNotMatch(JSON.stringify(resolvedVideo.body), new RegExp(SECRET_API_KEY));

  const resolvedPlaylist = await host.request(
    '/api/watch/library/resolve?server=youtube&url=' +
      encodeURIComponent('https://www.youtube.com/playlist?list=PLtest123'),
  );
  assert.equal(resolvedPlaylist.status, 200);
  assert.equal(resolvedPlaylist.body.kind, 'playlist');
  assert.equal(resolvedPlaylist.body.items.length, 2);

  // Create a room, join with direct quality, and bulk-queue playlist; verify warmQueue and HTTP Range streaming.
  const created = await host.post('/api/watch/rooms', { name: 'YouTube Room' });
  assert.equal(created.status, 201);
  const roomId = created.body.id;

  const viewerId = randomUUID();
  const initialState = (await host.request(`/api/watch/rooms/${roomId}?viewer=${viewerId}&quality=direct`)).body;
  const bulkRes = await host.post(`/api/watch/rooms/${roomId}/command`, {
    viewerId,
    epoch: initialState.epoch,
    expiresAt: Date.now() + 2500,
    command: {
      action: 'queue.bulk',
      args: {
        type: 'playlist',
        mediaId: 'PLtest123',
        serverId: YOUTUBE_SERVER,
        unfinished: false,
        includeSpecials: false,
      },
    },
  });
  assert.equal(bulkRes.status, 200);
  assert.equal(bulkRes.body.status, 'applied', bulkRes.body.message);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.ok(yt.downloads.includes('dQw4w9WgXcQ'));
  assert.ok(yt.downloads.includes('jNQXAC9IVRw'), 'warmQueue pre-warmed queued next video onto disk');

  const loadedState = (await host.request(`/api/watch/rooms/${roomId}?viewer=${viewerId}&quality=direct`)).body;
  assert.equal(loadedState.title, 'Video dQw4w9WgXcQ');
  assert.ok(loadedState.mediaUrl, 'viewer receives media stream URL');
  assert.ok(Math.abs(loadedState.state.duration - 42.75) < 0.01);

  const streamRange = await host.request(loadedState.mediaUrl, undefined, { Range: 'bytes=0-7' });
  assert.equal(streamRange.status, 206);
  assert.equal(streamRange.body, '01234567');

  const cachedBrowse = await host.request('/api/watch/library?server=youtube&section=youtube&q=Video');
  assert.equal(cachedBrowse.status, 200);
  assert.equal(cachedBrowse.body.source, 'link');
  assert.ok(cachedBrowse.body.items.some(i => i.id === 'dQw4w9WgXcQ'));

  const firstId = 'dQw4w9WgXcQ';
  const secondId = 'jNQXAC9IVRw';
  const coldId = 'EXTRA000001';
  const cache = f.app.watch.providers.primary.root.cache;
  await cache.prepare(secondId);
  const cold = await cache.prepare(coldId);
  cold.lastUsedMs = 1;
  cache.maxCacheBytes = 90;

  const secondRoom = await host.post('/api/watch/rooms', { name: 'Second YouTube Room' });
  assert.equal(secondRoom.status, 201);
  const secondRoomId = secondRoom.body.id;
  const secondViewerId = randomUUID();
  const snapshot = async (room, viewer) =>
    (await host.request(`/api/watch/rooms/${room}?viewer=${viewer}&quality=direct&subtitles=browser`)).body;
  const send = async (room, viewer, action, args) => {
    const before = await snapshot(room, viewer);
    const response = await host.post(`/api/watch/rooms/${room}/command`, {
      viewerId: viewer,
      epoch: before.epoch,
      expiresAt: Date.now() + 2500,
      command: { action, args: { mediaVersion: before.mediaVersion, streamVersion: before.streamVersion, ...args } },
    });
    assert.equal(response.body.status, 'applied', response.body.message);
    return snapshot(room, viewer);
  };
  const loadSecond = mediaId =>
    send(secondRoomId, secondViewerId, 'media.load', { mediaId, quality: 'direct', serverId: YOUTUBE_SERVER });
  const verifyRange = async state => {
    const got = await host.request(state.mediaUrl, undefined, { Range: 'bytes=0-7' });
    assert.equal(got.status, 206);
    assert.equal(got.body, '01234567');
  };
  const verifyCaptions = async (room, viewer) => {
    const state = await send(room, viewer, 'media.tracks.set', { subtitleId: 'x0' });
    assert.ok(state.subtitleUrl);
    const captions = await host.request(state.subtitleUrl);
    assert.equal(captions.status, 200);
    assert.match(JSON.stringify(captions.body.cues), /Built-in yt-dlp caption/);
  };

  // Eviction selects the warmed second video before a second room starts using it.
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const unlink = fsp.unlink;
  fsp.unlink = async (file, ...args) => {
    if (path.basename(file) === coldId + '.mp4') {
      entered.resolve();
      await resume.promise;
    }
    return unlink(file, ...args);
  };
  const evicting = cache.evictIfNeeded();
  let otherMedia;
  try {
    await Promise.race([
      entered.promise,
      evicting.then(() => assert.fail('Eviction should try the oldest entry first')),
    ]);
    otherMedia = await loadSecond(secondId);
  } finally {
    resume.resolve();
    try {
      await evicting;
    } finally {
      fsp.unlink = unlink;
    }
  }
  await verifyRange(loadedState);
  await verifyRange(otherMedia);
  await verifyCaptions(roomId, viewerId);
  await verifyCaptions(secondRoomId, secondViewerId);

  const sharedMedia = await loadSecond(firstId);
  await f.app.watch.remove(roomId);
  await cache.evictIfNeeded();
  await verifyRange(sharedMedia);
  const firstFile = path.join(cache.cacheDirectory, firstId + '.mp4');
  const firstCaption = path.join(cache.cacheDirectory, firstId + '.en.vtt');
  assert.ok(fs.existsSync(firstFile), 'the second room still holds the file');
  assert.ok(fs.existsSync(firstCaption));
  await f.app.watch.remove(secondRoomId);
  await cache.evictIfNeeded();
  assert.equal(fs.existsSync(firstFile), false);
  assert.equal(fs.existsSync(firstCaption), false);

  // Verify doctor checks recognize configured YouTube source shape.
  const youtubeModule = require('../server/sources/youtube');
  const ytChecks = await youtubeModule.check(
    validateSources([{ id: 'youtube', type: 'youtube' }], {
      base: dir,
      dataDirectory: path.join(dir, 'data'),
    })[0],
    { youtubeFetch: makeYoutubeFetch(), youtubeRunner: yt.runner },
  );
  assert.equal(ytChecks[0].category, 'Sources');
  assert.equal(ytChecks[0].status, 'pass');

  // Operator Sources API never exposes API key and preserves untouched key on edit.
  const list1 = await host.request('/api/operator/sources');
  assert.equal(list1.status, 200);
  assert.doesNotMatch(JSON.stringify(list1.body), new RegExp(SECRET_API_KEY));
  const ytSummary = list1.body.sources.find(s => s.id === 'youtube');
  assert.equal(ytSummary.delivery, 'ytdlp');
  assert.equal(ytSummary.hasApiKey, true);

  const edited = await host.post('/api/operator/sources', {
    revision: list1.body.revision,
    action: 'update',
    id: 'youtube',
    name: 'Room YouTube',
    settings: { delivery: 'ytdlp', maxCacheGb: 30 },
  });
  assert.equal(edited.status, 200);
  assert.doesNotMatch(JSON.stringify(edited.body), new RegExp(SECRET_API_KEY));
  const onDisk1 = YAML.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(onDisk1.sources[0].name, 'Room YouTube');
  assert.equal(onDisk1.sources[0].max_cache_gb, 30);
  assert.equal(onDisk1.sources[0].api_key, SECRET_API_KEY);

  // Explicit clear removes saved API key.
  const cleared = await host.post('/api/operator/sources', {
    revision: edited.body.revision,
    action: 'update',
    id: 'youtube',
    name: 'Room YouTube',
    settings: { delivery: 'ytdlp', maxCacheGb: 20, clearApiKey: true },
  });
  assert.equal(cleared.status, 200);
  const onDisk2 = YAML.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(onDisk2.sources[0].api_key, undefined);
  assert.equal(onDisk2.sources[0].max_cache_gb, undefined);

  // Operator setup flow probes tools, configures built-in yt-dlp cache, and re-adds source cleanly.
  const removed = await host.post('/api/operator/sources', {
    revision: cleared.body.revision,
    action: 'remove',
    id: 'youtube',
  });
  assert.equal(removed.status, 200);
  const opened = await host.post('/api/operator/sources/setup', { type: 'youtube' });
  assert.equal(opened.status, 200);

  const probed = await host.post('/api/operator/sources/setup/step', {
    flow: opened.body.flow,
    step: 'probe',
  });
  assert.equal(probed.status, 200);
  assert.equal(probed.body.ok, true);
  assert.equal(probed.body.ytdlp, '2026.02.01');

  const configured = await host.post('/api/operator/sources/setup/step', {
    flow: opened.body.flow,
    step: 'configure',
    delivery: 'ytdlp',
    maxCacheGb: 15,
  });
  assert.equal(configured.status, 200);
  assert.equal(configured.body.ready, true);

  const readded = await host.post('/api/operator/sources', {
    revision: removed.body.revision,
    action: 'add',
    flow: opened.body.flow,
    name: 'Built-in YouTube',
    libraries: [],
  });
  assert.equal(readded.status, 200);
  const onDisk3 = YAML.parse(fs.readFileSync(configFile, 'utf8'));
  assert.deepEqual(onDisk3.sources[0], {
    id: 'built-in-youtube',
    type: 'youtube',
    name: 'Built-in YouTube',
    delivery: 'ytdlp',
    max_cache_gb: 15,
  });

  // In ytdlp-only mode, watch document CSP blocks YouTube iframes/scripts and keeps Referrer-Policy: no-referrer.
  const ytdlpDoc = await host.request('/');
  assert.equal(ytdlpDoc.status, 200);
  assert.equal(ytdlpDoc.headers['referrer-policy'], 'no-referrer');
  assert.doesNotMatch(ytdlpDoc.headers['content-security-policy'] || '', /youtube\.com/);
});

test('auto delivery falls back to IFrame embed, learns keyless oEmbed duration on ready, sets embed CSP, and forces jump sync', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'uburoom-yt-embed-app-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'config.yaml');
  const yt = makeYoutubeRunner({ missingYtDlp: true });
  const initialConfig = {
    access: { password: true },
    secrets: { server_password: 'fixture-private-password' },
    operator: { identities: ['discord:100000000000000001'] },
    discord: {
      client_id: '100000000000000010',
      client_secret: 'fixture-private-client-secret',
      owner_id: '100000000000000001',
    },
    sources: [
      {
        id: 'youtube',
        type: 'youtube',
        name: 'YouTube',
      },
    ],
  };
  await fsp.writeFile(configFile, YAML.stringify(initialConfig), 'utf8');

  const f = await fixture(
    t,
    undefined,
    {
      ...loadConfig(configFile),
      accountFile: undefined,
      credentialKeyFile: undefined,
      guildId: 'guild',
      channels: ['commands'],
    },
    { youtubeFetch: makeYoutubeFetch(), youtubeRunner: yt.runner },
  );

  const host = f.browser();
  await host.discord('host');

  // Auto mode enables YouTube IFrame CSP and strict-origin-when-cross-origin Referrer-Policy on watch document.
  const doc = await host.request('/');
  assert.equal(doc.status, 200);
  assert.equal(doc.headers['referrer-policy'], 'strict-origin-when-cross-origin');
  const csp = doc.headers['content-security-policy'] || '';
  assert.match(csp, /script-src[^;]*https:\/\/www\.youtube\.com/);
  assert.match(csp, /frame-src[^;]*https:\/\/www\.youtube\.com/);

  // Keyless + missing yt-dlp resolves via oEmbed and prepares youtube-embed fallback with provisional duration.
  const resolved = await host.request(
    '/api/watch/library/resolve?url=' + encodeURIComponent('https://youtu.be/dQw4w9WgXcQ'),
  );
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.item.title, 'oEmbed Title dQw4w9WgXcQ');
  assert.equal(resolved.body.item.duration, UNKNOWN_EMBED_DURATION);
  assert.equal(resolved.body.item.durationUnknown, true);

  const created = await host.post('/api/watch/rooms', { name: 'Embed Room' });
  assert.equal(created.status, 201);
  const roomId = created.body.id;
  const viewerId = randomUUID();
  const initialState = (await host.request(`/api/watch/rooms/${roomId}?viewer=${viewerId}&quality=direct`)).body;

  const setRes = await host.post(`/api/watch/rooms/${roomId}/command`, {
    viewerId,
    epoch: initialState.epoch,
    expiresAt: Date.now() + 2500,
    command: {
      action: 'media.load',
      args: { mediaId: 'dQw4w9WgXcQ', quality: 'direct', serverId: YOUTUBE_SERVER },
    },
  });
  assert.equal(setRes.status, 200);
  assert.equal(setRes.body.status, 'applied', setRes.body.message);

  const embedView = (await host.request(`/api/watch/rooms/${roomId}?viewer=${viewerId}&quality=direct`)).body;
  assert.equal(embedView.format, 'youtube-embed');
  assert.equal(embedView.mediaUrl, 'embed:youtube:dQw4w9WgXcQ');
  assert.deepEqual(embedView.embed, {
    provider: 'youtube',
    videoId: 'dQw4w9WgXcQ',
    watchUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  });
  assert.equal(embedView.state.duration, UNKNOWN_EMBED_DURATION);
  assert.equal(embedView.durationUnknown, true);

  // First viewer ready with real duration updates room.media.duration and clears durationUnknown.
  const readyRes = await host.post(`/api/watch/rooms/${roomId}/ready`, {
    viewerId,
    mediaVersion: embedView.mediaVersion,
    ready: true,
    duration: 212.5,
  });
  assert.equal(readyRes.status, 200);
  const afterReadyView = (await host.request(`/api/watch/rooms/${roomId}?viewer=${viewerId}&quality=direct`)).body;
  assert.equal(afterReadyView.state.duration, 212.5);
  assert.equal(afterReadyView.durationUnknown, false);

  // Verify createYouTubePlayerAdapter + createSync enforces jump-only sync and pauses sync during ads.
  const { createYouTubePlayerAdapter } = await import('../web/watch/youtube-player.js');
  const { createSync, presentation } = await import('../shared/sync/index.mjs');
  let curTime = 10;
  let adPlaying = false;
  let nowMs = 10000;
  const controller = {
    getPlayerState: () => 1,
    getCurrentTime: () => curTime,
    getDuration: () => 212.5,
    getVideoLoadedFraction: () => 0.5,
    seekTo: s => {
      curTime = s;
    },
    playVideo: () => {},
    pauseVideo: () => {},
    setVolume: () => {},
    mute: () => {},
    unMute: () => {},
    isReady: () => true,
    isSeeking: () => false,
    isAdPlaying: () => adPlaying,
    hasUnlocked: () => true,
  };
  const adapter = createYouTubePlayerAdapter(controller);
  assert.equal(adapter.supportsRateSync, false);
  const noop = () => {};
  const roomSnapshot = {
    mediaUrl: 'embed:youtube:dQw4w9WgXcQ',
    mediaVersion: 'v1',
    streamVersion: 's1',
    epoch: 1,
    revision: 1,
    startAt: nowMs - 10600,
    pauseAt: undefined,
    serverNow: nowMs,
    format: 'youtube-embed',
    waitingForReady: false,
    state: { duration: 212.5, paused: false, volume: 100, muted: false },
  };
  const sync = createSync({
    player: adapter,
    read: () => ({
      state: roomSnapshot,
      selected: roomId,
      mediaSource: 'embed:youtube:dQw4w9WgXcQ',
      receivedAt: nowMs,
      probing: false,
      playbackError: '',
      playerWaiting: false,
      autoplayBlocked: false,
      readyVersion: 'v1:s1',
      syncCorrectionMode: 'proportional',
    }),
    clock: {
      read: () => ({
        valid: true,
        serverTime: nowMs,
        clockRevision: 1,
        clockUncertaintyMs: 5,
        clockStabilityMs: 5,
      }),
    },
    presentation: presentation(() => nowMs),
    expected: () => 10.6,
    decodedFrames: () => 100,
    unlockLocal: () => Promise.resolve(),
    reportReadiness: () => Promise.resolve(),
    render: noop,
    checkFrames: noop,
    sample: noop,
    error: noop,
    playing: noop,
    visibility: () => 'visible',
    online: () => true,
    repeat: () => 0,
    cancelRepeat: noop,
    now: () => nowMs,
  });
  t.after(() => sync.close());

  // During an ad, synchronize() does not touch currentTime or playbackRate.
  adPlaying = true;
  await sync.synchronize();
  assert.equal(curTime, 10);
  assert.equal(adapter.playbackRate(), 1);

  // Outside an ad, 0.6s drift (>= 0.35s embed threshold) uses jump sync after dwell and keeps playbackRate = 1.
  adPlaying = false;
  await sync.synchronize();
  nowMs += 900;
  await sync.synchronize();
  nowMs += 900;
  await sync.synchronize();
  assert.equal(adapter.playbackRate(), 1);
  assert.ok(Math.abs(curTime - 10.6) < 0.05);
});

test('YouTubeCache retries failed merges and publishes only the final file, even when captions fail', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'uburoom-yt-merge-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const id = 'fixtureID01';
  const conversion = 'ERROR: Postprocessing: Conversion failed!';
  const captions = 'ERROR: Unable to download video subtitles';
  const video = { index: 0, codec_type: 'video', codec_name: 'h264' };
  const audio = { index: 1, codec_type: 'audio', codec_name: 'aac' };
  let downloads = 0;
  // Reopen the cache each time so that accidental publication survives into the next attempt.
  async function prepare({ stderr, final = true, streams = [video], info = {} }) {
    const cache = new YouTubeCache({
      cacheDirectory: dir,
      ytDlpPath: process.execPath,
      ffmpegPath: process.execPath,
      ffprobePath: process.execPath,
      runCommand: async (_bin, args, { cwd }) => {
        if (args.includes('--version')) return { code: 0, stdout: '2026.02.01' };
        if (args.includes('-J')) return { code: 1 };
        if (args.includes('-show_streams'))
          return { code: 0, stdout: JSON.stringify({ format: { duration: '30' }, streams }) };
        assert.ok(args.includes('-o') && args.includes('--ignore-errors'));
        downloads++;
        await fsp.writeFile(path.join(cwd, id + '.info.json'), JSON.stringify({ id, duration: 30, ...info }));
        await fsp.writeFile(path.join(cwd, id + '.f137.mp4'), 'unmerged');
        if (final) await fsp.writeFile(path.join(cwd, id + '.mp4'), VIDEO_BYTES);
        return { code: stderr ? 1 : 0, stderr };
      },
    });
    try {
      return await cache.prepare(id);
    } finally {
      await cache.close();
    }
  }

  await assert.rejects(prepare({ stderr: conversion, final: false }), { status: 502 });
  await assert.rejects(prepare({ final: false }), { status: 502 });
  await assert.rejects(prepare({ stderr: conversion + '\n' + captions, streams: [video, audio] }), {
    status: 502,
    message: /Conversion failed/,
  });
  await assert.rejects(prepare({ stderr: captions }), { status: 502 });
  const pair = { requested_formats: [{ acodec: 'none' }, { acodec: 'aac' }] };
  await assert.rejects(prepare({ info: pair }), { status: 502 });
  assert.equal(fs.existsSync(path.join(dir, id + '.mp4')), false);
  assert.equal(fs.existsSync(path.join(dir, id + '.meta.json')), false);

  const downloaded = await prepare({ stderr: captions, streams: [video, audio] });
  assert.equal(downloaded.audioCodec, 'aac');
  assert.deepEqual(downloaded.subtitles, []);
  assert.deepEqual(await fsp.readFile(path.join(dir, downloaded.filename)), VIDEO_BYTES);
  const beforeRestart = downloads;
  assert.equal((await prepare({})).filename, downloaded.filename);
  assert.equal(downloads, beforeRestart);
});

test('YouTubeCache rolls back failed media, caption and metadata publication and can retry after restart', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'uburoom-yt-publish-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const id = 'fixtureID01';
  const other = 'fixtureID02';
  const yt = makeYoutubeRunner({ delayMs: 0 });
  const options = {
    cacheDirectory: dir,
    ytDlpPath: process.execPath,
    environment: { PATH: '' },
    runCommand: async (bin, args, opts) => {
      const result = await yt.runner(bin, args, opts);
      if (args.includes('-o') && args.at(-1).endsWith(id))
        await fsp.writeFile(path.join(opts.cwd, id + '.fr.vtt'), VTT_TEXT);
      return result;
    },
  };
  const cache = new YouTubeCache(options);
  t.after(() => cache.close());
  const existing = await cache.prepare(other);
  const before = (await fsp.readdir(dir)).sort();
  const bytes = (await cache.storageReport()).bytes;
  const { open, rename } = fsp;
  let failure;
  t.mock.method(fsp, 'rename', async (from, to) => {
    if (to === path.join(dir, id + failure)) throw new Error('Move failed');
    return rename(from, to);
  });
  t.mock.method(fsp, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (failure === 'write' && file.endsWith('.meta.tmp')) {
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async data => {
        await write(data.slice(0, 8));
        throw new Error('Disk full');
      };
    }
    return handle;
  });
  failure = 'write';
  await assert.rejects(cache.writeMeta({ ...existing, title: 'Replacement' }), /Disk full/);
  for (failure of ['.mp4', '.en.vtt', '.fr.vtt', 'write', '.meta.json']) {
    await assert.rejects(cache.prepare(id), failure === 'write' ? /Disk full/ : /Move failed/);
    assert.equal(cache.ready.has(id), false);
    assert.deepEqual((await fsp.readdir(dir)).sort(), before, failure);
    assert.deepEqual(await fsp.readdir(cache.tmpDirectory), []);
  }
  await cache.close();
  failure = '';
  const next = new YouTubeCache(options);
  t.after(() => next.close());
  await next.ensureReady();
  assert.equal(next.ready.get(other).title, existing.title);
  assert.equal((await next.storageReport()).bytes, bytes);
  assert.deepEqual(await fsp.readFile((await next.resolveMediaFile(other)).file), VIDEO_BYTES);
  assert.equal(await fsp.readFile(await next.resolveSubtitleFile(other, 'en'), 'utf8'), VTT_TEXT);
  const retry = await next.prepare(id);
  assert.equal(retry.subtitles.length, 2);
  assert.equal((await next.storageReport()).bytes, bytes + VIDEO_BYTES.length + 2 * Buffer.byteLength(VTT_TEXT));
});

test('YouTubeCache cleans partial DASH caption copies and leaves existing destinations untouched', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'uburoom-yt-copy-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const cache = new YouTubeCache({ cacheDirectory: dir });
  t.after(() => cache.close());
  await cache.ensureReady();
  const id = 'fixtureID01';
  const stage = await fsp.mkdtemp(path.join(dir, 'generation-'));
  const source = path.join(stage, 'video.en.vtt');
  const caption = path.join(dir, id + '.en.vtt');
  const media = path.join(dir, id + '.mp4');
  await fsp.writeFile(source, VTT_TEXT);
  async function publish(bytes) {
    await fsp.writeFile(path.join(stage, 'merged.mp4'), bytes);
    const subs = [{ id: 'en', file: 'video.en.vtt' }];
    return cache.publishMedia(id, { id }, stage, 'merged.mp4', subs, { copyCaptions: true, probed: {} });
  }
  const copy = t.mock.method(fsp, 'copyFile', async (from, to) => {
    await fsp.writeFile(to, 'partial');
    throw new Error('Copy failed');
  });
  await assert.rejects(publish(VIDEO_BYTES), /Copy failed/);
  copy.mock.restore();
  assert.equal(fs.existsSync(media), false);
  assert.equal(fs.existsSync(caption), false);
  assert.equal(await fsp.readFile(source, 'utf8'), VTT_TEXT);

  await fsp.writeFile(caption, 'keep');
  await assert.rejects(publish(VIDEO_BYTES), { code: 'EEXIST' });
  assert.equal(fs.existsSync(media), false);
  assert.equal(await fsp.readFile(caption, 'utf8'), 'keep');
  await fsp.unlink(caption);
  const record = await publish(VIDEO_BYTES);
  await assert.rejects(publish('replacement'), { code: 'EEXIST' });
  // A different container still shares the original metadata destination.
  await fsp.writeFile(path.join(stage, 'merged.webm'), 'replacement');
  await assert.rejects(cache.publishMedia(id, { id }, stage, 'merged.webm', [], { probed: {} }), { code: 'EEXIST' });
  assert.equal(fs.existsSync(path.join(dir, id + '.webm')), false);
  assert.deepEqual(JSON.parse(await fsp.readFile(cache.metaPath(id), 'utf8')), record);
  assert.equal(cache.ready.get(id), record);
  assert.deepEqual(await fsp.readFile(media), VIDEO_BYTES);
  assert.equal(await fsp.readFile(caption, 'utf8'), VTT_TEXT);
  assert.equal(await fsp.readFile(source, 'utf8'), VTT_TEXT);
});

test('YouTubeCache omits production mock binary fallback, accepts silent videos, and keyless availability omits uncached IDs', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'uburoom-yt-edge-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  // Without yt-dlp on PATH or configured ytDlpPath, custom runner alone does not synthesize a fake binary.
  const noBin = new YouTubeCache({
    cacheDirectory: dir,
    environment: { PATH: '' },
    runCommand: async () => ({ code: 0, stdout: '2026.02.01' }),
  });
  t.after(() => noBin.close());
  assert.equal(noBin.resolveYtDlp(), '');

  // A silent original can also lose an optional caption without losing the video.
  await stubYtDlp(t);
  const subErr = new YouTubeCache({
    cacheDirectory: dir,
    ffprobePath: process.execPath,
    runCommand: async (bin, args, opts = {}) => {
      if (args.includes('--version')) return { code: 0, stdout: '2026.02.01\n', stderr: '' };
      if (args.includes('-o')) {
        assert.ok(args.includes('--ignore-errors'));
        await fsp.writeFile(path.join(opts.cwd, 'SUBFAIL0001.mp4'), VIDEO_BYTES);
        await fsp.writeFile(
          path.join(opts.cwd, 'SUBFAIL0001.info.json'),
          JSON.stringify({ id: 'SUBFAIL0001', duration: 30, acodec: 'none' }),
        );
        return { code: 1, stdout: '', stderr: 'WARNING: Unable to download video subtitles: HTTP Error 429\n' };
      }
      const streams = [{ index: 0, codec_type: 'video', codec_name: 'h264' }];
      return { code: 0, stdout: JSON.stringify({ format: { duration: '30' }, streams }), stderr: '' };
    },
  });
  t.after(() => subErr.close());
  const downloaded = await subErr.prepare('SUBFAIL0001');
  assert.equal(downloaded.filename, 'SUBFAIL0001.mp4');
  assert.equal(downloaded.videoCodec, 'h264');
  assert.equal(downloaded.audioCodec, undefined);

  // Keyless availability only reports cached items and omits uncached unknown IDs instead of assuming true.
  const provider = new YouTubeMedia({
    delivery: 'embed',
    pipeline: { release: async () => {} },
    fetch: makeYoutubeFetch(),
  });
  await provider.resolveUrl('https://youtu.be/dQw4w9WgXcQ');
  const avail = await provider.availability(['dQw4w9WgXcQ', 'UNKNOWN9999']);
  assert.equal(avail.get('dQw4w9WgXcQ'), true);
  assert.equal(avail.has('UNKNOWN9999'), false);
});

test('cache startup and shutdown only collect marked jobs and trust matching media names', async t => {
  const { createJobDirectory } = require('../server/staging');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = 'dQw4w9WgXcQ';
  const stale = path.join(dir, '_tmp', id + '-deadbeef');
  const keep = path.join(dir, '_generations', id + '-' + randomUUID());
  await createJobDirectory(stale);
  fs.mkdirSync(keep, { recursive: true });
  const foreign = path.join(dir, '_tmp', 'notes.txt');
  fs.writeFileSync(foreign, 'keep');
  fs.writeFileSync(path.join(dir, 'personal.mp4'), 'keep');
  const meta = path.join(dir, id + '.meta.json');
  fs.writeFileSync(meta, JSON.stringify({ id, filename: 'personal.mp4' }));
  const cache = new YouTubeCache({ cacheDirectory: dir });
  assert.equal((await cache.storageReport()).count, 0);
  assert.ok(fs.existsSync(stale), 'review must not run cache cleanup');
  await cache.ensureReady();
  await cache.close();
  assert.equal(cache.ready.size, 0);
  assert.equal(fs.existsSync(stale), false);
  assert.ok(fs.existsSync(keep));
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'keep');
  fs.writeFileSync(path.join(dir, id + '.mp4'), 'cache');
  fs.writeFileSync(
    meta,
    JSON.stringify({ id, filename: id + '.mp4', subtitles: [{ id: 'en', file: 'personal.mp4' }] }),
  );
  const next = new YouTubeCache({ cacheDirectory: dir });
  assert.equal((await next.storageReport()).items.length, 1);
  const release = next.acquire(id);
  assert.equal((await next.storageReport()).items.length, 0);
  release();
  await next.ensureReady();
  assert.deepEqual(next.ready.get(id).subtitles, []);
  await next.close();
});
