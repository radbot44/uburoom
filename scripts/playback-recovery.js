/* Bounded long playback and Plex session-expiry fixture; no live credentials. */
/* global window, location, transport, state, ubuplayer, av1 */
'use strict';
const { validateSources } = require('../server/sources');
const { EVIDENCE } = require('./lib/evidence');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createApp } = require('../server/app');
const { fixturePlex, installMeter } = require('./playback-baseline');
const { playbackBrowser, pause } = require('./lib/playback-browser');
const { openPage } = require('./lib/ui-fixture');

async function grantRecovery(url, name, folderServerId) {
  const browser = await playbackBrowser(name);
  try {
    const page = await openPage(browser, url + '/?demo=host');
    const evaluate = code => browser.evaluate(page, code);
    const until = (code, label, ms) => browser.until(page, code, label, ms);
    await until('!!me && transport?.ready', 'Fixture sign-in');
    await evaluate(
      '(async()=>{const {store}=await import("/watch/store.js");store.preferences.preferredQuality="direct";document.getElementById("create").click();document.getElementById("room-create").click();return true;})()',
    );
    await until('!!state && playbackClock.read().valid', 'Room creation');
    const installUbu = async () => {
      const { store } = await import('/watch/store.js');
      const fixture = (window.grantFixture = {
        rawFetch: window.fetch,
        baseFetch: window.fetch.bind(window),
        resync: transport.resync,
        requests: [],
        original: state.mediaUrl,
        player: ubuplayer,
        blocked: true,
      });
      const base = fixture.original.replace(/\/start$/, '');
      fixture.replacement = `${base}-fixture/start`;
      window.fetch = (resource, opts) => {
        const path = new URL(resource, location.href).pathname;
        if (path === fixture.original || path === fixture.replacement) {
          fixture.requests.push(path);
          if (fixture.blocked && path === fixture.original) return Promise.resolve(new Response(null, { status: 403 }));
          return fixture.baseFetch(fixture.original, opts);
        }
        return fixture.baseFetch(resource, opts);
      };
      transport.resync = () => new Promise((resolve, reject) => Object.assign(fixture, { resolve, reject }));
      fixture.publish = (type, changes = {}) => {
        const lanes = store.connection.roomLanes;
        transport.onMessage({
          type,
          roomId: lanes.roomId,
          viewerId: lanes.viewerId,
          version: lanes[type].version + Number(type === 'viewer'),
          state: { ...lanes[type].state, ...changes },
        });
      };
      // Trigger a range read from the active decoder's real HTTP reader.
      try {
        await ubuplayer.reader.fetchSpan(0, 65535);
      } catch (error) {
        ubuplayer.fail(error);
      }
    };
    for (const rotated of [false, true]) {
      const id = rotated ? '105' : '104';
      await evaluate(
        `execute({action:"media.load",args:{serverId:"synthetic-playback-server",mediaId:${JSON.stringify(id)},quality:"direct"}}).then(()=>true)`,
      );
      try {
        await until(
          `state?.mediaId === "${id}" && state.format === "file" && !!ubuplayer && decodedFrames() > 3`,
          'UbuPlayer decodes the MKV',
        );
      } catch (error) {
        throw new Error(
          error.message +
            ': ' +
            (await evaluate(
              'JSON.stringify({format:state?.format,container:state?.container,mediaId:state?.mediaId,decoder:!!ubuplayer,frames:decodedFrames(),playbackError,errEl:document.getElementById("error")?.textContent})',
            )),
        );
      }
      console.log(
        name,
        browser.version,
        'playing',
        await evaluate('state.container + " via " + ubuplayer.constructor.name'),
      );
      await evaluate(`(${installUbu.toString()})()`);
      await until('grantFixture.player.destroyed && !!grantFixture.resolve', 'An HTTP 403 aborts UbuPlayer');
      await evaluate(
        rotated
          ? 'grantFixture.reject(Object.assign(new Error("Timeout"),{status:503}));true'
          : 'grantFixture.resolve({});true',
      );
      await pause(100);
      await evaluate('grantFixture.publish("room");true');
      assert.equal(
        await evaluate('ubuplayer === grantFixture.player && grantFixture.requests.length === 1'),
        true,
        'an intermediate room-only update does not reload the expired UbuPlayer stream',
      );
      await evaluate(
        `grantFixture.blocked=false;grantFixture.publish("viewer",{mediaUrl:grantFixture.${rotated ? 'replacement' : 'original'}});true`,
      );
      try {
        await until(
          'ubuplayer !== grantFixture.player && decodedFrames()>5 && !playbackError',
          rotated
            ? 'UbuPlayer decoded frames after delayed replacement grant'
            : 'UbuPlayer decoded frames after delayed same-URL grant',
        );
      } catch (error) {
        throw new Error(
          error.message +
            ': ' +
            (await evaluate(
              '(async()=>{const {store}=await import("/watch/store.js");return JSON.stringify({samePlayer:ubuplayer===grantFixture.player,hasUbu:!!ubuplayer,hasAv1:!!av1,format:state?.format,ubuplayerFailed:store.stream.ubuplayerFailed,frames:decodedFrames(),playbackError,errEl:document.getElementById("error")?.textContent,requests:grantFixture.requests.slice(-6),mediaUrl:state?.mediaUrl,deliveryInfo:state?.deliveryInfo});})()',
            )),
        );
      }
      const frames = await evaluate('decodedFrames()');
      await until(`decodedFrames()>${frames + 5}`, 'UbuPlayer recovered decoded frames keep advancing');
      assert.ok(
        await evaluate(
          `grantFixture.requests.includes(grantFixture.${rotated ? 'replacement' : 'original'}) && grantFixture.requests.length > 1`,
        ),
      );
      await evaluate('window.fetch=grantFixture.rawFetch;transport.resync=grantFixture.resync;true');
    }

    // 007: Unsolicited 503 unavailable on an open socket keeps playback running and recovers on the same socket.
    const framesBefore503 = await evaluate('decodedFrames()');
    await evaluate(
      'transport.onMessage({type:"error",code:"unavailable",status:503,roomId:selected,viewerId:state.viewerId||undefined,message:"Snapshot unavailable"});true',
    );
    await pause(300);
    assert.equal(await evaluate('transport.ready && !reconnecting'), true, 'open socket stays connected after 503');
    await until(`decodedFrames()>${framesBefore503 + 5}`, 'Playback keeps advancing through open-socket 503');
    await evaluate('refreshState().then(r => { if (!r.ok) throw new Error(r.reason); return true; })');

    // 008: Converted WebM player (uburoomAV1) rebuilds after grant expiry for both same-URL and replacement-URL grants,
    // preserves quality, respects retry budget, and advances real decoded frames.
    const installAv1 = async () => {
      const { store } = await import('/watch/store.js');
      const original = state.mediaUrl;
      const base = original.replace(/\/start$/, '');
      const replacement = `${base}-renewed/start`;
      const replacementPrefix = `${base}-renewed/`;
      const originalPrefix = `${base}/`;
      const fixture = (window.av1Fixture = {
        rawFetch: window.fetch,
        baseFetch: window.fetch.bind(window),
        resync: transport.resync,
        requests: [],
        original,
        replacement,
        player: av1,
        blocked: true,
        resyncCalls: 0,
      });
      window.fetch = (resource, opts) => {
        const url = new URL(resource, location.href);
        if (url.pathname.startsWith(originalPrefix) || url.pathname.startsWith(replacementPrefix)) {
          fixture.requests.push(url.pathname);
          if (fixture.blocked && url.pathname.startsWith(originalPrefix))
            return Promise.resolve(new Response(null, { status: 403 }));
          const mapped = url.pathname.startsWith(replacementPrefix)
            ? originalPrefix + url.pathname.slice(replacementPrefix.length) + url.search
            : resource;
          return fixture.baseFetch(mapped, opts);
        }
        return fixture.baseFetch(resource, opts);
      };
      transport.resync = () => {
        fixture.resyncCalls++;
        return new Promise((resolve, reject) => Object.assign(fixture, { resolve, reject }));
      };
      fixture.publish = (type, changes = {}) => {
        const lanes = store.connection.roomLanes;
        transport.onMessage({
          type,
          roomId: lanes.roomId,
          viewerId: lanes.viewerId,
          version: lanes[type].version + Number(type === 'viewer'),
          state: { ...lanes[type].state, ...changes },
        });
      };
      // Trigger a real segment fetch on the active converted player so it hits 403 through its own fetch path.
      const nextChunk = Math.max(0, ...[...av1.appended]) + 1;
      void av1.fetch(originalPrefix + 'chunk-video-' + nextChunk).catch(() => {});
    };
    const clipItems = await evaluate(
      `transport.call("library.browse",{args:{server:${JSON.stringify(folderServerId)},section:"clips"}}).then(r=>r.items.map(i=>i.id))`,
    );
    assert.ok(clipItems.length >= 2, 'folder source lists both synthetic clips for converted WebM checks');
    for (const rotated of [false, true]) {
      const id = clipItems[rotated ? 1 : 0];
      await evaluate(
        `execute({action:"media.load",args:{serverId:${JSON.stringify(folderServerId)},mediaId:${JSON.stringify(id)},quality:"direct"}}).then(()=>true)`,
      );
      await until(`state?.mediaId === ${JSON.stringify(id)}`, 'Media loaded for converted WebM case');
      await evaluate('execute({action:"media.quality.set",args:{quality:"direct",compatible:true}}).then(()=>true)');
      try {
        await until(
          `state?.mediaId === ${JSON.stringify(id)} && !!av1 && !av1.abort.signal.aborted && decodedFrames() > 5`,
          'Converted WebM player decodes frames',
          30000,
        );
      } catch (error) {
        throw new Error(
          error.message +
            ': ' +
            (await evaluate(
              'JSON.stringify({format:state?.format,quality:state?.quality,mediaId:state?.mediaId,hasAv1:!!av1,aborted:av1?.abort?.signal?.aborted,appended:av1?[...av1.appended]:[],frames:decodedFrames(),readyState:video.readyState,paused:video.paused,playbackError,errEl:document.getElementById("error")?.textContent})',
            )),
        );
      }
      console.log(
        name,
        browser.version,
        'playing',
        await evaluate('state.format + " (" + state.quality + ") via " + av1.constructor.name'),
      );
      await evaluate(`(${installAv1.toString()})()`);
      await until(
        'av1Fixture.player.abort.signal.aborted && av1Fixture.resyncCalls === 1',
        'HTTP 403 aborts converted player',
      );
      await evaluate(
        rotated
          ? 'av1Fixture.reject(Object.assign(new Error("Timeout"),{status:503}));true'
          : 'av1Fixture.resolve({});true',
      );
      await pause(100);
      await evaluate(
        `av1Fixture.blocked=false;av1Fixture.publish("viewer",{mediaUrl:av1Fixture.${rotated ? 'replacement' : 'original'}});true`,
      );
      await until(
        '!!av1 && av1 !== av1Fixture.player && !av1.abort.signal.aborted && decodedFrames() > 5 && !playbackError',
        rotated ? 'Converted WebM decodes after replacement URL' : 'Converted WebM decodes after renewed same URL',
        45000,
      );
      const frames = await evaluate('decodedFrames()');
      await until(`decodedFrames()>${frames + 5}`, 'Converted WebM recovered frames keep advancing', 45000);
      assert.equal(await evaluate('state.format'), 'vp9', 'converted WebM format preserved across grant rebuild');
      assert.equal(
        await evaluate('state.quality'),
        'direct',
        'personal quality preserved across converted grant rebuild',
      );
      assert.ok(
        await evaluate(
          rotated
            ? 'av1Fixture.requests.some(p => p.includes("-renewed/chunk-video-"))'
            : 'av1Fixture.requests.filter(p => p.includes("/chunk-video-")).length > 1',
        ),
        'rebuilt converted player actually requested replacement segments',
      );
      await evaluate('window.fetch=av1Fixture.rawFetch;transport.resync=av1Fixture.resync;true');
    }

    // 004: Cross-library Media Home search automatically follows a zero-item continuation response to reach a match.
    await evaluate(`(() => {
      const origCall = transport.call.bind(transport);
      window.__contFixture = { origCall, calls: [] };
      transport.call = (op, input = {}, opts) => {
        if (op === 'library.browse' && input?.args?.q === 'Section 25 Needle') {
          window.__contFixture.calls.push(input.args.continuation || null);
          if (!input.args.continuation) {
            return Promise.resolve({
              items: [],
              total: null,
              offset: 0,
              nextOffset: null,
              continuation: 'grant-smoke-cont-25',
              limited: true,
              partial: false,
            });
          }
          if (input.args.continuation === 'grant-smoke-cont-25') {
            return Promise.resolve({
              items: [{ id: 'sec25', serverId: ${JSON.stringify(folderServerId)}, title: 'Section 25 Needle', type: 'movie', year: 2026 }],
              total: 1,
              offset: 0,
              nextOffset: null,
              limited: false,
              partial: false,
            });
          }
        }
        return origCall(op, input, opts);
      };
      document.querySelector('[data-section="media"], #open-library')?.click();
      return true;
    })()`);
    await until('!!document.querySelector(\'[aria-label="Search all libraries"]\')', 'Media Home search input');
    await evaluate(`(() => {
      const input = document.querySelector('[aria-label="Search all libraries"]');
      input.value = 'Section 25 Needle';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await until(
      'document.querySelector(".library-tile .library-title")?.textContent === "Section 25 Needle" && window.__contFixture.calls.length === 2',
      'Browser follows zero-item search continuation to section 25 match',
    );
    await evaluate('transport.call = window.__contFixture.origCall; true');
  } finally {
    await browser.close();
  }
}

async function main() {
  const args = process.argv.slice(2),
    option = (name, fallback) =>
      args.find(arg => arg.startsWith('--' + name + '='))?.slice(name.length + 3) || fallback;
  const disconnectCase = args.includes('--case=viewer-disconnect');
  const grantCase = args.includes('--case=grant');
  if (
    args.some(
      arg => !['--case=viewer-disconnect', '--case=grant'].includes(arg) && !/^--(media|out|browser|soak)=.+/.test(arg),
    )
  )
    throw new Error(
      'Use --media=corpus --out=new-directory [--browser=firefox|chrome|edge --soak=5..180 --case=viewer-disconnect]',
    );
  const root = path.resolve(__dirname, '..'),
    directory = path.resolve(option('media', path.join(EVIDENCE, 'playback-media-recovery-120')));
  const output = path.resolve(option('out', path.join(EVIDENCE, 'playback-recovery-') + Date.now()));
  const name = option('browser', 'firefox');
  const soak = Number(option('soak', '45'));
  if (!Number.isInteger(soak) || soak < 5 || soak > 180) throw new Error('Choose a five to 180 second soak.');
  if (!['firefox', 'chrome', 'edge'].includes(name) || fs.existsSync(output))
    throw new Error('Choose a browser and a new output directory.');
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
  const sourceDuration = manifest.sources.find(s => s.id === '104')?.duration;
  if (
    manifest.kind !== 'uburoom-synthetic-playback' ||
    !manifest.trackRenditions ||
    sourceDuration < Math.max(110, soak + 35)
  )
    throw new Error('Generate a track corpus at least 35 seconds longer than the soak.');
  fs.mkdirSync(output, { recursive: true });
  if (grantCase) {
    const source = manifest.sources.find(item => item.id === '102');
    const mkv = path.join(output, 'grant-h264.mkv');
    const mkv2 = path.join(output, 'grant-h264-2.mkv');
    execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        path.join(directory, source.file),
        '-map',
        '0:v:0',
        '-map',
        '0:a:0',
        '-map',
        '0:a:0',
        '-c',
        'copy',
        mkv,
      ],
      { windowsHide: true },
    );
    fs.copyFileSync(mkv, mkv2);
    const probe = JSON.parse(
      execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', mkv], { windowsHide: true }),
    );
    const clip = { ...source, file: path.relative(directory, mkv), probe };
    manifest.sources = [
      ...manifest.sources.filter(item => item.id !== '104'),
      { ...clip, id: '104' },
      { ...clip, id: '105' },
    ];
  }
  const control = { events: [], requests: [], expiredSessions: new Set(), blockedSessions: new Set(), blocked: false };
  const accounts = disconnectCase || grantCase ? require('./account-fixture').accountFixture() : undefined;
  const { qualityDefinition } = require('../shared/room-protocol.mjs');
  const config = {
    cert: fs.readFileSync(path.join(root, 'certs/server-cert.pem')),
    key: fs.readFileSync(path.join(root, 'certs/server-key.pem')),
    publicUrl: 'https://localhost',
    demo: true,
    ...(grantCase ? { unifiedAccounts: true } : {}),
    ownerId: accounts?.subjects.host || 'demo-host',
    demoSubjects: accounts?.subjects,
    ...(disconnectCase
      ? {
          transcoding: {
            policy: 'enabled',
            provider: true,
            uburoom: false,
            outputs: ['provider'],
            formats: [],
            maxJobs: 4,
            qualities: ['direct', '360p2', '360p1'].map(qualityDefinition),
          },
        }
      : {}),
    ...(grantCase
      ? {
          ffmpegPath: 'ffmpeg',
          ffprobePath: 'ffprobe',
          ubuplayer: true,
          transcoding: {
            policy: 'override',
            provider: false,
            uburoom: true,
            outputs: ['vp9', 'vp8'],
            formats: ['vp9', 'vp8'],
            encoder: 'software',
            cpuFallback: true,
            ubuplayer: true,
            maxJobs: 4,
            qualities: ['direct', '360p2', '360p1'].map(qualityDefinition),
          },
        }
      : {}),
    guildId: 'synthetic-guild',
    channels: ['synthetic-commands'],
    sources: validateSources([
      { id: 'plex', type: 'plex', url: 'http://playback-fixture.invalid:32400', token: 'synthetic-playback-only' },
      ...(grantCase
        ? [
            {
              id: 'clips',
              type: 'folders',
              libraries: [{ id: 'clips', name: 'Clips', paths: [output], type: 'movies' }],
            },
          ]
        : []),
    ]),
  };
  const app = createApp(config, {
    plexDemo: accounts,
    plexFetch: fixturePlex(directory, manifest, control),
    oauthFetch: async () => {
      throw new Error('Live OAuth disabled.');
    },
  });
  app.access.connect({
    refresh: async () => true,
    isMember: () => true,
    voiceChannel: () => 'call',
    validVoiceChannel: () => true,
    options: () => ({ available: true }),
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  config.publicUrl = 'https://localhost:' + app.server.address().port;
  if (grantCase) {
    try {
      const folderProvider = app.watch.providers.list.find(p => p.id === 'clips');
      const folderServerId = await folderProvider.identity();
      await grantRecovery(config.publicUrl, name, folderServerId);
    } finally {
      await app.close();
    }
    return;
  }
  if (disconnectCase) {
    try {
      await require('./lib/viewer-disconnect')({ app, url: config.publicUrl, name, output });
    } finally {
      await app.close();
    }
    return;
  }
  const report = {
    createdAt: new Date().toISOString(),
    browser: name,
    scope: 'Isolated Plex simulation, actual browser video/PCM, no Discord or physical speakers',
    checks: [],
    status: 'failed',
  };
  let browser, host, guest;
  const write = () => {
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    fs.writeFileSync(
      path.join(output, 'report.md'),
      '# Long playback and session recovery\n\n' +
        report.scope +
        '\n\n' +
        '| Check | Result | Detail |\n| --- | --- | --- |\n' +
        report.checks.map(c => `| ${c.name} | ${c.status} | ${c.detail || c.error || ''} |`).join('\n') +
        '\n\nOverall: ' +
        report.status +
        '\n',
    );
  };
  try {
    browser = await playbackBrowser(name);
    report.version = browser.version;
    host = await browser.page(config.publicUrl + '/watch?demo=host&playbackProbe=1&soak=1');
    const evaluate = (page, code) => browser.evaluate(page, code),
      until = (page, code, label, timeout) => browser.until(page, code, label, timeout);
    await until(host, '!!me', 'Host login');
    await evaluate(
      host,
      'preferredQuality="direct";document.getElementById("create").click();document.getElementById("room-create").click();true',
    );
    await until(host, '!!state', 'Room creation');
    await evaluate(host, '(' + installMeter.toString() + ')()');
    await evaluate(host, 'playbackMeter.resumeAudio()');
    const command = async (page, action, args) => {
      await until(page, '!!state && !pending && playbackClock.read().valid', 'Available command');
      return evaluate(
        page,
        `execute({action:${JSON.stringify(action)},args:${JSON.stringify(args || {})}}).then(()=>true)`,
      );
    };
    const choose = async (page, settings) => {
      await until(page, '!!state && !pending', 'Available tracks');
      return evaluate(
        page,
        `execute({action:"media.tracks.set",args:{mediaVersion:state.mediaVersion,streamVersion:state.streamVersion,...${JSON.stringify(settings)}}}).then(()=>true)`,
      );
    };
    const sample = page => evaluate(page, 'playbackMeter.sample();true');
    const snapshot = page =>
      evaluate(
        page,
        'JSON.stringify({position:video.currentTime,frames:video.getVideoPlaybackQuality().totalVideoFrames,error:playbackError,ready:video.readyState,buffered:uburoomPlayback.bufferedAhead(video.buffered,video.currentTime),stream:state?.streamVersion,observationEpoch:state?.observationEpoch,mediaUrl:state?.mediaUrl,tracks:state?.tracks,paused:video.paused,hlsRetries:hlsNetworkRetries,hlsFailure:hlsNetworkFailure,hlsRefreshes:hlsRefreshTimes.length,buffering:hls?.bufferingEnabled,maxBuffer:hls?.config.maxBufferLength,maxMaxBuffer:hls?.config.maxMaxBufferLength,fixtureHlsErrors:window.__fixtureHlsErrors})',
      ).then(JSON.parse);
    const check = async (name, action) => {
      const row = { name, status: 'failed' };
      report.checks.push(row);
      try {
        Object.assign(row, await action());
        row.status = 'passed';
      } catch (error) {
        row.error = error.message;
        row.state = await snapshot(host).catch(() => null);
        throw error;
      } finally {
        write();
        console.log('[Recovery]', name, row.status, row.error || '');
      }
    };
    await command(host, 'media.load', { mediaId: '104', quality: 'direct' });
    await until(host, 'state.format==="hls" && video.readyState>=2', 'Host HLS');
    const roomId = await evaluate(host, 'selected');
    guest = await browser.page(config.publicUrl + '/watch?demo=guest');
    await until(guest, '!!me', 'Guest login');
    await evaluate(guest, `preferredQuality="direct";selectRoom(${JSON.stringify(roomId)}).then(()=>true)`);
    await until(guest, 'state.format==="hls" && video.readyState>=2', 'Guest HLS');
    // Frame assertions below measure the visible host. Creating the guest tab
    // otherwise leaves Chromium free to suspend hidden-tab video decoding.
    await browser.activate(host);
    await until(host, 'document.visibilityState==="visible"', 'Visible host for decoded-frame checks');
    await choose(host, { audioId: '1042', subtitleId: '1044' });
    await choose(guest, { subtitleId: 'off' });
    await until(
      host,
      'state.tracks.audioId==="1042" && state.tracks.subtitleId==="1044" && video.readyState>=2',
      'Personal host tracks',
    );
    await evaluate(host, 'playbackMeter.reset("104","hls");true');
    await check('paused fill and cached rewind', async () => {
      await evaluate(
        host,
        'window.__fixtureHlsErrors=[];hls.on(Hls.Events.ERROR,(_,data)=>{window.__fixtureHlsErrors.push({details:data.details,fatal:data.fatal});});true',
      );
      await command(host, 'media.pause');
      await command(host, 'media.seek.absolute', { seconds: 10 });
      await until(
        host,
        'video.paused && !video.seeking && Math.abs(video.currentTime-10)<.7',
        'Paused source position',
      );
      await pause(15000);
      const filled = await snapshot(host);
      assert.ok(filled.buffered >= 10, 'HLS fills while paused');
      await command(host, 'media.seek.absolute', { seconds: 7.5 });
      await until(host, 'video.paused && !video.seeking && Math.abs(video.currentTime-7.5)<.7', 'Cached rewind');
      const rewound = await snapshot(host);
      assert.equal(rewound.error, '');
      await browser.screenshot(host, path.join(output, 'paused-burn.png'));
      return {
        detail: '15 s pause; ' + filled.buffered.toFixed(1) + ' s ahead; cached rewind and ASS choice retained.',
        filled,
        rewound,
      };
    });
    await check('sustained playback with media interruption', async () => {
      const initial = await snapshot(host),
        memoryStart = process.memoryUsage();
      await command(host, 'media.play');
      await until(host, '!video.paused && video.readyState>=3', 'Playback start');
      const started = Date.now(),
        startElapsed = await evaluate(host, 'playbackMeter.sample().elapsedMs');
      let blocked = false,
        unblocked = false;
      try {
        while (Date.now() - started < soak * 1000) {
          const elapsed = Date.now() - started;
          if (soak >= 40 && elapsed > 16000 && !blocked) {
            control.blocked = true;
            blocked = true;
          }
          if (soak >= 40 && elapsed > 24000 && !unblocked) {
            control.blocked = false;
            unblocked = true;
          }
          await sample(host);
          await pause(250);
        }
      } finally {
        control.blocked = false;
      }
      const data = JSON.parse(await evaluate(host, 'JSON.stringify(playbackMeter.report())'));
      const final = await snapshot(host),
        memoryEnd = process.memoryUsage();
      assert.ok(final.position - initial.position > soak - 6, 'shared playback advances for the sustained window');
      assert.ok(final.frames - initial.frames > soak * 17, 'actual decoded frames advance');
      assert.ok(
        data.samples.filter(s => s.audioDb > -65 && Math.abs(s.audioHz - 880) < 20).length > soak * 2,
        'French decoded PCM remains audible in the pipeline',
      );
      const outageStalls = data.events.filter(
        e =>
          ['waiting', 'stalled'].includes(e.event) &&
          e.elapsedMs > startElapsed + 16000 &&
          e.elapsedMs < startElapsed + 25000,
      ).length;
      if (soak >= 40) assert.equal(outageStalls, 0, 'buffer covers the eight-second outage');
      assert.equal(final.error, '');
      await command(host, 'media.pause');
      return {
        detail: soak + ' s playback' + (soak >= 40 ? ', 8 s delivery outage' : '') + ', decoded frames/880 Hz PCM.',
        initial,
        final,
        memory: {
          heapStart: memoryStart.heapUsed,
          heapEnd: memoryEnd.heapUsed,
          rssStart: memoryStart.rss,
          rssEnd: memoryEnd.rss,
        },
        samples: data.samples.length,
        outageStalls: soak >= 40 ? outageStalls : null,
      };
    });
    await check('expired Plex session recovery', async () => {
      const before = await snapshot(host),
        guestBefore = await snapshot(guest);
      const destination = Math.min(sourceDuration - 25, Math.max(95, soak + 30));
      const oldSession = control.events
        .filter(e => e.event === 'start' && e.audioId === '1042' && e.subtitleId === '1044')
        .at(-1)?.session;
      assert.ok(oldSession, 'selected audio and subtitle session exists');
      control.expiredSessions.add(oldSession);
      const started = Date.now();
      await command(host, 'media.seek.absolute', { seconds: destination });
      await until(
        host,
        `state.streamVersion!==${JSON.stringify(before.stream)} && video.readyState>=2 && !video.seeking && Math.abs(video.currentTime-${destination})<1`,
        'Fresh HLS stream after expiry',
        30000,
      );
      const recovered = await snapshot(host),
        guestAfter = await snapshot(guest);
      assert.equal(recovered.tracks.audioId, '1042');
      assert.equal(recovered.tracks.subtitleId, '1044');
      assert.equal(guestAfter.stream, guestBefore.stream, 'other viewer keeps their stream');
      assert.equal(guestAfter.tracks.audioId, '1041');
      assert.equal(guestAfter.tracks.subtitleChoice, 'off');
      const fresh = control.events
        .filter(e => e.event === 'start' && e.session !== oldSession && e.audioId === '1042' && e.subtitleId === '1044')
        .at(-1);
      assert.ok(fresh, 'Plex captures the same selected source tracks in a new session');
      const oldStatus = await evaluate(
        host,
        `fetch(${JSON.stringify(before.mediaUrl)},{headers:token?{Authorization:'Bearer '+token}:{}}).then(r=>r.status)`,
      );
      assert.equal(oldStatus, 403, 'old media grant is revoked');
      await command(host, 'media.play');
      await until(
        host,
        `!video.paused && video.currentTime>${destination + 1}`,
        'Playback resumes after session refresh',
        15000,
      );
      let tones = 0;
      for (let i = 0; i < 15; i++) {
        await pause(100);
        if (
          await evaluate(
            host,
            '(()=>{const s=playbackMeter.sample();return s&&s.audioDb>-65&&Math.abs(s.audioHz-880)<20;})()',
          )
        )
          tones++;
      }
      assert.ok(tones >= 5, 'selected French audio still decodes after recovery');
      await command(host, 'media.pause');
      await browser.screenshot(host, path.join(output, 'recovered-player.png'));
      const trace = JSON.parse(await evaluate(host, 'JSON.stringify(diagnostics.snapshot())'));
      const expiry = trace.entries.findIndex(row => row.event === 'hls-error' && row.status === 410);
      assert.ok(expiry >= 0, 'diagnostics identify expired media delivery');
      assert.ok(
        trace.entries.slice(expiry).some(row => row.event === 'stream-refresh'),
        'expiry requests a new stream',
      );
      assert.ok(
        trace.entries.slice(expiry).some(row => row.event === 'state-change' && row.streamChanged),
        'replacement has a new stream generation',
      );
      fs.writeFileSync(path.join(output, 'expiry-diagnostics.json'), JSON.stringify(trace, null, 2) + '\n');
      return {
        detail:
          'New HLS session in ' +
          (Date.now() - started) +
          ' ms; 880 Hz PCM and selected burn confirmed; guest unchanged.',
        oldSession,
        freshSession: fresh.session,
        recovered,
        guestBefore,
        guestAfter,
        oldStatus,
        tones,
      };
    });
    await check('control reconnect keeps captured tracks', async () => {
      const before = await snapshot(host);
      const traceStart = await evaluate(host, 'diagnostics.snapshot().entries.at(-1).sequence');
      await evaluate(
        host,
        '(()=>{const original=transport.onMessage,poll=setInterval(()=>void refreshState(),1000);let fail=true;transport.onMessage=message=>{if(fail&&message.type==="room"){fail=false;window.__controlFailed=true;diagnostics.record("request-failed",{request:"room-poll",failure:"network"});unavailable("Fixture control interruption","room-poll");return;}if(!fail&&message.type==="room")clearInterval(poll);original(message);};void refreshState();return true;})()',
      );
      await until(host, 'window.__controlFailed', 'Control loss reaches the player', 6000);
      await until(
        host,
        `state?.streamVersion===${JSON.stringify(before.stream)} && video.readyState>=2 && !video.seeking`,
        'Fresh state after control reconnect',
        15000,
      );
      const after = await snapshot(host);
      assert.equal(after.mediaUrl, before.mediaUrl, 'same captured master reloads');
      assert.equal(after.tracks.audioId, '1042');
      assert.equal(after.tracks.subtitleId, '1044');
      await command(host, 'media.play');
      await until(host, '!video.paused && video.readyState>=3', 'Playback after control reconnect');
      let tones = 0;
      for (let i = 0; i < 15; i++) {
        await pause(100);
        if (
          await evaluate(
            host,
            '(()=>{const s=playbackMeter.sample();return s&&s.audioDb>-65&&Math.abs(s.audioHz-880)<20;})()',
          )
        )
          tones++;
      }
      assert.ok(tones >= 5, 'captured French stream still decodes after reload');
      await command(host, 'media.pause');
      const trace = JSON.parse(await evaluate(host, 'JSON.stringify(diagnostics.snapshot())'));
      const entries = trace.entries.filter(row => row.sequence > traceStart),
        failure = entries.findIndex(
          row => row.event === 'request-failed' && row.request === 'room-poll' && row.failure === 'network',
        );
      assert.ok(failure >= 0, 'diagnostics identify failed control delivery');
      assert.ok(
        entries.slice(failure + 1).some(row => row.event === 'player-clear' && row.reason === 'room-poll'),
        'failed poll precedes reasoned teardown',
      );
      assert.ok(
        !entries.some(row => row.event === 'state-change' && row.streamChanged),
        'control reconnect keeps the same stream generation',
      );
      assert.ok(
        entries.some(row => row.event === 'playing'),
        'diagnostics observe playback resuming after reload',
      );
      assert.ok(
        entries.some(row => (row.event === 'sample' || row.event === 'pause') && row.decoded > 0),
        'diagnostics observe decoded frames after reload',
      );
      assert.ok(!JSON.stringify(trace).includes(before.mediaUrl), 'diagnostics never retain the media grant');
      fs.writeFileSync(path.join(output, 'control-diagnostics.json'), JSON.stringify(trace, null, 2) + '\n');
      return {
        detail: 'One pushed state was interrupted; player unloaded and reattached with selected French/ASS stream.',
        before,
        after,
        tones,
      };
    });
    await check('six-second control outage keeps personal tracks', async () => {
      const before = await snapshot(host),
        guestBefore = await snapshot(guest);
      await evaluate(
        host,
        '(()=>{const original=transport.onMessage,recoverAt=performance.now()+6000,poll=setInterval(()=>void refreshState(),1000);transport.onMessage=message=>{if(message.type==="room"&&performance.now()<recoverAt){unavailable("Fixture state delivery outage","room-poll");return;}if(message.type==="room")clearInterval(poll);original(message);};void refreshState();return true;})()',
      );
      await until(host, 'state===undefined && mediaSource===undefined', 'Control outage unloads player', 6000);
      await until(
        host,
        `state?.streamVersion===${JSON.stringify(before.stream)} && video.readyState>=2 && !video.seeking`,
        'Selected stream after six-second outage',
        15000,
      );
      const after = await snapshot(host),
        guestAfter = await snapshot(guest);
      assert.equal(after.mediaUrl, before.mediaUrl, 'reconnect keeps the captured stream');
      assert.equal(after.tracks.audioId, '1042');
      assert.equal(after.tracks.subtitleId, '1044');
      assert.equal(guestAfter.stream, guestBefore.stream, 'other viewer remains unaffected');
      await command(host, 'media.play');
      await until(host, '!video.paused && video.readyState>=3', 'Playback after sustained control outage');
      let tones = 0;
      for (let i = 0; i < 15; i++) {
        await pause(100);
        if (
          await evaluate(
            host,
            '(()=>{const s=playbackMeter.sample();return s&&s.audioDb>-65&&Math.abs(s.audioHz-880)<20;})()',
          )
        )
          tones++;
      }
      assert.ok(tones >= 5, 'selected French audio decodes after sustained control outage');
      await command(host, 'media.pause');
      return {
        detail: 'Six seconds without control responses; captured French/ASS stream and guest survived.',
        before,
        after,
        tones,
      };
    });
    await check('rejoin after viewer timeout keeps personal tracks', async () => {
      await choose(guest, { audioId: '1042', subtitleId: 'off' });
      await until(
        guest,
        'state.tracks.audioId==="1042" && state.tracks.subtitleChoice==="off"',
        'Guest personal track selection',
      );
      await evaluate(guest, '(' + installMeter.toString() + ')()');
      await evaluate(guest, 'playbackMeter.resumeAudio()');
      await evaluate(guest, 'playbackMeter.reset("104","hls");true');
      const before = await snapshot(guest),
        hostBefore = await snapshot(host);
      await evaluate(guest, 'transport.interrupt(12000);true');
      // Buffered playback continues through the outage; the server still drops the viewer.
      await until(guest, 'reconnecting', 'Long control outage interrupts guest', 6000);
      await until(
        guest,
        `state?.streamVersion!==${JSON.stringify(before.stream)} && video.readyState>=2`,
        'Guest rejoins after viewer timeout',
        25000,
      );
      const after = await snapshot(guest),
        hostAfter = await snapshot(host);
      assert.equal(after.tracks.audioId, '1042', 'guest selected audio survives rejoin');
      assert.equal(after.tracks.subtitleChoice, 'off', 'guest subtitle choice survives rejoin');
      assert.equal(hostAfter.stream, hostBefore.stream, 'host stream stays unchanged');
      const oldStatus = await evaluate(
        guest,
        `fetch(${JSON.stringify(before.mediaUrl)},{headers:token?{Authorization:'Bearer '+token}:{}}).then(r=>r.status)`,
      );
      assert.equal(oldStatus, 403, 'old media grant stays revoked');
      await command(host, 'media.play');
      await until(guest, '!video.paused && video.readyState>=3', 'Guest playback after rejoin');
      let tones = 0;
      for (let i = 0; i < 15; i++) {
        await pause(100);
        if (
          await evaluate(
            guest,
            '(()=>{const s=playbackMeter.sample();return s&&s.audioDb>-65&&Math.abs(s.audioHz-880)<20;})()',
          )
        )
          tones++;
      }
      assert.ok(tones >= 5, 'selected French audio decodes after rejoin');
      await command(host, 'media.pause');
      return {
        detail:
          'Twelve-second control outage removed and rejoined guest; French audio/Off choice returned without changing host or consent.',
        before,
        after,
        oldStatus,
        tones,
      };
    });
    await check('buffer exhaustion recovers after delivery returns', async () => {
      await command(host, 'media.seek.absolute', { seconds: 10 });
      await until(
        host,
        'video.paused && !video.seeking && Math.abs(video.currentTime-10)<.7',
        'Paused before long delivery outage',
      );
      await pause(3000);
      const before = await snapshot(host);
      await command(host, 'media.play');
      await until(host, '!video.paused && video.readyState>=3', 'Playback before long delivery outage');
      control.blocked = true;
      try {
        await pause(30000);
      } finally {
        control.blocked = false;
      }
      const interrupted = await snapshot(host);
      assert.ok(interrupted.buffered <= 0.05, 'the outage must actually exhaust buffered media');
      const returnedAt = Date.now();
      await until(
        host,
        '!video.paused && video.readyState>=3 && !playbackError && Math.abs(video.currentTime-expected())<1',
        'Playback after buffer exhaustion',
        30000,
      );
      const recoveryMs = Date.now() - returnedAt;
      const recovered = await snapshot(host);
      await pause(3000);
      const after = await snapshot(host);
      assert.ok(after.position - recovered.position > 2, 'decoded playback advances after delivery returns');
      assert.ok(
        after.frames - recovered.frames > 35,
        'video frames decode after delivery returns: ' +
          JSON.stringify({
            recovered: [recovered.position, recovered.frames, recovered.ready, recovered.paused],
            after: [after.position, after.frames, after.ready, after.paused],
          }),
      );
      let tones = 0;
      for (let i = 0; i < 15; i++) {
        await pause(100);
        if (
          await evaluate(
            host,
            '(()=>{const s=playbackMeter.sample();return s&&s.audioDb>-65&&Math.abs(s.audioHz-880)<20;})()',
          )
        )
          tones++;
      }
      assert.ok(tones >= 5, 'selected French PCM decodes after delivery returns');
      assert.equal(after.tracks.audioId, '1042');
      assert.equal(after.tracks.subtitleId, '1044');
      await command(host, 'media.pause');
      return {
        detail:
          'Thirty-second media outage exhausted the buffer; player caught up in ' +
          recoveryMs +
          ' ms, then decoded frames and selected audio continued.',
        before,
        interrupted,
        recovered,
        after,
        tones,
        recoveryMs,
      };
    });
    await check('fatal HLS retry exhaustion recovers on a slow retry', async () => {
      const before = await snapshot(host);
      await snapshot(guest);
      // Exhaust the real hls.js loader with actual failed segment requests.
      // Only this disposable client's internal retry budget is shortened;
      // application retry delays and production configuration stay unchanged.
      await evaluate(
        host,
        '(()=>{window.__fatalHls=[];window.__fragPolicy=hls.config.fragLoadPolicy;hls.config.fragLoadPolicy=JSON.parse(JSON.stringify(hls.config.fragLoadPolicy));hls.config.fragLoadPolicy.default.errorRetry.maxNumRetry=0;hls.config.fragLoadPolicy.default.timeoutRetry.maxNumRetry=0;hls.on(Hls.Events.ERROR,(_,data)=>{if(data.fatal&&data.type===Hls.ErrorTypes.NETWORK_ERROR)window.__fatalHls.push({at:Date.now(),details:data.details,retries:hlsNetworkRetries});});return true;})()',
      );
      const started = Date.now();
      control.blocked = true;
      let interrupted;
      try {
        await command(host, 'media.seek.absolute', {
          seconds: Math.min(sourceDuration - 40, Math.max(60, before.position + 25)),
        });
        await command(host, 'media.play');
        await until(host, 'hlsNetworkRetries>=4 && !!hlsNetworkFailure', 'Actual fatal HLS retry exhaustion', 60000);
        interrupted = await snapshot(host);
      } finally {
        control.blocked = false;
      }
      const returnedAt = Date.now();
      await until(
        host,
        '!video.paused && video.readyState>=3 && !playbackError && !hlsNetworkFailure && Math.abs(video.currentTime-expected())<1',
        'Slow HLS recovery',
        35000,
      );
      const recoveryMs = Date.now() - returnedAt,
        recovered = await snapshot(host);
      await pause(3000);
      const after = await snapshot(host);
      await snapshot(guest);
      let tones = 0;
      for (let i = 0; i < 15; i++) {
        await pause(100);
        if (
          await evaluate(
            host,
            '(()=>{const s=playbackMeter.sample();return s&&s.audioDb>-65&&Math.abs(s.audioHz-880)<20;})()',
          )
        )
          tones++;
      }
      const events = JSON.parse(await evaluate(host, 'JSON.stringify(window.__fatalHls)'));
      await evaluate(host, 'hls.config.fragLoadPolicy=window.__fragPolicy;true');
      assert.ok(events.length >= 4, 'real hls.js fatal events exhaust all three quick retries');
      assert.ok(recoveryMs >= 10000, 'recovery uses the low-frequency timer');
      assert.ok(after.frames - recovered.frames > 35);
      assert.ok(after.position - recovered.position > 2);
      assert.ok(tones >= 5);
      assert.equal(after.stream, before.stream);
      assert.equal(after.mediaUrl, before.mediaUrl);
      assert.equal(after.tracks.audioId, '1042');
      assert.equal(after.tracks.subtitleId, '1044');
      await command(host, 'media.pause');
      return {
        detail:
          'Actual failed fragments exhausted three quick restarts; a slow retry resumed decoded frames and French PCM without replacing the stream.',
        before,
        interrupted,
        recovered,
        after,
        events,
        recoveryMs,
        elapsedMs: Date.now() - started,
        tones,
      };
    });
    await check('one viewer loses delivery while the other keeps decoding', async () => {
      // The visible host stays healthy, because hidden tabs may suspend decoding.
      const session = control.events
        .filter(e => e.event === 'start' && e.audioId === '1042' && e.subtitleId !== '1044')
        .at(-1)?.session;
      assert.ok(session, 'guest output session exists');
      await command(host, 'media.seek.absolute', { seconds: 10 });
      await until(
        host,
        'video.paused && !video.seeking && Math.abs(video.currentTime-10)<.7',
        'Paused before single-viewer outage',
      );
      await pause(3000);
      await command(host, 'media.play');
      await until(host, '!video.paused && video.readyState>=3', 'Playback before single-viewer outage');
      const hostBefore = await snapshot(host),
        guestBefore = await snapshot(guest),
        startElapsed = await evaluate(host, 'playbackMeter.sample().elapsedMs');
      control.blockedSessions.add(session);
      let guestInterrupted,
        hostInterrupted,
        guestLag = 0;
      try {
        // Longer than the guest's roughly 30-second buffer, so it really falls behind.
        // It may then recover early from data cached by earlier seeks, so keep the peak.
        const outageEnds = Date.now() + 38000;
        while (Date.now() < outageEnds) {
          guestLag = Math.max(guestLag, await evaluate(guest, 'Math.abs(expected()-video.currentTime)'));
          await pause(250);
        }
        guestInterrupted = await snapshot(guest);
        hostInterrupted = await snapshot(host);
      } finally {
        control.blockedSessions.delete(session);
      }
      assert.ok(guestLag > 3, 'the guest actually falls behind the shared position');
      assert.ok(
        hostInterrupted.position - hostBefore.position > 35,
        'shared playback keeps advancing for the healthy viewer',
      );
      assert.ok(hostInterrupted.frames - hostBefore.frames > 35 * 17, 'the healthy viewer keeps decoding frames');
      assert.equal(
        await evaluate(host, 'state.state.paused'),
        false,
        'the room is not paused for the struggling viewer',
      );
      const hostStalls = JSON.parse(await evaluate(host, 'JSON.stringify(playbackMeter.report().events)')).filter(
        e => ['waiting', 'stalled'].includes(e.event) && e.elapsedMs > startElapsed + 1000,
      ).length;
      assert.equal(hostStalls, 0, 'the healthy viewer does not rebuffer');
      assert.equal(hostInterrupted.error, '');
      assert.equal(hostInterrupted.stream, hostBefore.stream, 'the healthy viewer keeps its stream');
      const returnedAt = Date.now();
      await until(
        guest,
        '!video.paused && video.readyState>=3 && !playbackError && Math.abs(video.currentTime-expected())<1',
        'Guest recovers the shared position',
        30000,
      );
      const recoveryMs = Date.now() - returnedAt,
        guestRecovered = await snapshot(guest);
      assert.equal(guestRecovered.tracks.audioId, '1042');
      assert.equal(guestRecovered.tracks.subtitleChoice, 'off');
      await browser.activate(guest);
      await until(guest, 'document.visibilityState==="visible"', 'Visible guest for decoded-frame checks');
      const guestVisible = await snapshot(guest);
      await pause(3000);
      const guestAfter = await snapshot(guest);
      let tones = 0;
      for (let i = 0; i < 15; i++) {
        await pause(100);
        if (
          await evaluate(
            guest,
            '(()=>{const s=playbackMeter.sample();return s&&s.audioDb>-65&&Math.abs(s.audioHz-880)<20;})()',
          )
        )
          tones++;
      }
      await browser.activate(host);
      await until(host, 'document.visibilityState==="visible"', 'Visible host after guest check');
      assert.ok(guestAfter.frames - guestVisible.frames > 35, 'the recovered viewer decodes frames');
      assert.ok(tones >= 5, 'the recovered viewer decodes selected audio');
      await command(host, 'media.pause');
      return {
        detail:
          '38-second outage for one output: host decoded throughout without stalling; guest fell ' +
          guestLag.toFixed(1) +
          ' s behind and recovered the shared position in ' +
          recoveryMs +
          ' ms with its own tracks.',
        hostBefore,
        hostInterrupted,
        guestBefore,
        guestInterrupted,
        guestRecovered,
        guestAfter,
        recoveryMs,
        tones,
      };
    });
    const restartPlex = () => {
      control.down = true;
      for (const event of control.events) if (event.event === 'start') control.expiredSessions.add(event.session);
    };
    const notice = '!!document.querySelector("[data-toast=provider-problem]")';
    const playingFromBuffer = async () => {
      await command(host, 'media.seek.absolute', { seconds: 10 });
      await until(
        host,
        'video.paused && !video.seeking && Math.abs(video.currentTime-10)<.7',
        'Paused before Plex restart',
      );
      await pause(5000);
      await command(host, 'media.play');
      await until(host, '!video.paused && video.readyState>=3', 'Playback before Plex restart');
    };
    await check('a brief Plex restart stays invisible to buffered viewers', async () => {
      await playingFromBuffer();
      const before = await snapshot(host),
        guestBefore = await snapshot(guest);
      assert.ok(before.buffered >= 20, 'the viewer has real buffered media');
      restartPlex();
      let warned = false;
      try {
        for (let i = 0; i < 40; i++) {
          await pause(250);
          warned = warned || (await evaluate(host, notice)) || (await evaluate(guest, notice));
        }
      } finally {
        control.down = false;
      }
      const after = await snapshot(host),
        guestAfter = await snapshot(guest);
      assert.equal(warned, false, 'nobody is told about a problem that affected nobody');
      assert.equal(after.stream, before.stream, 'buffered playback keeps its stream');
      assert.equal(guestAfter.stream, guestBefore.stream);
      assert.equal(after.error, '');
      assert.equal(
        await evaluate(host, '!!selected && !!state?.mediaUrl && !video.paused'),
        true,
        'the room stays intact',
      );
      assert.ok(after.position - before.position > 8, 'playback continues through the restart');
      assert.ok(after.frames - before.frames > 8 * 17, 'picture keeps decoding through the restart');
      await command(host, 'media.pause');
      return {
        detail:
          'Ten-second Plex restart with buffered viewers: room, streams and decoded playback continued with no notice.',
        before,
        after,
      };
    });
    await check('a Plex outage warns the whole room once someone buffers', async () => {
      await playingFromBuffer();
      restartPlex();
      let hostWarned, guestWarned;
      try {
        await until(host, notice, 'Room notice on the host', 70000);
        await until(guest, notice, 'Room notice on the guest', 10000);
        hostWarned = await snapshot(host);
        guestWarned = await snapshot(guest);
        assert.equal(await evaluate(host, '!!selected'), true, 'the room survives the outage');
        assert.equal(await evaluate(guest, '!!selected'), true);
      } finally {
        control.down = false;
      }
      const returnedAt = Date.now();
      await until(
        host,
        '!video.paused && video.readyState>=3 && !playbackError && Math.abs(video.currentTime-expected())<1',
        'Host recovers after Plex returns',
        110000,
      );
      await until(
        guest,
        '!video.paused && video.readyState>=3 && !playbackError && Math.abs(video.currentTime-expected())<1',
        'Guest recovers after Plex returns',
        60000,
      );
      const recoveryMs = Date.now() - returnedAt;
      // Hidden tabs can leave a dismissed toast waiting on its exit animation.
      const cleared = '!state.providerNotice && !providerNoticeShown';
      await until(host, cleared, 'Notice clears on the host', 30000);
      await until(guest, cleared, 'Notice clears on the guest', 30000);
      const resumed = await snapshot(host);
      await pause(3000);
      const after = await snapshot(host);
      assert.ok(after.frames - resumed.frames > 35, 'picture decodes after Plex returns');
      await command(host, 'media.pause');
      return {
        detail:
          'Outage outlasted the buffer: both viewers were warned, stayed in the room and resumed the shared position ' +
          recoveryMs +
          ' ms after Plex returned.',
        hostWarned,
        guestWarned,
        recoveryMs,
      };
    });
    await check('sole host rejoins an empty room after timeout', async () => {
      await evaluate(guest, 'document.getElementById("close-room").click();true');
      await until(host, 'state.viewers===1', 'Sole host');
      const before = await snapshot(host);
      await evaluate(host, 'transport.interrupt(12000);true');
      await until(host, 'reconnecting', 'Host control outage', 6000);
      await until(
        host,
        `!!state?.streamVersion && state.streamVersion!==${JSON.stringify(before.stream)} && video.readyState>=2`,
        'Host rejoins retained room',
        25000,
      );
      const after = await snapshot(host);
      assert.equal(after.tracks.audioId, '1042');
      assert.equal(after.tracks.subtitleId, '1044');
      const oldStatus = await evaluate(
        host,
        `fetch(${JSON.stringify(before.mediaUrl)},{headers:token?{Authorization:'Bearer '+token}:{}}).then(r=>r.status)`,
      );
      assert.equal(oldStatus, 403);
      await command(host, 'media.play');
      await until(host, '!video.paused && video.readyState>=3', 'Playback after sole-host rejoin');
      const resumed = await snapshot(host);
      await pause(3000);
      const played = await snapshot(host);
      let tones = 0;
      for (let i = 0; i < 15; i++) {
        await pause(100);
        if (
          await evaluate(
            host,
            '(()=>{const s=playbackMeter.sample();return s&&s.audioDb>-65&&Math.abs(s.audioHz-880)<20;})()',
          )
        )
          tones++;
      }
      assert.ok(played.frames - resumed.frames > 35);
      assert.ok(tones >= 5);
      await command(host, 'media.pause');
      return {
        detail:
          'A twelve-second sole-host control outage retained the empty room; selected French/ASS playback resumed with fresh stream/observation state, old grant revoked.',
        before,
        after,
        oldStatus,
        tones,
      };
    });
    await check('opt-in private control reconnect probe', async () => {
      assert.equal(
        await evaluate(guest, 'document.getElementById("probe-control").hidden'),
        true,
        'ordinary pages have no probe control',
      );
      assert.equal(
        await evaluate(host, 'document.getElementById("probe-control").disabled'),
        true,
        'public rooms cannot run the probe',
      );
      await command(host, 'room.visibility', { visibility: 'private' });
      await until(
        host,
        '!document.getElementById("probe-control").disabled',
        'Private single-viewer probe eligibility',
      );
      const before = await snapshot(host);
      await evaluate(host, 'document.getElementById("probe-control").click();true');
      // Shorter than the disconnect grace, so buffered playback stays attached.
      await until(host, 'reconnecting', 'Probe interrupts only this tab', 6000);
      await until(
        host,
        '!!state?.mediaUrl && video.readyState>=2 && !controlProbe.active() && !probeRunning',
        'Live control stream resumes',
        15000,
      );
      const after = await snapshot(host);
      assert.equal(after.tracks.audioId, '1042');
      assert.equal(after.tracks.subtitleId, '1044');
      const trace = JSON.parse(await evaluate(host, 'JSON.stringify(diagnostics.snapshot())'));
      assert.ok(trace.entries.some(row => row.event === 'probe-start'));
      assert.ok(trace.entries.some(row => row.event === 'probe-end'));
      fs.writeFileSync(path.join(output, 'probe-diagnostics.json'), JSON.stringify(trace, null, 2) + '\n');
      return {
        detail:
          'Six-second opt-in WebSocket interruption reconnected with private tracks retained (' +
          (after.stream === before.stream ? 'same' : 'new') +
          ' stream).',
        before,
        after,
      };
    });
    await check('diagnostics developer export', async () => {
      const downloaded = JSON.parse(
        await evaluate(
          host,
          '(async()=>{const original=URL.createObjectURL,click=HTMLAnchorElement.prototype.click;let blob;try{URL.createObjectURL=value=>{blob=value;return original(value);};HTMLAnchorElement.prototype.click=function(){};saveDiagnostics();return await blob.text();}finally{URL.createObjectURL=original;HTMLAnchorElement.prototype.click=click;}})()',
        ),
      );
      assert.equal(downloaded.schema, 2);
      assert.ok(
        downloaded.entries.some(row => row.event === 'sample'),
        'download contains playback measurements',
      );
      return { detail: 'Developer export retains the current playback measurements.' };
    });
    await check('autonomous soak completion and bounded archive', async () => {
      await browser.viewport(host, 1280, 900);
      await evaluate(host, 'setTheater(false);true');
      await command(host, 'media.seek.absolute', { seconds: 15 });
      await command(host, 'media.play');
      await until(host, '!document.getElementById("soak-start").disabled', 'Soak eligibility');
      await evaluate(
        host,
        '(()=>{window.__soakURL=URL.createObjectURL;window.__soakClick=HTMLAnchorElement.prototype.click;URL.createObjectURL=value=>{window.__soakBlob=value;return window.__soakURL(value);};HTMLAnchorElement.prototype.click=function(){window.__soakFilename=this.download;};document.getElementById("soak-start").click();return true;})()',
      );
      await until(host, '!!soak', 'Started soak');
      await evaluate(host, 'soak.startedAt=performance.now()-7200000;true');
      await until(
        host,
        'soak.done && state===undefined && video.readyState===0',
        'Automatic pause and test-room leave',
        15000,
      );
      const saved = JSON.parse(await evaluate(host, 'window.__soakBlob.text()'));
      assert.equal(await evaluate(host, 'window.__soakFilename'), 'uburoom-playback-soak.json');
      assert.ok(
        saved.entries.some(row => row.event === 'soak-end' && row.reason === 'complete' && row.cleanup === true),
      );
      assert.equal(saved.limits.samples, 8100);
      await evaluate(
        host,
        'URL.createObjectURL=window.__soakURL;HTMLAnchorElement.prototype.click=window.__soakClick;true',
      );
      fs.writeFileSync(path.join(output, 'completed-soak-diagnostics.json'), JSON.stringify(saved, null, 2) + '\n');
      return {
        detail:
          'Fixture advances only its soak clock; real command engine pauses, leaves the unchanged private test room and exports a bounded archive.',
      };
    });
    report.status = 'passed';
  } catch (error) {
    report.error = error.stack || error.message;
    console.error('[Recovery]', error.stack || error.message);
    process.exitCode = 1;
  } finally {
    control.blocked = false;
    if (browser)
      for (const [label, page] of [
        ['host', host],
        ['guest', guest],
      ])
        if (page) {
          try {
            const trace = await browser.evaluate(page, 'JSON.stringify(diagnostics.snapshot())');
            fs.writeFileSync(path.join(output, label + '-final-diagnostics.json'), trace + '\n');
          } catch {
            report.diagnosticExportIncomplete = true;
          }
        }
    report.providerEvents = control.events;
    write();
    await browser?.close();
    await app.close();
  }
  console.log('[Recovery] Report:', path.join(output, 'report.md'));
}
main().catch(error => {
  console.error(error.stack);
  process.exitCode = 1;
});
