'use strict';
// No dependency installation or write token is needed to plan a candidate.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { launchVersion, minimumVersion } = require('../../server/update-baseline.json');
const repo = 'radbot44/uburoom';
const command = (bin, ...args) =>
  execFileSync(bin, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 }).trimEnd();
const git = (...args) => command('git', ...args);
const stable = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

function validate(value) {
  if (typeof value !== 'string' || !stable.test(value)) throw Error('Expected a stable version such as 0.13.2');
  return value;
}
function compare(a, b) {
  const [x, y, z] = validate(a).split('.').map(Number);
  const [i, j, k] = validate(b).split('.').map(Number);
  return x - i || y - j || z - k;
}
function nextVersion(previous) {
  const [a, b, c] = validate(previous).split('.');
  return validate([a, b, Number(c) + 1].join('.'));
}
function latest() {
  const tag = command('gh', 'api', 'repos/' + repo + '/releases/latest', '--jq', '.tag_name');
  if (!tag.startsWith('v')) throw Error('Missing latest stable release');
  return validate(tag.slice(1));
}

// Compare the original tree, before the mechanical edits to version pins. Include deleted/renamed paths.
function plan({ previous, version, files, full = false, publish = false }) {
  if (compare(version, previous) <= 0) throw Error('Version must be newer than GitHub Latest');
  if (compare(previous, launchVersion) < 0 || compare(launchVersion, minimumVersion) < 0)
    throw Error('Check release baselines');
  const changed = re => files.some(file => re.test(file));
  const pipeline = changed(
    /^(\.github\/(actions|workflows)\/|scripts\/release\/|package(-lock)?\.json$|scripts\/standalone-dependencies\.json$)/,
  );
  const setup = full || pipeline || changed(/^(web\/setup\/|server\/(setup\/|local-tls\.js))/);
  const history =
    full ||
    pipeline ||
    changed(
      /^server\/(storage|database|schema|repositories|update-|migrations|account|session|credentials?|identity|vault|local-tls|backup|config|setup|build-identity|secrets?|key)/,
    ) ||
    changed(/^(scripts\/(update-|backup-|launcher)|config\.example\.yaml|deploy\/|Dockerfile|\.dockerignore)/);
  const windows =
    history ||
    setup ||
    changed(
      /^(server\/(index|app|start|network-settings)\.js|installer\/|tools\/tray-win\/|scripts\/(package-|windows-|verify-ffmpeg|build-tray)|.*\.bat$)/,
    );
  const playback =
    full ||
    pipeline ||
    changed(/^(shared\/|web\/(ubuplayer|player|watch|vendor|native-audio|.*(media|sync|playback|subtitle)))/) ||
    changed(
      /^server\/(downloads\/|sources\/|room\/|.*(ffmpeg|media|playback|subtitle|stream|opus|remux|conversion|transcod|encoder|hls|delivery|ingest|av1|track|video|audio|index-|worker|seek|ass-|codec|container|burn-|quality|segment|growing|probe|sync))/,
    ) ||
    changed(
      /^(scripts\/(playback-|build-player|build-subtitle|verify-ffmpeg)|tests\/ffmpeg\/|assets\/demo\/|Dockerfile)/,
    );
  const sources = [...new Set([previous, launchVersion, ...(history ? [minimumVersion] : [])])];
  return { version, previous, baseline: launchVersion, windows, playback, history, setup, full, publish, sources };
}
function fromTree({ version, full, publish, preview = false }) {
  const previous = latest();
  const base = 'v' + previous;
  git('merge-base', '--is-ancestor', base, 'HEAD');
  const paths = git('diff', '--name-only', '--no-renames', '-z', base, ...(preview ? [] : ['HEAD']), '--').split('\0');
  if (preview) paths.push(...git('ls-files', '--others', '--exclude-standard', '-z').split('\0'));
  const current = validate(require('../../package.json').version);
  if (compare(current, previous) < 0) throw Error('The checkout is behind GitHub Latest');
  const result = plan({ previous, version: version || nextVersion(current), files: paths, full, publish });
  if (compare(result.version, current) <= 0) throw Error('Use a version newer than package.json');
  if (git('tag', '--list', 'v' + result.version)) throw Error('The requested tag already exists');
  return result;
}

