'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { watchPage } = require('../server/watch-page');
const { createStartup } = require('../web/watch-startup.js');
const { lobbyFeature } = require('../shared/lobby-feature.mjs');
const template = fs.readFileSync(path.join(__dirname, '../web/watch.html'), 'utf8');

function tag(html, value, attribute = 'id') {
  const match = new RegExp('<[a-zA-Z][\\w-]*(?:\\s[^>]*?)?\\s' + attribute + '="' + value + '"[^>]*>').exec(html);
  return match && match[0].replace(/\s+/g, ' ');
}
const attr = (html, id, name) => {
  const open = tag(html, id);
  const match = open && new RegExp('\\s' + name + '(?:="([^"]*)")?(?=[\\s/>])').exec(open);
  return match ? (match[1] ?? true) : undefined;
};

test('startup publishes independent regions and follows new work across replacement', async () => {
  const startup = createStartup();
  const media = startup.begin('media');
  const room = startup.begin('room');
  const snapshot = room.hold('snapshot');
  room.ready();
  media.wait('room', room.finished);
  const finishOld = media.hold('shelves');
  const finishNew = media.hold('shelves');
  media.ready();
  const settled = startup.whenReady();
  const queue = startup.begin('queue');
  const older = queue.hold('pages');
  queue.ready();
  const next = startup.begin('queue');
  older();
  snapshot();
  finishOld();
  assert.equal(await room.finished, 'ready');
  assert.equal(await queue.finished, 'cancelled');
  assert.equal(startup.current('queue'), next);
  assert.equal(startup.current('media'), media);
  finishNew();
  assert.equal(await media.finished, 'ready');
  // The barrier includes a queue started after it was requested.
  const order = [];
  settled.then(() => order.push('settled'));
  await new Promise(resolve => setImmediate(resolve));
  order.push('queue');
  next.ready();
  await settled;
  assert.deepEqual(order, ['queue', 'settled']);
});

test('startup bounds optional work only after essential content and ignores late completion', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const startup = createStartup();
  const first = startup.begin('media');
  const late = [];
  const finish = first.hold('slow');
  first.wait('failed', Promise.reject(new Error('offline')));
  t.mock.timers.tick(5000);
  assert.equal(startup.current('media'), first);
  first.ready({ waitMs: 100, onLate: keys => late.push(...keys) });
  await Promise.resolve();
  t.mock.timers.tick(100);
  assert.equal(await first.finished, 'deadline');
  assert.deepEqual(late, ['slow']);
  const next = startup.begin('media');
  finish();
  assert.equal(startup.current('media'), next);
  next.ready({ prepare: () => new Promise(() => {}), prepareMs: 30 });
  t.mock.timers.tick(30);
  assert.equal(await next.finished, 'ready');
});

test('new inputs invalidate an in-flight preparation without extending the startup deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const startup = createStartup();
  const media = startup.begin('media');
  const attempts = [];
  media.ready({ waitMs: 100, prepare: () => new Promise(resolve => attempts.push(resolve)) });
  await Promise.resolve();
  t.mock.timers.tick(90);
  const progress = media.hold('progress');
  attempts[0]();
  progress();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts.length, 2);
  assert.equal(startup.current('media'), media);
  t.mock.timers.tick(10);
  assert.equal(await media.finished, 'deadline');
});

