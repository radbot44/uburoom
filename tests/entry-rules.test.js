'use strict';
// Entry rules (phase 3 of docs/archive/media-sources-plan.md): the owner picks which rules let people in and
// any one that matches is enough. Each rule admits on its own; someone matching none stays out.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fixture } = require('./helpers/account-app');
const { accessPolicy } = require('./helpers/access');
const { Admission } = require('../server/admission');
const { Accounts, credentialVault } = require('../server/accounts');
const { currentSignal, runOperation } = require('../server/operation');

const tls = { skip: !fs.existsSync(path.join(__dirname, '../certs/server-cert.pem')) };

test('a Discord server member gets in through the Discord rule, and nobody else does', tls, async t => {
  const f = await fixture(t, undefined, { accessPolicy: accessPolicy() });
  const member = f.browser();
  await member.discord('guest');
  assert.equal((await member.request('/api/watch/me')).status, 200);
  // A Plex account is no way in while no member rule names a Plex source.
  const plex = f.browser();
  assert.equal((await plex.plex('alice')).status, 302);
  assert.equal((await plex.request('/api/watch/me')).status, 401);
  // Without the server password rule, entering a password admits nobody.
  const guesser = f.browser();
  assert.equal((await guesser.request('/api/watch/entry', { password: 'anything' })).status, 403);
  assert.equal((await guesser.request('/api/watch/me')).status, 401);
  // A Discord account that is not a member is not let in either.
  f.members.delete(f.provider.subjects.guest2);
  const outsider = f.browser();
  await outsider.discord('guest2');
  assert.equal((await outsider.request('/api/watch/me')).status, 401);
  const config = (await outsider.request('/api/watch/config')).body;
  assert.deepEqual(config.access, { discord: true, plex: false, password: false, accounts: false, publicWeb: true });
});

test(
  'the server password lets anyone in as a named guest, once per browser, and only with the right password',
  tls,
  async t => {
    const f = await fixture(t, undefined, {
      accessPolicy: accessPolicy({ discordServer: false, password: true }),
      serverPassword: 'swordfish',
      channels: [],
    });
    const first = f.browser();
    assert.equal((await first.request('/api/watch/entry', { password: 'wrong' })).status, 403);
    assert.equal(
      (await first.request('/api/watch/entry', { password: 'swordfish' }, { Origin: 'https://attacker.invalid' }))
        .status,
      429,
      'another site cannot enter for a visitor',
    );
    const entered = await first.request('/api/watch/entry', { password: 'swordfish', name: 'Visitor' });
    assert.equal(entered.status, 200);
    assert.equal(entered.body.name, 'Visitor');
    const me = (await first.request('/api/watch/me')).body;
    assert.equal(me.account.name, 'Visitor');
    assert.equal(me.account.guest, 1, 'a password guest is a guest, not an account');
    assert.equal(me.owner, false);
    assert.equal(me.adminEligible, false);
    assert.equal(JSON.stringify(me).includes('swordfish'), false);
    assert.equal((await f.app.hub.mediaFor({ userId: me.account.id })).principal, 'discord-shared');
    assert.equal((await first.post('/api/watch/rooms', {})).status, 201);
    // The same browser keeps its guest and name; entering again with a new name renames it.
    const again = await first.request('/api/watch/entry', { password: 'swordfish' });
    assert.equal((await first.request('/api/watch/me')).body.account.id, me.account.id);
    assert.equal(again.body.name, 'Visitor');
    await first.request('/api/watch/entry', { password: 'swordfish', name: 'Visitor Two' });
    assert.equal((await first.request('/api/watch/me')).body.account.id, me.account.id);
    assert.equal((await first.request('/api/watch/me')).body.account.name, 'Visitor Two');
    // Another browser is another guest, offered a random name when it gives none.
    const second = f.browser();
    const other = await second.request('/api/watch/entry', { password: 'swordfish' });
    assert.equal(other.status, 200);
    assert.ok(other.body.name);
    const secondMe = (await second.request('/api/watch/me')).body;
    assert.notEqual(secondMe.account.id, me.account.id);
    // Names follow the ordinary display-name rules.
    assert.equal(
      (await f.browser().request('/api/watch/entry', { password: 'swordfish', name: 'a\u0000b' })).status,
      400,
    );
    // Wrong guesses are limited per address.
    const statuses = [];
    for (let attempt = 0; attempt < 12; attempt++)
      statuses.push((await f.browser().request('/api/watch/entry', { password: 'guess' + attempt })).status);
    assert.ok(statuses.includes(429), 'guessing is rate limited');
    assert.deepEqual((await second.request('/api/watch/config')).body.access, {
      discord: false,
      plex: false,
      password: true,
      accounts: false,
      publicWeb: true,
    });
  },
);

