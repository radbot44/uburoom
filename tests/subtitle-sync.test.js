'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { uburoomSubtitles, embeddedSubtitleOptions } = require('../web/watch-subtitles.js');
const { subtitleRenderers } = require('../web/subtitle-renderers.js');
const { createSubtitleOffsetStore, subtitleOffsetKey, subtitleRestoreArgs } = require('../web/watch/preferences.js');
const { pgs } = require('../scripts/lib/subtitle-fixtures.js');

test('saved subtitles never send server track changes for browser-only peer files', () => {
  const tracks = {
    subtitles: [{ id: 'local-s-1', language: 'en', available: true }],
    subtitleChoice: 'auto',
    subtitleMode: 'auto',
  };
  const view = { format: 'local', tracks, peerRoom: { media: { fileId: 'movie' } } };
  const preferences = { subtitles: { choice: 'off' }, subtitleMode: 'burn' };
  assert.deepEqual(subtitleRestoreArgs(view, preferences), {});
  assert.deepEqual(subtitleRestoreArgs(view, { subtitles: { choice: 'language', language: 'en' } }), {});
  assert.deepEqual(subtitleRestoreArgs({ ...view, peerRoom: { media: null } }, preferences), {
    subtitleId: 'off',
    subtitleMode: 'burn',
  });
});

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: key => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    dump: key => (data.has(key) ? JSON.parse(data.get(key)) : null),
  };
}

function createFakeTrackEnv() {
  const cues = [];
  const listeners = new Map();
  const track = {
    mode: 'disabled',
    cues,
    addCue: cue => cues.push(cue),
    removeCue: cue => {
      const idx = cues.indexOf(cue);
      if (idx >= 0) cues.splice(idx, 1);
    },
    addEventListener: () => {},
  };
  const video = {
    currentTime: 10,
    addTextTrack: () => track,
    textTracks: { addEventListener: () => {} },
    addEventListener: (event, fn) => listeners.set(event, fn),
    removeEventListener: event => listeners.delete(event),
  };
  return { track, cues, video };
}

