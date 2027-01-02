#!/usr/bin/env node
'use strict';

// Linux runner only. Pass the registry's exact manifest and compressed layers between jobs.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { sourceRecord } = require('./docker-sources');
const { version } = require('../../package.json');

const repository = 'radbot44/uburoom';
const image = `ghcr.io/${repository}:${version}`;
const platform = 'linux/amd64';
const config = '/config/config.yaml';
const composeFiles = ['compose.yml', 'compose.intel.yml', 'compose.nvidia.yml'];
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const sha256 = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

function run(file, args, options = {}) {
  return execFileSync(file, args, {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'inherit'],
    maxBuffer: 32 * 1024 * 1024,
    timeout: 600_000,
    ...options,
  })?.trim();
}
const docker = (...args) => run('docker', args);
const execute = (ref, ...args) => docker('run', '--rm', '--network', 'none', ref, ...args);

function checkPaths(list) {
  for (const file of list.replaceAll('\\', '/').split(/\r?\n/)) {
    if (
      /(^|\/)(personal|secrets|\.git|\.npmrc|\.env[^/]*|config\.yaml|\.\.)(\/|$)|\.(key|pem|p12|pfx|db|sqlite)(-|$)/i.test(
        file,
      )
    )
      throw new Error('Unexpected private material in distribution: ' + file);
  }
}

function verifyImage(ref, info) {
  const [metadata] = JSON.parse(docker('image', 'inspect', ref));
  assert.equal(metadata.Os + '/' + metadata.Architecture, platform);
  assert.equal(metadata.Config.Labels['org.opencontainers.image.revision'], info.commit);
  assert.equal(metadata.Config.Labels['org.opencontainers.image.version'], info.version);
  assert(metadata.RepoDigests.includes(ref.slice(0, ref.lastIndexOf(':')) + '@' + info.digest));
  const build = JSON.parse(execute(ref, 'cat', 'BUILD_INFO.json')).uburoom;
  assert.equal(build.version, info.version);
  assert.equal(build.commit, info.commit);
  assert.equal(build.dirty, false);
  const files = execute(ref, 'find', '/app', '-print');
  checkPaths(files);
  for (const file of ['LICENSE', 'scripts/update-state.js', 'server/index.js'])
    assert(files.split('\n').includes('/app/' + file), 'Missing image file: ' + file);
}

// Use the release Compose file's mounts, including the separate credential volume.
// A disposable project name keeps every tested version independent.
function rehearse(work, ref, previous) {
  const project = 'release-' + randomUUID();
  const override = path.join(work, 'override.json');
  const compose = (...args) =>
    docker('compose', '-p', project, '-f', path.join(work, 'local.yml'), '-f', override, ...args);
  function select(target, activate = false) {
    const fixture = path.join(work, 'source/scripts/release/fixture.js');
    const service = { image: target, volumes: [fixture + ':/fixture.js:ro'] };
    if (activate) service.command = ['node', 'server/index.js', '--config', config, '--activate-update'];
    fs.writeFileSync(override, JSON.stringify({ services: { uburoom: service } }));
  }
  const once = (...args) => JSON.parse(compose('run', '--rm', '-T', '--no-deps', 'uburoom', 'node', ...args));
  const fixture = action => once('/fixture.js', action, '/app', config, '5756');
  const state = action => once('scripts/update-state.js', action, '--config', config);
  const up = () => compose('up', '-d', '--no-build', '--wait', '--wait-timeout', '100', '--force-recreate');
  function login(expected) {
    up();
    const result = JSON.parse(compose('exec', '-T', 'uburoom', 'node', '/fixture.js', 'login', '/app', config, '5756'));
    assert.equal(result.version, expected);
    assert(result.signedIn && result.backup, 'Expected working account and backup');
    compose('stop');
  }
  select(previous ? `ghcr.io/${repository}:${previous}` : ref);
  const service = JSON.parse(compose('config', '--format', 'json')).services.uburoom;
  assert(service.ports.every(port => port.host_ip === '127.0.0.1'));
  for (const target of ['/config', '/var/lib/uburoom'])
    assert(service.volumes.some(mount => mount.type === 'volume' && mount.target === target));
  try {
    compose('pull');
    if (!previous) {
      up(); // With empty volumes, the image health check exercises the setup server.
      compose('stop');
    }
    const before = fixture('seed');
    login(previous || version);
    let configChanges = false;
    if (previous) {
      select(ref);
      const plan = state('plan');
      assert.equal(plan.schema, before.schema);
      configChanges = plan.configChanges;
      assert(state('prepare').backup);
      assert(state('rollback').restored);
      select(`ghcr.io/${repository}:${previous}`);
      assert.deepEqual(fixture('inspect'), before);
      select(ref);
      assert(state('prepare').backup);
      select(ref, true);
    }
    login(version);
    const after = fixture('inspect');
    assert.equal(after.yaml !== before.yaml, configChanges, 'Settings changed unexpectedly');
    for (const key of ['account', 'key', 'encrypted', 'room', 'roomName', 'order', 'bookmark', 'tls']) {
      assert(before[key] != null, 'Fixture missing ' + key);
      assert.deepEqual(after[key], before[key], 'Changed ' + key);
    }
    assert.equal(state('status').pending, false);
    const again = state('plan');
    assert.equal(again.databaseChanges, 0);
    assert.equal(again.configChanges, false);
  } finally {
    compose('down', '--volumes');
  }
}

