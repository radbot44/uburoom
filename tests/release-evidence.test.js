'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inventory, results, discovery } = require('../scripts/release/evidence');
const { checkPaths } = require('../scripts/release/docker');
const { packagesFromInventory, sourceFiles } = require('../scripts/release/docker-sources');
const { options } = require('../scripts/release/cli');
const { plan, dispatch } = require('../scripts/release/plan');
const { context, outcome } = require('../scripts/release/desktop');
const { reconcile } = require('../scripts/release/publish');

test('publication requires exactly one explicit stable version and never follows a preview or rehearsal', () => {
  for (const input of [[], ['--full'], ['0.13.2', '0.13.3'], ['0.13.2-rc.1'], ['v0.13.2'], ['0.13.02'], ['--publish']])
    assert.throws(() => options(input));
  for (const flag of ['--dry-run', '--rehearse']) {
    assert.equal(options([flag]).publish, false);
    assert.equal(options(['0.13.2', flag]).publish, false);
  }
  assert.equal(options(['--rehearse']).full, true);
  assert.equal(options(['0.13.2']).publish, true);
});

test('weekly checks run all hosted tests and can never publish or waive a manual release gate', () => {
  const weekly = { GITHUB_EVENT_NAME: 'schedule', PUBLISH: 'true' };
  assert.deepEqual(dispatch(weekly), { version: undefined, publish: false, full: true, hostedOnly: true });
  assert.equal(dispatch({ ...weekly, VM_RUNNER: 'true' }).hostedOnly, false);
  const manual = {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    PUBLISH: 'true',
    GITHUB_ACTOR: 'radbot44',
    GITHUB_TRIGGERING_ACTOR: 'radbot44',
  };
  assert.throws(() => dispatch({ ...manual, VERSION: '0.13.2', GITHUB_TRIGGERING_ACTOR: 'other' }), /owner/);
  assert.throws(() => dispatch(manual), /explicit version/);
  assert.deepEqual(dispatch({ ...manual, VERSION: '0.13.2' }), {
    version: '0.13.2',
    publish: true,
    full: false,
    hostedOnly: false,
  });
});

test('release plan deduplicates the launch release and adds migration, setup and media checks by risk', () => {
  const base = { previous: '0.13.1', version: '0.13.2', files: ['docs/upgrading.md', 'web/theme.js'] };
  const routine = plan(base);
  assert.deepEqual(routine.sources, ['0.13.1']);
  assert.ok(!routine.windows && !routine.playback && !routine.history && !routine.setup);
  assert.throws(() => plan({ ...base, version: '0.13.1' }), /newer/);
  assert.throws(() => plan({ ...base, previous: '0.12.0' }), /baselines/);
  const next = { ...base, previous: '0.13.2', version: '0.14.0' };
  assert.deepEqual(plan(next).sources, ['0.13.2', '0.13.1']);
  for (const file of [
    'server/database.js',
    'scripts/update-host.js',
    'server/repositories/accounts.js',
    'server/credentials.js',
  ]) {
    const result = plan({ ...next, files: [file] });
    assert.deepEqual(result.sources, ['0.13.2', '0.13.1', '0.12.0']);
    assert.ok(result.windows);
  }
  for (const file of ['web/ubuplayer.js', 'shared/sync/time.js', 'server/media-pipeline.js']) {
    const result = plan({ ...next, files: [file] });
    assert.ok(result.playback && !result.windows);
  }
  assert.ok(plan({ ...next, files: ['installer/uburoom.iss'] }).windows);
  assert.ok(plan({ ...next, files: ['web/setup/index.js'] }).setup);
  for (const result of [plan({ ...next, full: true }), plan({ ...next, files: ['.github/workflows/release.yml'] })])
    assert.ok(result.setup && result.windows && result.history && result.playback);
});

test('Windows pass must match the dispatching owner, attempt time and immutable package', () => {
  const receipt = {
    context: context('42', '100'),
    creator: { login: 'owner' },
    created_at: '2026-10-01T12:00:00Z',
    state: 'success',
  };
  const since = Date.parse(receipt.created_at) - 100;
  assert.equal(outcome([receipt], 'owner', receipt.context, since), 'success');
  assert.equal(outcome([receipt], 'other', receipt.context, since), undefined);
  assert.equal(outcome([receipt], 'owner', context('42', '101'), since), undefined);
  assert.equal(outcome([receipt], 'owner', context('41', '100'), since), undefined);
  assert.equal(outcome([receipt], 'owner', receipt.context, since + 200), undefined);
  assert.equal(outcome([{ ...receipt, state: 'failure' }, receipt], 'owner', receipt.context, since), 'failure');
});

test('retry only fills missing draft assets and rejects changed or incomplete public releases', () => {
  const files = { setup: { size: 2, digest: 'a' }, zip: { size: 3, digest: 'b' } };
  const asset = { name: 'setup', ...files.setup };
  const draft = { isDraft: true, assets: [asset] };
  assert.deepEqual(reconcile(draft, files), ['zip']);
  assert.throws(() => reconcile({ ...draft, isDraft: false }, files), /incomplete/);
  assert.throws(() => reconcile({ ...draft, assets: [asset, asset] }, files), /duplicate/);
  assert.throws(() => reconcile({ ...draft, assets: [{ ...asset, digest: 'bad' }] }, files), /differs/);
  assert.deepEqual(reconcile({ isDraft: false, assets: [asset, { name: 'zip', ...files.zip }] }, files), []);
});

