'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { DatabaseSync } = require('node:sqlite');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { createHash } = require('node:crypto');
const { loadConfig } = require('../server/config');
const { credentialVault } = require('../server/accounts');
const { createApp } = require('../server/app');
const { migrationPlan } = require('../server/database');
const { planUpdate, pendingUpdate, prepareUpdate, rollbackUpdate, updateBuild } = require('../server/update-state');
const { findUpdate } = require('../server/update-release');

async function populated(t, port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-update-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.yaml');
  const source = `# Keep this comment\nserver:\n  listen: http-proxy\n  trusted_proxies: ['127.0.0.1']\n  host: 127.0.0.1\n  port: ${port}\n  public_url: https://localhost:${port}\naccess:\n  discord_server: false\n  accounts: true\noperator:\n  identities: ['local:fixture-account']\nstorage:\n  credential_key_file: fixture.key\nrooms:\n  max_saved: 14 # Keep this choice\n`;
  fs.writeFileSync(file, source);
  const config = loadConfig(file, []);
  const key = Buffer.alloc(32, 43);
  fs.writeFileSync(config.credentialKeyFile, key);
  const app = createApp(config);
  const { userId } = await app.localAccounts.createFirst({
    username: 'operator',
    name: 'Alice',
    password: 'fixture operator password',
    subject: 'fixture-account',
  });
  const room = await app.watch.roomState.store.create(userId, { name: 'Saved room', visibility: 'private' });
  app.registry.credential('plex', 'fixture-source', { token: 'encrypted-fixture' });
  // A queued entry must survive the room migration with its id and state.
  app.registry.db
    .prepare(
      `INSERT INTO watch_queue_entries(id,roomId,state,rank,serverId,mediaId,type,title,duration,createdAt,updatedAt,uploadState)
      VALUES ('queued-entry',?,'pending',0,'uploads:fixture','a1','movie','Queued',1,1,1,'uploading')`,
    )
    .run(room.id);
  // Another room's queue is the lineup of its next watch night, which takes it over in schema 25.
  const nightRoom = await app.watch.roomState.store.create(userId, { name: 'Night room', visibility: 'public' });
  const night = {
    creatorId: userId,
    title: 'Night',
    description: '',
    timeZone: 'UTC',
    state: 'scheduled',
    discord: null,
  };
  const later = hours => new Date(Date.now() + hours * 3600000).toISOString();
  const row = app.registry.db.prepare(
    `INSERT INTO watch_queue_entries(id,roomId,state,rank,serverId,mediaId,type,title,duration,createdAt,updatedAt)
      VALUES (?,?,'pending',?,'fixture','a1','movie','Planned',1,1,1)`,
  );
  app.registry.transaction(() => {
    for (const [id, hours] of Object.entries({ 'second-night': 48, 'first-night': 24 }))
      app.watch.events.write({
        ...night,
        id,
        roomId: nightRoom.id,
        start: later(hours),
        end: later(hours + 2),
        createdAt: 1,
        updatedAt: 1,
      });
    // The default room's queue is everyone's, night or not.
    app.watch.events.write({
      ...night,
      id: 'default-night',
      roomId: app.watch.roomState.defaultId,
      start: later(24),
      end: later(26),
      createdAt: 1,
      updatedAt: 1,
    });
    row.run('planned-0', nightRoom.id, 0);
    row.run('planned-1', nightRoom.id, 1);
    row.run('default-queued', app.watch.roomState.defaultId, 0);
  });
  app.registry.db.exec('BEGIN');
  app.registry.db.exec('DROP INDEX watch_queue_event_rank; ALTER TABLE watch_queue_entries DROP COLUMN eventId;');
  // Recorded under the names schema 23 retires, the way a single-room server has it.
  app.registry.db.exec(
    "UPDATE meta SET key='singleRoomId' WHERE key='defaultRoomId'; UPDATE meta SET key='singleRoomDefaultHosts' WHERE key='defaultRoomHosts';",
  );
  // Schema 24 adds a column and renames an untouched default room.
  app.registry.db.exec(
    "ALTER TABLE watch_rooms DROP COLUMN untidied; UPDATE watch_rooms SET name='Room' WHERE id=(SELECT value FROM meta WHERE key='singleRoomId');",
  );
  app.registry.db.exec('PRAGMA user_version=22; COMMIT;');
  await app.close();
  return { config, file, source, userId, room, key };
}

