'use strict';
// Only this job has write access. All inputs are the bytes from this workflow run.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { repo, git, command, latest } = require('./plan');
const { inventory } = require('./evidence');
const { remoteDigest } = require('./docker');
const gh = (...args) => command('gh', ...args);
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function reconcile(release, files) {
  const missing = new Set(Object.keys(files));
  for (const asset of release.assets) {
    assert(missing.delete(asset.name), 'Unexpected duplicate or unknown release file: ' + asset.name);
    assert.deepEqual(
      { size: asset.size, digest: asset.digest },
      files[asset.name],
      asset.name + ' differs from the tested file',
    );
  }
  if (!release.isDraft) assert.equal(missing.size, 0, 'Published release is incomplete');
  return [...missing];
}

async function main() {
  const { GITHUB_ACTIONS, GITHUB_EVENT_NAME, GITHUB_REPOSITORY, GITHUB_REF, GITHUB_SHA, VERSION, PUBLISH } =
    process.env;
  assert(
    GITHUB_ACTIONS === 'true' &&
      GITHUB_EVENT_NAME === 'workflow_dispatch' &&
      GITHUB_REPOSITORY === repo &&
      GITHUB_REF === 'refs/heads/main' &&
      PUBLISH === 'true',
    'Expected an explicit main release dispatch',
  );
  const plan = read('artifacts/candidate/plan.json');
  const { version, commit, previous } = plan;
  const report = read('artifacts/assets/verification.json');
  const tag = 'v' + version;
  assert(
    plan.publish && !report.rehearsal && version === VERSION && report.version === version && report.commit === commit,
  );
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert.equal(git('rev-parse', 'HEAD^'), GITHUB_SHA);
  const files = await inventory('artifacts/assets', plan, true);
  const { ['verification.json']: verification, ...assets } = files;
  assert(verification.size > 0);
  assert.deepEqual(assets, report.assets);
  assert.equal(read('artifacts/docker/docker.json').digest, report.docker.digest);
  const prior = await remoteDigest();
  if (prior) assert.equal(prior, report.docker.digest, 'GHCR already contains another image');
  const head = gh('api', 'repos/' + repo + '/commits/main', '--jq', '.sha');
  const refs = git('ls-remote', 'origin', 'refs/tags/' + tag, 'refs/tags/' + tag + '^{}');
  const current = latest();
  if (refs) {
    assert(refs.includes(commit + '\trefs/tags/' + tag + '^{}'), 'Tag collision. Never move an existing tag.');
    assert.equal(head, commit, 'main changed since tagging');
    assert(current === version || current === previous, 'Latest changed while resuming');
  } else {
    assert.equal(current, previous, 'Latest changed during verification');
    assert.equal(head, GITHUB_SHA, 'main advanced. Start a new release run.');
    git(
      '-c',
      'user.name=github-actions[bot]',
      '-c',
      'user.email=41898282+github-actions[bot]@users.noreply.github.com',
      'tag',
      '-a',
      tag,
      commit,
      '-m',
      'uburoom ' + tag,
    );
    git('push', '--atomic', 'origin', 'HEAD:refs/heads/main', 'refs/tags/' + tag);
  }
  const view = () =>
    JSON.parse(gh('release', 'view', tag, '--repo', repo, '--json', 'tagName,isDraft,isPrerelease,assets'));
  const drafts = JSON.parse(gh('release', 'list', '--repo', repo, '--limit', '100', '--json', 'tagName'));
  if (!drafts.some(r => r.tagName === tag))
    gh(
      'release',
      'create',
      tag,
      '--repo',
      repo,
      '--verify-tag',
      '--draft',
      '--title',
      'uburoom ' + tag,
      '--notes-file',
      'notes.md',
    );
  const release = view();
  assert.equal(release.tagName, tag);
  assert(!release.isPrerelease);
  const missing = reconcile(release, files);
  if (missing.length) gh('release', 'upload', tag, '--repo', repo, ...missing.map(name => 'artifacts/assets/' + name));
  assert.deepEqual(reconcile(view(), files), []);
  execFileSync(process.execPath, ['scripts/release/docker.js', 'publish', 'artifacts/docker'], { stdio: 'inherit' });
  if (release.isDraft)
    gh(
      'release',
      'edit',
      tag,
      '--repo',
      repo,
      '--draft=false',
      '--prerelease=false',
      '--latest',
      '--notes-file',
      'notes.md',
    );
  assert.equal(latest(), version);
  console.log('Published https://github.com/' + repo + '/releases/tag/' + tag);
}
if (require.main === module)
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
module.exports = { reconcile };
