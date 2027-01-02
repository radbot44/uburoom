#!/usr/bin/env node
'use strict';

// Also distributed as a standalone release asset for Compose hosts. No npm dependencies here.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');

function run(file, args, { capture = false, cwd = process.cwd(), stdio } = {}) {
  const result = spawnSync(file, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: stdio || (capture ? ['ignore', 'pipe', 'inherit'] : 'inherit'),
  });
  if (result.status !== 0 || result.error)
    throw new Error(`${file} ${args[0]} failed (${result.error?.code || result.status})`);
  return result.stdout?.trim();
}

async function releaseCommit(version, request = fetch) {
  const origin = 'https://github.com/radbot44/uburoom';
  const options = { signal: AbortSignal.timeout(10_000), headers: { 'User-Agent': 'uburoom-updater' } };
  const response = await request(`https://api.github.com/repos/radbot44/uburoom/releases/tags/v${version}`, options);
  if (!response.ok) throw new Error('Could not verify the target release');
  const release = await response.json();
  const url = `${origin}/releases/download/v${version}/uburoom-update.json`;
  const asset = release.assets?.find(
    entry => entry.name === 'uburoom-update.json' && entry.browser_download_url === url,
  );
  if (
    release.draft ||
    release.prerelease ||
    release.tag_name !== `v${version}` ||
    !asset ||
    asset.size > 8192 ||
    !/^sha256:[a-f0-9]{64}$/.test(asset.digest)
  )
    throw new Error('This stable release has no verified update manifest');
  const download = await request(url, { ...options, signal: AbortSignal.timeout(10_000) });
  if (!download.ok) throw new Error('Could not download the target release manifest');
  const data = Buffer.from(await download.arrayBuffer());
  if (data.length !== asset.size || `sha256:${createHash('sha256').update(data).digest('hex')}` !== asset.digest)
    throw new Error('Target release manifest failed verification');
  const manifest = JSON.parse(data.toString('utf8'));
  if (manifest.format !== 1 || manifest.version !== version || !/^[a-f0-9]{40}$/.test(manifest.commit))
    throw new Error('Invalid target release manifest');
  return manifest;
}

function checkMinimum(installed, minimum) {
  const stable = /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/;
  if (typeof minimum !== 'string' || !stable.test(minimum) || !stable.test(installed))
    throw new Error('Invalid minimum or installed version');
  if (minimum.localeCompare(installed, 'en', { numeric: true }) > 0)
    throw new Error('Update requires at least uburoom ' + minimum);
}

