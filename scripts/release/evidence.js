'use strict';
// Run on the candidate checkout. Only the allowlisted release files and job results are public.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { findUpdate } = require('../../server/update-release');
const { releaseCommit, checkMinimum } = require('../update-host');
const { minimumVersion, launchVersion } = require('../../server/update-baseline.json');
const { SCHEMA_VERSION } = require('../../server/storage');
const deps = require('../standalone-dependencies.json')['win32-x64'];
const { repo, command, git, validate, compare } = require('./plan');
const { checkPaths } = require('./docker');

const github = 'https://github.com/' + repo;
const api = 'https://api.github.com/repos/' + repo;
const reportName = 'verification.json';
const compose = ['compose.yml', 'compose.intel.yml', 'compose.nvidia.yml'];
const json = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

function names({ version, commit }) {
  validate(version);
  assert.match(commit, /^[a-f0-9]{40}$/);
  const slot = version + '-g' + commit.slice(0, 7);
  const installer = 'uburoom-' + slot + '-setup.exe';
  const portable = 'uburoom-' + slot + '-win-x64.zip';
  const gpl = 'uburoom-gpl-source-' + slot + '.zip';
  const docker = 'uburoom-docker-source-' + version + '-linux-amd64.tar.gz';
  return {
    slot,
    installer,
    portable,
    gpl,
    all: [installer, portable, gpl, docker, ...compose, 'uburoom-update.js', 'uburoom-update.json'],
  };
}

async function fingerprint(stream) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    hash.update(chunk);
  }
  assert.ok(size > 0, 'Empty release asset');
  return { size, digest: 'sha256:' + hash.digest('hex') };
}

async function inventory(dir, plan, withReport = false) {
  const files = names(plan).all;
  if (withReport) files.push(reportName);
  const actual = fs.readdirSync(dir);
  for (const name of actual)
    assert.ok(fs.lstatSync(path.join(dir, name)).isFile(), 'Only regular release files are allowed');
  assert.deepEqual(
    actual.filter(file => withReport || file !== reportName).sort(),
    files.sort(),
    'Unexpected release files',
  );
  const result = {};
  for (const file of files) result[file] = await fingerprint(fs.createReadStream(path.join(dir, file)));
  return result;
}

// Read individual ZIP members without extracting the archive into the checkout.
function zip(file, member) {
  if (process.platform === 'win32') return member ? command('tar', '-xOf', file, member) : command('tar', '-tf', file);
  return member ? command('unzip', '-p', file, member) : command('unzip', '-Z1', file);
}

function checkArchive(file, required) {
  const list = zip(file).replaceAll('\r\n', '\n');
  checkPaths(list);
  assert.doesNotMatch(list, /^(?:\/|[a-z]:)|\\/im, 'Unsafe archive path');
  const entries = new Set(list.split('\n'));
  for (const entry of required) assert.ok(entries.has(entry), 'Missing ' + entry);
}

