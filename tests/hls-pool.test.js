'use strict';
const { validateSources } = require('../server/sources');
const test = require('node:test'),
  assert = require('node:assert/strict');
const { Plex } = require('../server/sources/plex/plex');
const { HLSPool } = require('../server/hls-pool');
const fs = require('node:fs'),
  path = require('node:path'),
  https = require('node:https'),
  { randomUUID } = require('node:crypto');
const { createApp } = require('../server/app');

test('proxy playlists reuse exact targets across grants and retire the index with the stream', () => {
  const { rewriteManifest } = require('../server/http/watch/stream').mediaStream({});
  const media = { provider: { url: url => new URL(url) }, resources: new Map() };
  const list = '#EXTM3U\n#EXT-X-MAP:URI="part?start=0"\n#EXT-X-BYTERANGE:300@0\npart?start=0\npart?start=1';
  const rewrite = grant => rewriteManifest(list, 'https://example.test/stream/list.m3u8', media, grant);
  const first = rewrite('one');
  const ids = [...first.matchAll(/\/api\/watch\/media\/one\/([a-f0-9]{24})/g)].map(m => m[1]);
  assert.equal(ids.length, 3);
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[1], ids[2]);
  assert.equal(media.resources.get(ids[2]), 'https://example.test/stream/part?start=1');
  assert.match(first, /#EXT-X-BYTERANGE:300@0/);
  assert.equal(rewrite('two'), first.replaceAll('/one/', '/two/'));
  assert.equal(media.resources.size, 2);
  media.resources = new Map();
  assert.notEqual(rewrite('one'), first);
  assert.equal(media.resources.has(ids[0]), false);
  for (let i = 2; i < 20000; i++) media.resources.set(String(i), 'https://example.test/' + i);
  assert.doesNotThrow(() => rewrite('one'));
  assert.throws(() => rewriteManifest('new.ts', 'https://example.test/', media, 'one'), /Too many/);
});

