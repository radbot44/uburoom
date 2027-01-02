'use strict';
const assert = require('node:assert/strict');
const { fork, execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { playbackBrowser, pause } = require('./lib/playback-browser');

const [slot, evidence] = process.argv.slice(2);
const guest = process.argv.includes('--virtualbox');
const setupRegression = process.argv.includes('--setup-regression');
const username = 'windows-smoke';
const password = 'Smoke-' + randomBytes(18).toString('hex');

function localUrl(value) {
  const url = new URL(value);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Expected a loopback setup or playback URL');
  return url;
}

function startInstalledServer(target) {
  const child = fork(target.indexJs, target.childArgs, {
    cwd: target.appDir,
    env: target.env,
    execPath: target.nodeExe,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const messages = new Map();
  let startError;
  let stderr = '';
  child.on('message', message => messages.set(message?.type, message));
  child.on('error', error => (startError = error));
  child.stderr.on('data', chunk => (stderr = (stderr + chunk).slice(-4000)));
  return {
    async ready(type) {
      for (let attempts = 0; attempts < 600; attempts++) {
        if (startError) throw startError;
        if (child.exitCode !== null) throw new Error('Installed server exited ' + child.exitCode + '\n' + stderr);
        if (messages.has(type)) return localUrl(messages.get(type).url);
        await pause(100);
      }
      throw new Error('Installed server did not report ' + type);
    },
    async stop() {
      if (!child.connected) return;
      child.send({ type: 'uburoom:shutdown' }, () => {});
      for (let attempts = 0; attempts < 200 && child.exitCode === null; attempts++) await pause(100);
      if (child.exitCode === null) child.kill();
    },
  };
}

async function main() {
  const app = path.join(slot, 'app');
  const { resolveLaunchTarget } = require(path.join(app, 'scripts/launcher.js'));
  const yaml = require(path.join(app, 'node_modules/yaml'));
  const target = resolveLaunchTarget(app, ['--setup-port', '0']);
  const config = path.join(target.portableRoot, 'config/config.yaml');
  const serverReady = 'uburoom:server-ready';
  let server;
  let browser;
  let page;
  let stage = 'start installed server';
  let originalConfig;

  const run = expression => browser.evaluate(page, expression);
  const wait = (expression, label, timeout = guest ? 95000 : 30000) => browser.until(page, expression, label, timeout);
  const screenshot = name => browser.screenshot(page, path.join(evidence, name + '.png'));
  const element = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const usable = selector => {
    const el = element(selector);
    return '(' + el + '?.getClientRects().length && !' + el + '.disabled)';
  };
  const click = async selector => {
    await wait(usable(selector), selector + ' available');
    await run(element(selector) + '.click()');
  };
  const fill = async (selector, value) => {
    await wait(usable(selector), selector + ' available');
    await run(
      '(() => {const field = ' +
        element(selector) +
        '; field.value = ' +
        JSON.stringify(value) +
        '; field.dispatchEvent(new Event("input", {bubbles: true}));})()',
    );
  };
  const roomReady = () =>
    wait('import("/watch/store.js").then(({store}) => store.connection.transport?.ready)', 'Room connection');

  try {
    server = startInstalledServer(target);
    const setup = await server.ready('uburoom:setup-ready');
    const code = new URLSearchParams(setup.hash.slice(1)).get('code');
    assert.ok(code, 'Installed server did not provide a setup code');
    setup.hash = '';
    // Let Edge answer within the same budget as the wizard on the two-vCPU guest.
    browser = await playbackBrowser('edge', { acceleration: 'default', commandTimeout: guest ? 95000 : undefined });
    if (guest) {
      // Only in the disposable two-vCPU guest. Avoid inheriting Node's affinity for playback.
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          // FFmpeg usually hasn't started yet. Missing optional names make powershell.exe exit 1.
          'Get-Process | Where-Object { $_.ProcessName -in "msedge","ffmpeg" } | ForEach-Object {try { $_.ProcessorAffinity = [IntPtr]3 } catch {}}',
        ],
        { windowsHide: true },
      );
    }
    stage = 'first-run wizard';
    page = await browser.page(setup.href);
    await browser.viewport(page, 1100, 900);
    await screenshot('01-first-run');
    await fill('#setup-code', code);
    await click('#code-next');
    await click('#account-create-open');
    await fill('#acct-user', username);
    await fill('#acct-pass', password);
    await click('#account-create-submit');
    await click('#account-next');
    await click('[data-add="folders"]');
    await wait(
      '!!document.querySelector("#folder-browser-host li button, #folder-list li")',
      'Folder picker initialized',
    );
    await fill('#folder-path-input', path.join(app, 'assets/demo'));
    await fill('#folder-name', 'Bundled smoke fixtures');
    await click('#folder-add');
    await wait(usable('#sources-next'), 'Configured source list');
    await browser.viewport(page, 320, 568);
    await wait(
      `(() => {
        const rows = [...document.querySelectorAll('#source-list .setup-source')];
        return rows.length && rows.every(row => {
          const name = row.querySelector('strong').parentElement;
          return name.clientWidth >= 100 && row.scrollWidth <= row.clientWidth + 1 &&
            [...row.querySelectorAll('button')].every(button =>
              button.getBoundingClientRect().right <= row.getBoundingClientRect().right + 1);
        });
      })()`,
      'Configured sources and their actions fit a narrow screen',
    );
    await click('[data-add="uploads"]');
    await wait(
      `(() => {
        const name = document.querySelector('#uploads-name');
        const label = document.querySelector('#uploads-fields span');
        return document.activeElement === name && label.getBoundingClientRect().top - name.getBoundingClientRect().bottom >= 8;
      })()`,
      'Uploads name focus ring clears the storage folder label',
    );
    await click('#uploads-form [data-cancel]');
    await click('#sources-next');
    await click('#access-next');
    await click('[data-where="computer"]');
    await wait(
      `[...document.querySelectorAll('#network-where button')].every(button =>
          button.scrollWidth <= button.clientWidth + 1 && button.scrollHeight <= button.clientHeight + 1)`,
      'Each network option fits its button',
    );
    await browser.viewport(page, 1100, 900);
    if (setupRegression) {
      // Only in the isolated portable smoke. Cross the old 30s deadline on every request
      // that can block on storage, then lose the response after real provisioning.
      await run(`(() => {
        const request = window.fetch;
        let timeout = true;
        window.setupProbe = { delayed: [], dropped: false };
        window.fetch = async (url, options) => {
          if (url === '/setup/api/check' && timeout) {
            timeout = false;
            throw new DOMException('Timed out', 'TimeoutError');
          }
          if (!['/setup/api/check', '/setup/api/access', '/setup/api/sources', '/setup/api/finish'].includes(url))
            return request(url, options);
          await new Promise(resolve => setTimeout(resolve, 31000));
          options.signal.throwIfAborted();
          window.setupProbe.delayed.push(url);
          const response = await request(url, options);
          if (url === '/setup/api/finish' && response.ok) {
            window.setupProbe.dropped = true;
            throw new TypeError('Lost response');
          }
          return response;
        };
        return true;
      })()`);
    }
    await click('#network-next');
    // Allow the wizard to report a slow permission check or server handoff itself.
    const checkError = usable('[data-screen="check"] .setup-error');
    if (setupRegression) {
      await wait(checkError + ' && ' + usable('#check-again'), 'Retry after a timed-out check');
      await click('#check-again');
    }
    await wait(usable('#check-finish') + ' || ' + checkError, 'Setup checks', 195000);
    if (await run(checkError)) throw new Error('Setup checks failed');
    await click('#check-finish');
    await wait(usable('#ready-open') + ' || ' + checkError, 'Setup completion', 195000);
    if (setupRegression) {
      assert.ok(await run(checkError), 'Expected a warning after losing the final setup response');
      const probe = await run('window.setupProbe');
      assert.ok(probe.dropped && new Set(probe.delayed).size === 4, 'Expected a successful delayed Finish');
      assert.match(await run(element('[data-screen="check"] .setup-error') + '.innerText'), /sign in/i);
      console.log('Setup recovered from a timed-out check, slow storage and a dropped Finish response.');
    } else {
      if (await run(checkError)) throw new Error('Setup did not finish');
      await wait(usable('#ready-computer'), 'Computer-only setup explains how to enable invitations');
      await screenshot('02-setup-complete');
    }
    await server.ready(serverReady);
    assert.ok(fs.existsSync(config), 'Setup did not create the installed configuration');

    stage = 'fixture room-admin configuration';
    originalConfig = fs.readFileSync(config, 'utf8');
    const document = yaml.parseDocument(originalConfig);
    const operator = document.getIn(['operator', 'identities', 0]);
    assert.match(operator, /^local:/, 'Setup did not create the fixture operator');
    document.setIn(['rooms', 'admin_identities'], [operator]);
    await server.stop();
    fs.writeFileSync(config, document.toString());
    server = startInstalledServer(target);

    stage = 'bundled demo playback';
    const origin = (await server.ready(serverReady)).origin;
    page = await browser.page(origin + '/');
    await browser.viewport(page, 1100, 900);
    await wait(
      usable('#account-sign-in-open') + ' || ' + usable('#account-sign-in-username') + ' || ' + usable('#identity'),
      'Sign-in controls',
    );
    if (!(await run(usable('#identity')))) {
      if (!(await run(usable('#account-sign-in-username')))) await click('#account-sign-in-open');
      await fill('#account-sign-in-username', username);
      await fill('#account-sign-in-password', password);
      await run('document.querySelector("#account-sign-in-password").form.requestSubmit()');
    }
    await roomReady();
    await click('#identity');
    await wait(usable('#admin-mode'), 'Account dialog Admin mode switch');
    await wait(
      `${usable('#account-current')} &&
        ${element('#account-current')}.textContent.includes('local account') &&
        ${element('#account-current')}.textContent.includes(${JSON.stringify(username)}) &&
        ${element('#account-connect-hint')}.hidden`,
      'Account identifies the local sign-in without advice about unlinking a provider',
    );
    await click('#admin-mode');
    await wait(element('#admin-mode') + '.getAttribute("aria-checked") === "true"', 'Room Admin mode');
    await click('#account-close');
    await wait('!' + element('#account-dialog') + '.open', 'Close account dialog');
    // A fresh installation opens Main room. Start a separate room from the room switcher.
    await click('#rooms-open');
    await click('.rooms-menu:popover-open > button:last-child');
    await fill('#room-name', 'Windows installer smoke');
    await click('#room-create');
    await wait('location.pathname === "/windows-installer-smoke"', 'New room route');
    await click('#section-tab-media');
    await click('[data-play="demo"]');
    await wait(
      'import("/watch/store.js").then(({store}) => store.room.state?.mediaId === "demo")',
      'Bundled demo selected',
    );

    const sample =
      '(() => {const v = document.querySelector("#video"); if (!v) return null; ' +
      'const q = v.getVideoPlaybackQuality(); return {position: v.currentTime, paused: v.paused, ' +
      'decodedFrames: q.totalVideoFrames - q.droppedVideoFrames, width: v.videoWidth, height: v.videoHeight};})()';
    await wait('(' + sample + ')?.decodedFrames > 0', 'Bundled demo first decoded frame');
    const before = await run(sample);
    await wait(
      '(() => {const s = ' +
        sample +
        '; return s && !s.paused && s.position > ' +
        (before.position + 0.5) +
        ' && s.decodedFrames >= ' +
        (before.decodedFrames + 5) +
        ';})()',
      'Bundled demo advanced and decoded at least five new frames',
    );
    const after = await run(sample);
    await screenshot('03-bundled-demo-playing');
    fs.writeFileSync(
      path.join(evidence, 'playback.json'),
      JSON.stringify(
        {
          source: 'bundled synchronization test',
          browserVersion: browser.version,
          userAgent: await run('navigator.userAgent'),
          before,
          after,
        },
        null,
        2,
      ) + '\n',
    );
    process.stdout.write('Bundled demo decoded ' + before.decodedFrames + ' → ' + after.decodedFrames + ' frames.\n');
  } catch (error) {
    if (page) await screenshot('failure').catch(() => {});
    const detail = stage + ': ' + error.message.replaceAll(password, '[fixture password]');
    fs.writeFileSync(path.join(evidence, 'browser-failure.txt'), detail + '\n');
    throw new Error(detail);
  } finally {
    await browser?.close();
    await server?.stop();
    if (originalConfig !== undefined) fs.writeFileSync(config, originalConfig);
  }
}

main().catch(error => {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
});
