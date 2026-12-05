'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const { findUpdate, verifiedDownload } = require('../server/update-release');
const { pendingUpdate } = require('../server/update-state');
const { lockFile } = require('../server/database');
const { writePrivateFileSync } = require('../server/local-tls');

const app = path.resolve(__dirname, '..');
const fromExisting = process.argv.indexOf('--installation', 3);
const root = fromExisting >= 0 ? path.resolve(process.argv[fromExisting + 1]) : path.resolve(app, '../../..');
const pointer = path.join(root, 'current.txt');
const tray = path.join(root, 'uburoom-tray.exe');
const receipt = path.join(root, 'update-recovery.json');
const previousTray = path.join(root, 'uburoom-tray.before-update.exe');

function run(program, args, options = {}) {
  const result = spawnSync(program, args, { windowsHide: true, stdio: 'inherit', timeout: 180_000, ...options });
  if (result.error || result.status !== 0)
    throw new Error(`${path.basename(program)} failed (${result.error?.code || result.status})`);
}

function launch(config, activate) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      tray,
      ['--no-browser', '--update-launch', '--config', config, ...(activate ? ['--activate-update'] : [])],
      {
        cwd: root,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve(undefined);
    });
  });
}

function switchSlot(slot) {
  const temporary = `${pointer}.update`;
  fs.writeFileSync(temporary, `${slot}\n`, { flush: true });
  fs.renameSync(temporary, pointer);
}