function fixture() {
  const state = {
    starts: [],
    stops: [],
    requests: [],
    rejectAnchor: false,
    denied: new Set(),
    invalid: new Set(),
    audio: new Map(),
    subtitle: new Map(),
  };
  const bytes = Buffer.alloc(188 * 3);
  for (let i = 0; i < bytes.length; i += 188) bytes[i] = 0x47;
  const sessions = new Map(),
    json = value =>
      new Response(JSON.stringify({ MediaContainer: value }), { headers: { 'Content-Type': 'application/json' } });
  const fetch = async (input, options = {}) => {
    const url = new URL(input),
      token = options.headers['X-Plex-Token'];
    if (url.pathname === '/') return json({ machineIdentifier: 'pool-fixture' });
    state.requests.push({ path: url.pathname, token });
    if (state.invalid.has(token)) return new Response(null, { status: 403 });
    if (url.pathname === '/library/metadata/1') {
      if (state.denied.has(token)) return new Response(null, { status: 403 });
      return json({
        Metadata: [
          {
            ratingKey: '1',
            type: 'movie',
            title: 'Synthetic pooled source',
            duration: 120000,
            Media: [
              {
                id: 4,
                videoCodec: 'hevc',
                height: 1080,
                width: 1920,
                bitrate: 24000,
                Part: [
                  {
                    id: 5,
                    size: 12345,
                    key: '/library/parts/5/file',
                    Stream: [
                      { id: 10, index: 0, streamType: 1, codec: 'hevc' },
                      ...[11, 12].map((id, i) => ({
                        id,
                        index: i + 1,
                        streamType: 2,
                        codec: 'ac3',
                        selected: (state.audio.get(token) || '11') === String(id),
                      })),
                      ...[21, 24].map(id => ({ id, streamType: 3, codec: 'srt', key: '/library/streams/' + id })),
                      ...[22, 23].map((id, i) => ({
                        id,
                        index: i + 3,
                        streamType: 3,
                        codec: id === 22 ? 'pgs' : 'ass',
                        selected: state.subtitle.get(token) === String(id),
                      })),
                    ],
                  },
                ],
              },
            ],
          },
        ],
      });
    }
    if (url.pathname === '/library/parts/5') {
      if (url.searchParams.has('audioStreamID')) state.audio.set(token, url.searchParams.get('audioStreamID'));
      if (url.searchParams.has('subtitleStreamID')) state.subtitle.set(token, url.searchParams.get('subtitleStreamID'));
      return json({});
    }
    if (url.pathname.endsWith('/decision')) {
      const burn = url.searchParams.get('subtitles') === 'burn';
      return json({
        generalDecisionCode: 1001,
        Metadata: [
          {
            Media: [
              {
                videoCodec: 'h264',
                audioCodec: 'aac',
                subtitleDecision: burn ? 'burn' : 'none',
                Part: [
                  {
                    Stream: [
                      { streamType: 1, codec: 'h264' },
                      { streamType: 2, id: Number(state.audio.get(token) || '11'), codec: 'aac', selected: 1 },
                      ...(burn ? [{ streamType: 3, id: Number(state.subtitle.get(token)), decision: 'burn' }] : []),
                    ],
                  },
                ],
              },
            ],
          },
        ],
      });
    }
    if (url.pathname.endsWith('/start.m3u8')) {
      const id = url.searchParams.get('session');
      sessions.set(id, token);
      state.starts.push({ id, token });
      return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=20000000\n/streams/' + id + '/list.m3u8\n');
    }
    const match = /^\/streams\/([^/]+)\/(list.m3u8|0.ts|1.ts)$/.exec(url.pathname);
    if (match) {
      if (sessions.get(match[1]) !== token || options.headers['X-Plex-Client-Identifier'] !== match[1])
        return new Response(null, { status: 403 });
      if (state.rejectAnchor && match[2] === '0.ts') return new Response(null, { status: 503 });
      return match[2] === 'list.m3u8'
        ? new Response('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:1,\n0.ts\n#EXTINF:1,\n1.ts\n#EXT-X-ENDLIST\n')
        : new Response(bytes, { headers: { 'Content-Type': 'video/mp2t' } });
    }
    if (url.pathname.endsWith('/stop')) {
      const id = url.searchParams.get('session');
      state.stops.push(id);
      sessions.delete(id);
      return json({});
    }
    return json({});
  };
  const plex = new Plex({ url: 'http://pool-fixture.invalid', token: 'alpha' }, fetch),
    a = plex.scope('alpha', 'alice'),
    b = plex.scope('beta', 'bob');
  const prepare = (scope, quality = '1080p20', choices = {}) =>
    scope.prepare('1', quality, false, undefined, undefined, {
      shareKey: ['room', 'media'],
      subtitleId: 'off',
      authorized: async () => true,
      ...choices,
    });
  return { plex, a, b, prepare, state, sessions, bytes, fetch };
}

test('two matching accounts share one Plex conversion; another bitrate stays separate and leases stop only the final reference', async () => {
  const f = fixture();
  try {
    const [a, b, phone] = await Promise.all([f.prepare(f.a), f.prepare(f.b), f.prepare(f.b, '720p4')]);
    assert.equal(f.state.starts.length, 2);
    assert.equal(a.transcodeId, b.transcodeId);
    assert.notEqual(a.transcodeId, phone.transcodeId);
    assert.equal(a.provider, f.a);
    assert.equal(b.provider, f.b);
    assert.equal(b.hlsProvider, f.a);
    assert.notEqual(a, b);
    assert.notEqual(a.resources, b.resources);
    assert.notEqual(a.subtitleAbort, b.subtitleAbort);
    assert.notEqual(a.captionVersion, b.captionVersion);
    assert.ok(
      f.state.requests.some(r => r.path === '/library/metadata/1' && r.token === 'beta'),
      'joining account resolves the source through its own scope',
    );
    await f.plex.stop(a);
    await f.plex.stop(a);
    assert.equal(f.state.stops.length, 0);
    const anchor = b.hlsLease.group.anchor,
      reads = f.state.requests.length;
    assert.deepEqual(
      Buffer.from(await f.plex.pipeline.hlsPool.response(b.hlsLease, anchor.url, 'GET').arrayBuffer()),
      f.bytes,
    );
    const range = f.plex.pipeline.hlsPool.response(b.hlsLease, anchor.url, 'GET', 'bytes=188-375');
    assert.equal(range.status, 206);
    assert.equal((await range.arrayBuffer()).byteLength, 188);
    assert.equal(f.state.requests.length, reads, 'cached anchor never rewinds the producer for another viewer');
    await f.plex.stop(b);
    assert.deepEqual(f.state.stops, [a.transcodeId]);
    await f.plex.stop(phone);
    assert.equal(f.plex.pipeline.hlsPool.bytes, 0);
    assert.equal(f.plex.pipeline.hlsPool.live.size, 0);
  } finally {
    await f.plex.close();
  }
});