test('changing the server password ends every session admitted with the old one', tls, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-password-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const disk = { accountFile: path.join(dir, 'accounts.sqlite'), credentialKeyFile: path.join(dir, 'original.key') };
  const start = password =>
    fixture(t, undefined, {
      ...disk,
      accessPolicy: accessPolicy({ discordServer: false, password: true }),
      serverPassword: password,
    });
  let f = await start('first-password');
  const browser = f.browser();
  await browser.request('/api/watch/entry', { password: 'first-password', name: 'Returning' });
  const id = (await browser.request('/api/watch/me')).body.account.id;
  const cookie = browser.jar.get('__Host-uburoom');
  await f.app.close();
  // Same password after a restart: the session stays.
  f = await start('first-password');
  let again = f.browser();
  again.jar.set('__Host-uburoom', cookie);
  assert.equal((await again.request('/api/watch/me')).status, 200);
  await f.app.close();
  // A new password: the old session no longer gets in, though the browser keeps its guest name.
  f = await start('second-password');
  again = f.browser();
  again.jar.set('__Host-uburoom', cookie);
  assert.equal((await again.request('/api/watch/me')).status, 401);
  assert.equal((await again.request('/api/watch/entry', { password: 'first-password' })).status, 403);
  const entered = await again.request('/api/watch/entry', { password: 'second-password' });
  assert.equal(entered.body.name, 'Returning');
  assert.equal((await again.request('/api/watch/me')).body.account.id, id);
  // The database never holds the password in the clear.
  const raw = f.app.registry.db.prepare('SELECT value FROM meta WHERE key = ?').get('serverPassword')?.value || '';
  assert.ok(raw);
  assert.equal(raw.includes('second-password'), false);
  await f.app.close();
});

function restartFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-membership-'));
  let previous;
  t.after(async () => {
    await previous?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return async (cookie, settings = {}) => {
    await previous?.close();
    const f = await fixture(t, undefined, {
      accountFile: path.join(dir, 'accounts.sqlite'),
      credentialKeyFile: path.join(dir, 'original.key'),
      ...settings,
    });
    previous = f.app;
    const viewer = f.browser();
    if (cookie) viewer.jar.set('__Host-uburoom', cookie);
    return { ...f, viewer };
  };
}

test(
  'a browser reconnects across restarts during a stalled check, but a denial survives restart too',
  {
    ...tls,
    timeout: 10000,
  },
  async t => {
    let now = Date.now(),
      answer = true,
      calls = 0;
    t.mock.method(Date, 'now', () => now);
    const restart = restartFixture(t);
    const start = async cookie => {
      const f = await restart(cookie);
      f.app.access.connect({
        isMember: () => false,
        refresh: () => {
          calls++;
          return answer;
        },
      });
      return f;
    };
    let f = await start();
    await f.viewer.discord('guest');
    const first = await f.viewer.request('/api/watch/me');
    assert.equal(first.status, 200);
    const id = first.body.account.id;
    const cookie = f.viewer.jar.get('__Host-uburoom');
    assert.equal(calls, 1);
    const pending = Promise.withResolvers();
    t.after(() => pending.resolve(undefined));
    answer = pending.promise;
    now += 29 * 60000;
    f = await start(cookie);
    assert.equal((await f.viewer.request('/api/watch/me')).body.account.id, id);
    assert.equal(calls, 1, 'a restart neither polls the provider nor resets the clock');
    now += 60000;
    f = await start(cookie);
    assert.equal((await f.viewer.request('/api/watch/rooms')).status, 200, 'socket reconnect completes before Discord');
    assert.equal(calls, 2);
    pending.resolve(undefined);
    await new Promise(resolve => setImmediate(resolve));
    answer = undefined;
    const other = f.browser();
    await other.discord('guest');
    assert.equal((await other.request('/api/watch/me')).status, 401, 'another cookie cannot inherit the grace period');
    now += 30000;
    answer = false;
    f.app.entryPolicy.sweep([id]);
    await f.app.entryPolicy.inflight.get(id).promise;
    assert.equal((await f.viewer.request('/api/watch/me')).status, 401);
    answer = undefined;
    f = await start(cookie);
    assert.equal((await f.viewer.request('/api/watch/me')).status, 401, 'the denied membership stays gone on disk');
    answer = true;
    assert.equal((await f.viewer.request('/api/watch/me')).status, 200, 'the session can be verified again');
  },
);

test(
  'a restored Plex confirmation retains its original deadline and applies only to unchanged entry rules',
  tls,
  async t => {
    const restart = restartFixture(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    let f = await restart();
    await f.viewer.plex('alice');
    assert.equal((await f.viewer.request('/api/watch/me')).status, 200);
    const cookie = f.viewer.jar.get('__Host-uburoom');
    const offline = async () => {
      throw new Error('no answer');
    };
    now += 12 * 3600000 - 1;
    f = await restart(cookie);
    f.app.watch.providers.list[0].members = offline;
    assert.equal((await f.viewer.request('/api/watch/me')).status, 200);
    now++;
    f = await restart(cookie);
    f.app.watch.providers.list[0].members = offline;
    assert.equal(
      (await f.viewer.request('/api/watch/me')).status,
      401,
      'no extension from restarting or a failed lookup',
    );
    f.app.watch.providers.list[0].members = async () => true;
    assert.equal((await f.viewer.request('/api/watch/me')).status, 200);
    f = await restart(cookie, { discordExcludedGuildIds: ['100000000000000017'] });
    f.app.watch.providers.list[0].members = offline;
    assert.equal((await f.viewer.request('/api/watch/me')).status, 401, 'changed membership scope needs fresh proof');
  },
);

test('a rule that cannot get an answer keeps admitted people in and lets nobody new in', async () => {
  // Discord gives no answer, and a member source gives none either.
  let answer = true;
  const registry = new Accounts(undefined, credentialVault());
  try {
    const known = registry.resolve('discord', '100000000000000005', 'Known'),
      fresh = registry.resolve('plex', '555', 'New');
    const source = {
      id: 'living-room',
      memberIdentity: 'plex',
      members: async () => {
        throw new Error('Plex is offline');
      },
    };
    const admission = new Admission(
      { ownerId: '', accessPolicy: accessPolicy({ sourceMembers: ['living-room'] }) },
      registry,
      { list: [source] },
      () => ({ isMember: () => false, refresh: async () => answer }),
    );
    assert.equal(await admission.admit(known.id, {}), true);
    answer = undefined;
    admission.confirmed.get(known.id).recheck = 0;
    assert.equal(await admission.admit(known.id, {}), true, 'an outage is not a denial');
    assert.equal(await admission.admit(fresh.id, {}), false, 'nobody new gets in without an answer');
    answer = false;
    admission.confirmed.get(known.id).recheck = 0;
    await admission.admit(known.id, {});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(admission.fresh(known.id, {}), false, "Discord's own no removes them");
  } finally {
    registry.close();
  }
});

test('one independent recheck keeps established requests moving through an outage until hard expiry', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const registry = new Accounts(undefined, credentialVault());
  t.after(() => registry.close());
  const { id } = registry.resolve('plex', '55', 'Viewer');
  let answer = Promise.resolve(true);
  const calls = [];
  const source = {
    id: 'plex',
    memberIdentity: 'plex',
    members() {
      calls.push(currentSignal());
      return answer;
    },
  };
  const policy = new Admission({ accessPolicy: accessPolicy({ sourceMembers: ['plex'] }) }, registry, {
    list: [source],
  });
  const login = { userId: id };
  const request = () => policy.admit(id, login, { fromLogin: true });
  const burst = () => Promise.all(Array.from({ length: 8 }, request));
  assert.ok((await burst()).every(Boolean));
  assert.equal(calls.length, 1, 'cold concurrent requests also share the lookup');
  const expiry = now + 12 * 3600000;
  now += 30 * 60000 - 1000;
  policy.sweep([id]);
  assert.equal(await request(), true);
  assert.equal(calls.length, 1, 'no extra calls within thirty minutes');
  now += 1000;
  const pending = Promise.withResolvers();
  answer = pending.promise;
  policy.sweep([]);
  assert.equal(calls.length, 1, 'no polling idle cookies');
  policy.sweep([id, id]);
  assert.equal(calls.length, 2, 'the background sweep starts one check even before the next request');
  const controller = new AbortController();
  const active = runOperation(controller.signal, burst);
  controller.abort();
  assert.ok((await active).every(Boolean), 'all eight finish before the provider answers');
  assert.equal(calls.length, 2);
  assert.notEqual(calls[1]?.aborted, true, 'the check did not inherit the first request signal');
  assert.equal(policy.fresh(id, {}), true);
  const other = policy.admit(id, { userId: id }, { fromLogin: true });
  pending.reject(new Error('Plex offline'));
  assert.equal(await other, false, 'a login joining the pending check needs a positive answer');
  now += 29999;
  assert.ok((await burst()).every(Boolean));
  assert.equal(calls.length, 2);
  now++;
  assert.ok((await burst()).every(Boolean));
  assert.equal(calls.length, 3, 'one retry after thirty seconds');
  now = expiry - 31000;
  assert.equal(await request(), true, 'an idle login keeps its unexpired place during an outage');
  await new Promise(resolve => setImmediate(resolve));
  now = expiry - 1;
  const late = Promise.withResolvers();
  answer = late.promise;
  assert.equal(await request(), true);
  now = expiry;
  assert.equal(policy.fresh(id, {}), false, 'no retry or recent request extends the confirmation');
  late.reject(new Error('Still offline'));
  assert.equal(await request(), false);
  answer = Promise.resolve(true);
  assert.equal(await request(), true, 'recovery after expiry requires a new positive result');
});

test('replacing a proof or invalidating an account retires unfinished provider checks', async t => {
  const registry = new Accounts(undefined, credentialVault());
  t.after(() => registry.close());
  const { id } = registry.resolve('plex', '56', 'Viewer');
  const old = Promise.withResolvers();
  let answer = old.promise;
  const policy = new Admission(
    { accessPolicy: accessPolicy({ discordServer: false, sourceMembers: ['plex'] }) },
    registry,
    { list: [{ id: 'plex', memberIdentity: 'plex', members: () => answer }] },
  );
  const stale = policy.admit(id);
  policy.invalidate([id]);
  answer = Promise.resolve(false);
  assert.equal(await policy.admit(id), false);
  old.resolve(true);
  assert.equal(await stale, false);
  assert.equal(policy.fresh(id), false);
  answer = Promise.resolve(true);
  assert.equal(await policy.admit(id), true);
  const recheck = Promise.withResolvers();
  answer = recheck.promise;
  policy.confirmed.get(id).recheck = 0;
  assert.equal(await policy.admit(id), true);
  registry.link(id, 'discord', '100000000000000009', 'Linked');
  assert.equal(policy.fresh(id), false);
  answer = Promise.resolve(true);
  assert.equal(await policy.admit(id), true);
  recheck.resolve(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(policy.fresh(id), true, 'old denial cannot overwrite the new proof');
  assert.equal(policy.fresh(id, { activity: true }), false);
  policy.clear();
  assert.equal(policy.fresh(id), false);
});

test('outage grace belongs to an established login and survives an unrelated Plex sign-in', tls, async t => {
  const f = await fixture(t);
  const viewer = f.browser(),
    second = f.browser(),
    other = f.browser();
  let answer = true;
  f.app.access.connect({ isMember: () => false, refresh: async () => answer });
  await viewer.discord('guest');
  const me = await viewer.request('/api/watch/me');
  assert.equal(me.status, 200);
  answer = undefined;
  f.app.entryPolicy.confirmed.get(me.body.account.id).recheck = 0;
  assert.equal((await viewer.request('/api/watch/me')).status, 200);
  await second.discord('guest');
  assert.equal((await second.request('/api/watch/me')).status, 401, 'same account, new cookie');
  await other.plex('bob');
  assert.equal((await other.request('/api/watch/me')).status, 200);
  assert.equal((await viewer.request('/api/watch/me')).status, 200);
  answer = true;
  f.app.entryPolicy.confirmed.get(me.body.account.id).recheck = 0;
  assert.equal((await second.request('/api/watch/me')).status, 200, 'a positive answer permits the new login');
});

test('a second Plex sign-in cannot borrow or discard the first browser’s confirmed membership', tls, async t => {
  const f = await fixture(t);
  const viewer = f.browser(),
    other = f.browser();
  await viewer.plex('alice');
  assert.equal((await viewer.request('/api/watch/me')).status, 200);
  const source = f.app.watch.providers.list[0];
  source.members = async () => {
    throw new Error('unavailable');
  };
  await other.plex('alice');
  assert.equal((await other.request('/api/watch/me')).status, 401);
  assert.equal((await viewer.request('/api/watch/me')).status, 200);
  source.members = async () => true;
  await other.plex('alice');
  assert.equal((await other.request('/api/watch/me')).status, 200);
});

test('revocation of the confirming source beats an unrelated outage but another positive rule still admits', async t => {
  const registry = new Accounts(undefined, credentialVault());
  t.after(() => registry.close());
  const { id } = registry.resolve('plex', '57', 'Viewer');
  registry.link(id, 'discord', '100000000000000010', 'Linked');
  let revoked = false,
    discord;
  const source = {
    id: 'plex',
    memberIdentity: 'plex',
    members: async () => {
      if (revoked) throw Object.assign(new Error('revoked'), { revoked: true });
      return true;
    },
  };
  const policy = new Admission(
    { accessPolicy: accessPolicy({ sourceMembers: ['plex'] }) },
    registry,
    { list: [source] },
    () => ({ isMember: () => false, refresh: async () => discord }),
  );
  assert.equal(await policy.admit(id), true);
  revoked = true;
  policy.confirmed.get(id).recheck = 0;
  await policy.admit(id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(policy.fresh(id), false);
  assert.equal(await policy.admit(id), false);
  discord = true;
  assert.equal(await policy.admit(id), true);
});

test('a member rule asks each named source about each verified identity, whatever its type', async () => {
  const registry = new Accounts(undefined, credentialVault());
  try {
    const viewer = registry.resolve('discord', '100000000000000007', 'Viewer');
    registry.link(viewer.id, 'jellyfin:' + 'f'.repeat(32), 'a'.repeat(32), 'Viewer on Jellyfin');
    const asked = [];
    // A Jellyfin-like source: only its own server's identities can be members.
    const jellyfin = {
      id: 'jf',
      memberIdentity: 'jellyfin',
      members: async identity => {
        asked.push(identity.provider);
        if (identity.provider !== 'jellyfin:' + 'f'.repeat(32))
          throw Object.assign(new Error('another server'), { noServerAccess: true });
        return true;
      },
    };
    const other = {
      id: 'cabin',
      memberIdentity: 'plex',
      members: async () => Promise.reject(Object.assign(new Error('no'), { noServerAccess: true })),
    };
    const admit = members =>
      new Admission(
        { ownerId: '', accessPolicy: accessPolicy({ discordServer: false, sourceMembers: members }) },
        registry,
        { list: [jellyfin, other] },
      ).admit(viewer.id, {});
    assert.equal(await admit(['jf']), true, "the Jellyfin server's own user is its member");
    assert.ok(asked.includes('jellyfin:' + 'f'.repeat(32)));
    assert.equal(await admit(['cabin']), false, 'membership of one source never admits through a rule naming another');
    const revoked = new Admission(
      { ownerId: '', accessPolicy: accessPolicy({ discordServer: false, sourceMembers: ['jf'] }) },
      registry,
      {
        list: [
          {
            id: 'jf',
            memberIdentity: 'jellyfin',
            members: async () => Promise.reject(Object.assign(new Error('revoked'), { revoked: true })),
          },
        ],
      },
    );
    assert.equal(await revoked.admit(viewer.id, {}), false, 'a revoked sign-in is a denial');
  } finally {
    registry.close();
  }
});

test('synchronous admission respects live Discord removals while tolerating outages', async () => {
  const registry = new Accounts(undefined, credentialVault());
  try {
    const memberAccount = registry.resolve('discord', '100000000000000008', 'Discord Member');
    let available = true;
    let member = true;
    const admission = new Admission(
      { ownerId: '', accessPolicy: accessPolicy({ discordServer: true }) },
      registry,
      { list: [] },
      () => ({
        isMember: () => member,
        refresh: async () => (available ? member : undefined),
        options: () => ({ available }),
      }),
    );
    assert.equal(await admission.admit(memberAccount.id, {}), true);
    assert.equal(admission.fresh(memberAccount.id, {}), true);

    // Outage (bot unavailable): stays admitted on `fresh()` and `admit()`.
    available = false;
    member = false;
    assert.equal(admission.fresh(memberAccount.id, {}), true);
    admission.confirmed.get(memberAccount.id).recheck = 0;
    assert.equal(await admission.admit(memberAccount.id, {}), true);
    assert.equal(admission.fresh(memberAccount.id, {}), true);

    // Restore membership confirmation cleanly.
    available = true;
    member = true;
    admission.confirmed.get(memberAccount.id).recheck = 0;
    assert.equal(await admission.admit(memberAccount.id, {}), true);

    // Live Discord removal while gateway available immediately revokes `fresh()` and `admit()`.
    member = false;
    assert.equal(admission.fresh(memberAccount.id, {}), false);
    assert.equal(await admission.admit(memberAccount.id, {}), false);
  } finally {
    registry.close();
  }
});