function verifyState(fixture, version) {
  const { config, userId, room, key } = fixture;
  const db = new DatabaseSync(config.accountFile, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, version);
    assert.equal(db.prepare('SELECT name FROM users WHERE id=?').get(userId).name, 'Alice');
    assert.equal(db.prepare('SELECT name FROM watch_rooms WHERE id=?').get(room.id).name, 'Saved room');
    const credential = db.prepare('SELECT value FROM credentials').get();
    assert.equal(credentialVault(key).open(JSON.parse(credential.value)).token, 'encrypted-fixture');
    assert.deepEqual(fs.readFileSync(config.credentialKeyFile), key);
    const queued = db.prepare("SELECT state,rank,uploadState FROM watch_queue_entries WHERE id='queued-entry'").get();
    assert.deepEqual({ ...queued }, { state: 'pending', rank: 0, uploadState: 'uploading' });
    const waiting = db.prepare("SELECT * FROM watch_queue_entries WHERE id<>'queued-entry' ORDER BY id").all();
    assert.deepEqual(
      waiting.map(item => [item.id, item.state, item.rank, item.eventId ?? null]),
      [
        ['default-queued', 'pending', 0, null],
        ['planned-0', version >= 25 ? 'planned' : 'pending', 0, version >= 25 ? 'first-night' : null],
        ['planned-1', version >= 25 ? 'planned' : 'pending', 1, version >= 25 ? 'first-night' : null],
      ],
    );
    assert.equal(
      /'arriving'/.test(db.prepare("SELECT sql FROM sqlite_master WHERE name='watch_queue_entries'").get().sql),
      version >= 22,
    );
    const defaultRoom = db
      .prepare(
        "SELECT r.* FROM watch_rooms r JOIN meta m ON m.value=r.id WHERE m.key IN ('defaultRoomId','singleRoomId')",
      )
      .get();
    assert.equal(defaultRoom.name, version >= 24 ? 'Main room' : 'Room');
    if (version >= 24) {
      assert.equal(defaultRoom.untidied, 0);
      assert.equal(
        db.prepare('SELECT untidied FROM watch_rooms WHERE id=?').get(room.id).untidied,
        1,
        'old rooms wait',
      );
    }
    assert.equal(
      db.prepare('SELECT count(*) AS n FROM meta WHERE key=?').get(version >= 23 ? 'defaultRoomId' : 'singleRoomId').n,
      1,
    );
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS n FROM sqlite_master WHERE type='index' AND tbl_name='watch_queue_entries' AND name LIKE 'watch_queue_%'",
        )
        .get().n,
      version >= 25 ? 4 : 3,
    );
  } finally {
    db.close();
  }
}

const entry = path.join(__dirname, '..', 'server', 'index.js');
const stateCli = path.join(__dirname, '..', 'scripts', 'update-state.js');
const hostCli = path.join(__dirname, '..', 'scripts', 'update-host.js');

test('the direct update floor matches the published intermediate release', () => {
  const floor = require('../server/update-baseline.json');
  for (const v of [20, 21])
    assert.throws(
      () => migrationPlan(v),
      error => error.message.includes(floor.minimumVersion),
    );
  assert.equal(migrationPlan(floor.minimumSchema)[0].version, 23);
});
test('standalone updaters enforce the manifest floor', () => {
  const { checkMinimum } = require('../scripts/update-host');
  for (const invalid of [undefined, 'bad', '0.12.1', ['0.9.0']]) assert.throws(() => checkMinimum('0.12.0', invalid));
  checkMinimum('0.12.0', '0.12.0');
  checkMinimum('0.12.0', '0.9.0');
});

test('current schema preserves omitted default room even with creation disabled', async t => {
  const fixture = await populated(t, 6772);
  prepareUpdate(fixture.file, updateBuild());
  fs.writeFileSync(fixture.file, fixture.source + '  creators: nobody\n');
  const plan = planUpdate(fixture.file);
  assert.equal(plan.updated, plan.original);
  assert.equal(plan.config.defaultRoom, true);
  fs.writeFileSync(fixture.file, plan.updated);
  assert.equal(planUpdate(fixture.file).updated, plan.updated);
});

