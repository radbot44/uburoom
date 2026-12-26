/* Two-viewer Chrome E2E verification for host-only room file uploads using synthetic media.
 * Usage: node scripts/room-upload-smoke.js
 * Paired 0:30 seeks only: node scripts/room-upload-smoke.js --arriving-seek [--firefox]
 * Slow the upload immediately after release: node scripts/room-upload-smoke.js --rate-drop [--firefox]
 * Saved library checks only: node scripts/room-upload-smoke.js --library-only [--capture-uploads]
 * Offline movie playback: node scripts/room-upload-smoke.js --offline [--browsers=chrome,firefox]
 *
 * Covers:
 *  1. Host-only upload button visibility (visible to host, hidden to viewer).
 *  2. Mid-upload Cancel after at least one full chunk lands -> .part deleted, quota freed.
 *  3. Uploader tab closed mid-upload after at least one full chunk lands (without Cancel) ->
 *     server background sweep removes .part and frees quota without restart, then next upload succeeds.
 *  4. Full upload -> ffprobe verification -> Play now -> 2-viewer synchronized decoding, the
 *     uploader playing the file it sent through UbuPlayer while the other viewer streams it ->
 *     uploader tab closed (with explicit continueWithoutHost: true on the room; default host-leave
 *     behavior is unchanged) -> remaining viewer continues, seeks, and finishes cleanly.
 *  5. Cross-room isolation (Room B cannot list, delete, or queue Room A's upload) and room-close cleanup.
 */
'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { createApp } = require('../server/app');
const { findBundledTool, findOnPath, findSiblingTool } = require('../server/media-tools');
const { validateSources } = require('../server/sources');
const { playbackBrowser, pause } = require('./lib/playback-browser');
const { dom } = require('./lib/ui-fixture');
const { EVIDENCE } = require('./lib/evidence');

const ROOT = path.resolve(__dirname, '..');
const certFile = path.join(ROOT, 'certs', 'server-cert.pem');
const keyFile = path.join(ROOT, 'certs', 'server-key.pem');
const CHUNK_BYTES = 256 * 1024;

function ensureDevCert() {
  if (!fs.existsSync(certFile) || !fs.existsSync(keyFile)) {
    execFileSync(process.execPath, [path.join(__dirname, 'new-dev-cert.js'), '--if-missing'], {
      cwd: ROOT,
      windowsHide: true,
      stdio: 'inherit',
    });
  }
}

