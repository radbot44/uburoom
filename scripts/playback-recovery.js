/* Plex grant-expiry and viewer-disconnect recovery checks; no live credentials. */
/* global window, location, transport, state, ubuplayer, av1 */
'use strict';
const { validateSources } = require('../server/sources');
const { EVIDENCE } = require('./lib/evidence');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createApp } = require('../server/app');
const { fixturePlex } = require('./playback-baseline');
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
        const reader = ubuplayer.reader.fallback || ubuplayer.reader;
        await reader.fetchSpan(0, 65535);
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
    (!disconnectCase && !grantCase) ||
    args.some(
      arg => !['--case=viewer-disconnect', '--case=grant'].includes(arg) && !/^--(media|out|browser)=.+/.test(arg),
    )
  )
    throw new Error(
      'Use --case=grant|viewer-disconnect --media=corpus --out=new-directory [--browser=firefox|chrome|edge]',
    );
  const root = path.resolve(__dirname, '..'),
    directory = path.resolve(option('media', path.join(EVIDENCE, 'playback-media-recovery-120')));
  const output = path.resolve(option('out', path.join(EVIDENCE, 'playback-recovery-') + Date.now()));
  const name = option('browser', 'firefox');
  if (!['firefox', 'chrome', 'edge'].includes(name) || fs.existsSync(output))
    throw new Error('Choose a browser and a new output directory.');
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
  const sourceDuration = manifest.sources.find(s => s.id === '104')?.duration;
  if (manifest.kind !== 'uburoom-synthetic-playback' || !manifest.trackRenditions || sourceDuration < 110)
    throw new Error('Generate a track corpus with at least 110s duration.');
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
}
main().catch(error => {
  console.error(error.stack);
  process.exitCode = 1;
});