test('watchPage renders authenticated and unauthenticated bootstrap data safely with CSP nonce and template guard', () => {
  const name = '</script><img src=x onerror="attack()"> & room';
  const initial = {
    config: { clientId: '</script>\u2028' },
    me: { status: 200, value: { durableRooms: true } },
    rooms: { status: 200, value: { rooms: [{ id: 'room', name, title: name, viewers: 1 }] } },
    lobby: true,
  };
  const html = watchPage(template, initial, 'testNonce1234==');
  assert.ok(html.includes('&lt;/script&gt;&lt;img src=x onerror=&quot;attack()&quot;&gt; &amp; room'));
  assert.ok(!html.includes(name));
  assert.equal(attr(html, 'room-lobby', 'data-mode'), 'room', 'an open room leads the lobby');
  assert.equal(attr(html, 'lobby-join', 'hidden'), undefined);
  assert.equal(attr(html, 'nights-panel', 'hidden'), undefined);
  assert.equal(attr(html, 'options-panel', 'hidden'), true, 'Watch nights takes the Room panel’s place');
  assert.equal(attr(html, 'room-lobby', 'hidden'), undefined);
  assert.equal(attr(html, 'auth-overlay', 'hidden'), true);
  const data = JSON.parse(/<script id="watch-bootstrap" type="application\/json">(.*?)<\/script>/.exec(html)[1]);
  assert.deepEqual(data, initial);
  assert.ok(!html.includes('<script>attack()'), 'No executable bootstrap script is generated');
  assert.match(tag(html, '/watch.js', 'src'), / data-os-style-nonce="testNonce1234=="/);
  assert.ok(!html.includes('<style nonce="testNonce1234=="'), 'the nonce is not applied to arbitrary inline styles');

  const single = watchPage(template, {
    ...initial,
    lobby: undefined,
    targetRoom: { id: 'room', slug: 'room', name: 'Room' },
  });
  assert.equal(attr(single, 'room-lobby', 'hidden'), true);
  assert.equal(attr(single, 'current-room', 'hidden'), undefined);
  assert.equal(attr(single, 'close-room', 'hidden'), undefined);
  assert.equal(attr(single, 'close-room', 'disabled'), true, 'Leave works once the page has entered the room');
  const undecided = watchPage(template, { ...initial, lobby: undefined });
  assert.equal(attr(undecided, 'room-lobby', 'hidden'), true, 'only the server’s decision paints the lobby');

  const unauthHtml = watchPage(template, { config: {}, me: { status: 401, value: { error: 'Sign in' } } });
  assert.equal(attr(unauthHtml, 'room-lobby', 'hidden'), true);
  assert.equal(attr(unauthHtml, 'welcome', 'hidden'), undefined, 'signed-out page paints sign-in immediately');
  assert.equal(attr(unauthHtml, 'auth-loading', 'hidden'), true);
  assert.equal(attr(unauthHtml, 'empty-hint', 'hidden'), true);
  assert.equal(attr(unauthHtml, 'watch-body', 'class'), 'outside-room idle-player');
  assert.ok(!unauthHtml.includes('/room/'));
  assert.ok(unauthHtml.includes('id="welcome"'));

  const gatedHtml = watchPage(template, {
    config: {
      unifiedAccounts: true,
      plexSignIn: true,
      access: {
        discord: true,
        plex: true,
        accounts: true,
        password: false,
        jellyfin: [{ id: 'jf1', name: 'Home <JF>' }],
      },
    },
    me: { status: 401, value: { error: 'Sign in' } },
    admission: { identity: false, activityOnly: false, admitted: false },
  });
  assert.equal(attr(gatedHtml, 'welcome', 'hidden'), undefined);
  assert.equal(attr(gatedHtml, 'auth-loading', 'hidden'), true);
  assert.match(gatedHtml, /<h1 id="empty-title"[^>]*>Sign in to join<\/h1>/);
  assert.match(gatedHtml, /id="entry-status"[^>]*>Sign in to join this server\.<\/p>/);
  assert.equal(attr(gatedHtml, 'plex-login', 'hidden'), undefined);
  assert.equal(attr(gatedHtml, 'account-sign-in-open', 'hidden'), undefined);
  assert.equal(attr(gatedHtml, 'entry-password-open', 'hidden'), true);
  assert.equal(attr(gatedHtml, 'invite-code-form', 'hidden'), undefined);
  assert.ok(gatedHtml.includes('data-jellyfin-entry=""'));
  assert.ok(gatedHtml.includes('Sign in with Jellyfin'));

  const activityHtml = watchPage(template, { config: { clientId: '123', access: { discord: true } } });
  assert.equal(
    attr(activityHtml, 'welcome', 'hidden'),
    true,
    'Activity entry waits for SDK auth before showing sign-in',
  );
  assert.equal(attr(activityHtml, 'auth-loading', 'hidden'), undefined);

  const offlineHtml = watchPage(template, { offlineShell: true });
  assert.equal(attr(offlineHtml, 'welcome', 'hidden'), true, 'offline shell keeps loading state until script runs');

  assert.throws(
    () => watchPage(template.replace('id="reopen"', 'id="reopen-drifted"'), initial),
    /watch\.html template target missing/,
  );
});

