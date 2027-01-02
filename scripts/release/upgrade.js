'use strict';
// Usage: node scripts/release/upgrade.js <previous stable tag> <launch baseline tag> [other tags]
// Exercise the checkout that CI is building. All installation state, including the key,
// lives outside the checkout. A release and the launch baseline may be the same tag.
const assert = require('node:assert/strict');
const { execFileSync, fork } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const candidate = path.resolve(__dirname, '../..');
const fixture = path.join(__dirname, 'fixture.js');
const options = { encoding: 'utf8', windowsHide: true, timeout: 180000, stdio: 'pipe' };

function install(tag, work) {
  const root = path.join(work, 'previous');
  const archive = path.join(work, 'previous.tar');
  const ref = 'refs/tags/' + tag;
  fs.mkdirSync(root);
  execFileSync('git', ['archive', '--format=tar', '--output', archive, ref], { ...options, cwd: candidate });
  execFileSync('tar', ['-xf', archive, '-C', root], options);
  assert.equal('v' + require(path.join(root, 'package.json')).version, tag, 'Tag and package disagree');
  const args = ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
  const [cmd, ...argv] = process.platform === 'win32' ? ['cmd.exe', '/d', '/c', 'npm', ...args] : ['npm', ...args];
  execFileSync(cmd, argv, { ...options, cwd: root });
  return root;
}

async function freePort() {
  const socket = net.createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  socket.close();
  await once(socket, 'close');
  return String(port);
}

async function rehearse(tag, work) {
  const previous = install(tag, work);
  const port = await freePort();
  const profile = path.join(work, 'profile');
  const snapshot = path.join(work, 'snapshot');
  const file = path.join(profile, 'config/config.yaml');
  const keys = path.join(profile, 'keys');
  const env = { ...process.env, LOCALAPPDATA: keys, XDG_DATA_HOME: keys, HOME: profile };
  const run = (cwd, ...args) => execFileSync(process.execPath, args, { ...options, cwd, env });
  const probe = (root, mode) => JSON.parse(run(root, fixture, mode, root, file, port));
  const state = action => JSON.parse(run(candidate, 'scripts/update-state.js', action, '--config', file));
  const migrate = () => run(candidate, 'scripts/update-host.js', 'migrate', '--config', file);

  async function verifyRunning(root) {
    const server = fork('server/index.js', ['--config', file], {
      cwd: root,
      env,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const closed = once(server, 'close');
    const timer = setTimeout(() => server.kill('SIGKILL'), 180000);
    try {
      assert.ok(probe(root, 'login').backup);
    } finally {
      if (server.connected) server.send({ type: 'uburoom:shutdown' });
      const [code] = await closed;
      clearTimeout(timer);
      assert.equal(code, 0, 'Fixture server exited abnormally');
    }
  }

  // Exercise the historical configuration migration, including a deliberate opt-out
  // from the new default room. Current versions should leave the YAML untouched.
  const legacy = tag === 'v0.12.0';
  let before = probe(previous, 'seed');
  if (legacy) {
    fs.appendFileSync(file, '\nrooms:\n  single_room: false\n');
    before = probe(previous, 'inspect');
  }
  await verifyRunning(previous);
  fs.cpSync(profile, snapshot, { recursive: true });
  const plan = state('plan');
  assert.equal(plan.schema, before.schema);
  if (legacy) assert.ok(plan.configChanges);
  // Windows and Compose prepare a recovery copy even on releases with no schema changes.
  assert.ok(state('prepare').backup);
  assert.ok(state('rollback').restored);
  assert.deepEqual(probe(previous, 'inspect'), before, 'Interrupted update did not restore original state');

  migrate();
  assert.equal(state('status').pending, !!(plan.databaseChanges || plan.configChanges));
  await verifyRunning(candidate);
  assert.equal(state('status').pending, false);
  const after = probe(candidate, 'inspect');
  assert.equal(after.version, require('../../package.json').version);
  assert.equal(after.schema, require('../../server/storage').SCHEMA_VERSION);
  assert.equal(after.yaml !== before.yaml, plan.configChanges, 'Settings changed unexpectedly');
  if (legacy) {
    const { rooms } = require('yaml').parse(fs.readFileSync(file, 'utf8'));
    assert.equal(rooms.default_room, false);
    assert.equal(rooms.single_room, undefined);
  }
  for (const field of ['account', 'key', 'encrypted', 'room', 'roomName', 'order', 'bookmark', 'tls'])
    assert.deepEqual(after[field], before[field], 'Upgrade changed ' + field);
  const again = state('plan');
  assert.equal(again.databaseChanges, 0);
  assert.equal(again.configChanges, false);
  migrate();
  assert.equal(state('status').pending, false);
  assert.deepEqual(probe(candidate, 'inspect'), after, 'Second migration changed state');

  // A committed update requires matched old code and state, not a database downgrade.
  fs.renameSync(profile, path.join(work, 'updated'));
  fs.renameSync(snapshot, profile);
  await verifyRunning(previous);
  assert.deepEqual(probe(previous, 'inspect'), before, 'Restoring matched backup changed state');
  console.log(
    `PASS ${tag} -> v${after.version} (schema ${before.schema} -> ${after.schema}), sign-in, backup, rollback and restore`,
  );
}

async function main(versions) {
  const tags = versions.map(value => (value.startsWith('v') ? value : 'v' + value));
  assert.ok(tags.length && tags.every(tag => /^v\d+\.\d+\.\d+$/.test(tag)), 'Expected one or more stable release tags');
  for (const tag of new Set(tags)) {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-upgrade-'));
    try {
      await rehearse(tag, work);
    } finally {
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 4 });
    }
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