test('replacing a pooled stream releases the previous generation captured by its authorization check', async () => {
  const f = fixture();
  class Generation {
    constructor(media) {
      this.media = media;
    }
  }
  // A stream change must check the previous selection until the new one is adopted.
  async function replace(previous) {
    const media = await f.prepare(f.a, '720p4', {
      authorized: () => !previous?.media.lifecycleAbort.signal.aborted,
    });
    if (previous) await f.plex.stop(previous.media);
    return new Generation(media);
  }
  try {
    let current;
    for (let i = 0; i < 24; i++) current = await replace(current);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.state.starts.length, 1);
    assert.equal(current.media.hlsLease.group.users.size, 1);
    assert.equal(require('node:v8').queryObjects(Generation), 1, 'only the active selection should remain reachable');
    await f.plex.stop(current.media);
    assert.equal(f.state.stops.length, 1);
  } finally {
    await f.plex.close();
  }
});

test('direct HLS shares without any server segment fetch, isolates viewer tokens and preserves proxy anchors', async () => {
  const f = fixture();
  let media = [];
  try {
    const direct = scope =>
      f.prepare(scope, '720p4', {
        directPlan: async () => ({ origin: 'https://plex.example', token: 'transient-' + scope.clientId }),
      });
    const a = await direct(f.a),
      b = await direct(f.b);
    media.push(a, b);
    assert.equal(a.transcodeId, b.transcodeId);
    assert.equal(f.state.starts.length, 1);
    assert.equal(
      f.state.requests.some(request => request.path.endsWith('.ts')),
      false,
      'preparation must not fetch even one video segment',
    );
    assert.equal(f.plex.pipeline.hlsPool.bytes, 0);
    assert.equal(a.hlsLease.group.anchor, undefined);
    assert.equal(a.directHls.token, 'transient-alice');
    assert.equal(b.directHls.token, 'transient-bob');
    assert.equal(a.hlsLease.group.media.directHls, undefined, 'shared producer must not retain a viewer delegation');
    const proxy = await f.prepare(f.b, '720p4');
    media.push(proxy);
    assert.notEqual(proxy.transcodeId, a.transcodeId);
    assert.ok(proxy.hlsLease.group.anchor);
    f.sessions.delete(a.transcodeId);
    const reawakened = await direct(f.b);
    media.push(reawakened);
    assert.notEqual(
      reawakened.transcodeId,
      a.transcodeId,
      'expired direct session is replaced on join without touching segments',
    );
    assert.equal(
      f.state.requests.some(request => request.path.endsWith('.ts') && request.token === 'alpha'),
      false,
    );
    await f.plex.stop(a);
    assert.equal(f.state.stops.includes(b.transcodeId), false);
    await f.plex.stop(b);
    assert.equal(f.state.stops.includes(b.transcodeId), true);
    const { directHlsUrl } = require('../web/playback-policy'),
      plan = { ...a.directHls, session: a.transcodeId };
    const prefix = 'https://plex.example/video/:/transcode/universal/session/' + a.transcodeId + '/';
    const url = new URL(
      directHlsUrl(prefix + '0.ts?token=private&x-plex-token=private&X-Plex-Client-Identifier=private', plan),
    );
    assert.equal(url.searchParams.get('X-Plex-Token'), 'transient-alice');
    assert.equal(url.searchParams.has('x-plex-token'), false);
    assert.equal(url.searchParams.get('X-Plex-Client-Identifier'), a.transcodeId);
    assert.equal(url.searchParams.has('token'), false);
    assert.equal(url.searchParams.get('X-Plex-Session-Identifier'), a.transcodeId);
    for (const invalid of [
      prefix.replace('plex.example', 'other.example') + '0.ts',
      prefix.replace(a.transcodeId, randomUUID()) + '0.ts',
      prefix + '../other.ts',
      'https://plex.example/library/parts/1/file',
    ])
      assert.throws(() => directHlsUrl(invalid, plan));
  } finally {
    await Promise.all(media.map(value => f.plex.stop(value)));
    await f.plex.close();
  }
});

