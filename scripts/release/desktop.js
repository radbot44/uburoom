'use strict';
// The owner can run only the VirtualBox test locally without registering a personal PC
// as a public repository runner. The receipt is tied to one immutable Actions artifact.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { repo, command, git } = require('./plan');
const api = (url, ...args) => JSON.parse(command('gh', 'api', 'repos/' + repo + '/' + url, ...args));
const context = (run, artifact) => 'uburoom/windows/' + run + '/' + artifact;

async function desktop(run) {
  assert.match(run, /^[1-9]\d+$/);
  assert.equal(process.platform, 'win32', 'Start the VM check from the Windows host');
  const actor = command('gh', 'api', 'user', '--jq', '.login');
  const sha = git('rev-parse', 'HEAD');
  const url = 'actions/runs/' + run;
  console.log(
    'Waiting for the Windows package. Keep this terminal open. To reconnect use npm run release -- --vm ' + run,
  );
  let artifact;
  const end = Date.now() + 40 * 60000;
  while (Date.now() < end) {
    const job = api(url);
    assert(
      job.head_branch === 'main' &&
        job.head_sha === sha &&
        job.path === '.github/workflows/release.yml' &&
        job.event === 'workflow_dispatch' &&
        job.actor.login === actor &&
        job.status !== 'completed',
      'Expected your active main release at the current commit',
    );
    artifact = api(url + '/artifacts').artifacts.find(a => a.name === 'windows' && !a.expired);
    if (artifact) break;
    const jobs = api(url + '/jobs').jobs;
    if (jobs.some(j => ['plan', 'windows_package'].includes(j.name) && j.conclusion === 'failure'))
      throw Error('Windows package unavailable. See the Actions run.');
    await delay(20_000);
  }
  assert(artifact, 'Windows package was not produced');
  assert.equal(git('rev-parse', 'HEAD'), sha);
  assert.equal(git('status', '--porcelain'), '', 'VM scripts must match the dispatched checkout');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-vm-'));
  const receipt = context(run, artifact.id);
  const status = state =>
    api(
      'statuses/' + sha,
      '-f',
      'state=' + state,
      '-f',
      'context=' + receipt,
      '-f',
      'target_url=https://github.com/' + repo + '/actions/runs/' + run,
    );
  try {
    for (const name of ['candidate', 'windows'])
      command('gh', 'run', 'download', run, '-R', repo, '-n', name, '-D', path.join(work, name));
    const plan = JSON.parse(fs.readFileSync(path.join(work, 'candidate', 'plan.json')));
    assert(plan.windows && /^[a-f0-9]{40}$/.test(plan.commit));
    const files = api(url + '/artifacts').artifacts;
    assert(
      files.some(a => a.name === 'windows' && a.id === artifact.id),
      'Package replaced during download',
    );
    execFileSync(
      'pwsh',
      [
        '-NoProfile',
        '-File',
        'scripts/release/windows.ps1',
        '-Assets',
        path.join(work, 'windows'),
        '-Commit',
        plan.commit,
        '-Baseline',
        'v' + plan.previous,
        '-Report',
        path.resolve('releases', 'vm-' + run + '.json'),
      ],
      { stdio: 'inherit', windowsHide: true },
    );
    status('success');
    console.log('Windows verification passed. GitHub Actions will finish the release.');
  } catch (error) {
    status('failure');
    throw error;
  } finally {
    if (path.dirname(work) === path.resolve(os.tmpdir()) && path.basename(work).startsWith('uburoom-vm-'))
      fs.rmSync(work, { recursive: true, force: true });
  }
}

function outcome(statuses, actor, expected, since) {
  return statuses.find(s => s.context === expected && s.creator.login === actor && Date.parse(s.created_at) >= since)
    ?.state;
}
async function waitForDesktop(env) {
  const { GITHUB_RUN_ID: run, GITHUB_SHA: sha, GITHUB_ACTOR: actor, WINDOWS_ID: id } = env;
  assert.match(id, /^[1-9]\d+$/);
  const since = Date.parse(api('actions/runs/' + run).run_started_at);
  console.log('Waiting for the owner’s Windows check. Resume on Windows with npm run release -- --vm ' + run);
  const end = Date.now() + 75 * 60_000;
  while (Date.now() < end) {
    const state = outcome(api('commits/' + sha + '/statuses?per_page=100'), actor, context(run, id), since);
    if (state === 'success') return;
    if (state === 'failure') throw Error('Desktop verification failed');
    await delay(30000);
  }
  throw Error('No matching Windows VM result received');
}
if (require.main === module)
  waitForDesktop(process.env).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
module.exports = { desktop, outcome, context };