test('evidence accepts conditional skips only when the candidate permits them, and drops private job outputs', () => {
  const jobs = Object.fromEntries(
    ['plan', 'verify', 'browser', 'windows_package', 'docker', 'upgrades'].map(id => [id, { result: 'success' }]),
  );
  jobs.plan.outputs = { privateFixture: 'do not publish' };
  jobs.windows_vm = jobs.playback = { result: 'skipped' };
  const routine = { windows: false, playback: false };
  const report = results(jobs, routine);
  assert.equal(report.plan, 'success');
  assert.equal(report.playback, 'skipped');
  assert.throws(() => results(jobs, { ...routine, windows: true }), /windows_vm/);
  assert.throws(() => results(jobs, { ...routine, playback: true }), /playback/);
  for (const result of ['skipped', 'failure', 'cancelled'])
    assert.throws(() => results({ ...jobs, upgrades: { result } }, routine), /upgrades/);
  delete jobs.browser;
  assert.throws(() => results(jobs, routine), /browser/);
});

test('release inventory hashes exact candidate files, tolerates a prior report, refuses mixed or private assets', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const plan = { version: '1.2.3', commit: 'a'.repeat(40) };
  const files = [
    'uburoom-1.2.3-gaaaaaaa-setup.exe',
    'uburoom-1.2.3-gaaaaaaa-win-x64.zip',
    'uburoom-gpl-source-1.2.3-gaaaaaaa.zip',
    'uburoom-docker-source-1.2.3-linux-amd64.tar.gz',
    'compose.yml',
    'compose.intel.yml',
    'compose.nvidia.yml',
    'uburoom-update.js',
    'uburoom-update.json',
  ];
  for (const file of files) fs.writeFileSync(path.join(dir, file), file);
  const assets = await inventory(dir, plan);
  assert.deepEqual(assets[files[0]], {
    size: files[0].length,
    digest: 'sha256:' + createHash('sha256').update(files[0]).digest('hex'),
  });
  await assert.rejects(inventory(dir, plan, true), /Unexpected release files/);
  fs.writeFileSync(path.join(dir, 'verification.json'), JSON.stringify(assets));
  assert.deepEqual(await inventory(dir, plan), assets);
  assert.ok((await inventory(dir, plan, true))['verification.json'].size > 0);
  await assert.rejects(inventory(dir, { ...plan, commit: 'b'.repeat(40) }), /Unexpected release files/);
  fs.writeFileSync(path.join(dir, 'credentials.key'), 'private fixture');
  await assert.rejects(inventory(dir, plan), /Unexpected release files/);
});

test('Latest and the standalone host updater must agree on the candidate and verified manifest', async () => {
  const version = '0.13.2';
  const commit = 'a'.repeat(40);
  const report = { version, commit, previous: '0.13.1', docker: { image: 'ghcr.io/radbot44/uburoom:' + version } };
  const manifest = JSON.stringify({ format: 1, commit, version, minimumVersion: '0.12.0' });
  const url = 'https://github.com/radbot44/uburoom/releases/download/v' + version + '/';
  const digest = 'sha256:' + createHash('sha256').update(manifest).digest('hex');
  const assets = [
    'uburoom-update.json',
    'uburoom-0.13.2-gaaaaaaa-setup.exe',
    'uburoom-0.13.2-gaaaaaaa-win-x64.zip',
  ].map(name => ({ name, browser_download_url: url + name, digest, size: manifest.length }));
  const release = { tag_name: 'v' + version, assets };
  let tagged = release;
  const request = async address => {
    if (address === url + 'uburoom-update.json') return new Response(manifest);
    if (address.endsWith('/releases/latest')) return Response.json(release);
    assert.ok(address.endsWith('/releases/tags/v' + version));
    return Response.json(tagged);
  };
  await discovery(report, request);
  tagged = { ...release, assets: [{ ...assets[0], digest: 'sha256:' + '0'.repeat(64) }] };
  await assert.rejects(discovery(report, request), /failed verification/);
  tagged = { ...release, draft: true };
  await assert.rejects(discovery(report, request), /no verified update manifest/);
});

test('release file inspection rejects private material inside nested distribution paths', () => {
  const publicFiles = 'LICENSE\nsource/config.example.yaml\nversions/app/server/update-state.js\n';
  checkPaths(publicFiles);
  for (const file of [
    '.git/config',
    '.env.local',
    '.npmrc',
    'personal/x',
    'secrets/key',
    'config.yaml',
    'credentials.key',
    'data/accounts.sqlite-wal',
    'tls/cert.pem',
    '..\\other',
    'config\\private.pfx',
  ])
    assert.throws(() => checkPaths(publicFiles + 'source/' + file + '\r\n'), /private material/);
});

test('Docker provenance matches exact source versions, including epochs and binary-only rebuilds', () => {
  const rows = [
    'ffmpeg\t7:7.1.6-1+b1\tffmpeg\t7:7.1.6-1',
    'libavcodec61:amd64\t7:7.1.6-1+b1\tffmpeg\t7:7.1.6-1',
    'libavfilter10:amd64\t7:7.1.6-2\tffmpeg\t7:7.1.6-2',
  ];
  const packages = packagesFromInventory(rows.join('\n'));
  assert.equal(packages.length, 2);
  assert.equal(packages[0].binaries.length, 2);
  const source = { package: 'ffmpeg', version: '7:7.1.6-1', result: [{ hash: 'b'.repeat(40) }] };
  assert.equal(sourceFiles(packages[0], source)[0].url, 'https://snapshot.debian.org/file/' + 'b'.repeat(40));
  assert.throws(() => sourceFiles(packages[1], source));
  assert.throws(() => sourceFiles(packages[0], { ...source, result: [] }));
  assert.throws(() => sourceFiles(packages[0], { ...source, result: [{ hash: '../private' }] }));
  assert.throws(() => packagesFromInventory('binary\t1.0'));
});