test('browser captions share video but burned subtitle IDs, audio, room and media generation change the output key', async () => {
  const f = fixture(),
    media = [];
  f.plex.pipeline.av1.ffmpeg = 'fixture';
  try {
    const off = await f.prepare(f.a),
      text = await f.prepare(f.b, '1080p20', { subtitleId: '21' }),
      otherText = await f.prepare(f.b, '1080p20', { subtitleId: '24' });
    media.push(off, text, otherText);
    assert.equal(off.transcodeId, text.transcodeId);
    assert.equal(text.transcodeId, otherText.transcodeId);
    assert.equal(off.selection.subtitle, undefined);
    assert.equal(text.selection.subtitle.id, '21');
    assert.equal(otherText.selection.subtitle.id, '24');
    const browserPgs = await f.prepare(f.a, '1080p20', { browserSubtitles: true, subtitleId: '22' }),
      browserAss = await f.prepare(f.b, '1080p20', { browserSubtitles: true, subtitleId: '23' });
    media.push(browserPgs, browserAss);
    assert.equal(browserPgs.selection.subtitle.delivery, 'pgs');
    assert.equal(browserAss.selection.subtitle.delivery, 'ass');
    assert.equal(browserPgs.transcodeId, off.transcodeId);
    assert.equal(browserAss.transcodeId, off.transcodeId);
    assert.notEqual(browserPgs.provider, browserAss.provider);
    assert.notEqual(browserPgs.captionVersion, browserAss.captionVersion);
    const burn = await f.prepare(f.a, '1080p20', { subtitleId: '22' }),
      sameBurn = await f.prepare(f.b, '1080p20', { subtitleId: '22' }),
      otherBurn = await f.prepare(f.b, '1080p20', { subtitleId: '23' });
    media.push(burn, sameBurn, otherBurn);
    assert.equal(burn.transcodeId, sameBurn.transcodeId);
    assert.notEqual(burn.transcodeId, off.transcodeId);
    assert.notEqual(burn.transcodeId, otherBurn.transcodeId);
    for (const choices of [
      { audioId: '12' },
      { shareKey: ['other-room', 'media'] },
      { shareKey: ['room', 'other-media'] },
    ]) {
      const next = await f.prepare(f.b, '1080p20', choices);
      media.push(next);
      assert.notEqual(next.transcodeId, off.transcodeId);
    }
    const fallback = await f.b.prepare('1', '1080p20', true, undefined, undefined, {
      shareKey: ['room', 'media'],
      subtitleId: 'off',
      authorized: async () => true,
    });
    media.push(fallback);
    assert.notEqual(fallback.transcodeId, off.transcodeId);
  } finally {
    await Promise.all(media.map(m => f.plex.stop(m)));
    await f.plex.close();
  }
});

test('denied and expired consumers cannot borrow another account output; refresh replaces a group without stopping its remaining users', async () => {
  const f = fixture();
  try {
    const a = await f.prepare(f.a),
      b = await f.prepare(f.b);
    f.state.denied.add('beta');
    await assert.rejects(f.prepare(f.b), /403/);
    f.state.denied.clear();
    await assert.rejects(f.prepare(f.b, '1080p20', { authorized: async () => false }), /expired/);
    assert.equal(f.state.starts.length, 1);
    const refreshed = await f.prepare(f.b, '1080p20', { excludeLease: b.hlsLease });
    assert.notEqual(refreshed.transcodeId, a.transcodeId);
    await f.plex.stop(b);
    assert.equal(f.state.stops.length, 0);
    const otherRefresh = await f.prepare(f.a, '1080p20', { excludeLease: a.hlsLease });
    assert.equal(
      otherRefresh.transcodeId,
      refreshed.transcodeId,
      'simultaneous refreshes converge on the new generation',
    );
    await f.plex.stop(a);
    assert.deepEqual(f.state.stops, [a.transcodeId]);
    await f.plex.stop(refreshed);
    await f.plex.stop(otherRefresh);
  } finally {
    await f.plex.close();
  }
});