async function build(work, out, commit, tags) {
  const assets = path.join(out, 'assets');
  const source = path.join(work, 'source');
  fs.mkdirSync(assets, { recursive: true });
  fs.mkdirSync(source);
  const archive = path.join(work, 'source.tar');
  run('git', ['archive', '--output=' + archive, commit]);
  checkPaths(run('tar', ['-tf', archive]));
  run('tar', ['-xf', archive, '-C', source]);
  for (const file of composeFiles) fs.copyFileSync(path.join(source, 'deploy', file), path.join(assets, file));
  fs.copyFileSync(path.join(assets, 'compose.yml'), path.join(work, 'compose.yml'));
  const compose = fs.readFileSync(path.join(work, 'compose.yml'), 'utf8');
  assert.equal(/^\s*image:\s*(\S+)\s*$/m.exec(compose)?.[1], image, 'Stale Compose image');
  fs.writeFileSync(path.join(work, 'local.yml'), compose.replace('"5756:5756"', '"127.0.0.1::5756"'));
  const recipe = fs.readFileSync(path.join(source, 'Dockerfile'), 'utf8');
  const [line, nodeBase] = /^FROM (node:[\w.-]+)/.exec(recipe);
  const baseDigest = run('skopeo', [
    'inspect',
    '--no-tags',
    '--format',
    '{{.Digest}}',
    'docker://docker.io/library/' + nodeBase,
  ]);
  assert.match(baseDigest, digestPattern);
  const base = nodeBase + '@' + baseDigest;
  const registry = docker('run', '--rm', '-d', '-p', '127.0.0.1::5000', 'registry:2');
  try {
    const ref = docker('port', registry, '5000/tcp') + '/uburoom:' + version;
    run(
      'docker',
      [
        'build',
        '--platform',
        platform,
        '--provenance=false',
        '--build-arg',
        'UBUROOM_REVISION=' + commit,
        '--label',
        'org.opencontainers.image.version=' + version,
        '-t',
        ref,
        '-f',
        '-',
        source,
      ],
      { input: recipe.replace(line, 'FROM ' + base), stdio: ['pipe', 'inherit', 'inherit'] },
    );
    // Export a single manifest even when the runner uses the containerd image store.
    docker('push', '--platform', platform, ref);
    const dir = path.join(work, 'image');
    run('skopeo', ['copy', '--preserve-digests', '--src-tls-verify=false', 'docker://' + ref, 'dir:' + dir]);
    const digest = sha256(fs.readFileSync(path.join(dir, 'manifest.json')));
    const tests = [];
    const info = { version, commit, image, platform, base, digest, tests };
    rehearse(work, ref);
    verifyImage(ref, info);
    tests.push('Compose pull, setup health, container recreation, sign-in, backup and state preservation');
    for (const tag of new Set(tags)) {
      assert.match(tag, /^v\d+\.\d+\.\d+$/);
      rehearse(work, ref, tag.slice(1));
      tests.push('Populated upgrade and pre-activation rollback from ' + tag);
    }
    const inventory = execute(
      ref,
      'dpkg-query',
      '-W',
      '-f=${binary:Package}\\t${Version}\\t${source:Package}\\t${source:Version}\\n',
    );
    info.node = execute(ref, 'node', '-v');
    info.ffmpeg = /^ffmpeg\t([^\t]+)/m.exec(inventory)[1];
    const records = await sourceRecord(work, info, inventory);
    const bundle = path.join(assets, `uburoom-docker-source-${version}-linux-amd64.tar.gz`);
    run('tar', ['-czf', bundle, '-C', work, 'source', 'compose.yml', ...records]);
    checkPaths(run('tar', ['-tf', bundle]));
    run('tar', ['-cf', path.join(out, 'image.tar'), '-C', dir, '.']);
    fs.writeFileSync(path.join(out, 'docker.json'), JSON.stringify(info, null, 2) + '\n');
    console.log(JSON.stringify(info));
  } finally {
    docker('stop', registry);
  }
}