function verifyBuild(dir, plan, docker) {
  const { version, commit } = plan;
  const { slot, portable, gpl } = names(plan);
  assert.equal(version, require('../../package.json').version);
  assert.equal(commit, git('rev-parse', 'HEAD'));
  assert.equal(docker.commit, commit);
  assert.equal(docker.version, version);
  assert.equal(docker.platform, 'linux/amd64');
  assert.equal(docker.image, 'ghcr.io/' + repo + ':' + version);
  assert.match(docker.digest, /^sha256:[a-f0-9]{64}$/);
  assert.deepEqual(json(path.join(dir, 'uburoom-update.json')), { version, commit, minimumVersion, format: 1 });
  for (const name of [...compose, 'uburoom-update.js']) {
    const source = name === 'uburoom-update.js' ? 'scripts/update-host.js' : 'deploy/' + name;
    assert.ok(fs.readFileSync(path.join(dir, name)).equals(fs.readFileSync(source)), name + ' differs from candidate');
  }
  assert.equal(
    require('yaml').parse(fs.readFileSync(path.join(dir, 'compose.yml'), 'utf8')).services.uburoom.image,
    docker.image,
  );
  const bundle = path.join(dir, portable);
  const source = path.join(dir, gpl);
  const root = 'versions/' + slot + '/';
  checkArchive(bundle, [
    'uburoom-tray.exe',
    'LICENSE',
    'README.md',
    'current.txt',
    root + 'BUILD_INFO.json',
    root + 'app/scripts/update-windows.js',
    root + 'THIRD_PARTY_NOTICES.txt',
  ]);
  checkArchive(source, [
    'SOURCE_PROVENANCE.json',
    'uburoom/LICENSE',
    'uburoom/server/update-state.js',
    'upstream/' + deps.node.sourceFile,
    'upstream/ffmpeg-' + deps.ffmpeg.version + '.zip',
  ]);
  assert.equal(zip(bundle, 'current.txt'), slot);
  const build = JSON.parse(zip(bundle, root + 'BUILD_INFO.json'));
  for (const meta of [build.uburoom, JSON.parse(zip(source, 'SOURCE_PROVENANCE.json')).uburoom]) {
    assert.equal(meta.commit, commit);
    assert.equal(meta.version, version);
    assert.equal(meta.slot, slot);
    assert.equal(meta.dirty, false);
  }
  for (const dep of ['node', 'ffmpeg']) assert.equal(build.dependencies[dep].sha256, deps[dep].sha256);
}

function changes(previous) {
  const before = 'v' + validate(previous);
  const storage = git('show', before + ':server/storage.js');
  const old = Number(/const SCHEMA_VERSION = (\d+)/.exec(storage)?.[1]);
  assert.ok(old > 0 && old <= SCHEMA_VERSION, 'Check schema against the previous release');
  const config = !!git(
    'diff',
    '--name-only',
    before,
    'HEAD',
    '--',
    'server/update-state.js',
    'server/config.js',
    'config.example.yaml',
  );
  const commits = git('log', '--no-merges', '--pretty=%s', before + '..HEAD')
    .split('\n')
    .filter(s => s && !/^(?:Release|Bump version|Record v\d+\.\d+\.\d+ release verification)\b/i.test(s));
  return { old, config, commits };
}

function releaseNotes(report, highlights) {
  const { version, commit, previous, docker, storage } = report;
  const { installer, portable } = names({ version, commit });
  const tag = 'v' + version;
  const url = github + '/releases/download/' + tag + '/';
  const guides = github + '/blob/' + tag + '/docs/';
  const migration =
    storage.from === storage.to
      ? 'SQLite schema ' + storage.to + ' is unchanged.'
      : 'The updater migrates SQLite schema ' +
        storage.from +
        ' to ' +
        storage.to +
        '. Restore the original backup if you return to the previous version.';
  const config = storage.configChanged
    ? ' Configuration or migration code changed. Review your settings and the upgrade instructions before updating.'
    : '';
  return `## What changed since v${previous}

${highlights || 'See the full changelog below.'}

## Downloads

- [Windows installer](${url}${installer}) or [portable ZIP](${url}${portable}). Both bundle Node.js ${deps.node.version} and FFmpeg ${deps.ffmpeg.version}. The binaries are unsigned and Windows SmartScreen may warn you.
- [Docker Compose](${url}compose.yml) for Linux amd64. See the [Docker guide](${guides}docker.md) for Intel and NVIDIA options.
- [Source](${github}/tree/${tag}) and [first-run setup](${guides}first-run-setup.md).

## Updating

Update directly from v${minimumVersion} or newer. Wait for rooms to empty and back up the old build, settings, SQLite database and WAL, TLS files, saved media and original credential key (normally \`%LOCALAPPDATA%\\uburoom\\credentials.key\` on Windows).

${migration}${config} Read [upgrades and recovery](${guides}upgrading.md) before starting.

- **Windows** — open Server settings → System & backup → Check for updates in the tray-managed app.
- **Compose** — download [uburoom-update.js](${url}uburoom-update.js) and run \`node uburoom-update.js compose ${version}\` in the project directory.
- **Git** — stop the server, run \`node scripts/update-host.js git ${version}\`, restart, then run \`node scripts/update-host.js git-finish\`.

## Verification

Docker image \`${docker.image}\` at \`${docker.digest}\`. See the [automated checks and download hashes](${url}${reportName}). The checks cover isolated installations. Live provider onboarding and human playback acceptance are separate.

[Full changelog](${github}/compare/v${previous}...${tag})
`;
}