test('an expired producer cannot use another consumer permission to prepare its source', async () => {
  let allowed = true,
    finish,
    entered;
  const started = new Promise(resolve => {
    entered = resolve;
  });
  const stopped = [];
  const pool = new HLSPool(async media => stopped.push(media));
  pool.anchor = async () => ({ url: 'http://fixture/0.ts', bytes: Buffer.alloc(0), type: 'video/mp2t' });
  const first = pool.acquire(
    'key',
    async authorized => {
      entered();
      await new Promise(resolve => {
        finish = resolve;
      });
      if (!(await authorized())) throw new Error('producer expired');
      return { id: 'first' };
    },
    async () => allowed,
  );
  await started;
  const second = pool.acquire(
    'key',
    async authorized => {
      assert.equal(await authorized(), true);
      return { id: 'second' };
    },
    async () => true,
  );
  allowed = false;
  finish();
  await assert.rejects(first, /producer expired/);
  const own = await second;
  assert.equal(own.media.id, 'second');
  assert.equal(own.lease, undefined);
  await pool.close();
  assert.equal(pool.live.size, 0);
});

test('aggregate anchor memory and pooled group counts are bounded without preventing private playback', async () => {
  const boundedAnchor = fixture();
  boundedAnchor.plex.pipeline.hlsPool.anchorBytes = 100;
  try {
    const [a, b] = await Promise.all([boundedAnchor.prepare(boundedAnchor.a), boundedAnchor.prepare(boundedAnchor.b)]);
    assert.notEqual(a.transcodeId, b.transcodeId);
    assert.equal(a.hlsLease, undefined);
    assert.equal(b.hlsLease, undefined);
    assert.equal(boundedAnchor.state.stops.length, 0);
    assert.equal(boundedAnchor.plex.pipeline.hlsPool.bytes, 0);
    assert.equal(boundedAnchor.plex.pipeline.hlsPool.pendingBytes, 0);
    await boundedAnchor.plex.stop(a);
    await boundedAnchor.plex.stop(b);
    assert.equal(boundedAnchor.state.stops.length, 2);
  } finally {
    await boundedAnchor.plex.close();
  }

  for (const limit of ['bytes', 'groups']) {
    const f = fixture();
    if (limit === 'bytes') f.plex.pipeline.hlsPool.maxBytes = f.bytes.length;
    else f.plex.pipeline.hlsPool.maxGroups = 1;
    try {
      const a = await f.prepare(f.a),
        b = await f.prepare(f.b, '720p4');
      assert.ok(a.hlsLease);
      assert.equal(b.hlsLease, undefined);
      assert.equal(f.plex.pipeline.hlsPool.groups.size, 1);
      assert.equal(f.plex.pipeline.hlsPool.bytes, f.bytes.length);
      assert.equal(f.plex.pipeline.hlsPool.pendingBytes, 0);
      await f.plex.stop(b);
      assert.equal(f.plex.pipeline.hlsPool.bytes, f.bytes.length);
      await f.plex.stop(a);
      assert.equal(f.plex.pipeline.hlsPool.bytes, 0);
    } finally {
      await f.plex.close();
    }
  }
});

