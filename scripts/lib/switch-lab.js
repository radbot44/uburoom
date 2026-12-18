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
    if (expect.rollback) {
      // The page keeps reporting the previous quality while a switch is still pending.
      row.final.switchPending = await viewer.run(
        'import("/watch/store.js").then(({store})=>!!(store.stream.heldStream || store.stream.qualityPending))',
      );
      checkRollback(row, server.faults, expect.rollback);
    }
    if (expect.applied && row.final.result !== 'applied') row.failed.push('command');
    if (expect.check) row.failed.push(...(await expect.check(context)));
    if (runs[1]) {
      row.other = analyseSwitch(runs[1], { seeks: expect.seeks, pauses: expect.pauses });
      row.invalid.push(...row.other.invalid.map(reason => 'other viewer: ' + reason));
      row.failed.push(...row.other.failed.map(name => 'other-' + name));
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

module.exports = { MEDIA, PLEX_SERVER, checkRollback, openViewer, providerFaults, runCase, startRoomServer };