function atomicWrite(file, content, mode = 0o600) {
  const temp = `${file}.update-${randomUUID()}`;
  try {
    fs.writeFileSync(temp, content, { flag: 'wx', flush: true, mode });
    fs.renameSync(temp, file);
    if (process.platform !== 'win32') {
      const directory = fs.openSync(path.dirname(file), 'r');
      try {
        fs.fsyncSync(directory);
      } finally {
        fs.closeSync(directory);
      }
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function composeUpdate(version, { commit, minimumVersion }, selectedFile = 'compose.yml') {
  const file = path.resolve(selectedFile);
  if (!fs.lstatSync(file).isFile()) throw new Error('Select the existing Compose project file with --file');
  const companions = [
    'compose.override.yml',
    'compose.override.yaml',
    'docker-compose.override.yml',
    'docker-compose.override.yaml',
  ]
    .map(name => path.join(path.dirname(file), name))
    .filter(name => fs.existsSync(name));
  if (companions.length > 1 || process.env.COMPOSE_FILE)
    throw new Error('Resolve the project to one Compose file and at most one standard override before updating');
  const composeFiles = [file, ...companions].flatMap(name => ['-f', name]);
  const compose = (args, options, override) =>
    run('docker', ['compose', ...composeFiles, ...(override ? ['-f', override] : []), ...args], options);
  const config = JSON.parse(compose(['config', '--format', 'json'], { capture: true }));
  const service = config.services?.uburoom;
  const image = `ghcr.io/radbot44/uburoom:${version}`;
  const imagePrefix = 'ghcr.io/radbot44/uburoom:';
  if (!service?.image?.startsWith(imagePrefix) || service.build)
    throw new Error('Use the published uburoom image in the uburoom Compose service');
  checkMinimum(service.image.slice(imagePrefix.length), minimumVersion);
  if (version.localeCompare(service.image.slice(imagePrefix.length), 'en', { numeric: true }) <= 0)
    throw new Error('Select a newer stable version');
  const engine = run('docker', ['inspect', '--format', '{{.Id}}', service.image], { capture: true });
  const recoverFile = `${file}.uburoom-update`;
  if (fs.existsSync(recoverFile))
    throw new Error(`A Compose update was interrupted. Run the recover command with --file ${file}`);
  const original = fs.readFileSync(file, 'utf8');
  const imageLine =
    /^(\s*image:\s*)(['"]?)(ghcr\.io\/radbot44\/uburoom:[0-9]+\.[0-9]+\.[0-9]+)\2(?=[ \t]*(?:#.*)?\r?$)/gm;
  const occurrences = [...original.matchAll(imageLine)];
  if (occurrences.length !== 1 || occurrences[0][3] !== service.image || service.image === image)
    throw new Error('The Compose file must contain one literal, currently installed uburoom image tag');
  const updated = original.replace(imageLine, (_match, prefix, quote) => `${prefix}${quote}${image}${quote}`);
  const command = service.command || [
    'node',
    'server/index.js',
    '--config',
    '/config/config.yaml',
    '--setup-host',
    '0.0.0.0',
    '--setup-published',
  ];
  if (!Array.isArray(command) || command[0] !== 'node' || command[1] !== 'server/index.js' || service.entrypoint)
    throw new Error('The uburoom Compose service uses a custom entrypoint or startup command');
  const configAt = command.indexOf('--config');
  const configFile = configAt < 0 ? '/app/config.yaml' : command[configAt + 1];
  run('docker', ['pull', image]);
  const identity = run(
    'docker',
    [
      'run',
      '--rm',
      '--entrypoint',
      'node',
      image,
      '-p',
      'JSON.stringify(require("./server/build-identity").readBuildIdentity())',
    ],
    { capture: true },
  );
  if (JSON.parse(identity).commit !== commit || JSON.parse(identity).version !== version)
    throw new Error('Pulled image does not match the target release');
  fs.mkdirSync(recoverFile, { mode: 0o700 });
  const override = path.join(recoverFile, 'target.json');
  const receipt = path.join(recoverFile, 'receipt.json');
  const mode = fs.statSync(file).mode & 0o777;
  const record = { engine, configFile, image, mode, file, composeFiles };
  atomicWrite(path.join(recoverFile, 'original'), original, mode);
  atomicWrite(receipt, JSON.stringify(record));
  atomicWrite(
    override,
    JSON.stringify({ services: { uburoom: { image, command: [...command, '--activate-update'] } } }),
  );
  const state = action =>
    compose(
      [
        'run',
        '--rm',
        '-T',
        '--no-deps',
        '--entrypoint',
        'node',
        'uburoom',
        'scripts/update-state.js',
        action,
        '--config',
        configFile,
      ],
      { capture: true },
      override,
    );
  try {
    state('plan');
  } catch (error) {
    cleanComposeRecovery(recoverFile);
    throw error;
  }
  try {
    compose(['stop', 'uburoom']);
    const { backup } = JSON.parse(state('prepare'));
    atomicWrite(receipt, JSON.stringify({ ...record, backup }));
    atomicWrite(file, updated, mode);
    compose(
      ['up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '100', 'uburoom'],
      undefined,
      override,
    );
    cleanComposeRecovery(recoverFile);
    process.stdout.write(`uburoom ${version} is running.\n`);
  } catch (error) {
    composeRecover(file);
    throw error;
  }
}

function cleanComposeRecovery(directory) {
  for (const file of ['target.json', 'receipt.json', 'original'])
    fs.rmSync(path.join(directory, file), { force: true });
  fs.rmdirSync(directory);
}

function composeRecover(file) {
  const directory = `${file}.uburoom-update`;
  const override = path.join(directory, 'target.json');
  const record = JSON.parse(fs.readFileSync(path.join(directory, 'receipt.json'), 'utf8'));
  if (record.file !== file) throw new Error('Recovery record belongs to a different Compose project');
  const compose = (args, options, useOverride) =>
    run('docker', ['compose', ...record.composeFiles, ...(useOverride ? ['-f', override] : []), ...args], options);
  const state = (action, ...args) =>
    compose(
      [
        'run',
        '--rm',
        '-T',
        '--no-deps',
        '--entrypoint',
        'node',
        'uburoom',
        'scripts/update-state.js',
        action,
        '--config',
        record.configFile,
        ...args,
      ],
      { capture: true },
      true,
    );
  const activeImage = JSON.parse(compose(['config', '--format', 'json'], { capture: true })).services.uburoom.image;
  const committed = () =>
    activeImage === record.image &&
    !(record.backup && JSON.parse(state('outcome', '--backup', record.backup)).restored);
  if (JSON.parse(state('status')).pending) {
    compose(['stop', 'uburoom']);
    if (!JSON.parse(state('rollback')).restored && committed()) {
      compose(['up', '-d', '--no-build', '--pull', 'never', 'uburoom']);
      throw new Error('The target completed activation before recovery began');
    }
  } else if (committed()) {
    // Activation already committed. Even if the health check subsequently failed, keep its writes.
    cleanComposeRecovery(directory);
    throw new Error(
      'The target version already took ownership of the database. Inspect its logs before restoring a backup.',
    );
  }
  const original = fs.readFileSync(path.join(directory, 'original'));
  atomicWrite(file, original, record.mode);
  const image = JSON.parse(compose(['config', '--format', 'json'], { capture: true })).services.uburoom.image;
  if (run('docker', ['inspect', '--format', '{{.Id}}', image], { capture: true }) !== record.engine)
    throw new Error('The original image tag changed; restore the recorded image before restarting');
  compose(['up', '-d', '--no-build', '--pull', 'never', '--wait', 'uburoom']);
  cleanComposeRecovery(directory);
}

const git = (args, cwd = process.cwd()) => run('git', args, { capture: true, cwd });

function gitUpdate(version, { commit, minimumVersion }, file) {
  const root = git(['rev-parse', '--show-toplevel']);
  const config = path.resolve(file || path.join(root, 'config.yaml'));
  if (git(['status', '--porcelain'], root)) throw new Error('Save local checkout edits before updating');
  const prior = git(['rev-parse', 'HEAD'], root);
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], root);
  const installed = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  checkMinimum(installed, minimumVersion);
  if (
    !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(installed) ||
    version === installed ||
    version.localeCompare(installed, 'en', { numeric: true }) <= 0
  )
    throw new Error('Select a newer stable version');
  git(['fetch', '--no-tags', 'https://github.com/radbot44/uburoom.git', `refs/tags/v${version}`], root);
  if (git(['rev-parse', 'FETCH_HEAD^{commit}'], root) !== commit)
    throw new Error('Fetched tag does not match the update manifest');
  const receipt = path.join(root, '.git-uburoom-update.json');
  if (fs.existsSync(receipt)) throw new Error('Recover the previous Git update first');
  const stage = path.join(path.dirname(root), `.uburoom-update-${randomUUID()}`);
  git(['worktree', 'add', '--detach', stage, commit], root);
  const stateFile = path.join(stage, 'scripts', 'update-state.js');
  const command = (action, options) => run(process.execPath, [stateFile, action, '--config', config], options);
  const modules = path.join(root, 'node_modules');
  try {
    if (process.platform === 'win32')
      run('cmd.exe', ['/d', '/c', 'npm ci --omit=dev --ignore-scripts'], { cwd: stage });
    else run('npm', ['ci', '--omit=dev', '--ignore-scripts'], { cwd: stage });
    command('plan');
  } catch (error) {
    git(['worktree', 'remove', '--force', stage], root);
    throw error;
  }
  const previousModules = path.join(stage, 'node_modules.previous');
  const saved = { prior, branch, config, stage, modules, hadModules: fs.existsSync(modules) };
  atomicWrite(receipt, JSON.stringify(saved));
  try {
    // Refuses to migrate while the process manager still holds the SQLite lock.
    const { backup } = JSON.parse(command('prepare', { capture: true }));
    atomicWrite(receipt, JSON.stringify({ ...saved, backup }));
    git(['switch', '--detach', commit], root);
    if (saved.hadModules) fs.renameSync(modules, previousModules);
    // Keep the staged dependencies available for the rollback command as well as the checkout.
    fs.cpSync(path.join(stage, 'node_modules'), modules, {
      recursive: true,
      errorOnExist: true,
      force: false,
      verbatimSymlinks: true,
    });
    command('arm');
  } catch (error) {
    gitRecover(root);
    throw error;
  }
  process.stdout.write(
    'Update prepared. Start uburoom using your normal process manager. Run git-finish after it starts.\n',
  );
}

function gitRecover(root, finish = false) {
  const receipt = path.join(root, '.git-uburoom-update.json');
  const record = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  const { prior, branch, config, stage, modules, hadModules, backup: stateBackup } = record;
  const state = (action, ...args) =>
    run(process.execPath, [path.join(stage, 'scripts', 'update-state.js'), action, '--config', config, ...args], {
      capture: true,
    });
  const pending = JSON.parse(state('status')).pending;
  if (finish && pending) throw new Error('The target has not started yet');
  if (!finish) {
    const current = git(['rev-parse', 'HEAD'], root);
    const restored = pending
      ? JSON.parse(state('rollback')).restored
      : stateBackup && JSON.parse(state('outcome', '--backup', stateBackup)).restored;
    if (current !== prior && !restored) throw new Error('The target version already took ownership of the database');
    if (git(['rev-parse', 'HEAD'], root) !== prior || git(['rev-parse', '--abbrev-ref', 'HEAD'], root) !== branch)
      git(['switch', ...(branch === 'HEAD' ? ['--detach', prior] : [branch])], root);
    const modulesBackup = path.join(stage, 'node_modules.previous');
    if (fs.existsSync(modulesBackup) || !hadModules) {
      if (fs.existsSync(modules)) fs.renameSync(modules, path.join(stage, 'node_modules.abandoned'));
      if (hadModules) fs.renameSync(modulesBackup, modules);
    }
  }
  git(['worktree', 'remove', '--force', stage], root);
  fs.unlinkSync(receipt);
}

// The code already checked out here (a pull, a source download or a private deployment) migrates
// state the way a release update does: back up, migrate, and let the new version's first start finish it.
function inPlaceState() {
  const stateFile = path.join(__dirname, 'update-state.js');
  if (!fs.existsSync(stateFile)) throw new Error('Run migrate from the uburoom installation being updated');
  return (action, config, ...args) =>
    JSON.parse(run(process.execPath, [stateFile, action, '--config', config, ...args], { capture: true }));
}

function inPlaceConfig(file) {
  return path.resolve(file || path.join(__dirname, '..', 'config.yaml'));
}

function migrateInPlace(file) {
  const config = inPlaceConfig(file);
  const state = inPlaceState();
  if (fs.existsSync(path.join(__dirname, '..', '.git-uburoom-update.json')))
    throw new Error('Recover the previous Git update first');
  if (state('status', config).pending)
    throw new Error('An update is already pending: start uburoom to finish it, or run migrate-recover');
  const plan = state('plan', config);
  if (!plan.databaseChanges && !plan.configChanges) {
    process.stdout.write('Nothing to migrate: this installation is already up to date.\n');
    return;
  }
  // Refuses while a running server holds the database lock.
  const { backup } = state('prepare', config);
  state('arm', config);
  process.stdout.write(
    (plan.notes || []).map(note => note + '\n').join('') +
      `Migrated (database changes: ${plan.databaseChanges}, settings changed: ${plan.configChanges}). ` +
      `A recovery copy is in ${backup}.\n` +
      'Start uburoom as usual; its first start finishes the update. ' +
      'If it cannot start, run: node scripts/update-host.js migrate-recover\n',
  );
}

function recoverInPlace(file) {
  const config = inPlaceConfig(file);
  const state = inPlaceState();
  if (!state('status', config).pending)
    throw new Error('No unfinished update to recover: the new version already started and owns the database');
  if (!state('rollback', config).restored) throw new Error('The update could not be rolled back');
  process.stdout.write(
    'Restored the database and settings from before the migration. ' +
      'Return to the previous uburoom version before starting it.\n',
  );
}

async function main() {
  const [kind, value, flag, file, ...extra] = process.argv.slice(2);
  if (kind === 'migrate' || kind === 'migrate-recover') {
    const options = process.argv.slice(3);
    if (options.length && (options.length !== 2 || options[0] !== '--config'))
      throw new Error(`Usage: node scripts/update-host.js ${kind} [--config <path>]`);
    return kind === 'migrate' ? migrateInPlace(options[1]) : recoverInPlace(options[1]);
  }
  if (extra.length || (flag && (!file || (flag !== '--config' && flag !== '--file'))))
    throw new Error('Unexpected update arguments');
  if (kind === 'git-recover' || kind === 'git-finish')
    return gitRecover(git(['rev-parse', '--show-toplevel']), kind === 'git-finish');
  if (kind === 'compose' && value === 'recover') return composeRecover(path.resolve(file || 'compose.yml'));
  if (!['git', 'compose'].includes(kind) || !/^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/.test(value || ''))
    throw new Error(
      'Usage: node update-host.js <git|compose> <version> [--config|--file <path>], or migrate [--config <path>]',
    );
  const manifest = await releaseCommit(value);
  if (kind === 'git') gitUpdate(value, manifest, file);
  else composeUpdate(value, manifest, file);
}

module.exports = { checkMinimum, releaseCommit };
if (require.main === module)
  main().catch(error => {
    process.stderr.write(`[uburoom update] ${error.message}\n`);
    process.exitCode = 1;
  });