test('uburoomSubtitles.setOffset shifts text cues immediately without clobbering on server heartbeats', async () => {
  const originalVttCue = global.VTTCue;
  const originalFetch = global.fetch;
  global.VTTCue = class FakeVTTCue {
    constructor(startTime, endTime, text) {
      this.startTime = startTime;
      this.endTime = endTime;
      this.text = text;
    }
  };
  const { track, cues, video } = createFakeTrackEnv();
  try {
    global.fetch = async () =>
      new Response(
        JSON.stringify({
          cues: [
            { start: 0.5, end: 1.0, text: 'Opening' },
            { start: 5.0, end: 8.0, text: 'Dialogue' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const subs = new uburoomSubtitles(video, () => {});
    subs.update({ subtitleUrl: 'https://example.com/captions-1', tracks: { subtitleOffset: 0 } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(track.mode, 'hidden');
    assert.deepEqual(
      cues.map(c => [c.startTime, c.endTime, c.text]),
      [
        [0.5, 1.0, 'Opening'],
        [5.0, 8.0, 'Dialogue'],
      ],
    );

    // Positive delay pushes cues later.
    assert.equal(subs.setOffset(1.5), 1.5);
    assert.deepEqual(
      cues.map(c => [c.startTime, c.endTime, c.text]),
      [
        [2.0, 2.5, 'Opening'],
        [6.5, 9.5, 'Dialogue'],
      ],
    );

    // Server heartbeat reporting subtitleOffset: 0 must not wipe client offset.
    subs.update({ subtitleUrl: 'https://example.com/captions-1', tracks: { subtitleOffset: 0 } });
    assert.equal(subs.offset, 1.5);

    // Negative offset clamps start at 0 and drops cues whose shifted end <= start.
    assert.equal(subs.setOffset(-1.5), -1.5);
    assert.deepEqual(
      cues.map(c => [c.startTime, c.endTime, c.text]),
      [[3.5, 6.5, 'Dialogue']],
    );

    // Resetting restores earlier cues from stored source list.
    assert.equal(subs.setOffset(0), 0);
    assert.equal(cues.length, 2);

    // An explicit server offset update still takes effect.
    subs.update({ subtitleUrl: 'https://example.com/captions-1', tracks: { subtitleOffset: 2 } });
    assert.equal(subs.offset, 2);
  } finally {
    global.VTTCue = originalVttCue;
    global.fetch = originalFetch;
  }
});

test('uburoomSubtitles.setOffset updates renderer offset and checks windowed subtitles at mediaTime - offset', async () => {
  const { video } = createFakeTrackEnv();
  const originalFetch = global.fetch;
  const originalCreate = subtitleRenderers.create;
  const rendererOffsets = [];
  const requestedAtMs = [];
  const statusEvents = [];

  try {
    Object.assign(subtitleRenderers, {
      create: async (_video, _format, _assets, initialOffset) => {
        rendererOffsets.push(initialOffset);
        return {
          offset: value => rendererOffsets.push(value),
          append: async () => {},
          flush: async () => {},
          reset: async () => {},
          destroy: () => {},
        };
      },
    });
    global.fetch = async url => {
      if (url.endsWith('/subtitle-manifest')) {
        return new Response(
          JSON.stringify({
            format: 'pgs',
            data: 'https://example.com/api/watch/media/1/subtitle-manifest/data',
            window: 'https://example.com/api/watch/media/1/subtitle-manifest/window',
            fonts: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const parsed = new URL(url);
      const atMs = Number(parsed.searchParams.get('atMs'));
      requestedAtMs.push(atMs);
      return new Response(pgs(), {
        status: 200,
        headers: {
          'x-subtitle-start-ms': String(Math.max(0, atMs - 5000)),
          'x-subtitle-end-ms': String(atMs + 10000),
          'x-subtitle-cues': '1',
        },
      });
    };

    const subs = new uburoomSubtitles(
      video,
      status => statusEvents.push(status),
      mediaTime => mediaTime + 5,
    );
    subs.update({ subtitleUrl: 'https://example.com/api/watch/media/1/subtitle-manifest' });
    await new Promise(resolve => setTimeout(resolve, 40));

    // video.currentTime is 10, resolveMediaTime yields 15.
    assert.equal(requestedAtMs[0], 15000);
    assert.deepEqual(rendererOffsets, [0, 0]);

    // Shifting +12s shifts source lookup to (15 - 12) = 3s, outside [10s..25s].
    subs.setOffset(12);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(rendererOffsets.at(-1), 12);
    assert.equal(requestedAtMs.at(-1), 3000);
    assert.ok(statusEvents.some(s => s.loading && s.message === 'Loading subtitles…'));
  } finally {
    global.fetch = originalFetch;
    Object.assign(subtitleRenderers, { create: originalCreate });
  }
});

test('embedded captions reset the cue index and reject late packets from the previous source', async t => {
  const { video, cues } = createFakeTrackEnv();
  const original = global.VTTCue;
  global.VTTCue = class {
    constructor(startTime, endTime, text) {
      Object.assign(this, { startTime, endTime, text });
    }
  };
  t.after(() => {
    global.VTTCue = original;
  });
  const captions = new uburoomSubtitles(video, () => {});
  let current = true;
  const adapter = embeddedSubtitleOptions({
    getCaptions: () => captions,
    key: id => 'file:' + id,
    isCurrent: () => current,
  });
  const init = { format: 'cues', subtitleId: 'local-s-4' };
  assert.equal(await adapter.onSubtitleInit(init), true);
  const cue = { start: 0, end: 2, text: 'Opening' };
  adapter.onSubtitleCues([cue, cue]);
  assert.equal(cues.length, 1);
  for (const text of ['Ending', 'Opening']) {
    adapter.onSubtitleReset();
    assert.equal(captions.cuesByKey.size, 0);
    assert.equal(cues.length, 0);
    adapter.onSubtitleCues([{ ...cue, text }]);
    captions.setOffset(text === 'Ending' ? 0.1 : 0);
    assert.deepEqual(
      cues.map(c => c.text),
      [text],
    );
  }
  current = false;
  adapter.onSubtitleReset();
  adapter.onSubtitleCues([{ ...cue, text: 'Late' }]);
  assert.equal(await adapter.onSubtitleInit(init), false);
  assert.deepEqual(
    cues.map(c => c.text),
    ['Opening'],
  );
});

test('embedded ASS preserves bytes and fonts, acknowledges queued packets, and survives failed bitmap replacements', async t => {
  const { video } = createFakeTrackEnv();
  const captions = new uburoomSubtitles(video, () => {});
  const adapter = embeddedSubtitleOptions({ getCaptions: () => captions, key: id => id });
  const header = new Uint8Array([91, 83, 255]);
  const fonts = [new Uint8Array([255, 0, 128])];
  const assets = [];
  const packets = [];
  const ready = Promise.withResolvers();
  const appended = Promise.withResolvers();
  const renderer = {
    offset() {},
    destroy() {},
    append: bytes => {
      packets.push(bytes);
      return appended.promise;
    },
  };
  const original = subtitleRenderers.create;
  t.after(() => Object.assign(subtitleRenderers, { create: original }));
  Object.assign(subtitleRenderers, {
    create: (_target, _format, spec) => {
      assets.push(spec);
      return ready.promise;
    },
  });
  const init = adapter.onSubtitleInit({ format: 'ass', subtitleId: 'local-s-4', header, fonts });
  adapter.onSubtitleData('ass', new Uint8Array([0]));
  adapter.onSubtitleReset();
  const data = new Uint8Array([1, 2]);
  adapter.onSubtitleData('ass', data);
  ready.resolve(renderer);
  await new Promise(setImmediate);
  assert.equal(captions.loaded, undefined);
  assert.equal(assets[0].data, header);
  assert.equal(assets[0].fonts, fonts);
  assert.deepEqual(packets, [data]);
  appended.resolve();
  assert.equal(await init, true);
  const bitmap = { format: 'pgs', subtitleId: 'local-s-7' };
  const late = Promise.withResolvers();
  const create = t.mock.method(subtitleRenderers, 'create', () => late.promise);
  const selection = adapter.onSubtitleInit(bitmap);
  assert.equal(create.mock.calls[0].arguments[2].pushStream, true);
  captions.cancelLocalPreparation();
  let destroyed = false;
  late.resolve({ destroy: () => (destroyed = true) });
  assert.equal(await selection, false);
  assert.equal(destroyed, true);
  create.mock.mockImplementation(async () => {
    throw new Error('Cannot decode');
  });
  assert.equal(await adapter.onSubtitleInit(bitmap), false);
  assert.equal(captions.renderer, renderer);
  assert.equal(captions.localKey, 'local-s-4');
  assert.equal(captions.loaded, true);
  create.mock.restore();
});

test('embedded local subtitle packets that arrive while the renderer loads are played in order', async () => {
  const { video } = createFakeTrackEnv();
  const originalCreate = subtitleRenderers.create;
  let finishLoad;
  const appended = [];
  try {
    Object.assign(subtitleRenderers, {
      create: () =>
        new Promise(resolve => {
          finishLoad = () =>
            resolve({
              offset() {},
              append: async bytes => appended.push(bytes[0]),
              reset() {},
              destroy() {},
            });
        }),
    });
    const subs = new uburoomSubtitles(video, () => {});
    const loading = subs.setLocalSubtitle({ key: 'local-ass', format: 'ass', data: new Uint8Array(1) });
    // The demuxer emits the opening packets before the WASM renderer is ready.
    await subs.appendLocalData(new Uint8Array([1]));
    await subs.appendLocalData(new Uint8Array([2]));
    finishLoad();
    await loading;
    await subs.appendLocalData(new Uint8Array([3]));
    assert.deepEqual(appended, [1, 2, 3]);
  } finally {
    subtitleRenderers.create = originalCreate;
  }
});

test('subtitle offset store persists per (mediaId, track), deletes zeros, and evicts LRU past 100 entries', () => {
  const storage = memoryStorage();
  const store = createSubtitleOffsetStore(storage, 100);

  assert.equal(subtitleOffsetKey('movie-1', { id: 'track-a' }), 'movie-1:track-a');
  assert.equal(subtitleOffsetKey('movie-1', 'off'), '');
  assert.equal(subtitleOffsetKey('movie-1', 'auto'), '');

  assert.equal(store.set('movie-1', { id: 'track-a' }, 1.24), 1.2);
  assert.equal(store.get('movie-1', { id: 'track-a' }), 1.2);
  assert.equal(store.get('movie-1', { id: 'track-b' }), 0);

  // Explicit 0 clears storage entry instead of storing zeros.
  assert.equal(store.set('movie-1', { id: 'track-a' }, 0), 0);
  assert.equal(store.get('movie-1', { id: 'track-a' }), 0);
  assert.deepEqual(storage.dump('uburoom.subtitleOffsets'), []);

  // Populate 100 entries, touch the oldest so it promotes to MRU, then insert 101st.
  for (let i = 1; i <= 100; i++) store.set('m' + i, 't1', 0.5);
  assert.equal(store.get('m1', 't1'), 0.5);
  store.set('m101', 't1', -2.5);

  const raw = storage.dump('uburoom.subtitleOffsets');
  assert.equal(raw.length, 100);
  assert.equal(store.get('m1', 't1'), 0.5);
  assert.equal(store.get('m2', 't1'), 0);
  assert.equal(store.get('m101', 't1'), -2.5);

  // Corrupt storage degrades gracefully.
  const broken = createSubtitleOffsetStore(memoryStorage({ 'uburoom.subtitleOffsets': '{not-json' }));
  assert.equal(broken.get('m1', 't1'), 0);
});

test('uburoomSubtitles refetches pruned text windows and restores dropped cues on rewind', async () => {
  const originalVttCue = global.VTTCue;
  const originalFetch = global.fetch;
  global.VTTCue = class FakeVTTCue {
    constructor(startTime, endTime, text) {
      this.startTime = startTime;
      this.endTime = endTime;
      this.text = text;
    }
  };
  const { video } = createFakeTrackEnv();
  const requests = [];
  const makeCues = (startSec, count) =>
    Array.from({ length: count }, (_, i) => ({
      start: startSec + i,
      end: startSec + i + 0.8,
      text: 'Cue ' + (startSec + i),
    }));
  try {
    const baseUrl = 'https://example.com/captions-windowed';
    const windowUrl = baseUrl + '/sub-1/window';
    global.fetch = async url => {
      const target = String(url);
      requests.push(target);
      if (target === baseUrl) {
        return new Response(JSON.stringify({ format: 'cues', window: windowUrl }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const parsed = new URL(target);
      const atMs = Number(parsed.searchParams.get('atMs'));
      if (atMs < 1500000) {
        return new Response(JSON.stringify(makeCues(0, 1500)), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-Subtitle-Start-Ms': '0',
            'X-Subtitle-End-Ms': '1500000',
          },
        });
      }
      return new Response(JSON.stringify(makeCues(2000, 1100)), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'X-Subtitle-Start-Ms': '1500000',
          'X-Subtitle-End-Ms': '3200000',
        },
      });
    };

    const subs = new uburoomSubtitles(video, () => {});
    video.currentTime = 5;
    subs.update({ subtitleUrl: baseUrl, tracks: { subtitleOffset: 0 } });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(subs.cues.length, 1500);
    assert.ok(subs.cues.some(c => c.text === 'Cue 5'));

    // Jump forward and load 1100 more cues (2600 > 2500) -> prunes earliest 600 cues including Cue 5.
    video.currentTime = 2500;
    subs.textWindows.check(2500);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(subs.cues.length, 2000);
    assert.equal(subs.cuesByKey.size, 2000, 'cuesByKey index drops pruned cues');
    assert.equal(
      subs.cues.some(c => c.text === 'Cue 5'),
      false,
      'Cue 5 was pruned when total cues exceeded 2500',
    );
    assert.equal(subs.textWindows.covered(5000), false, 'pruned earlier window is no longer marked covered');

    // Rewinding to t=5 must refetch the missing window and restore Cue 5.
    const beforeRewind = requests.length;
    video.currentTime = 5;
    subs.textWindows.check(5);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(requests.length > beforeRewind, 'rewind triggered a fresh window fetch');
    assert.ok(
      subs.cues.some(c => c.text === 'Cue 5'),
      'rewound cue is restored instead of dropped by seen cache',
    );
    subs.destroy();
  } finally {
    global.VTTCue = originalVttCue;
    global.fetch = originalFetch;
  }
});

test('the picture and subtitles leave out the stage padding an open drawer covers', () => {
  const { stageWidth } = require('../web/media-surface.js');
  const stage = paddingRight => ({
    clientWidth: 1280,
    ownerDocument: { defaultView: { getComputedStyle: () => ({ paddingRight }) } },
  });
  assert.equal(stageWidth(stage('0px')), 1280);
  assert.equal(stageWidth(stage('512px')), 768);
  assert.equal(stageWidth({ clientWidth: 640 }), 640);
  assert.equal(stageWidth(undefined), 0);
});