function results(jobs, plan) {
  const required = ['plan', 'verify', 'browser', 'windows_package', 'docker', 'upgrades'];
  const conditional = { playback: plan.playback, windows_vm: plan.windows };
  for (const [key, needed] of Object.entries(conditional)) {
    assert.equal(typeof needed, 'boolean', 'Missing or invalid release plan flag ' + key);
    if (needed) required.push(key);
  }
  for (const id of required) assert.equal(jobs[id]?.result, 'success', 'Missing or unsuccessful release job ' + id);
  return Object.fromEntries(
    Object.entries(jobs).map(([id, { result }]) => {
      assert.ok(
        result === 'success' || (result === 'skipped' && conditional[id] === false),
        'Unsuccessful release job ' + id,
      );
      return [id, result];
    }),
  );
}

// Use the application's real manifest parser before publication, then repeat against the public feed.
async function discovery({ version, commit, previous, docker }, request) {
  for (const kind of ['installer', 'portable', 'compose', 'git']) {
    const offer = await findUpdate({ installed: previous, kind, request });
    assert.ok(
      offer.managed && offer.installer && offer.portable && offer.commit === commit && offer.target === version,
    );
    assert.equal(offer.image, docker.image);
  }
  // The standalone Git and Compose updater looks up a specific tag instead of Latest.
  const manifest = await releaseCommit(version, request);
  assert.deepEqual(manifest, { format: 1, version, commit, minimumVersion });
  checkMinimum(previous, manifest.minimumVersion);
  const current = await findUpdate({ installed: version, request });
  assert.equal(current.target, version);
  assert.equal(current.available, false);
}

async function prepare(dir, dockerFile, planFile) {
  const plan = json(planFile);
  const docker = json(dockerFile);
  const jobs = results(JSON.parse(process.env.RELEASE_JOBS || '{}'), plan);
  assert.equal(plan.baseline, launchVersion);
  assert.ok(compare(plan.version, plan.previous) > 0, 'Candidate must be newer than the previous release');
  const assets = await inventory(dir, plan);
  verifyBuild(dir, plan, docker);
  const { version, commit, previous, baseline } = plan;
  const { old, config, commits } = changes(previous);
  const { image, digest, platform, base, node, ffmpeg, tests } = docker;
  const report = {
    format: 1,
    version,
    commit,
    previous,
    baseline,
    minimumVersion,
    upgradeSources: plan.sources.map(validate),
    rehearsal: !plan.publish,
    storage: { from: old, to: SCHEMA_VERSION, configChanged: config },
    docker: { image, digest, platform, base, node, ffmpeg, tests },
    assets,
    jobs,
    workflow: process.env.GITHUB_RUN_ID ? github + '/actions/runs/' + process.env.GITHUB_RUN_ID : undefined,
  };
  const root = github + '/releases/download/v' + version + '/';
  const candidate = Object.entries(assets).map(([name, info]) => ({
    name,
    ...info,
    browser_download_url: root + name,
  }));
  await discovery(report, async url => {
    if (url === api + '/releases/latest' || url === api + '/releases/tags/v' + version)
      return Response.json({ tag_name: 'v' + version, draft: false, prerelease: false, assets: candidate });
    assert.equal(url, root + 'uburoom-update.json');
    return new Response(fs.readFileSync(path.join(dir, 'uburoom-update.json')));
  });
  const highlights =
    process.env.RELEASE_NOTES?.trim() ||
    commits
      .slice(0, 12)
      .map(s => '- ' + s.replace(/[\\[\]<>@!*_~]/g, '\\$&'))
      .join('\n');
  fs.writeFileSync(path.join(dir, reportName), JSON.stringify(report, null, 2) + '\n');
  fs.writeFileSync('notes.md', releaseNotes(report, highlights));
  console.log('Verified ' + Object.keys(assets).length + ' assets for v' + version + ' at ' + commit);
}