test('an explicit legacy opt-out survives while omitted room settings follow startup defaults', async t => {
  const fixture = await populated(t, 6773);
  fs.appendFileSync(fixture.file, '  creators: nobody\n');
  const plan = planUpdate(fixture.file);
  assert.equal(plan.updated, plan.original);
  assert.equal(plan.config.defaultRoom, true);
  fs.writeFileSync(fixture.file, fixture.source + '  single_room: false\n');
  const legacy = planUpdate(fixture.file);
  assert.equal(legacy.config.defaultRoom, false);
  fs.writeFileSync(fixture.file, legacy.updated);
  assert.equal(planUpdate(fixture.file).updated, legacy.updated);
});

test('an update turns single room settings into the default room settings, once', async t => {
  const fixture = await populated(t, 6771);
  fs.appendFileSync(fixture.file, "  single_room: true\n  single_room_leader_plex_id: '102'\n");
  const { updated } = planUpdate(fixture.file);
  assert.match(updated, /default_room: true/);
  assert.match(updated, /creators: nobody/);
  assert.match(updated, /default_room_leader: plex:102/);
  assert.doesNotMatch(updated, /single_room/);
  assert.match(updated, /max_saved: 14 # Keep this choice/);
  fs.writeFileSync(fixture.file, updated);
  assert.equal(planUpdate(fixture.file).updated, updated, 'a second run changes nothing');
});

test('an update removes the trusted tier, moves what named it to admins and says who lost it', async t => {
  const fixture = await populated(t, 6771);
  const yaml = fs.readFileSync(fixture.file, 'utf8');
  fs.writeFileSync(
    fixture.file,
    yaml +
      "  trusted_plex_ids: ['202']\n  trusted_discord_ids: []\nevents:\n  schedulers: 'trusted'\nguests:\n  issuers: trusted\n",
  );
  const { updated, notes } = planUpdate(fixture.file);
  assert.doesNotMatch(updated.replace(/^#.*$/gm, ''), /trusted_(?!proxies)|: '?trusted/);
  assert.match(updated, /schedulers: 'admins'/);
  assert.match(updated, /issuers: admins/);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /trusted_plex_ids: 202/);
  assert.match(updated, /# The update removed the trusted tier.*202/, 'the config keeps a record');
  fs.writeFileSync(fixture.file, updated);
  const again = planUpdate(fixture.file);
  assert.equal(again.updated, updated, 'a second run changes nothing');
  assert.deepEqual(again.notes, []);
});

test('config migration preserves quoted and numeric-looking Discord server keys through prepare and replan', async t => {
  const fixture = await populated(t, 6771);
  const guilds = ['123456789012345678', '123456789012345679'];
  fs.appendFileSync(
    fixture.file,
    '  single_room: false\ndiscord:\n  guild_defaults:\n' +
      `    ${guilds[0]}: {external_events: true, text_channels: ['223456789012345678']}\n` +
      `    '${guilds[1]}': {external_events: false, text_channels: ['223456789012345679']}\n`,
  );
  const plan = planUpdate(fixture.file);
  assert.notEqual(plan.updated, plan.original);
  assert.deepEqual(Object.keys(plan.config.discordGuildDefaults), guilds);
  prepareUpdate(fixture.file, updateBuild());
  const saved = loadConfig(fixture.file, []);
  assert.equal(saved.defaultRoom, false);
  assert.deepEqual(saved.discordGuildDefaults, plan.config.discordGuildDefaults);
  const again = planUpdate(fixture.file);
  assert.equal(again.updated, plan.updated);
  assert.equal(again.updated, again.original);
  assert.deepEqual(again.config.discordGuildDefaults, saved.discordGuildDefaults);
  verifyState(fixture, 25);
});

test('an update removes discord.share_channel_id and names a channel no destination lists', async t => {
  const fixture = await populated(t, 6771);
  const yaml = fs.readFileSync(fixture.file, 'utf8');
  const listed =
    "discord:\n  share_channel_id: '223456789012345678'\n  guild_defaults:\n" +
    "    '123456789012345678': {external_events: true, text_channels: ['223456789012345678']}\n";
  fs.writeFileSync(fixture.file, yaml + listed);
  const kept = planUpdate(fixture.file);
  assert.doesNotMatch(kept.updated, /share_channel_id/);
  assert.match(kept.updated, /text_channels: \[ '223456789012345678' \]|text_channels: \['223456789012345678'\]/);
  assert.deepEqual(kept.notes, [], 'a channel already listed needs no note');

  fs.writeFileSync(fixture.file, yaml + "discord:\n  share_channel_id: '323456789012345678'\n");
  const { updated, notes } = planUpdate(fixture.file);
  assert.doesNotMatch(updated.replace(/^#.*$/gm, ''), /share_channel_id/);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /323456789012345678/);
  assert.match(updated, /# The update removed discord\.share_channel_id \(323456789012345678\)/);
  fs.writeFileSync(fixture.file, updated);
  const again = planUpdate(fixture.file);
  assert.equal(again.updated, updated, 'a second run changes nothing');
  assert.deepEqual(again.notes, []);
});

test('explicit update migrates populated schema 22 and activates only after listening', async t => {
  const port = 0;
  // Load config using a valid port and then verify the real process using its readiness IPC.
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(port, '127.0.0.1', resolve));
  const targetPort = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const fixture = await populated(t, targetPort);
  assert.equal(planUpdate(fixture.file).pending.length, 3);
  assert.match(
    spawnSync(process.execPath, [entry, '--config', fixture.file], { encoding: 'utf8', timeout: 30_000 }).stderr,
    /needs an update\..*update-host\.js migrate/,
  );
  const backup = prepareUpdate(fixture.file, updateBuild());
  assert.ok(fs.existsSync(path.join(backup, 'accounts.sqlite')));
  verifyState(fixture, 25);
  const migrated = fs.readFileSync(fixture.file, 'utf8');
  assert.match(migrated, /# Keep this comment/);
  assert.match(migrated, /max_saved: 14 # Keep this choice/);
  assert.equal(migrated, fixture.source, 'schema migration leaves modern YAML byte-for-byte intact');
  const child = spawn(process.execPath, [entry, '--config', fixture.file, '--activate-update'], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += chunk;
  });
  const exited = once(child, 'exit');
  try {
    const message = await Promise.race([
      once(child, 'message').then(([value]) => value),
      exited.then(() => assert.fail(stderr)),
    ]);
    assert.equal(message.type, 'uburoom:server-ready');
    assert.equal(pendingUpdate(fixture.file), null);
    assert.equal(rollbackUpdate(fixture.file), false);
    const response = await fetch(`http://127.0.0.1:${targetPort}/api/local-accounts/sign-in`, {
      method: 'POST',
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': `localhost:${targetPort}`,
        'content-type': 'application/json',
        origin: fixture.config.publicUrl,
      },
      body: JSON.stringify({ username: 'operator', password: 'fixture operator password' }),
    });
    assert.equal(response.status, 200, await response.text());
  } finally {
    if (child.exitCode === null) {
      child.send({ type: 'uburoom:shutdown' });
      await exited;
    }
  }
});

test('an installation updated in place migrates with one command, recovers, and finishes on its first start', async t => {
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const fixture = await populated(t, port);
  const host = (...args) =>
    spawnSync(process.execPath, [hostCli, ...args, '--config', fixture.file], { encoding: 'utf8', timeout: 60_000 });

  const migrated = host('migrate');
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.match(migrated.stdout, /database changes: 3/);
  verifyState(fixture, 25);
  assert.equal(pendingUpdate(fixture.file).record.armed, true);
  assert.notEqual(host('migrate').status, 0, 'a second migration waits for the first to finish');

  // Before the new version starts, the previous state comes back exactly.
  const recovered = host('migrate-recover');
  assert.equal(recovered.status, 0, recovered.stderr);
  verifyState(fixture, 22);
  assert.equal(pendingUpdate(fixture.file), null);

  assert.equal(host('migrate').status, 0);
  // An ordinary start of the updated code finishes the update.
  const child = spawn(process.execPath, [entry, '--config', fixture.file], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += chunk;
  });
  const exited = once(child, 'exit');
  try {
    const message = await Promise.race([
      once(child, 'message').then(([value]) => value),
      exited.then(() => assert.fail(stderr)),
    ]);
    assert.equal(message.type, 'uburoom:server-ready');
    assert.equal(pendingUpdate(fixture.file), null);
  } finally {
    if (child.exitCode === null) {
      child.send({ type: 'uburoom:shutdown' });
      await exited;
    }
  }
  verifyState(fixture, 25);
  assert.notEqual(host('migrate-recover').status, 0, 'a started version owns the database');
  const again = host('migrate');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /Nothing to migrate/);
});

test('failed migration leaves live state untouched and an interrupted or failed launch can restore it', async t => {
  const busy = net.createServer();
  await new Promise(resolve => busy.listen(0, '127.0.0.1', resolve));
  t.after(() => busy.close());
  const fixture = await populated(t, busy.address().port);
  const db = new DatabaseSync(fixture.config.accountFile);
  db.exec("INSERT INTO meta(key,value) SELECT 'defaultRoomHosts', value FROM meta WHERE key='singleRoomId'");
  db.exec("INSERT INTO meta(key,value) SELECT 'defaultRoomId', value FROM meta WHERE key='singleRoomId'");
  db.close();
  assert.throws(() => prepareUpdate(fixture.file, updateBuild()), /UNIQUE constraint failed/);
  assert.equal(pendingUpdate(fixture.file), null);
  assert.equal(fs.readFileSync(fixture.file, 'utf8'), fixture.source);
  verifyState(fixture, 22);
  const cleaned = new DatabaseSync(fixture.config.accountFile);
  cleaned.exec("DELETE FROM meta WHERE key IN ('defaultRoomId','defaultRoomHosts')");
  cleaned.close();
  prepareUpdate(fixture.file, updateBuild());
  assert.match(
    spawnSync(process.execPath, [entry, '--config', fixture.file], { encoding: 'utf8' }).stderr,
    /update is pending/,
  );
  const pending = pendingUpdate(fixture.file);
  const receipt = path.join(pending.directory, 'recovery.json');
  const completedPreparation = fs.readFileSync(receipt);
  fs.writeFileSync(receipt, JSON.stringify({ ...pending.record, prepared: false }));
  const interrupted = spawnSync(process.execPath, [entry, '--config', fixture.file, '--activate-update'], {
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(interrupted.status, 1, interrupted.stderr);
  assert.match(interrupted.stderr, /interrupted while writing state/);
  fs.writeFileSync(receipt, completedPreparation);
  const startup = spawnSync(process.execPath, [entry, '--config', fixture.file, '--activate-update'], {
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(startup.status, 1, startup.stderr);
  assert.match(startup.stderr, /EADDRINUSE/);
  assert.ok(pendingUpdate(fixture.file));
  const recovery = spawnSync(process.execPath, [stateCli, 'rollback', '--config', fixture.file], { encoding: 'utf8' });
  assert.equal(recovery.status, 0, recovery.stderr);
  assert.deepEqual(JSON.parse(recovery.stdout), { restored: true });
  assert.equal(fs.readFileSync(fixture.file, 'utf8'), fixture.source);
  verifyState(fixture, 22);
});

test('update discovery only exposes managed artifacts matching the verified release', async () => {
  const tag = 'v0.11.0';
  const root = `https://github.com/radbot44/uburoom/releases/download/${tag}`;
  const commit = 'a'.repeat(40);
  const manifest = JSON.stringify({ format: 1, version: '0.11.0', commit, minimumVersion: '0.9.0' });
  const release = {
    tag_name: tag,
    assets: [
      {
        name: 'uburoom-update.json',
        browser_download_url: `${root}/uburoom-update.json`,
        size: Buffer.byteLength(manifest),
        digest: `sha256:${createHash('sha256').update(manifest).digest('hex')}`,
      },
      {
        name: 'uburoom-0.11.0-gaaaaaaa-setup.exe',
        browser_download_url: 'https://example.com/setup.exe',
        size: 1,
        digest: `sha256:${'0'.repeat(64)}`,
      },
    ],
  };
  const request = async url =>
    url === `${root}/uburoom-update.json` ? new Response(manifest) : Response.json(release);
  const result = await findUpdate({ request, installed: '0.10.0', kind: 'installer' });
  assert.equal(result.managed, true);
  assert.equal(result.commit, commit);
  assert.equal(result.installer, null);
  assert.equal((await findUpdate({ request, installed: '0.8.0' })).managed, false);
  assert.equal((await findUpdate({ request, installed: '0.11.0' })).available, false);
  release.assets[0].digest = `sha256:${'0'.repeat(64)}`;
  await assert.rejects(findUpdate({ request, installed: '0.10.0' }), /verification failed/);
});