async function remoteDigest() {
  const token = await fetch(`https://ghcr.io/token?service=ghcr.io&scope=repository:${repository}:pull`);
  assert(token.ok, 'Could not obtain anonymous GHCR pull token');
  const response = await fetch(`https://ghcr.io/v2/${repository}/manifests/${version}`, {
    headers: {
      Authorization: 'Bearer ' + (await token.json()).token,
      Accept: 'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json',
    },
  });
  if (response.status === 404) return null;
  assert(response.ok, 'Failed to inspect GHCR tag: HTTP ' + response.status);
  return sha256(Buffer.from(await response.arrayBuffer()));
}

async function publish(work, out, commit) {
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.GITHUB_REPOSITORY, repository);
  assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch');
  assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
  assert.equal(process.env.PUBLISH, 'true');
  assert.equal(process.env.VERSION, version);
  const info = JSON.parse(fs.readFileSync(path.join(out, 'docker.json')));
  assert.equal(info.commit, commit);
  assert.equal(info.version, version);
  assert.equal(info.platform, platform);
  assert.equal(info.image, image);
  assert.match(info.digest, digestPattern);
  const prior = await remoteDigest();
  if (prior) {
    assert.equal(prior, info.digest, 'Refusing to overwrite a released Docker image');
  } else {
    const dir = path.join(work, 'image');
    fs.mkdirSync(dir);
    run('tar', ['-xf', path.join(out, 'image.tar'), '-C', dir]);
    assert.equal(sha256(fs.readFileSync(path.join(dir, 'manifest.json'))), info.digest);
    const auth = path.join(work, 'credentials.json');
    assert(process.env.GITHUB_ACTOR && process.env.GH_TOKEN, 'Missing GHCR publication credentials');
    run('skopeo', ['login', '--authfile', auth, '-u', process.env.GITHUB_ACTOR, '--password-stdin', 'ghcr.io'], {
      input: process.env.GH_TOKEN + '\n',
    });
    run('skopeo', ['copy', '--preserve-digests', '--authfile', auth, 'dir:' + dir, 'docker://' + image]);
  }
  assert.equal(await remoteDigest(), info.digest, 'Public Docker manifest mismatch');
  const anonymous = path.join(work, 'anonymous');
  fs.mkdirSync(anonymous);
  docker('--config', anonymous, 'pull', '--platform', platform, image);
  verifyImage(image, info);
  console.log('Anonymous Docker pull verified', image, info.digest);
}

async function main([action, output, ...tags]) {
  assert(process.platform === 'linux' && process.arch === 'x64', 'Linux x86-64 runner required');
  assert(output && ['build', 'publish'].includes(action), 'Use docker.js build|publish <directory> [vX.Y.Z ...]');
  const commit = run('git', ['rev-parse', 'HEAD']);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-docker-'));
  try {
    await (action === 'build' ? build : publish)(work, path.resolve(output), commit, tags);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (require.main === module)
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });

module.exports = { checkPaths, remoteDigest };
