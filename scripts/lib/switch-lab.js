/* An isolated room for measuring playback switches: the real server and watch page, coded media, no live providers.
 * Every run gets its own server and browser profile, so a saved choice or fallback cannot leak into the next. */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('../../server/app');
const { AV1 } = require('../../server/av1');
const { validateSources } = require('../../server/sources');
const { qualityDefinition } = require('../../shared/room-protocol.mjs');
const { accountFixture } = require('../account-fixture');
const { playbackBrowser, pause } = require('./playback-browser');
const { openPage } = require('./ui-fixture');
const { BITS, CELLS, FPS, analyseSwitch, installSwitchMeter, workletSource } = require('./switch-meter');

const root = path.resolve(__dirname, '../..');
const PLEX_URL = 'http://playback-fixture.invalid:32400';
const PLEX_SERVER = 'synthetic-playback-server';
const WORKLET = '/__switch-meter-worklet.js';
const MEDIA = '/__switch-media/';

/** Faults a case can turn on while it runs. They act on the fake provider, never on uburoom. */
function providerFaults(upstream) {
  const targets = new Set();
  const faults = {
    prepareDelayMs: 0,
    mediaDelayMs: 0,
    failPrepare: false,
    sessions: new Set(),
    failReplacement(mediaId, quality) {
      targets.clear();
      faults.replacement = { mediaId, quality, segments503: 0 };
    },
  };
  const fetcher = async (input, options) => {
    const url = new URL(input);
    if (/transcode\/universal\/decision|^\/library\/metadata\//.test(url.pathname)) {
      if (faults.failPrepare) return new Response(null, { status: 503 });
      if (faults.prepareDelayMs) {
        // One slow answer, so the delay is exactly what the case says.
        const delay = faults.prepareDelayMs;
        faults.prepareDelayMs = 0;
        await pause(delay);
      }
    }
    // A rollback can open a fresh session for the original quality. Only fail
    // segments from playlists that requested the target title and rendition.
    const session = url.searchParams.get('session');
    const replacement = faults.replacement;
    if (session && url.pathname.endsWith('/start.m3u8')) {
      if (replacement && !faults.sessions.has(session)) {
        const { bitrate, width, height } = qualityDefinition(replacement.quality);
        if (
          url.searchParams.get('path') === '/library/metadata/' + replacement.mediaId &&
          url.searchParams.get('maxVideoBitrate') === String(bitrate) &&
          url.searchParams.get('videoResolution') === width + 'x' + height
        )
          targets.add(session);
      }
      faults.sessions.add(session);
    }
    if (targets.has(session) && /segment-\d+\.ts$/.test(url.pathname)) {
      replacement.segments503++;
      return new Response(null, { status: 503 });
    }
    if (faults.mediaDelayMs && /segment-\d+\.ts$|\/file$/.test(url.pathname)) await pause(faults.mediaDelayMs);
    return upstream(input, options);
  };
  return { faults, fetcher };
}

function checkRollback(row, faults, quality) {
  row.replacement = faults.replacement;
  if (row.replacement?.quality !== quality || !row.replacement.segments503)
    row.invalid.push('no segment 503 for the requested ' + quality + ' replacement');
  for (const key of ['format', 'quality', 'audio'])
    if (row.final[key] !== row.initial[key]) row.failed.push('changed-' + key);
  if (row.final.switchPending || row.final.error || row.final.paused) row.failed.push('rollback');
}