async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(url + ' returned HTTP ' + response.status);
  return response;
}

async function website({ version, commit }) {
  const { installer, portable } = names({ version, commit });
  const { playbackBrowser } = require('../lib/playback-browser');
  const browser = await playbackBrowser('chrome');
  const url = github + '/releases/download/v' + version + '/';
  const source = github + '/archive/refs/tags/v' + version + '.zip';
  try {
    const page = await browser.page('https://uburoom.com/#install');
    await browser.until(
      page,
      'document.getElementById("install-release-pill")?.textContent.includes("v' + version + '")',
      'Website version',
      30000,
    );
    const links = await browser.evaluate(
      page,
      '["setup","zip","compose","source"].map(k=>document.getElementById("download-"+k+"-link")?.href)',
    );
    assert.deepEqual(links, [url + installer, url + portable, url + 'compose.yml', source]);
  } finally {
    await browser.close();
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-source-'));
  const file = path.join(temp, 'source.zip');
  try {
    await pipeline(Readable.fromWeb((await get(source)).body), fs.createWriteStream(file));
    assert.equal(JSON.parse(zip(file, 'uburoom-' + version + '/package.json')).version, version);
  } finally {
    fs.rmSync(file, { force: true });
    fs.rmdirSync(temp);
  }
}

async function post(dir) {
  const report = json(path.join(dir, reportName));
  const { version, commit } = report;
  // Compare public bytes directly with the tested digests without transferring the CI bundles again.
  assert.deepEqual(Object.keys(report.assets).sort(), names(report).all.sort());
  const assets = { ...report.assets, [reportName]: await fingerprint(fs.createReadStream(path.join(dir, reportName))) };
  assert.equal(commit, git('rev-parse', 'HEAD'));
  assert.equal(report.rehearsal, false, 'Cannot verify a rehearsal as published');
  const release = await (await get(api + '/releases/latest')).json();
  assert.equal(release.tag_name, 'v' + version);
  assert.equal(release.draft, false);
  assert.equal(release.prerelease, false);
  assert.equal((await (await get(api + '/commits/v' + version)).json()).sha, commit);
  assert.deepEqual(release.assets.map(a => a.name).sort(), Object.keys(assets).sort());
  await Promise.all(
    release.assets.map(async ({ name, digest, size, browser_download_url: url }) => {
      assert.equal(url, github + '/releases/download/v' + version + '/' + name);
      assert.deepEqual({ size, digest }, assets[name], name + ' release metadata mismatch');
      assert.deepEqual(await fingerprint((await get(url)).body), assets[name], name + ' download mismatch');
    }),
  );
  await discovery(report);
  await website(report);
  console.log('Public download hashes, tag, update discovery and website verified for v' + version);
}

if (require.main === module) {
  const [action, ...args] = process.argv.slice(2);
  const operation = action === 'prepare' ? prepare : action === 'post' ? post : null;
  if (!operation || args.length !== (action === 'prepare' ? 3 : 1))
    throw new Error('Use prepare <assetsDir> <docker.json> <plan.json> or post <assetsDir>');
  operation(...args).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { inventory, names, verifyBuild, releaseNotes, results, discovery };