async function replaceTray(operation) {
  for (let attempt = 0; ; attempt++) {
    try {
      operation();
      return;
    } catch (error) {
      if (attempt >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      await delay(250);
    }
  }
}

function stateCommand(slot, action, config) {
  run(path.join(slot, 'runtime', 'node', 'node.exe'), [
    path.join(slot, 'app', 'scripts', 'update-state.js'),
    action,
    '--config',
    config,
  ]);
}

function saveReceipt(record) {
  writePrivateFileSync(receipt, JSON.stringify(record));
  const fd = fs.openSync(receipt, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

async function activate(record) {
  fs.writeFileSync(path.join(record.work, 'activation-requested'), '1', { flag: 'wx', flush: true });
  await launch(record.config, true);
  for (let i = 0; i < 120; i++) {
    if (!pendingUpdate(record.config)) {
      finish(record);
      return;
    }
    await delay(500);
  }
  throw new Error('The updated release did not start');
}

function readReceipt() {
  const record = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  const temp = path.resolve(os.tmpdir());
  if (
    !path.isAbsolute(record.config) ||
    path.dirname(record.work) !== temp ||
    !path.basename(record.work).startsWith('uburoom-update-') ||
    ![record.previous, record.target].every(slot => typeof slot === 'string' && /^[A-Za-z0-9][\w.-]+$/.test(slot))
  )
    throw new Error('Invalid Windows update recovery record');
  return record;
}

function finish(record) {
  fs.unlinkSync(receipt);
  try {
    fs.rmSync(previousTray, { force: true });
    if (
      path.dirname(record.work) === path.resolve(os.tmpdir()) &&
      path.basename(record.work).startsWith('uburoom-update-')
    )
      fs.rmSync(record.work, { recursive: true, force: true });
  } catch (error) {
    process.stderr.write(`[uburoom update] Could not clean up staged files (${error.code})\n`);
  }
}

async function recover(record = readReceipt()) {
  const current = fs.existsSync(pointer) ? fs.readFileSync(pointer, 'utf8').trim() : '';
  const pending = pendingUpdate(record.config);
  if (!pending && current === record.target && fs.existsSync(path.join(record.work, 'activation-requested'))) {
    // Activation already released the recovery point. Do not undo new writes.
    await launch(record.config, false);
    finish(record);
    return;
  }
  run(fs.existsSync(previousTray) ? previousTray : tray, ['--quit']);
  // Restore the pointer first. A second interruption can repeat the rollback without mistaking it for activation.
  switchSlot(record.previous);
  if (pending) {
    const staged = path.join(record.bootstrap ? root : path.join(record.work, 'release'), 'versions', record.target);
    stateCommand(staged, 'rollback', record.config);
  }
  if (fs.existsSync(previousTray)) await replaceTray(() => fs.copyFileSync(previousTray, tray));
  await launch(record.config, false);
  finish(record);
}

async function bootstrap(config, previous) {
  const target = fs.readFileSync(pointer, 'utf8').trim();
  if (
    ![target, previous].every(slot => typeof slot === 'string' && /^[A-Za-z0-9][\w.-]+$/.test(slot)) ||
    previous === target
  )
    throw new Error('Invalid previous or current slot');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-update-'));
  const record = { config, previous, target, work, bootstrap: true };
  saveReceipt(record);
  try {
    stateCommand(path.join(root, 'versions', target), 'prepare', config);
    await activate(record);
  } catch (error) {
    if (fs.existsSync(receipt)) await recover(record);
    fs.appendFileSync(path.join(root, 'update-bootstrap.log'), `${new Date().toISOString()} ${error.message}\n`);
    throw error;
  }
}

async function update(target, config) {
  const kind = fs.existsSync(path.join(root, 'unins000.exe')) ? 'installer' : 'portable';
  if (fromExisting >= 0 && kind !== 'portable') throw new Error('Run Setup to upgrade an existing Windows installer');
  const previous = fs.readFileSync(pointer, 'utf8').trim();
  if (!/^[\w.-]+$/.test(previous) || previous === '.' || previous === '..') throw new Error('Invalid installed slot');
  const priorPackage = path.join(root, 'versions', previous, 'app', 'package.json');
  const installed = JSON.parse(fs.readFileSync(priorPackage, 'utf8')).version;
  const release = await findUpdate({ kind, installed });
  if (
    !release.managed ||
    release.target !== target ||
    !release.portable ||
    (kind === 'installer' && !release.installer)
  )
    throw new Error('The selected upgrade is no longer available');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-update-'));
  const zip = path.join(work, 'release.zip');
  const stagedRoot = path.join(work, 'release');
  const setup = path.join(work, 'setup.exe');
  await verifiedDownload(release.portable, fetch, zip);
  if (kind === 'installer') await verifiedDownload(release.installer, fetch, setup);
  run(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory($env:UBUROOM_UPDATE_ZIP, $env:UBUROOM_UPDATE_STAGE)",
    ],
    {
      env: { ...process.env, UBUROOM_UPDATE_ZIP: zip, UBUROOM_UPDATE_STAGE: stagedRoot },
    },
  );
  const slot = path.join(stagedRoot, 'versions', release.slot);
  const build = JSON.parse(fs.readFileSync(path.join(slot, 'BUILD_INFO.json'), 'utf8')).uburoom;
  if (build.commit !== release.commit || build.version !== target || build.slot !== release.slot || build.dirty)
    throw new Error('Release package does not match the update manifest');
  const command = action => stateCommand(slot, action, config);
  command('plan');
  const record = { config, previous, target: release.slot, work };
  saveReceipt(record);
  try {
    run(tray, ['--quit']);
    fs.copyFileSync(tray, previousTray);
    command('prepare');
    if (kind === 'installer') {
      // Inno inherits existing Setup tasks and leaves restarting to this process.
      run(setup, [
        '/VERYSILENT',
        '/SUPPRESSMSGBOXES',
        '/NORESTART',
        '/NOCLOSEAPPLICATIONS',
        '/UBUROOMMANAGED',
        `/DIR=${root}`,
      ]);
    } else {
      const versions = fs.realpathSync(path.join(root, 'versions'));
      const destination = path.join(versions, release.slot);
      const incoming = `${destination}.incoming-${randomUUID()}`;
      // Copy onto the installation volume before the final rename, so an interrupted copy can never be selected.
      try {
        fs.cpSync(slot, incoming, { recursive: true, errorOnExist: true, force: false });
        if (fs.existsSync(destination)) fs.renameSync(destination, `${destination}.previous-${randomUUID()}`);
        fs.renameSync(incoming, destination);
      } finally {
        if (path.dirname(incoming) === versions) fs.rmSync(incoming, { recursive: true, force: true });
      }
      const nextTray = path.join(root, 'uburoom-tray.next.exe');
      fs.copyFileSync(path.join(stagedRoot, 'uburoom-tray.exe'), nextTray);
      await replaceTray(() => fs.renameSync(nextTray, tray));
      switchSlot(release.slot);
    }
    if (fs.readFileSync(pointer, 'utf8').trim() !== release.slot)
      throw new Error('Installed slot does not match the selected release');
    await activate(record);
  } catch (error) {
    if (fs.existsSync(receipt)) await recover(record);
    throw error;
  }
}

async function main() {
  if (process.platform !== 'win32' || !fs.existsSync(pointer))
    throw new Error('A Windows package must run this updater');
  const release = lockFile(path.join(root, 'update-owner'));
  try {
    if (process.argv[2] === 'recover') await recover();
    else {
      if (fs.existsSync(receipt)) throw new Error('Recover the pending Windows update before retrying');
      const config = path.resolve(process.argv[3]);
      if (process.argv[2] === 'bootstrap') await bootstrap(config, process.argv[4]);
      else await update(process.argv[2], config);
    }
  } finally {
    release();
  }
}

main().catch(error => {
  process.stderr.write(`[uburoom update] ${error.message}\n`);
  process.exitCode = 1;
});