test('direct-HLS joining protects the group across delayed liveness, prevents adopting disposed output, and handles pool close and denial', async () => {
  let stops = 0,
    finishAlive;
  const pool = new HLSPool(async () => {
    stops++;
  });
  const first = await pool.acquire(
    'same',
    async () => ({ fixture: 1 }),
    async () => true,
    undefined,
    1,
    false,
    true,
  );
  pool.alive = () =>
    new Promise(resolve => {
      finishAlive = resolve;
    });
  const joining = pool.acquire(
    'same',
    async () => ({ replacement: 1 }),
    async () => true,
    undefined,
    1,
    false,
    true,
  );
  await first.lease.release();
  assert.equal(stops, 0, 'group was not stopped while joiner is awaiting liveness');
  finishAlive(true);
  const joined = await joining;
  assert.equal(joined.lease.group.disposed, false, 'joined group is not disposed');
  assert.equal(joined.media, first.media, 'joined survivor continues with existing media');
  await joined.lease.release();
  assert.equal(stops, 1, 'stop occurs exactly once after the actual last consumer leaves');

  const original = await pool.acquire(
    'renew',
    async () => ({ fixture: 2 }),
    async () => true,
    undefined,
    1,
    false,
    true,
  );
  pool.alive = () =>
    new Promise(resolve => {
      finishAlive = resolve;
    });
  const renewing = pool.acquire(
    'renew',
    async () => ({ replacement: 2 }),
    async () => true,
    undefined,
    1,
    false,
    true,
  );
  await original.lease.release();
  assert.equal(stops, 1);
  finishAlive(false);
  const renewed = await renewing;
  assert.equal(renewed.lease.group.disposed, false);
  assert.equal(renewed.media.replacement, 2, 'cleanly reacquires replacement when liveness fails');
  assert.equal(stops, 2, 'dead group stopped when liveness failed');
  await renewed.lease.release();
  assert.equal(stops, 3);

  await pool.acquire(
    'closing',
    async () => ({ fixture: 3 }),
    async () => true,
    undefined,
    1,
    false,
    true,
  );
  pool.alive = () =>
    new Promise(resolve => {
      finishAlive = resolve;
    });
  const closingJoin = pool.acquire(
    'closing',
    async () => ({ replacement: 3 }),
    async () => true,
    undefined,
    1,
    false,
    true,
  );
  const closePromise = pool.close();
  finishAlive(true);
  await assert.rejects(closingJoin, /Server is shutting down/);
  await closePromise;
  assert.equal(pool.live.size, 0, 'no leaked group references on close');

  const pool2 = new HLSPool(async () => {
    stops++;
  });
  let allowed = true;
  const survivor = await pool2.acquire(
    'auth',
    async () => ({ fixture: 4 }),
    async () => true,
    undefined,
    1,
    false,
    true,
  );
  pool2.alive = () =>
    new Promise(resolve => {
      finishAlive = resolve;
    });
  const deniedJoin = pool2.acquire(
    'auth',
    async () => ({ replacement: 4 }),
    async () => allowed,
    undefined,
    1,
    false,
    true,
  );
  allowed = false;
  finishAlive(true);
  await assert.rejects(deniedJoin, /Viewing access/);
  assert.equal(survivor.lease.group.users.size, 1, 'failed join does not leave leaked user reference');
  await survivor.lease.release();
  await pool2.close();
});

test('AV1 preparation pools by room across accounts, preserves independent text captions and separates burned subtitles', async () => {
  const f = fixture();
  f.plex.pipeline.av1.ffmpeg = 'fixture';
  const prepare = (scope, choices = {}) =>
    scope.prepare('1', '720p4', false, undefined, 'av1', {
      shareKey: ['room', 'generation'],
      subtitleId: 'off',
      ...choices,
    });
  try {
    const a = await prepare(f.a),
      b = await prepare(f.b, { subtitleId: '21' }),
      otherRoom = await prepare(f.b, { shareKey: ['other-room', 'generation'] });
    assert.equal(a.av1Lease.group, b.av1Lease.group);
    assert.notEqual(a.av1Lease.group, otherRoom.av1Lease.group);
    assert.equal(a.selection.subtitle, undefined);
    assert.equal(b.selection.subtitle.id, '21');
    const burned = await prepare(f.b, { subtitleId: '22' });
    assert.notEqual(burned.av1Lease.group, a.av1Lease?.group);
    await f.plex?.stop?.(burned);
    await f.plex.stop(a);
    assert.equal(b.av1Lease.group.refs, 1);
    await f.plex.stop(b);
    await f.plex.stop(otherRoom);
    assert.equal(f.plex.pipeline.av1.groups.size, 0);
  } finally {
    await f.plex.close();
  }
});