/** Compare frame numbers painted at the same instant in two independently opened profiles. */
function checkQualityPair(row, [host, guest], expect) {
  const before = host.picture.findLast(p => p.t < host.mark);
  const original = guest.picture.findLast(p => p.t < guest.mark);
  if (
    before?.stream == null ||
    before.quality !== expect.pairFrom ||
    before.format !== (expect.pairFrom === 'direct' ? 'file' : 'hls') ||
    original?.stream == null ||
    original.format !== 'file' ||
    original.quality !== 'direct'
  ) {
    row.invalid.push('missing starting streams for the two viewers');
    return;
  }
  if (guest.picture.some(p => p.stream !== original.stream || p.format !== 'file' || p.quality !== 'direct'))
    row.failed.push('other-stream-changed');
  if (!guest.playing || !host.playing || row.final.switchPending) row.failed.push('unsettled-playback');

  const readable = p => !p.held && !p.paused && !p.black && Number.isInteger(p.frame) && p.frame >= 0;
  const last = host.picture.at(-1);
  const changed = p =>
    p.t >= host.mark && p.stream === last.stream && p.format === expect.format && p.quality === expect.quality;
  if (last.stream == null || last.stream === before.stream || !changed(last)) {
    row.failed.push('no-quality-change');
    return;
  }
  const first = host.picture.find(p => changed(p) && readable(p));
  const moving = first && host.picture.find(p => changed(p) && readable(p) && p.t > first.t && p.frame > first.frame);
  if (!moving || !Number.isFinite(host.origin) || !Number.isFinite(guest.origin)) {
    row.invalid.push('missing timed, advancing picture after the switch');
    return;
  }
  row.pair = { movingMs: Math.round(moving.t - host.mark) };
  for (const [name, center] of [
    ['before', host.mark - 300],
    ['at2s', moving.t + 2000],
    ['at7s5', moving.t + 7500],
  ]) {
    const gaps = [];
    const seen = new Set();
    const otherSeen = new Set();
    for (const p of host.picture) {
      if (!readable(p) || Math.abs(p.t - center) > 250) continue;
      if (name === 'before' ? p.stream !== before.stream : !changed(p)) continue;
      const t = p.t + (host.origin - guest.origin);
      const nearest = guest.picture.reduce((a, b) => (Math.abs(a.t - t) < Math.abs(b.t - t) ? a : b));
      if (!readable(nearest) || Math.abs(nearest.t - t) > 20) continue;
      seen.add(p.frame);
      otherSeen.add(nearest.frame);
      gaps.push(Math.abs(p.frame - nearest.frame));
    }
    // A 500 ms window contains about 12 distinct codes per viewer at 24 fps.
    const frames = Math.min(seen.size, otherSeen.size);
    if (frames < 8) {
      row.invalid.push('too few paired moving pictures ' + name);
      continue;
    }
    const median = gaps.sort((a, b) => a - b)[Math.floor(gaps.length / 2)];
    row.pair[name] = { frames, medianSkewMs: Math.round((median * 1000) / FPS) };
    // This fixture's HLS timestamps differ from Original by two frames. Allow one more for sampling.
    if (median > 3) {
      if (name === 'before') row.invalid.push('viewers already out of sync before the switch');
      else row.failed.push('picture-skew-' + name);
    }
  }
}

/**
 * @param {{media: string, manifest: any, options?: any, plexFetch: typeof fetch}} setup
 * `options.outputs` orders conversions, `options.settings` extends the config, `options.sources` adds
 * source entries as config.yaml has them, `options.normalizedSources` entries already in the server's shape,
 * and `options.app` extends createApp's injected fakes.
 */