test('signed-out provider links keep the requested room through sign-in before page scripts run', async t => {
  const { fixture } = require('./helpers/account-app');
  const { accessPolicy } = require('./helpers/access');
  const { browser, config } = await fixture(t, undefined, { accessPolicy: accessPolicy({ sourceMembers: ['plex'] }) });
  const guest = browser();
  const links = async route => {
    const { body, status } = await guest.request(route);
    assert.equal(status, 200);
    const discord = / href="([^"]+)"/.exec(tag(body, 'provider-button discord-button', 'class'))[1];
    return [discord, attr(body, 'plex-login', 'href')].map(href => new URL(href, config.publicUrl));
  };
  // No room lookup or proof that the requested address exists is needed to return to it.
  const room = '/room/movie-night';
  for (const [route, expected] of [
    [room, room],
    ['/?room=movie-night', room],
    [room + '?return=%2Fjoin%2Forange-yellow', '/join/orange-yellow'],
    [room + '?return=https://example.invalid/', room],
    ['/?return=%2F%2Fexample.invalid&room=%22%20onload%3D%22x', null],
    ['/join/orange-yellow', null],
    [room + '?frame_id=1', null],
    ['/offline', null],
  ]) {
    for (const link of await links(route)) assert.equal(link.searchParams.get('return'), expected, route);
  }
  const [discord, plex] = await links(room);
  const start = await guest.request(discord.pathname + discord.search);
  const state = new URL(start.headers.location, config.publicUrl).searchParams.get('state');
  const signedIn = await guest.request('/auth/callback?' + new URLSearchParams({ state, code: 'guest' }));
  assert.equal(signedIn.status, 302);
  assert.equal(signedIn.headers.location, room);
  const viewer = browser();
  const pin = await viewer.request(plex.pathname + plex.search);
  const attempt = new URL(pin.headers.location, config.publicUrl).searchParams.get('state');
  const selected = await viewer.request('/auth/plex/demo?' + new URLSearchParams({ state: attempt, persona: 'alice' }));
  const verified = await viewer.request(selected.headers.location);
  assert.equal(verified.status, 302);
  assert.equal(verified.headers.location, room);
});

test('the lobby paints its watch nights escaped, without times only the viewer’s zone can give', () => {
  const start = new Date(Date.now() + 3600000).toISOString();
  const html = watchPage(template, {
    config: {},
    me: { status: 200, value: { canCreateRooms: false } },
    rooms: { status: 200, value: { rooms: [] } },
    events: {
      status: 200,
      value: {
        events: [
          { key: 'late', roomId: 'b', title: 'Later', start: new Date(Date.now() + 7200000).toISOString() },
          { key: 'next', roomId: 'a', title: '<b>Next</b>', start, lineup: { total: 2, titles: ['One & Two'] } },
        ],
      },
    },
    lobby: true,
  });
  assert.equal(attr(html, 'room-lobby', 'data-mode'), 'night');
  assert.match(html, /<h1 id="lobby-title"[^>]*>&lt;b&gt;Next&lt;\/b&gt;<\/h1>/);
  assert.match(html, /id="lobby-detail"[^>]*>One &amp; Two</);
  assert.match(html, /id="lobby-next-title"[^>]*>Later</);
  assert.equal(html.match(/class="night-row"/g).length, 2);
  assert.equal(attr(html, 'lobby-create', 'hidden'), true, 'no way to create a room is painted for someone who can’t');
});

test('the lobby features an open room before the next night, and never announces a night already showing', () => {
  const now = Date.parse('2026-12-11T20:00:00Z'),
    at = minutes => new Date(now + minutes * 60000).toISOString();
  const quiet = { id: 'quiet', viewers: 1 },
    busy = { id: 'busy', viewers: 4 },
    locked = { id: 'locked', viewers: 9, locked: true };
  const tonight = { key: 'tonight', roomId: 'quiet', start: at(30) },
    later = { key: 'later', roomId: 'closed', start: at(3000) };
  const feature = input => lobbyFeature({ now, ...input });

  assert.deepEqual(feature({}), { room: undefined, night: undefined, next: undefined, others: 0 });
  const nights = feature({ events: [later, tonight] });
  assert.equal(nights.night, tonight);
  assert.equal(nights.next, later);

  const open = feature({ rooms: [locked, quiet, busy], events: [later, tonight] });
  assert.equal(open.room, busy, 'the most viewers, among rooms this person can join');
  assert.equal(open.night, undefined);
  assert.equal(open.next, tonight);
  assert.equal(open.others, 2);

  // Its night has begun: that room leads however few are in it, and its night is not also "next".
  const showing = { ...tonight, start: at(-5), active: true };
  const on = feature({ rooms: [busy, quiet], events: [showing, later] });
  assert.equal(on.room, quiet);
  assert.equal(on.next, later);
  // An always-open room's future night doesn't count as showing.
  assert.equal(feature({ rooms: [busy, quiet], events: [{ ...tonight, active: true }] }).room, busy);

  // Out of the default room, it leads even when it is empty or missing from the list.
  assert.equal(feature({ rooms: [busy, quiet], home: 'quiet' }).room, quiet);
  const missing = feature({ rooms: [busy], home: 'home' });
  assert.equal(missing.room.id, 'home');
  assert.equal(missing.others, 1);
});