test('shared HTTP delivery retains viewer grants and own-scope access checks, and can replace an expired producer', async t => {
  const f = fixture(),
    cert = fs.readFileSync(path.join(__dirname, '../certs/server-cert.pem'));
  const config = {
    cert,
    key: fs.readFileSync(path.join(__dirname, '../certs/server-key.pem')),
    publicUrl: 'https://localhost',
    ownerId: 'demo-host',
    guildId: 'guild',
    channels: ['commands'],
    demo: true,
    sources: validateSources([{ id: 'plex', type: 'plex', url: 'http://pool-fixture.invalid', token: 'alpha' }]),
  };
  const app = createApp(config, { plexFetch: f.fetch }),
    root = app.watch.providers.primary.root;
  const scopes = new Map([
    ['demo-host', root.scope('alpha', 'alice')],
    ['demo-guest', root.scope('beta', 'bob')],
  ]);
  app.access.connect({
    refresh: async () => true,
    isMember: () => true,
    voiceChannel: () => 'call',
    validVoiceChannel: () => true,
    options: () => ({ available: true }),
  });
  app.hub.mediaFor = async actor => scopes.get(actor.discordId);
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  config.publicUrl = 'https://localhost:' + port;
  const control = require('./helpers/control-client').controlClient(t, config, cert);
  const request = (route, token, data, extra = {}) =>
    control.handles(route)
      ? control.request(route, data, { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...extra })
      : new Promise((resolve, reject) => {
          const req = https.request(
            {
              hostname: 'localhost',
              port,
              path: route,
              ca: cert,
              method: data === undefined ? 'GET' : 'POST',
              headers: {
                Origin: config.publicUrl,
                'Content-Type': 'application/json',
                ...(token ? { Authorization: 'Bearer ' + token } : {}),
                ...extra,
              },
            },
            res => {
              const chunks = [];
              res.on('data', chunk => chunks.push(chunk));
              res.on('end', () => {
                const bytes = Buffer.concat(chunks);
                resolve({
                  status: res.statusCode,
                  body: res.headers['content-type']?.includes('json') ? JSON.parse(bytes) : bytes,
                });
              });
            },
          );
          req.on('error', reject);
          req.end(data === undefined ? undefined : JSON.stringify(data));
        });
  try {
    const a = (await request('/api/watch/demo-login', undefined, { persona: 'host' })).body.token,
      b = (await request('/api/watch/demo-login', undefined, { persona: 'guest' })).body.token;
    const id = (await request('/api/watch/rooms', a, {})).body.id,
      aId = randomUUID(),
      bId = randomUUID();
    const state = (token, viewer) =>
      request('/api/watch/rooms/' + id + '?viewer=' + viewer + '&quality=1080p20', token);
    const command = async (token, viewer, action, args) => {
      const current = (await state(token, viewer)).body;
      return request('/api/watch/rooms/' + id + '/command', token, {
        viewerId: viewer,
        epoch: current.epoch,
        expiresAt: Date.now() + 2500,
        command: { action, args },
      });
    };
    await state(a, aId);
    assert.equal((await command(a, aId, 'media.load', { mediaId: '1', quality: '1080p20' })).body.status, 'applied');
    const aState = (await state(a, aId)).body,
      bState = (await state(b, bId)).body;
    assert.equal(f.state.starts.length, 1);
    assert.notEqual(aState.mediaUrl, bState.mediaUrl);
    assert.notEqual(aState.streamVersion, bState.streamVersion);
    const child = body =>
      body
        .toString()
        .split('\n')
        .find(line => line.startsWith('/api/watch/media/'));
    const aList = await request(child((await request(aState.mediaUrl, a)).body), a),
      bList = await request(child((await request(bState.mediaUrl, b)).body), b);
    const aAnchor = child(aList.body),
      bAnchor = child(bList.body),
      bSegments = bList.body
        .toString()
        .split('\n')
        .filter(line => line.startsWith('/api/watch/media/'));
    assert.deepEqual((await request(bAnchor, b)).body, f.bytes);
    assert.equal((await request(bAnchor, b, undefined, { Range: 'bytes=188-375' })).status, 206);
    await request(bSegments[1], b);
    assert.equal(
      f.state.requests.at(-1).token,
      'alpha',
      'shared output uses its producer; source permission was checked with beta separately',
    );
    await t.test('a refused replacement leaves both viewers on their authorized streams through a seek', async () => {
      f.state.rejectAnchor = true;
      const change = await command(b, bId, 'media.quality.set', { quality: '720p4', reset: true });
      assert.equal(f.state.starts.length, 2);
      const replacement = f.state.starts[1].id;
      assert.ok(f.state.requests.some(r => r.path === '/streams/' + replacement + '/0.ts'));
      assert.equal(change.body.status, 'failed');
      assert.deepEqual(f.state.stops, [replacement]);
      const tracks = await command(b, bId, 'media.tracks.set', {
        mediaVersion: bState.mediaVersion,
        streamVersion: bState.streamVersion,
        audioId: '12',
      });
      f.state.rejectAnchor = false;
      assert.equal(f.state.starts.length, 3);
      assert.equal(tracks.body.status, 'failed');
      assert.deepEqual(f.state.stops, [replacement, f.state.starts[2].id]);
      assert.equal(root.pipeline.hlsPool.live.size, 1);
      assert.equal((await command(a, aId, 'media.seek.absolute', { seconds: 1 })).body.status, 'applied');
      for (const [token, viewer, before] of [
        [a, aId, aState],
        [b, bId, bState],
      ]) {
        const after = (await state(token, viewer)).body;
        assert.equal(after.streamVersion, before.streamVersion);
        assert.equal(after.quality, before.quality);
        assert.equal(after.preferredQuality, before.preferredQuality);
        assert.deepEqual(after.tracks, before.tracks);
      }
      assert.equal((await request(aAnchor, a)).status, 200);
      assert.deepEqual((await request(bSegments[1], b)).body, f.bytes);
    });
    f.state.denied.add('beta');
    scopes.get('demo-guest').allowedItems.clear();
    assert.equal((await request(bAnchor, b)).status, 403, 'revocation rejects cached bytes too');
    assert.equal((await request(aAnchor, a)).status, 200);
    f.state.denied.clear();
    await state(b, bId);
    assert.equal((await request('/api/watch/rooms/' + id + '/leave', a, { viewerId: aId })).status, 200);
    assert.ok(f.sessions.has(f.state.starts[0].id), 'departing producer viewer does not stop another viewer');
    assert.equal((await request(aAnchor, a)).status, 403);
    assert.equal((await request(bAnchor, b)).status, 200);
    f.state.invalid.add('alpha');
    assert.equal(
      (await request(bSegments[1], b)).status,
      410,
      'lost producer credentials allow a viewer-scoped stream refresh',
    );
    const current = (await state(b, bId)).body;
    assert.equal(
      (
        await command(b, bId, 'media.stream.refresh', {
          mediaVersion: current.mediaVersion,
          streamVersion: current.streamVersion,
        })
      ).body.status,
      'applied',
    );
    assert.equal(f.state.starts.at(-1).token, 'beta', 'replacement is prepared with the remaining viewer credential');
    const next = (await state(b, bId)).body;
    assert.notEqual(next.mediaUrl, bState.mediaUrl);
    assert.equal((await request(bAnchor, b)).status, 403);
    app.watch.remove(id);
    assert.equal(root.pipeline.hlsPool.bytes, 0);
  } finally {
    await app.close();
    await f.plex.close();
  }
});

