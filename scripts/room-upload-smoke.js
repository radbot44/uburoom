/* Two-viewer Chrome E2E verification for host-only room file uploads using synthetic media.
 * Usage: node scripts/room-upload-smoke.js
 *
 * Covers:
 *  1. Host-only upload button visibility (visible to host, hidden to viewer).
 *  2. Mid-upload Cancel after at least one full chunk lands -> .part deleted, quota freed.
 *  3. Uploader tab closed mid-upload after at least one full chunk lands (without Cancel) ->
 *     server background sweep removes .part and frees quota without restart, then next upload succeeds.
 *  4. Full upload -> ffprobe verification -> Play now -> 2-viewer synchronized decoding ->
 *     uploader tab closed (with explicit continueWithoutHost: true on the room; default host-leave
 *     behavior is unchanged) -> remaining viewer continues, seeks, and finishes cleanly.
 *  5. Cross-room isolation (Room B cannot list, delete, or queue Room A's upload) and room-close cleanup.
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { createApp } = require('../server/app');
const { findBundledTool, findOnPath, findSiblingTool } = require('../server/media-tools');
const { playbackBrowser, pause } = require('./lib/playback-browser');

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

function makeSyntheticMp4(ffmpeg, file, durationSec, bitrate) {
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

async function selectFileInUploadDialog(browser, page, fileName, buffer) {
  const b64 = buffer.toString('base64');
  await browser.evaluate(
    page,
    `(() => {
      const bin = atob(${JSON.stringify(b64)});
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      const dt = new DataTransfer();
      dt.items.add(new File([arr], ${JSON.stringify(fileName)}, { type: 'video/mp4' }));
      const input = document.getElementById('room-upload-input');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`,
  );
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
  makeSyntheticMp4(ffmpeg, featureMp4, 16, '500k');
  makeSyntheticMp4(ffmpeg, multiChunkMp4, 8, '4M');
  const featureBuf = fs.readFileSync(featureMp4);
  const multiChunkBuf = fs.readFileSync(multiChunkMp4);
  assert.ok(multiChunkBuf.length >= CHUNK_BYTES * 6, 'multi-chunk fixture must span several chunks');
  // Tight quota: holds multiChunkBuf (~3.9 MB) OR featureBuf (~1.1 MB), never both simultaneously.
  const maxTotalBytes = Math.max(
    multiChunkBuf.length + 256 * 1024,
    Math.floor(multiChunkBuf.length + featureBuf.length * 0.5),
  );
  console.log(
    `  feature=${featureBuf.length} bytes, multiChunk=${multiChunkBuf.length} bytes, quota=${maxTotalBytes} bytes`,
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
      chunkBytes: CHUNK_BYTES,
      // Short idle timeout for smoke verification so abandoned partial cleanup completes within seconds.
      idlePartialMs: 1200,
      directory: uploadDir,
    },
  };

  const app = createApp(config, { plexDemo: {} });
  app.access.connect({ isMember: () => true, refresh: async () => true, options: () => ({ available: true }) });

  // Pace chunk writes during cancel/tab-close phases so a full chunk lands while later chunks remain in flight.
  const origWriteChunk = app.roomUploads.writeChunk.bind(app.roomUploads);
  let chunkDelayMs = 45;
  app.roomUploads.writeChunk = async (...args) => {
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
    hostBrowser = await playbackBrowser('chrome');
    viewerBrowser = await playbackBrowser('chrome');

    let hostPage = await hostBrowser.page(baseUrl + '/');
    const viewerPage = await viewerBrowser.page(baseUrl + '/');
    await hostBrowser.viewport(hostPage, 1280, 900);
    await viewerBrowser.viewport(viewerPage, 1280, 900);

    console.log('[3/10] Signing in Host and Viewer in two separate Chrome instances...');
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
    await hostBrowser.until(
      hostPage,
      `!document.getElementById('room-upload-active').hidden && Number(document.getElementById('room-upload-progress').value) > 0`,
      'cancel progress visible',
    );
    assert.ok(cancelPart.size >= CHUNK_BYTES, 'at least one full chunk landed before cancel');
    await hostBrowser.evaluate(hostPage, `document.getElementById('room-upload-cancel').click()`);
    await hostBrowser.until(
      hostPage,
      `document.getElementById('room-upload-active').hidden && /cancelled/i.test(document.getElementById('room-upload-error').textContent || '')`,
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
    await hostBrowser.evaluate(hostPage, `document.getElementById('queue-upload-open').click()`);
    await hostBrowser.until(
      hostPage,
      'document.getElementById("room-uploads-dialog")?.open === true',
      'upload dialog reopened',
    );
    await selectFileInUploadDialog(hostBrowser, hostPage, 'synthetic-feature.mp4', featureBuf);
    await hostBrowser.until(
      hostPage,
      `document.querySelectorAll('#room-upload-list .room-upload-item').length === 1`,
      'verified file listed',
      30000,
    );
    const uploadedMeta = JSON.parse(
      await hostBrowser.evaluate(
        hostPage,
        `(() => {
          const row = document.querySelector('#room-upload-list .room-upload-item');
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
    await hostBrowser.evaluate(
      hostPage,
      `document.querySelector('#room-upload-list .room-upload-item button[data-action="play"]').click()`,
    );
    await hostBrowser.until(hostPage, `!document.getElementById('room-uploads-dialog').open`, 'dialog closed');

    const playingExpr = `Boolean(
      window.video &&
      window.video.readyState >= 2 &&
      !window.video.paused &&
      window.video.currentTime > 1.2 &&
      !window.playbackError &&
      (typeof window.decodedFrames === 'function' ? window.decodedFrames() > 0 : true)
    )`;
    await Promise.all([
      hostBrowser.until(hostPage, playingExpr, 'host decoding & playing', 25000),
      viewerBrowser.until(viewerPage, playingExpr, 'viewer decoding & playing', 25000),
    ]);
    const bothTimes = {
      host: await hostBrowser.evaluate(hostPage, 'Number(window.video.currentTime.toFixed(2))'),
      viewer: await viewerBrowser.evaluate(viewerPage, 'Number(window.video.currentTime.toFixed(2))'),
    };
    console.log('  Both viewers decoding & playing:', bothTimes);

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
      `window.execute({ action: 'media.seek.absolute', args: { seconds: 13.5 } })`,
    );
    await viewerBrowser.until(
      viewerPage,
      `window.video.currentTime >= 13.0 && !window.video.paused && !window.playbackError`,
      'viewer seeked to ~13.5s',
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