const pins = ['deploy/compose.yml', 'docs/docker.md', 'docs/remote-access.md'];
function bump(version) {
  validate(version);
  const before = validate(require('../../package.json').version);
  const image = 'ghcr.io/' + repo + ':';
  for (const file of pins) {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes(image + before)) throw Error('Stale image pin in ' + file);
    fs.writeFileSync(file, text.replaceAll(image + before, image + version));
  }
  // Only the root package and its lock entry belong to this application.
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
  if (pkg.version !== before || lock.version !== before || lock.packages[''].version !== before)
    throw Error('Package version mismatch');
  pkg.version = lock.version = lock.packages[''].version = version;
  for (const [file, obj] of [
    ['package.json', pkg],
    ['package-lock.json', lock],
  ])
    fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
}
function dispatch(env) {
  const scheduled = env.GITHUB_EVENT_NAME === 'schedule';
  const publish = !scheduled && env.PUBLISH === 'true';
  if (publish && !env.VERSION) throw Error('Publication requires an explicit version');
  if (publish && [env.GITHUB_ACTOR, env.GITHUB_TRIGGERING_ACTOR].some(actor => actor !== repo.split('/')[0]))
    throw Error('Only the repository owner can publish');
  return {
    version: env.VERSION,
    publish,
    full: scheduled || env.FULL === 'true',
    hostedOnly: scheduled && env.VM_RUNNER !== 'true',
  };
}

function prepare(env) {
  if (
    env.GITHUB_ACTIONS !== 'true' ||
    env.GITHUB_REPOSITORY !== repo ||
    env.GITHUB_REF !== 'refs/heads/main' ||
    !['workflow_dispatch', 'schedule'].includes(env.GITHUB_EVENT_NAME) ||
    git('rev-parse', 'HEAD') !== env.GITHUB_SHA ||
    (env.EXPECTED_SHA && env.EXPECTED_SHA !== env.GITHUB_SHA) ||
    git('status', '--porcelain')
  )
    throw Error('Expected a clean main checkout at the selected revision');
  const settings = dispatch(env);
  const result = fromTree(settings);
  if (settings.hostedOnly) {
    result.windows = false;
    result.full = false;
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, 'Weekly hosted rehearsal only. No Windows VM runner configured.\n\n');
  }
  bump(result.version);
  git('add', '--', 'package.json', 'package-lock.json', ...pins);
  git(
    '-c',
    'user.name=github-actions[bot]',
    '-c',
    'user.email=41898282+github-actions[bot]@users.noreply.github.com',
    'commit',
    '-m',
    'Release v' + result.version,
  );
  result.commit = git('rev-parse', 'HEAD');
  const dir = path.resolve('artifacts/candidate');
  fs.mkdirSync(dir, { recursive: true });
  git('bundle', 'create', path.join(dir, 'candidate.bundle'), 'HEAD', '^' + env.GITHUB_SHA);
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify(result, null, 2) + '\n');
  const outputs = { ...result, sources: result.sources.map(s => 'v' + s).join(' ') };
  for (const [k, v] of Object.entries(outputs)) fs.appendFileSync(env.GITHUB_OUTPUT, k + '=' + v + '\n');
  console.log(result);
  fs.appendFileSync(
    env.GITHUB_STEP_SUMMARY,
    '## ' +
      (result.publish ? 'Release' : 'Rehearsal') +
      ' v' +
      result.version +
      '\n\nCandidate ' +
      result.commit +
      '\n\nUpgrade sources: ' +
      outputs.sources +
      '\n\nWindows VM: ' +
      result.windows +
      ' · extended playback: ' +
      result.playback +
      '\n',
  );
}
if (require.main === module) prepare(process.env);
module.exports = { repo, command, git, validate, compare, nextVersion, plan, fromTree, latest, dispatch };