test('a refused first segment on initial load still hands the viewer a private stream to retry', async () => {
  const f = fixture();
  try {
    f.state.rejectAnchor = true;
    const startup = await f.prepare(f.a);
    assert.equal(startup.format, 'hls');
    assert.equal(startup.hlsLease, undefined);
    assert.ok(f.sessions.has(startup.transcodeId));
    assert.deepEqual(f.state.stops, []);
    await f.plex.stop(startup);
    assert.deepEqual(f.state.stops, [startup.transcodeId]);
  } finally {
    await f.plex.close();
  }
});

test('a slow first segment keeps a lone viewer playing and never multiplies encoders for waiting viewers', async () => {
  let creates = 0,
    stops = 0;
  const pool = new HLSPool(async () => {
    stops++;
  });
  pool.warmLimitMs = 40;
  const create = async () => {
    creates++;
    return {
      start: 'http://fixture/start',
      initialManifest: '#EXTM3U\n#EXTINF:4,\n0.ts\n',
      provider: {
        url: value => new URL(value),
        request: async (_, options) =>
          new Promise((resolve, reject) =>
            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }),
          ),
      },
    };
  };
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const solo = await pool.acquire('solo', create, async () => true, undefined, 40);
    assert.ok(solo.media, 'slow Plex startup is not a playback failure');
    assert.equal(creates, 1);
    const change = await pool.acquire('change', create, async () => true, undefined, 40, false, false, true);
    assert.ok(change.media, 'a warmup timeout alone does not mean a replacement was refused');
    assert.equal(creates, 2);
    assert.equal(stops, 0);
    creates = 0;
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () => pool.acquire('same', create, async () => true, undefined, 40)),
    );
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1, 'the one encoder keeps its viewer');
    assert.equal(results.filter(result => result.status === 'rejected').length, 3);
    assert.equal(creates, 1);
    assert.equal(stops, 0);
  } finally {
    clearInterval(keepAlive);
    await pool.close();
  }
});