function makeSyntheticMp4(ffmpeg, file, durationSec, bitrate, extra = []) {
  execFileSync(
    ffmpeg,
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=size=640x360:rate=24:duration=${durationSec}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:sample_rate=48000:duration=${durationSec}`,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      ...extra,
      '-pix_fmt',
      'yuv420p',
      '-b:v',
      bitrate,
      '-minrate',
      bitrate,
      '-maxrate',
      bitrate,
      '-bufsize',
      bitrate,
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      '-movflags',
      '+faststart',
      file,
    ],
    { windowsHide: true },
  );
}

async function loginInPage(browser, page, persona) {
  await browser.until(page, 'typeof window.api === "function"', 'watch script loaded');
  await browser.evaluate(
    page,
    `(async () => {
      const r = await fetch('/api/account/demo-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ persona: ${JSON.stringify(persona)} }),
      });
      if (!r.ok) throw new Error('demo-login failed ' + r.status + ': ' + (await r.text()));
      location.reload();
    })()`,
  );
  await pause(400);
  await browser.until(page, 'Boolean(window.me && window.transport && window.transport.ready)', persona + ' ready');
}

// The same video with a different trailing free box: a different file to repeat detection.
function variant(buffer) {
  const box = Buffer.alloc(16);
  box.writeUInt32BE(16, 0);
  box.write('free', 4, 'ascii');
  crypto.randomBytes(8).copy(box, 8);
  return Buffer.concat([buffer, box]);
}

/** Use the native picker or drop on a room surface outside the picker. */
async function selectFilesInUploadDialog(browser, page, files, dropTarget) {
  const encoded = files.map(([name, buffer]) => [name, buffer.toString('base64')]);
  await browser.evaluate(
    page,
    `(() => {
      const dt = new DataTransfer();
      for (const [name, b64] of ${JSON.stringify(encoded)}) {
        const bin = atob(b64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        dt.items.add(new File([arr], name, { type: 'video/mp4' }));
      }
      const target = document.getElementById(${JSON.stringify(dropTarget || '')});
      if (target) {
        for (const type of ['dragenter', 'dragover', 'drop']) {
          const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
          target.dispatchEvent(event);
          if (!event.defaultPrevented) throw Error('Browser navigation was not prevented on ' + type);
        }
        return;
      }
      const input = document.getElementById('room-upload-input');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`,
  );
}

function selectFileInUploadDialog(browser, page, fileName, buffer) {
  return selectFilesInUploadDialog(browser, page, [[fileName, buffer]]);
}

const ROW_FINDER = `(title => [...document.querySelectorAll('#room-upload-list .room-upload-item, #room-upload-saves-list .room-upload-item')]
      .find(row => row.querySelector('.room-upload-item-title')?.textContent === title))`;
/** An expression for an upload row in either list of the dialog, by title. */
const uploadRow = title => `${ROW_FINDER}(${JSON.stringify(title)})`;

async function checkLibraryCompletion(browser, baseUrl, bytes, name) {
  const page = await browser.page(baseUrl + '/');
  await loginInPage(browser, page, 'host');
  const run = expression => browser.evaluate(page, expression);
  const until = (expression, label) => browser.until(page, expression, label);
  const click = id => run(`document.getElementById(${JSON.stringify(id)}).click(); true`);
  const openLibrary = name =>
    run(`[...document.querySelectorAll('.library-home-card')].find(button =>
      button.querySelector('.library-home-title')?.textContent === ${JSON.stringify(name)}).click(); true`);
  const listed = title =>
    `[...document.querySelectorAll('#library .library-title')].some(button =>
      button.textContent === ${JSON.stringify(title)})`;
  const hasResult = title =>
    `Boolean(${uploadRow(title)}?.closest('#room-upload-saves-list') &&
      /^Saved to /.test(${uploadRow(title)}.querySelector('.room-upload-item-meta')?.textContent || ''))`;
  const counts = () => run('({ targets: uploadTrace.targets, browse: uploadTrace.browse.slice() })');
  const reset = () => run('uploadTrace.targets = 0; uploadTrace.browse.length = 0; true');
  const destination = { server: 'uploads:uploads', section: 'saved' };
  const directTitle = 'First existing title ' + name;
  const queueTitle = 'Queue fixture ' + name;
  const navigationTitle = 'Navigation fixture ' + name;

  await run(`(async () => {
    const room = await transport.call('rooms.create', { args: { name: 'Library Upload Fixture' } });
    await selectRoom(room.id);
  })()`);
  await until('state?.durable && state?.canUploadFiles', 'Room available for library uploads');
  await click('section-tab-media');
  await until('document.querySelectorAll(".library-home-card[data-section]").length === 2', 'All sources listed');
  await openLibrary('Uploads');
  await until('!!document.getElementById("library-upload-open")', 'Empty managed library');

  await run(`(() => {
    const trace = window.uploadTrace = { targets: 0, browse: [] };
    const originalFetch = window.fetch;
    window.fetch = async (input, ...args) => {
      if (String(input).endsWith('/api/watch/library/uploads/targets')) trace.targets++;
      if (trace.hold && String(input).endsWith('/complete')) {
        await new Promise(resolve => { trace.release = resolve; });
      }
      return originalFetch(input, ...args);
    };
    const originalCall = transport.call;
    transport.call = function(op, input, ...args) {
      if (op === 'library.browse') trace.browse.push({ server: input.args.server, section: input.args.section });
      return originalCall.call(this, op, input, ...args);
    };
  })()`);

  await click('library-upload-open');
  await until('uploadTrace.targets === 1 && document.getElementById("room-uploads-dialog").open', 'Direct dialog open');
  assert.equal(await run('document.activeElement?.id'), 'room-upload-title-input');
  const quotaBefore = await run('document.getElementById("room-uploads-limits").textContent');
  await reset();
  await selectFileInUploadDialog(browser, page, directTitle + '.mp4', variant(bytes));
  await until(hasResult(directTitle) + ' && ' + listed(directTitle), 'Direct upload visible');
  assert.deepEqual(await counts(), { targets: 1, browse: [destination] });
  assert.notEqual(await run('document.getElementById("room-uploads-limits").textContent'), quotaBefore);
  await click('room-uploads-close');
  await until('document.activeElement?.id === "library-upload-open"', 'Direct dialog returns focus to its opener');

  await click('section-tab-queue');
  await selectFilesInUploadDialog(browser, page, [[queueTitle + '.mp4', variant(bytes)]], 'queue-content');
  await until(
    `document.getElementById('room-upload-staged-name').textContent === ${JSON.stringify(queueTitle + '.mp4')} &&
      [...document.getElementById('room-upload-dest-select').options].some(option => option.value === 'uploads:uploads::saved')`,
    'Queue dialog lists the writable destination',
  );
  // Holding /complete is too late for a streamable video: it can already be
  // playing. Hold just the first chunk so the pending state is observable.
  await run(`(() => {
    const select = document.getElementById('room-upload-dest-select');
    select.value = 'uploads:uploads::saved';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function(body) {
      if (!(body instanceof Blob)) return send.call(this, body);
      XMLHttpRequest.prototype.send = send;
      uploadTrace.release = () => send.call(this, body);
    };
  })()`);
  await reset();
  await click('room-upload-staged-submit');
  // Asked for while it waits: it is queued as soon as the server has it.
  await until(`!!${uploadRow(queueTitle)}`, 'Queued upload row');
  await run(`${uploadRow(queueTitle)}.querySelector('button[data-action="queue"]').click(); true`);
  await until(
    `typeof uploadTrace.release === 'function' && [...document.querySelectorAll('.queue-entry')]
      .some(row => row.textContent.includes(${JSON.stringify(queueTitle)}) && row.textContent.includes('Uploading'))`,
    'Queue shows the accepted upload before server verification',
  );
  // While uploading in queue, Play now on the pending row must be disabled (not playable yet).
  assert.ok(
    await run(`[...document.querySelectorAll('.queue-entry')].some(row => {
      if (!row.textContent.includes(${JSON.stringify(queueTitle)})) return false;
      const playBtn = row.querySelector('button[data-action="play"], .queue-play-now');
      return !playBtn || playBtn.disabled;
    })`),
    'Pending uploading queue entry cannot be played before ready',
  );
  await run('uploadTrace.release(); true');
  await until(hasResult(queueTitle) + ' && ' + listed(queueTitle), 'Queue upload updates Media listing');
  assert.deepEqual(await counts(), { targets: 1, browse: [destination] });
  await click('room-uploads-close');
  await click('section-tab-media');

  await click('library-upload-open');
  await run('uploadTrace.hold = true; delete uploadTrace.release; true');
  await selectFileInUploadDialog(browser, page, navigationTitle + '.mp4', variant(bytes));
  await until('typeof uploadTrace.release === "function"', 'Upload waiting for verification');
  await click('library-home');
  await openLibrary('Second films');
  await until(listed('Second existing title'), 'Other library on another server');
  await reset();
  await run(
    `uploadTrace.otherTile = document.querySelector('#library .library-tile'); uploadTrace.hold = false; uploadTrace.release(); true`,
  );
  await until(hasResult(navigationTitle) + ' && uploadTrace.targets === 1', 'Upload completes away from destination');
  assert.deepEqual(await counts(), { targets: 1, browse: [] });
  assert.ok(await run(`uploadTrace.otherTile === document.querySelector('#library .library-tile')`));
  await click('room-uploads-close');
  await click('library-home');
  await openLibrary('Uploads');
  await run(`(() => {
    const search = document.getElementById('search');
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(listed(navigationTitle), 'Returning to destination shows the completed upload');
  assert.deepEqual(await counts(), { targets: 1, browse: [destination] });

  const filterQuery = 'existing title ' + name;
  await run(`(() => {
    const search = document.getElementById('search');
    search.value = ${JSON.stringify(filterQuery)};
    search.dispatchEvent(new Event('input', { bubbles: true }));
    uploadTrace.hold = false;
  })()`);
  await until('document.querySelector(".library-count").textContent === "1 item"', 'Filtered listing ready');
  await run(`uploadTrace.filteredTile = document.querySelector('#library .library-tile'); true`);
  await click('library-upload-open');
  await reset();
  const filteredTitle = 'Filtered fixture ' + name;
  await selectFileInUploadDialog(browser, page, filteredTitle + '.mp4', variant(bytes));
  await until(
    hasResult(filteredTitle) + ' && document.querySelector(".library-count").textContent === "1 item"',
    'Filtered listing stays current after upload',
  );
  assert.deepEqual(await counts(), { targets: 1, browse: [destination] });
  assert.ok(
    await run(`uploadTrace.filteredTile === document.querySelector('#library .library-tile') &&
      document.getElementById('search').value === ${JSON.stringify(filterQuery)}`),
    'Unchanged listing retains its tile and search text',
  );

  await click('room-uploads-close');
  await click('library-home');
  const homeUpload = 'document.querySelector("[data-home-upload]")';
  await until(homeUpload + ' && !' + homeUpload + '.hidden', 'Empty managed library offers the Upload action');
  if (process.argv.includes('--capture-uploads')) {
    const output = path.join(EVIDENCE, 'managed-uploads');
    fs.mkdirSync(output, { recursive: true });
    const previousTheme = await run('document.documentElement.dataset.theme || ""');
    await browser.viewport(page, 1280, 900);
    await run('document.documentElement.dataset.theme = "dark"; true');
    await browser.screenshot(page, path.join(output, name + '-desktop-dark.png'));
    await browser.viewport(page, 390, 780);
    await run('document.documentElement.dataset.theme = "light"; true');
    await run(homeUpload + '.scrollIntoView({ block: "center" }); true');
    await browser.screenshot(page, path.join(output, name + '-phone-light.png'));
    await browser.viewport(page, 1280, 900);
    await run('document.documentElement.dataset.theme = ' + JSON.stringify(previousTheme) + '; true');
  }
  await run(homeUpload + '.focus(); ' + homeUpload + '.click(); true');
  await until('document.getElementById("room-uploads-dialog").open', 'Managed Uploads dialog open from the card');
  const managedTitle = 'Managed fixture ' + name;
  await selectFileInUploadDialog(browser, page, managedTitle + '.mp4', variant(bytes));
  await until(hasResult(managedTitle), 'Managed file saved');
  await click('room-uploads-close');
  await until('document.activeElement === ' + homeUpload, 'Focus returns to the card Upload button');
  await openLibrary('Uploads');
  await run(`(() => {
    const search = document.getElementById('search');
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(
    listed(managedTitle) + ' && !!document.getElementById("library-upload-open")',
    'Managed library and toolbar',
  );
  await run(`[...document.querySelectorAll('#library .library-title')].find(button =>
      button.textContent === ${JSON.stringify(managedTitle)}).click(); true`);
  try {
    await until('!!document.querySelector(".library-overview .library-play-now")', 'Managed video details');
  } catch (error) {
    const failure = await run('document.querySelector("#library-note").textContent');
    throw new Error(failure || error.message, { cause: error });
  }
  await run('document.querySelector(".library-overview .library-play-now").click(); true');
  // This tab uploaded it, so it plays its own file through UbuPlayer: its frames keep coming.
  await until(
    `Boolean(window.state?.format === 'local' && !window.playbackError &&
      decodedFrames() > (window.firstOwnFrames ??= decodedFrames()) + 24)`,
    'Saved upload decodes in the room from its own file',
  );

  // Room-scoped managed upload, promotion with inline confirmation, URL draft/focus preservation across room updates,
  // YouTube link paste hiding retention controls, and disabled web link explanation.
  const roomOnlyTitle = 'Room only smoke ' + name;
  await click('section-tab-queue');
  await click('queue-upload-open');
  await until('document.getElementById("room-uploads-dialog").open', 'Uploads dialog open for room-scoped test');
  await run(`(() => {
    const select = document.getElementById('room-upload-dest-select');
    select.value = 'room';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await selectFileInUploadDialog(browser, page, roomOnlyTitle + '.mp4', variant(bytes));
  await until(
    `[...document.querySelectorAll('#room-upload-list .room-upload-item-title')]
      .some(node => node.textContent === ${JSON.stringify(roomOnlyTitle)})`,
    'Room-only managed upload appears in Uploaded to this room',
  );

  // Preserve URL draft & focus while a background room update fires (e.g., toggling autoplay).
  const ytUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
  await run(`(() => {
    const input = document.getElementById('room-upload-url-input');
    input.focus();
    input.value = ${JSON.stringify(ytUrl)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(
    `!document.getElementById('room-upload-url-panel').hidden &&
     document.getElementById('room-upload-dropzone').hidden &&
     document.getElementById('room-upload-dest').hidden`,
    'Pasting a YouTube link hides upload retention/dropzone controls',
  );
  // Trigger a room state update while URL input has focus & draft -> focus and draft remain intact.
  await run(
    `void transport.call('room.command', { args: { room: state.id, epoch: state.epoch, action: 'media.autoplay.set', args: { enabled: true } } }); true`,
  );
  await pause(150);
  assert.equal(await run('document.activeElement?.id'), 'room-upload-url-input');
  assert.equal(await run('document.getElementById("room-upload-url-input").value'), ytUrl);

  // Paste non-YouTube web link -> explains web link fetching is disabled without starting any fetch job.
  await run(`(() => {
    const input = document.getElementById('room-upload-url-input');
    input.value = 'https://cdn.example.org/sample.mp4';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(
    `!document.getElementById('room-upload-url-panel').hidden &&
     /disabled|unavailable/i.test(document.getElementById('room-upload-url-status').textContent) &&
     !document.querySelector('#room-upload-url-actions [data-action="web-fetch"]')`,
    'Disabled web link shows explanation without fetch button',
  );
  assert.equal(await run('document.querySelectorAll("#room-upload-jobs-list .room-upload-item").length'), 0);
  await click('room-upload-url-clear');

  // A live upload list must not move the target or retain consent after cancellation.
  const promote = `${uploadRow(roomOnlyTitle)}.querySelector('[data-action="promote"]')`;
  const bounds = () => run(`JSON.stringify(${promote}.getBoundingClientRect())`);
  await run(`${promote}.focus(); true`);
  const initial = await bounds();
  await browser.key(page, 'Enter');
  await until('document.getElementById("room-confirm-dialog").open', 'Sharing requires separate confirmation');
  assert.equal(await bounds(), initial, 'Requesting consent leaves the upload actions stationary');
  await browser.key(page, 'Escape');
  await until(`document.activeElement === ${promote}`, 'Cancel restores the selected upload action');
  assert.equal(await bounds(), initial, 'Cancelling leaves the original target in place');
  await browser.key(page, 'Enter');
  await until('document.getElementById("room-confirm-dialog").open', 'Reopening requires fresh consent');
  await click('room-confirm-yes');
  await until(
    `![...document.querySelectorAll('#room-upload-list .room-upload-item-title')]
      .some(node => node.textContent === ${JSON.stringify(roomOnlyTitle)})`,
    'Promoted room upload leaves temporary room list',
  );
  await click('room-uploads-close');
  await click('section-tab-media');
  await click('library-home');
  await openLibrary('Uploads');
  await run(`(() => {
    const search = document.getElementById('search');
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(listed(roomOnlyTitle), 'Promoted room upload appears in shared Uploads library');

  // Enter must land on a safe action when the inline warning replaces Delete upload.
  await run(`[...document.querySelectorAll('#library .library-title')].find(button =>
    button.textContent === ${JSON.stringify(roomOnlyTitle)}).click(); true`);
  await until('!!document.getElementById("library-detail-delete")', 'Promoted upload offers deletion');
  await run('document.getElementById("library-detail-delete").focus(); true');
  await browser.key(page, 'Enter');
  await browser.key(page, 'Enter');
  assert.equal(await run('document.activeElement.id'), 'library-detail-delete', 'Enter cancels and restores focus');
  await browser.key(page, 'Enter');
  await browser.key(page, 'Tab');
  assert.equal(await run('document.activeElement.dataset.action'), 'confirm-delete');
  await browser.key(page, 'Enter');
  await until(`(${listed(managedTitle)}) && !(${listed(roomOnlyTitle)})`, 'Only the confirmed upload was deleted');
}

async function waitForPartWithFullChunk(uploadDir, minBytes, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(uploadDir)) {
      for (const name of fs.readdirSync(uploadDir)) {
        if (!name.endsWith('.part')) continue;
        const full = path.join(uploadDir, name);
        try {
          const stat = fs.statSync(full);
          if (stat.size >= minBytes) return { name, full, size: stat.size };
        } catch {}
      }
    }
    await pause(40);
  }
  throw new Error(`Timed out waiting for .part file >= ${minBytes} bytes`);
}

async function checkArrivingSeek(app, roomId, host, hp, viewer, vp, bytes, pace) {
  const room = app.watch.rooms.get(roomId);
  const run = script => host.evaluate(hp, script);
  await run('document.getElementById("queue-upload-open").click()');
  await host.until(hp, 'document.getElementById("room-uploads-dialog").open', 'upload dialog');
  await selectFileInUploadDialog(host, hp, 'arriving.mp4', bytes);
  const play = 'document.querySelector(\'#room-upload-list button[data-action="play"]:enabled\')';
  await host.until(hp, '!!' + play, 'playable upload', 30000);
  await run(play + '.click()');
  const playing = ' !surface.paused() && !window.playbackError && decodedFrames() > 0 && surface.currentTime()';
  const together = async at => {
    const condition = playing + ' > ' + at + ' && surface.currentTime() < ' + (at + 5);
    await Promise.all([
      host.until(hp, condition, 'host playing', 20000),
      viewer.until(vp, condition, 'viewer playing', 20000),
    ]);
    const [a, b] = await Promise.all([run('surface.currentTime()'), viewer.evaluate(vp, 'surface.currentTime()')]);
    assert.ok(Math.abs(a - b) < 1, 'viewer times ' + [a, b]);
  };
  await together(1);
  assert.notEqual(await viewer.evaluate(vp, 'state.format'), 'local');
  const ingest = room.media.ingest;
  assert.ok(ingest?.live && ingest.stretchStart(30) > ingest.file.coveredEnd(0), 'seek must cross a gap');
  const seek = seconds => run(`execute({action:'media.seek.absolute',args:{seconds:${seconds}}}).then(()=>true)`);
  if (pace.drop) {
    const both = fn => Promise.all([fn(host, hp), fn(viewer, vp)]);
    const holds = [];
    let held = false;
    // Observe actual player transitions independently of the server's hold flag.
    await both((browser, page) =>
      browser.evaluate(
        page,
        `(() => {
          window.transitions = [];
          window.monitor = setInterval(() => {
            const time = surface.currentTime();
            if (time < 30.25 || time >= 39.5) return;
            const paused = surface.paused();
            if (paused !== transitions.at(-1)?.paused)
              transitions.push({paused, time, at: Date.now(), frames: decodedFrames()});
          }, 50);
        })()`,
      ),
    );
    const timer = setInterval(() => {
      if (!!room.ingestHold === held) return;
      held = !!room.ingestHold;
      holds.push({ held, position: room.position });
      if (holds.length === 2) pace.multiplier = 0.25;
    }, 10);
    try {
      await seek(30);
      await both((browser, page) =>
        browser.until(
          page,
          'state.ingest?.holding && surface.paused() && transitions.length >= 2',
          'both players stopped at the new frontier',
          20000,
        ),
      );
      const position = room.position;
      assert.ok(position > 30 && position < 38);
      // Stay slow for multiple rate samples, even after the three-second lead rebuilds.
      await pause(6000);
      assert.ok(room.ingestHold && room.position === position, 'one uninterrupted hold');
      assert.ok(ingest.playableUntil(position) >= position + 3 && ingest.waitSeconds(position) > 0);
      pace.multiplier = 1.7;
      await together(position + 0.5);
      await together(39);
      await both(async (browser, page) => {
        assert.ok(
          await browser.evaluate(page, 'decodedFrames() > transitions[2]?.frames + 24'),
          'decoded at least another second after recovery',
        );
      });
      const traces = await both(async (browser, page) =>
        JSON.parse(await browser.evaluate(page, 'clearInterval(monitor); JSON.stringify(transitions)')),
      );
      console.log('Room holds', holds, 'player transitions', traces);
      assert.deepEqual(
        holds.map(h => h.held),
        [true, false, true, false],
      );
      for (const trace of traces) {
        assert.deepEqual(
          trace.map(t => t.paused),
          [false, true, false],
        );
        assert.ok(Math.abs(trace[1].time - position) < 0.5 && Math.abs(trace[2].time - position) < 0.5);
        assert.ok(trace[1].frames > trace[0].frames, 'decoded before the second hold');
      }
      for (let i = 0; i < 3; i++) assert.ok(Math.abs(traces[0][i].at - traces[1][i].at) < 500);
      await viewer.until(vp, '!state.ingest', 'upload verified', 40000);
      assert.ok(ingest.complete);
      assert.equal(app.roomUploads.list(roomId).uploads.length, 1);
      assert.equal(room.viewers.size, 2);
      return;
    } finally {
      clearInterval(timer);
    }
  }
  for (const arriving of [true, false]) {
    if (!arriving) {
      await viewer.until(vp, '!state.ingest', 'upload verified', 40000);
      assert.ok(ingest.complete);
      assert.equal(app.roomUploads.list(roomId).uploads.length, 1);
      await seek(0);
      await together(1);
    }
    // A paused frame can reach the compositor well before the room starts moving again.
    await viewer.evaluate(
      vp,
      `(() => {
      window.targetFrame = null;
      window.movingFrame = null;
      video.requestVideoFrameCallback(function frame(now, meta) {
        if (meta.mediaTime >= 29.96) window.targetFrame ??= {at: Date.now(), time: meta.mediaTime};
        if (window.targetFrame && meta.mediaTime > targetFrame.time && !video.paused) window.movingFrame = Date.now();
        else video.requestVideoFrameCallback(frame);
      });
    })()`,
    );
    // Both browser processes and the server share this machine's wall clock.
    const marks = arriving ? {} : { first: 0, target: 0, ready: 0 };
    const start = Date.now();
    const stop = ingest.file.subscribe(() => {
      const ms = Date.now() - start;
      if (ingest.stretchEnd(30) > ingest.stretchStart(30)) marks.first ??= ms;
      if (ingest.playableUntil(30) > 30) marks.target ??= ms;
      if (ingest.canPlayFrom(30)) marks.ready ??= ms;
    });
    const timer = setInterval(() => {
      const ms = Date.now() - start;
      if (room.ingestHold) marks.hold ??= ms;
      if (marks.hold !== undefined && !room.ingestHold) marks.release ??= ms;
      if (room.position >= 29.9 && !room.initialGate && !room.state.paused) marks.gateOpen ??= ms;
    }, 10);
    try {
      await seek(30);
      await viewer.until(vp, '!!window.movingFrame', 'streamed frames advancing at 0:30', 20000);
      const frame = JSON.parse(await viewer.evaluate(vp, 'JSON.stringify({...targetFrame,movingFrame})'));
      marks.frame = frame.at - start;
      marks.moving = frame.movingFrame - start;
      await together(31);
      console.log(arriving ? 'Arriving' : 'Verified', 'ms from seek', JSON.stringify(marks), 'frame PTS', frame.time);
      assert.ok(Math.abs(frame.time - 30) < 0.05, 'presented the target frame');
      assert.ok(marks.gateOpen <= marks.moving, 'shared gate opened before playback advanced');
      assert.equal(room.viewers.size, 2);
      assert.equal(marks.release !== undefined, arriving);
      if (arriving) {
        assert.ok(marks.first <= marks.target && marks.target <= marks.ready && marks.ready <= marks.release);
        assert.ok(ingest.live && ingest.file.ranges.length > 1, 'resumed before backfill');
      }
    } finally {
      clearInterval(timer);
      stop();
    }
  }
}

async function checkOffline(browser, app, config) {
  // localhost is a trusted service worker origin even without a trusted test certificate.
  const server = require('node:http').createServer((req, res) => app.server.emit('request', req, res));
  server.on('upgrade', (...args) => app.server.emit('upgrade', ...args));
  const listen = port => new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  await listen(0);
  const port = server.address().port;
  const url = 'http://localhost:' + port + '/';
  config.publicUrl = new URL(url).origin;
  let page;
  const run = expression => browser.evaluate(page, expression);
  const until = (expression, label, timeout) => browser.until(page, expression, label, timeout);
  const ready = selector =>
    `${dom.shown(selector)} && ${dom.enabled(selector)} && !${dom.q(selector)}.closest("[inert]")`;
  const activate = async selector => {
    const button = dom.q(selector);
    await until(ready(selector), selector + ' visible and enabled');
    await run(button + '.focus(); true');
    assert.equal(await run('document.activeElement === ' + button), true, selector + ' takes focus');
    await browser.key(page, 'Enter');
  };
  const openOffline = async () => {
    // Drop the online document and take the entire origin down, including service worker requests.
    server.close();
    server.closeAllConnections();
    await run('location.replace("about:blank"); true');
    await until('location.href === "about:blank"', 'App closed');
    page = await browser.page(url);
  };
  try {
    page = await browser.page(url);
    await until('!!navigator.serviceWorker.controller', 'Service worker controls the signed-out app');
    await openOffline();
    await until(ready('#auth-retry'), 'Offline recovery without a saved catalog');
    await listen(port);
    await activate('#auth-retry');
    await until(dom.shown('#welcome'), 'Retry returns to sign-in');
    await loginInPage(browser, page, 'host');
    await until('!!navigator.serviceWorker.controller', 'Service worker controls the app');
    await browser.viewport(page, 1280, 900);
    await activate('.library-home-card[data-section="second-films"]');
    await activate('#library .library-title');
    await activate('.library-detail-download');
    if (await run('!!document.querySelector(".download-storage-prompt")'))
      await activate('.download-storage-prompt-actions button:last-child');
    await activate('#download-options-submit');
    const play = '[...document.querySelectorAll("#downloads-list button")].find(b => b.textContent === "Play")';
    await until('!!' + play, 'Movie saved');
    await openOffline();
    await browser.viewport(page, 1280, 900);
    await until('document.body.classList.contains("offline-shell")', 'Offline shell');
    await browser.viewport(page, 390, 844);
    await until(dom.shown('#library-panel'), 'Saved media opens first');
    await activate('#section-tab-queue');
    await until(
      `document.querySelector('#queue-empty-screen').innerText.includes('Queue needs a connection')`,
      'Offline queue explains the connection requirement',
    );
    await activate('#queue-saved-media');
    await until(dom.shown('#library-panel'), 'Offline queue returns to saved media');
    await browser.viewport(page, 1280, 900);
    const downloads = '[data-downloads]';
    // Even fast startups must exercise the busy library's hidden but laid-out card.
    await until(dom.q(downloads) + '?.getClientRects().length', 'Downloads card laid out');
    await activate('#library-offline-info');
    await until(dom.shown('.library-offline-panel:popover-open'), 'Saved catalog details available offline');
    await browser.key(page, 'Escape');
    await until(dom.hidden('.library-offline-panel'), 'Saved catalog details dismissed');
    assert.equal(
      await run(`(() => {
        const parent = ${dom.q(downloads)}.parentElement;
        const visibility = parent.style.visibility;
        parent.style.visibility = "hidden";
        try { return ${ready(downloads)}; }
        finally { parent.style.visibility = visibility; }
      })()`),
      false,
      'A Downloads card hidden by its parent is not ready for keyboard activation',
    );
    await activate(downloads);
    await until(play + '?.getClientRects().length', 'Saved movie available');
    await run(play + '.focus(); true');
    await browser.key(page, 'Enter');
    const playing = 'window.state?.offlineLocal && !window.playbackError && !ubuplayer.paused';
    await until(playing + ' && ubuplayer.currentTime > 0.6 && decodedFrames() > 5', 'Local decoding');
    assert.equal(await run('document.getElementById("downloads-dialog-error").textContent'), '');
    await until('document.getElementById("duration").textContent === "0:16"', 'Movie duration');
    // A pointer click at the midpoint of this 16-second movie must seek immediately.
    const beforeSeek = await run('decodedFrames()');
    await browser.click(page, 'timeline');
    await until(
      playing +
        ` && decodedFrames() > ${beforeSeek + 4} && ubuplayer.currentTime >= 8 && ubuplayer.currentTime < 10
        && Number(document.getElementById("timeline").value) >= 7.9`,
      'Seek to 0:08',
      3500,
    );
    assert.equal(await run('document.getElementById("offline-reconnect").hidden'), true);
    const catalogTop = dom.q('#library-content') + '.getBoundingClientRect().top';
    const beforeReconnect = await run(catalogTop);
    await listen(port);
    await run('dispatchEvent(new Event("online"))');
    await until('document.getElementById("offline-reconnect")?.getClientRects().length', 'Reconnect offered');
    assert.ok(Math.abs((await run(catalogTop)) - beforeReconnect) <= 1, 'Reconnect keeps the saved catalog in place');
    const position = await run('ubuplayer.currentTime');
    const frames = await run('decodedFrames()');
    assert.ok(position >= 8, 'Still in the selected scene');
    await until(
      playing + ` && ubuplayer.currentTime > ${position + 1} && decodedFrames() > ${frames + 10}`,
      'Saved movie keeps playing after the server answers',
      4000,
    );
    await browser.click(page, 'offline-reconnect');
    await until('window.me && window.transport?.ready && !window.state?.offlineLocal', 'Viewer reconnected');
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function main() {
  ensureDevCert();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-upload-smoke-'));
  const uploadDir = path.join(tmpDir, 'room-uploads');
  const ffmpeg = findBundledTool('ffmpeg') || findOnPath('ffmpeg');
  const ffprobe = findBundledTool('ffprobe') || findOnPath('ffprobe') || findSiblingTool(ffmpeg, 'ffprobe');
  assert.ok(ffmpeg && ffprobe, 'ffmpeg and ffprobe are required to run room-upload-smoke');

  const featureMp4 = path.join(tmpDir, 'synthetic-feature.mp4');
  const multiChunkMp4 = path.join(tmpDir, 'multi-chunk.mp4');
  console.log('[1/10] Generating synthetic media...');
  const pace = { drop: process.argv.includes('--rate-drop'), multiplier: 1.7 };
  const arriving = pace.drop || process.argv.includes('--arriving-seek');
  if (arriving) makeSyntheticMp4(ffmpeg, featureMp4, 40, '1M', ['-g', '48']);
  else makeSyntheticMp4(ffmpeg, featureMp4, 16, '500k');
  if (!arriving) makeSyntheticMp4(ffmpeg, multiChunkMp4, 8, '4M');
  const featureBuf = fs.readFileSync(featureMp4);
  const multiChunkBuf = arriving ? null : fs.readFileSync(multiChunkMp4);
  if (!arriving) assert.ok(multiChunkBuf.length >= CHUNK_BYTES * 6, 'multi-chunk fixture must span several chunks');
  // Tight quota: holds multiChunkBuf (~3.9 MB) OR featureBuf (~1.1 MB), never both simultaneously.
  const maxTotalBytes = arriving
    ? featureBuf.length
    : Math.max(multiChunkBuf.length + 256 * 1024, Math.floor(multiChunkBuf.length + featureBuf.length * 0.5));
  console.log(
    `  feature=${featureBuf.length} bytes, multiChunk=${multiChunkBuf?.length ?? 0} bytes, quota=${maxTotalBytes} bytes`,
  );

  const cert = fs.readFileSync(certFile);
  const config = {
    cert,
    key: fs.readFileSync(keyFile),
    publicUrl: 'https://localhost:6768',
    ownerId: 'demo-host',
    guildId: 'guild',
    channels: ['commands'],
    demo: true,
    ffmpegPath: ffmpeg,
    ffprobePath: ffprobe,
    uploads: {
      enabled: true,
      maxFileBytes: maxTotalBytes,
      maxTotalBytes,
      expireHours: 24,
      chunkBytes: arriving ? undefined : CHUNK_BYTES,
      // Short idle timeout for smoke verification so abandoned partial cleanup completes within seconds.
      idlePartialMs: arriving ? undefined : 1200,
      directory: uploadDir,
    },
  };
  const libraryOnly = process.argv.includes('--library-only');
  const offline = process.argv.includes('--offline');
  if (offline)
    config.downloads = require('../server/downloads/settings').downloadSettings(
      { enabled: true },
      { dataDirectory: tmpDir },
    );
  if (libraryOnly || offline) {
    const directory = path.join(tmpDir, 'other-films');
    fs.mkdirSync(directory);
    fs.copyFileSync(featureMp4, path.join(directory, 'Second existing title.mp4'));
    config.sources = validateSources(
      [
        { id: 'uploads', type: 'uploads' },
        {
          id: 'folders',
          type: 'folders',
          libraries: [{ id: 'second-films', name: 'Second films', paths: [directory] }],
        },
      ],
      {
        dataDirectory: path.join(tmpDir, 'data'),
      },
    );
  }

  const app = createApp(config, { plexDemo: {} });
  app.access.connect({ isMember: () => true, refresh: async () => true, options: () => ({ available: true }) });

  // Pace chunk writes during cancel/tab-close phases so a full chunk lands while later chunks remain in flight.
  const origWriteChunk = app.roomUploads.writeChunk.bind(app.roomUploads);
  let chunkDelayMs = 45;
  app.roomUploads.writeChunk = async (...args) => {
    if (arriving) {
      const req = args[4];
      const rate = featureBuf.length / 40;
      args[4] = {
        headers: req.headers,
        async *[Symbol.asyncIterator]() {
          let due = Date.now();
          for await (const piece of req) {
            for (let i = 0; i < piece.length; i += 16384) {
              const part = piece.subarray(i, i + 16384);
              due += (part.length * 1000) / (rate * pace.multiplier);
              await pause(due - Date.now());
              yield part;
            }
          }
        },
      };
      return origWriteChunk(...args);
    }
    if (chunkDelayMs > 0) await pause(chunkDelayMs);
    return origWriteChunk(...args);
  };

  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'https://localhost:' + app.server.address().port;
  config.publicUrl = baseUrl;
  console.log(`[2/10] Server listening at ${baseUrl}`);

  let hostBrowser;
  let viewerBrowser;
  try {
    if (libraryOnly || offline) {
      const browsers = (process.argv.find(arg => arg.startsWith('--browsers='))?.slice(11) || 'chrome,firefox').split(
        ',',
      );
      for (const name of browsers) {
        hostBrowser = await playbackBrowser(name);
        if (offline) await checkOffline(hostBrowser, app, config);
        else await checkLibraryCompletion(hostBrowser, baseUrl, featureBuf, name);
        await hostBrowser.close();
        hostBrowser = null;
        console.log(`PASS: ${offline ? 'offline movie playback' : 'library upload completion'} (${name})`);
      }
      return;
    }
    const browserName = arriving && process.argv.includes('--firefox') ? 'firefox' : 'chrome';
    hostBrowser = await playbackBrowser(browserName);
    viewerBrowser = await playbackBrowser(browserName);

    let hostPage = await hostBrowser.page(baseUrl + '/');
    const viewerPage = await viewerBrowser.page(baseUrl + '/');
    await hostBrowser.viewport(hostPage, 1280, 900);
    await viewerBrowser.viewport(viewerPage, 1280, 900);

    console.log(`[3/10] Signing in Host and Viewer in two separate ${browserName} instances...`);
    await loginInPage(hostBrowser, hostPage, 'host');
    await loginInPage(viewerBrowser, viewerPage, 'guest');

    // Explicit continueWithoutHost: true for the host-leaves playback scenario; default host-leave behavior is unchanged.
    const roomA = await hostBrowser.evaluate(
      hostPage,
      `(async () => {
        const res = await window.transport.call('rooms.create', {
          args: {
            name: 'Upload Smoke Room A',
            visibility: 'public',
            permissions: { viewer: { playPause: true, seek: true, continueWithoutHost: true } },
          },
        });
        await window.selectRoom(res.id);
        return res.id;
      })()`,
    );
    await hostBrowser.until(
      hostPage,
      'Boolean(window.state && window.state.id === ' + JSON.stringify(roomA) + ')',
      'host in Room A',
    );

    await viewerBrowser.evaluate(viewerPage, `window.selectRoom(${JSON.stringify(roomA)})`);
    await viewerBrowser.until(
      viewerPage,
      'Boolean(window.state && window.state.id === ' + JSON.stringify(roomA) + ')',
      'viewer in Room A',
    );
    await hostBrowser.until(hostPage, 'window.state && window.state.viewers === 2', '2 viewers in Room A');
    console.log(`  Both viewers joined Room A (${roomA})`);
    if (arriving) {
      await checkArrivingSeek(app, roomA, hostBrowser, hostPage, viewerBrowser, viewerPage, featureBuf, pace);
      return;
    }

    // 1. Host-only UI visibility.
    const hostButtons = JSON.parse(
      await hostBrowser.evaluate(
        hostPage,
        `JSON.stringify({
          canUploadFiles: window.state?.canUploadFiles,
          headerHidden: document.getElementById('queue-upload-open')?.hidden,
          emptyHidden: document.getElementById('queue-empty-upload')?.hidden,
        })`,
      ),
    );
    const viewerButtons = JSON.parse(
      await viewerBrowser.evaluate(
        viewerPage,
        `JSON.stringify({
          canUploadFiles: window.state?.canUploadFiles,
          headerHidden: document.getElementById('queue-upload-open')?.hidden,
          emptyHidden: document.getElementById('queue-empty-upload')?.hidden,
        })`,
      ),
    );
    assert.deepEqual(hostButtons, { canUploadFiles: true, headerHidden: false, emptyHidden: false });
    assert.deepEqual(viewerButtons, { canUploadFiles: false, headerHidden: true, emptyHidden: true });
    await selectFilesInUploadDialog(viewerBrowser, viewerPage, [['restricted.mp4', featureBuf]], 'stage');
    assert.equal(
      await viewerBrowser.evaluate(viewerPage, 'document.getElementById("room-uploads-dialog").open'),
      false,
    );
    console.log('[4/10] Verified host-only upload buttons (host=visible, viewer=hidden)');

    // 2. Cancel mid-upload AFTER at least one full chunk lands.
    console.log('[5/10] Verifying Cancel cleanup after at least one full chunk lands...');
    await hostBrowser.evaluate(hostPage, `document.getElementById('queue-upload-open').click()`);
    await hostBrowser.until(
      hostPage,
      'document.getElementById("room-uploads-dialog")?.open === true',
      'upload dialog open',
    );
    await selectFileInUploadDialog(hostBrowser, hostPage, 'cancel-after-chunk.mp4', multiChunkBuf);

    const cancelPart = await waitForPartWithFullChunk(uploadDir, CHUNK_BYTES);
    const cancelRow = uploadRow('cancel-after-chunk');
    await hostBrowser.until(
      hostPage,
      `Number(${cancelRow}?.querySelector('progress')?.value) > 0`,
      'cancel progress visible',
    );
    assert.ok(cancelPart.size >= CHUNK_BYTES, 'at least one full chunk landed before cancel');
    await hostBrowser.evaluate(hostPage, `${cancelRow}.querySelector('button[data-action="dismiss"]').click()`);
    await hostBrowser.until(
      hostPage,
      `/cancelled/i.test(${cancelRow}?.querySelector('.room-upload-item-meta')?.textContent || '')`,
      'cancel UI state',
    );
    await pause(150);
    assert.deepEqual(
      fs.readdirSync(uploadDir).filter(f => f.endsWith('.part')),
      [],
      'cancel must delete .part file after full chunk',
    );
    assert.equal(app.roomUploads.usedBytes(), 0, 'cancel must free quota reservation');
    console.log(`  Cancel cleaned up after ${cancelPart.size} bytes landed (usedBytes=0)`);

    // 3. Close uploader tab mid-upload after a full chunk lands WITHOUT clicking Cancel ->
    //    server reaps .part and frees quota without restart, then next upload succeeds.
    console.log('[6/10] Verifying abandoned partial cleanup when uploader tab closes without Cancel...');
    await selectFileInUploadDialog(hostBrowser, hostPage, 'abandoned-tab-close.mp4', multiChunkBuf);
    const abandonedPart = await waitForPartWithFullChunk(uploadDir, CHUNK_BYTES);
    assert.ok(abandonedPart.size >= CHUNK_BYTES, 'at least one full chunk landed before closing uploader tab');
    assert.ok(app.roomUploads.usedBytes() >= multiChunkBuf.length, 'quota reserved for active partial');

    // Close the uploader browser without clicking Cancel!
    await hostBrowser.close();
    hostBrowser = null;
    console.log(
      `  Closed uploader browser mid-upload (${abandonedPart.size} bytes landed, usedBytes=${app.roomUploads.usedBytes()})`,
    );

    // Wait for server background sweep (no restart!) to remove the abandoned .part and free quota.
    const reapDeadline = Date.now() + 8000;
    while (Date.now() < reapDeadline && (fs.existsSync(abandonedPart.full) || app.roomUploads.usedBytes() > 0)) {
      await pause(100);
    }
    assert.equal(fs.existsSync(abandonedPart.full), false, 'server must remove abandoned .part without restart');
    assert.equal(app.roomUploads.usedBytes(), 0, 'server must free abandoned quota reservation without restart');
    console.log('  Server reaped abandoned .part and freed quota (usedBytes=0) without restart');

    // Reopen Host browser, rejoin Room A, and confirm a subsequent upload succeeds!
    chunkDelayMs = 0;
    hostBrowser = await playbackBrowser('chrome');
    hostPage = await hostBrowser.page(baseUrl + '/');
    await hostBrowser.viewport(hostPage, 1280, 900);
    await loginInPage(hostBrowser, hostPage, 'host');
    await hostBrowser.evaluate(hostPage, `window.selectRoom(${JSON.stringify(roomA)})`);
    await hostBrowser.until(
      hostPage,
      'Boolean(window.state && window.state.id === ' + JSON.stringify(roomA) + ' && window.state.viewers === 2)',
      'host rejoined Room A',
    );

    // 4. Upload 16s synthetic MP4, verify, and play with 2 viewers.
    console.log('[7/10] Uploading 16s synthetic MP4 after quota reclaim...');
    await selectFilesInUploadDialog(hostBrowser, hostPage, [['synthetic-feature.mp4', featureBuf]], 'stage');
    await hostBrowser.until(
      hostPage,
      'document.getElementById("room-uploads-dialog").open && document.getElementById("room-upload-staged-name").textContent === "synthetic-feature.mp4"',
      'a drop on the player opens a draft',
    );
    assert.equal(
      await hostBrowser.evaluate(hostPage, 'document.querySelectorAll("#room-upload-list .room-upload-item").length'),
      0,
    );
    await hostBrowser.evaluate(hostPage, `document.getElementById('room-upload-staged-submit').click()`);
    const featureRow = uploadRow('synthetic-feature');
    await hostBrowser.until(
      hostPage,
      `document.querySelectorAll('#room-upload-list .room-upload-item').length === 1 && /Expires/.test(${featureRow}?.querySelector('.room-upload-item-meta')?.textContent || '')`,
      'verified file listed',
      30000,
    );
    const uploadedMeta = JSON.parse(
      await hostBrowser.evaluate(
        hostPage,
        `(() => {
          const row = ${featureRow};
          return JSON.stringify({
            id: row.dataset.uploadId,
            title: row.querySelector('.room-upload-item-title')?.textContent,
            meta: row.querySelector('.room-upload-item-meta')?.textContent,
          });
        })()`,
      ),
    );
    assert.equal(uploadedMeta.title, 'synthetic-feature');
    console.log('  Verified upload listed:', uploadedMeta);

    console.log('[8/10] Clicking Play now and verifying 2-viewer synchronized playback...');
    await hostBrowser.evaluate(hostPage, `${featureRow}.querySelector('button[data-action="play"]').click()`);
    await hostBrowser.until(hostPage, `!document.getElementById('room-uploads-dialog').open`, 'dialog closed');

    const playingExpr = `Boolean(
      window.video &&
      window.video.readyState >= 2 &&
      !window.video.paused &&
      window.video.currentTime > 1.2 &&
      !window.playbackError &&
      (typeof window.decodedFrames === 'function' ? window.decodedFrames() > 0 : true)
    )`;
    // The uploader plays the file it sent through UbuPlayer, not the <video> element: its frames keep coming.
    const playingOwnFileExpr = `Boolean(
      window.state?.format === 'local' && !window.playbackError &&
      decodedFrames() > (window.firstOwnFrames ??= decodedFrames()) + 24
    )`;
    await Promise.all([
      hostBrowser.until(hostPage, playingOwnFileExpr, 'host plays its own file', 25000),
      viewerBrowser.until(viewerPage, playingExpr, 'viewer decoding & playing', 25000),
    ]);
    assert.notEqual(await viewerBrowser.evaluate(viewerPage, 'window.state?.format'), 'local');
    console.log('  Uploader plays its own file locally; the viewer streams from the room');

    // Close uploader tab completely -> remaining viewer continues (explicit continueWithoutHost: true), seeks, and finishes!
    console.log('[9/10] Closing uploader browser; verifying other viewer continues, seeks, and finishes...');
    await hostBrowser.close();
    hostBrowser = null;
    await pause(1500);

    const afterHostClose = JSON.parse(
      await viewerBrowser.evaluate(
        viewerPage,
        `JSON.stringify({
          viewers: window.state?.viewers,
          paused: window.video.paused,
          time: Number(window.video.currentTime.toFixed(2)),
          error: window.playbackError || null,
        })`,
      ),
    );
    console.log('  Viewer after uploader closed:', afterHostClose);
    assert.equal(afterHostClose.paused, false, 'viewer must continue playing with continueWithoutHost: true');
    assert.equal(afterHostClose.error, null);

    await viewerBrowser.evaluate(
      viewerPage,
      // Leave enough playing samples after the seek for verified completion (sampled once per second).
      `window.execute({ action: 'media.seek.absolute', args: { seconds: 9.5 } })`,
    );
    await viewerBrowser.until(
      viewerPage,
      `window.video.currentTime >= 9.0 && !window.video.paused && !window.playbackError`,
      'viewer seeked to ~9.5s',
      10000,
    );
    const afterSeekTime = await viewerBrowser.evaluate(viewerPage, 'Number(window.video.currentTime.toFixed(2))');
    console.log(`  Viewer seeked cleanly to ${afterSeekTime}s; waiting for completion...`);

    await viewerBrowser.until(
      viewerPage,
      `Boolean(window.state?.queueSummary?.historyCount >= 1 && !window.playbackError)`,
      'viewer finished video',
      15000,
    );
    const finishedState = JSON.parse(
      await viewerBrowser.evaluate(
        viewerPage,
        `(async () => {
          const hist = await window.transport.call('room.history', { roomId: ${JSON.stringify(roomA)}, args: { limit: 10 } });
          return JSON.stringify({
            mediaId: window.state?.mediaId || null,
            historyCount: window.state?.queueSummary?.historyCount || 0,
            lastOutcome: hist.items?.[0]?.outcome || null,
            lastTitle: hist.items?.[0]?.title || null,
            error: window.playbackError || null,
          });
        })()`,
      ),
    );
    console.log('  Viewer finished cleanly:', finishedState);
    assert.equal(finishedState.error, null);
    assert.equal(finishedState.historyCount, 1);
    assert.equal(finishedState.lastOutcome, 'completed');
    assert.equal(finishedState.lastTitle, 'synthetic-feature');

    // 5. Cross-room isolation and room-close cleanup.
    console.log('[10/10] Verifying Room B isolation and Room A close cleanup...');
    const roomBIsolation = JSON.parse(
      await viewerBrowser.evaluate(
        viewerPage,
        `(async () => {
          const created = await window.transport.call('rooms.create', {
            args: { name: 'Upload Smoke Room B', visibility: 'public' },
          });
          const roomB = created.id;
          const headers = window.me?.csrf ? { 'X-CSRF-Token': window.me.csrf } : {};
          const listRes = await fetch('/api/watch/rooms/' + roomB + '/uploads');
          const listJson = await listRes.json();
          const delRes = await fetch('/api/watch/rooms/' + roomB + '/uploads/' + ${JSON.stringify(uploadedMeta.id)}, {
            method: 'DELETE',
            headers,
          });
          let queueStatus = 200;
          try {
            await window.transport.call('room.queue.command', {
              roomId: roomB,
              args: {
                action: 'add',
                expectedRevision: 0,
                item: {
                  id: ${JSON.stringify(uploadedMeta.id)},
                  mediaId: ${JSON.stringify(uploadedMeta.id)},
                  serverId: ${JSON.stringify('room-upload:' + roomA)},
                  type: 'movie',
                  title: 'cross-room-attempt',
                },
              },
            });
          } catch (err) {
            queueStatus = err.status || 403;
          }
          return JSON.stringify({
            roomB,
            listStatus: listRes.status,
            listCount: (listJson.uploads || []).length,
            delStatus: delRes.status,
            queueStatus,
          });
        })()`,
      ),
    );
    console.log('  Room B isolation:', roomBIsolation);
    assert.equal(roomBIsolation.listStatus, 200);
    assert.equal(roomBIsolation.listCount, 0);
    assert.equal(roomBIsolation.delStatus, 404);
    assert.equal(roomBIsolation.queueStatus, 403);

    await app.watch.remove(roomA, false);
    await pause(150);
    const remainingFiles = fs.readdirSync(uploadDir).filter(f => f !== 'index.json');
    assert.deepEqual(remainingFiles, [], 'closing Room A must delete uploaded files from disk');
    console.log('  Room A closed -> uploaded file deleted from disk.');
    console.log('PASS: room-upload-smoke');
  } finally {
    if (hostBrowser) await hostBrowser.close().catch(() => {});
    if (viewerBrowser) await viewerBrowser.close().catch(() => {});
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error('FAIL: room-upload-smoke:', err);
  process.exit(1);
});