async function startRoomServer({ media, manifest, options = {}, plexFetch }) {
  const accounts = accountFixture();
  const { faults, fetcher } = providerFaults(plexFetch);
  const outputs = options.outputs || ['provider', 'av1'];
  const config = {
    cert: fs.readFileSync(path.join(root, 'certs/server-cert.pem')),
    key: fs.readFileSync(path.join(root, 'certs/server-key.pem')),
    publicUrl: 'https://localhost',
    ownerId: accounts.subjects.host,
    demoSubjects: accounts.subjects,
    unifiedAccounts: true,
    demo: true,
    guildId: 'synthetic-guild',
    channels: ['synthetic-commands'],
    ffmpegPath: 'ffmpeg',
    ffprobePath: 'ffprobe',
    ubuplayer: true,
    transcoding: {
      policy: 'enabled',
      provider: outputs.includes('provider'),
      uburoom: outputs.some(output => output !== 'provider'),
      encoder: 'software',
      outputs,
      formats: outputs.filter(output => output !== 'provider'),
      maxJobs: 4,
      qualities: ['direct', '360p2', '360p1'].map(qualityDefinition),
      ...options.transcoding,
    },
    sources: [
      ...validateSources([
        { id: 'plex', type: 'plex', url: PLEX_URL, token: 'synthetic-playback-only', ...options.plex },
        ...(options.sources || []),
      ]),
      ...(options.normalizedSources || []),
    ],
    ...options.settings,
  };
  const app = createApp(config, {
    plexFetch: fetcher,
    oauthFetch: accounts.discordFetch,
    plexDemo: accounts,
    ...options.app,
  });
  const providerEncoder = app.watch.pipeline.av1;
  app.watch.pipeline.av1 = new AV1({
    ffmpegPath: 'ffmpeg',
    ffprobePath: 'ffprobe',
    transcoding: { encoder: 'software' },
  });
  app.access.connect({
    refresh: async () => true,
    isMember: () => true,
    voiceChannel: () => 'synthetic-call',
    validVoiceChannel: () => true,
    options: () => ({ available: true }),
  });
  // The meter's worklet and the file a viewer picks must be same-origin for the page's CSP.
  const handlers = app.server.listeners('request');
  app.server.removeAllListeners('request');
  app.server.on('request', (request, response) => {
    if (request.url === WORKLET) {
      response.writeHead(200, { 'Content-Type': 'text/javascript' });
      return void response.end(workletSource());
    }
    const file = request.url.startsWith(MEDIA) && request.url.slice(MEDIA.length);
    if (file && manifest.sources.some(source => source.file === file)) {
      response.writeHead(200, { 'Content-Type': file.endsWith('.mkv') ? 'video/x-matroska' : 'video/mp4' });
      return void fs.createReadStream(path.join(media, file)).pipe(response);
    }
    for (const handler of handlers) handler.call(app.server, request, response);
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  config.publicUrl = 'https://localhost:' + app.server.address().port;
  return {
    app,
    config,
    faults,
    url: config.publicUrl,
    async close() {
      await app.close();
      await providerEncoder.close();
    },
  };
}

/** One browser in the room, driven through the page's controls where a viewer has one. */
async function openViewer({ name, url, persona = 'host' }) {
  const browser = await playbackBrowser(name, { acceleration: 'default' });
  try {
    const page = await openPage(browser, `${url}/?demo=${persona}`);
    await browser.viewport(page, 1280, 900);
    const run = code => browser.evaluate(page, code);
    const json = async code => JSON.parse((await run(`JSON.stringify((${code}) ?? null)`)) ?? 'null');
    const until = (code, label, ms = 25000) => browser.until(page, code, label, ms);
    await until('typeof me !== "undefined" && !!me && !!transport?.ready', 'sign-in');

    /** Starts a command without waiting for it: what happens meanwhile is what is measured. */
    const command = (action, args) =>
      run(
        `(()=>{globalThis.switchResult='pending';execute(${JSON.stringify({ action, args })})` +
          `.then(r=>switchResult=r.status,e=>switchResult='error: '+e.message);return true})()`,
      );
    const change = (id, value, property = 'value') =>
      run(
        `(()=>{const e=document.getElementById(${JSON.stringify(id)});e[${JSON.stringify(property)}]=${JSON.stringify(value)};` +
          `e.dispatchEvent(new Event('change'));return true})()`,
      );
    const press = id => run(`(()=>{document.getElementById(${JSON.stringify(id)}).click();return true})()`);

    const viewer = {
      browser,
      page,
      name,
      version: browser.version,
      run,
      json,
      until,
      command,
      change,
      press,
      async create() {
        await press('create');
        await press('room-create');
        await until('!!state && playbackClock.read().valid', 'room');
        return run('state.id');
      },
      async join(id) {
        await run(`selectRoom(${JSON.stringify(id)}).then(()=>true)`);
        await until(`state?.id===${JSON.stringify(id)} && playbackClock.read().valid`, 'joining the room');
      },
      async installMeter() {
        const options = JSON.stringify({ workletUrl: WORKLET, fps: FPS, cells: CELLS, bits: BITS });
        await run(`(${installSwitchMeter})(${options})`);
      },
      async playing({ format, quality } = {}, ms = 30000) {
        await until(
          '!!state?.mediaUrl && !state.state.paused && !state.waitingForReady && !playbackError' +
            ' && surface.readyState()>=3 && !surface.seeking() && surface.currentTime()>0.3' +
            (format ? ` && state.format===${JSON.stringify(format)}` : '') +
            (quality ? ` && state.quality===${JSON.stringify(quality)}` : ''),
          'playing ' + [format, quality].filter(Boolean).join(' '),
          ms,
        );
      },
      load: (mediaId, serverId) =>
        run(
          `execute(${JSON.stringify({
            action: 'media.load',
            args: { mediaId, quality: 'direct', ...(serverId ? { serverId } : {}) },
          })}).then(()=>true)`,
        ),
      /** The quality menu, exactly as a viewer uses it. */
      pickQuality: quality => change('quality', quality),
      /** A named conversion, as automatic fallback asks for one. */
      convert: (quality, fallback) =>
        command('media.quality.set', { quality, fallback, ...(fallback === 'audio' ? {} : { compatible: true }) }),
      async pickAudio(language) {
        const choice = await run(
          `state.tracks.audio.find(a=>(a.language+' '+(a.languageName||'')).toLowerCase().includes(${JSON.stringify(language)}))?.id`,
        );
        if (choice === undefined || choice === null) throw new Error('No ' + language + ' audio track to choose');
        const context = await json('{mediaVersion:state.mediaVersion,streamVersion:state.streamVersion}');
        await command('media.tracks.set', { ...context, audioId: choice });
      },
      async readyLocalFile(file) {
        await run(
          `fetch(${JSON.stringify(MEDIA + file)}).then(r=>r.blob()).then(b=>{const d=new DataTransfer();` +
            `d.items.add(new File([b],${JSON.stringify(file)},{type:b.type}));globalThis.switchFile=d;return true})`,
        );
      },
      chooseLocalFile: () =>
        run(
          `(()=>{const i=document.getElementById('local-file-input');i.files=switchFile.files;` +
            `i.dispatchEvent(new Event('change'));return true})()`,
        ),
      useRoomStream: () => press('local-file-clear'),
      refresh: () => run('refreshState().then(()=>true,()=>false)'),
      begin: () => run('switchMeter.begin()'),
      mark: () => run('switchMeter.mark()'),
      end: async () => JSON.parse(await run('switchMeter.end()')),
      status: () =>
        json(`{
          format: state?.format,
          quality: state?.quality,
          engine: ubuplayer ? 'ubuplayer' : hls ? 'hls' : av1 ? 'mse' : 'element',
          direct: !!state?.directDelivery,
          audio: state?.tracks?.audioId,
          paused: !!state?.state?.paused,
          position: surface.currentTime(),
          target: state ? expected() : null,
          error: playbackError || null,
          result: globalThis.switchResult,
          qualityDisabled: document.getElementById('quality')?.disabled,
          localStatus: document.getElementById('local-file-status')?.textContent,
          toasts: [...document.querySelectorAll('.toast-title,.toast [class*=title]')].map(e => e.textContent),
          events: diagnostics.entries()
            .filter(e => /stream-hold|stream-swap|frame-hold-end|fallback|command-failed|failure/.test(e.event))
            .slice(-20)
            .map(e => ({ event: e.event, action: e.action, end: e.holdEnd, reason: e.reason, ms: e.elapsedMs })),
        }`),
      close: () => browser.close(),
    };
    return viewer;
  } catch (error) {
    await browser.close();
    throw error;
  }
}

/**
 * Runs one case. A case has `setup` and `act`, optional `options` for the server, `viewers: 2` for a
 * second person who changes nothing, `watchMs`, and `expect`: what must be true at the end besides the bar.
 * An expectation is required, so a switch that never happened cannot pass as a smooth one.
 */
async function runCase(test, { browser, media, manifest, plexFetch }) {
  const row = { id: test.id, group: test.group, browser, status: 'error', failed: [] };
  if (!test.expect) return { ...row, error: 'A case needs an expected result' };
  let server;
  const viewers = [];
  const runs = [];
  try {
    const options = typeof test.options === 'function' ? await test.options() : test.options;
    server = await startRoomServer({ media, manifest, options, plexFetch: plexFetch() });
    const viewer = await openViewer({ name: browser, url: server.url });
    viewers.push(viewer);
    row.version = viewer.version;
    const roomId = await viewer.create();
    await viewer.installMeter();
    if (test.viewers === 2) {
      const other = await openViewer({ name: browser, url: server.url, persona: 'guest' });
      viewers.push(other);
      await other.join(roomId);
      await other.installMeter();
    }
    const context = { viewer, other: viewers[1], faults: server.faults, server, pause, media, manifest, row };
    await test.setup(context);
    if (viewers[1]) await viewers[1].playing();
    await pause(2000);
    row.initial = await viewer.status();
    for (const person of viewers) await person.begin();
    await pause(3000);
    for (const person of viewers) await person.mark();
    await test.act(context);
    await pause(test.watchMs || 8000);
    for (const person of viewers) runs.push(await person.end());
    row.final = await viewer.status();

    const { expect } = test;
    Object.assign(row, analyseSwitch(runs[0], expect));
    for (const key of ['format', 'quality', 'engine'])
      if (expect[key] !== undefined && row.final[key] !== expect[key]) row.failed.push('final-' + key);
    if (expect.rollback || expect.pairFrom) {
      // The page keeps reporting the previous quality while a switch is still pending.
      row.final.switchPending = await viewer.run(
        'import("/watch/store.js").then(({store})=>!!(store.stream.heldStream || store.stream.qualityPending))',
      );
      if (expect.rollback) checkRollback(row, server.faults, expect.rollback);
    }
    if (expect.applied && row.final.result !== 'applied') row.failed.push('command');
    if (expect.check) row.failed.push(...(await expect.check(context, runs[0])));
    if (runs[1]) {
      row.other = analyseSwitch(runs[1], {
        seeks: expect.seeks,
        pauses: expect.pauses,
        language: expect.pairFrom ? 440 : undefined,
      });
      row.invalid.push(...row.other.invalid.map(reason => 'other viewer: ' + reason));
      row.failed.push(...row.other.failed.map(name => 'other-' + name));
    }
    if (expect.pairFrom) {
      // Both renditions carry the same codes. Check who owns the playing fragment too.
      row.final.selectedHls = await viewer.run(`Promise.all([
        import("/watch/store.js"), import("/watch/hls-handoff.js")
      ]).then(([{store}, {handoffPending}]) => {
        const { hls } = store.stream;
        const video = document.getElementById("video");
        return !!(video && hls?.media === video && !handoffPending(hls) &&
          hls.url && state.mediaUrl && new URL(hls.url, location.href).href === new URL(state.mediaUrl, location.href).href &&
          hls.latestLevelDetails?.fragments.some(f => f.start <= video.currentTime && video.currentTime < f.end &&
            Number.isFinite(f.elementaryStreams?.video?.startPTS)));
      })`);
      if (!row.final.selectedHls) row.failed.push('selected-hls-not-playing');
      for (const [i, person] of viewers.entries())
        Object.assign(
          runs[i],
          await person.json(`{
          origin: performance.timeOrigin,
          playing: !playbackError && !surface.paused() && !surface.seeking() && surface.readyState() >= 3
        }`),
        );
      checkQualityPair(row, runs, expect);
    }
    row.status = row.invalid.length ? 'invalid' : row.failed.length ? 'failed' : 'passed';
  } catch (error) {
    row.error = String(error.stack || error).slice(0, 1000);
    row.final = await viewers[0]?.status().catch(() => undefined);
  } finally {
    for (const person of viewers) await person.close();
    await server?.close();
  }
  Object.defineProperty(row, 'runs', { value: runs, enumerable: false });
  return row;
}

module.exports = {
  MEDIA,
  PLEX_SERVER,
  checkQualityPair,
  checkRollback,
  openViewer,
  providerFaults,
  runCase,
  startRoomServer,
};
