'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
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
    () => watchPage(template.replace('id="saved"', 'id="saved-drifted"'), initial),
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

test('invite cards use the configured origin, escape public fields and never join or disclose a protected title', async t => {
  const { fixture } = require('./helpers/account-app');
  const { app, browser, config } = await fixture(t, undefined, {
    guests: { enabled: true, defaultAllow: true, maxPerRoom: 10, sessionHours: 1 },
  });
  const host = browser(),
    visitor = browser();
  await host.discord();
  const name = 'Friday & "Friends" <Cinema>';
  const id = (await host.post('/api/watch/rooms', { name, visibility: 'private' })).body.id;
  const { store } = app.watch.roomState;
  const record = store.get(id);
  const path = '/join/' + record.inviteCode;
  const room = app.watch.rooms.get(id);
  room.media = {
    id: '1',
    roomServerId: 'fixture-machine',
    title: 'Film"><img src=x>',
    subtitle: 'Secret subtitle',
    duration: 60,
    resources: new Map(),
  };
  const response = await visitor.request('/join/' + record.inviteCode.toUpperCase() + '?n=private-query', undefined, {
    Host: 'localhost:1234',
    'X-Forwarded-Host': 'other.invalid',
    'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(visitor.jar.size, 0);
  assert.deepEqual(store.get(id).invited, []);
  const head = response.body.split('</head>')[0];
  assert.ok(tag(head, 'og:url', 'property').includes(config.publicUrl + path));
  assert.ok(tag(head, 'og:image', 'property').includes(config.publicUrl + '/assets/'));
  assert.ok(tag(head, 'og:title', 'property').includes('Friday &amp; &quot;Friends&quot; &lt;Cinema&gt;'));
  assert.ok(tag(head, 'og:description', 'property').includes('Film&quot;&gt;&lt;img src=x&gt;'));
  assert.doesNotMatch(head, /other\.invalid|private-query|Secret subtitle|<img|fixture-owner/);
  assert.ok(!head.includes(id));
  assert.doesNotMatch((await visitor.request('/room/' + room.slug)).body, /Friday|Film&quot;/);

  const disabled = await store.edit(id, record.creatorId, record.revision, { action: 'guests.allow', enabled: false });
  const memberOnly = (await visitor.request(path)).body;
  assert.match(memberOnly, /Friday/);
  assert.doesNotMatch(memberOnly, /Film&quot;|Secret subtitle/);
  await store.edit(id, record.creatorId, disabled.revision, { action: 'invite.reroll' });
  assert.doesNotMatch((await visitor.request(path)).body, /Friday|Film&quot;/);
});

const inviteImage = html => new URL(/content="([^"]+)"/.exec(tag(html, 'og:image', 'property'))[1]);

test('invite images are limited to the current video and invite, including changes during provider work', async t => {
  const { fixture } = require('./helpers/account-app');
  const { app, browser, config } = await fixture(t, undefined, {
    guests: { enabled: true, defaultAllow: true, maxPerRoom: 10, sessionHours: 1 },
  });
  const host = browser(),
    visitor = browser();
  await host.discord();
  const id = (await host.post('/api/watch/rooms', { name: 'Movie night' })).body.id;
  const { store } = app.watch.roomState;
  const record = store.get(id);
  const room = app.watch.rooms.get(id);
  const source = app.watch.providers.primary;
  const serverId = await source.identity();
  const cover = fs.readFileSync(path.join(__dirname, '../web/assets/discord-event-cover.png')).toString();
  const backdrop = fs.readFileSync(path.join(__dirname, '../web/assets/app-icon-512.png'));
  // An image that is no longer current is the plain uburoom cover, never the earlier picture.
  const withdrawn = async pathname => (await visitor.request(pathname)).body === cover;
  const poster = fs.readFileSync(path.join(__dirname, '../web/assets/app-icon-192.png'));
  const requests = [];
  t.mock.method(source.root, 'artwork', async (item, kind) => {
    requests.push([item, kind]);
    if (item === '2' && kind === 'backdrop') throw new Error('Missing');
    if (item === '3') {
      await store.edit(id, record.creatorId, record.revision, { action: 'guests.allow', enabled: false });
    }
    return { type: 'image/png', bytes: kind === 'backdrop' ? backdrop : poster };
  });
  const select = item => {
    room.media = {
      id: item,
      roomServerId: serverId,
      title: 'Film ' + item,
      type: 'movie',
      duration: 60,
      resources: new Map(),
    };
  };
  const card = async () => (await visitor.request('/join/' + record.inviteCode)).body.split('</head>')[0];
  select('1');
  const [first, second] = await Promise.all([card(), card()]);
  const wide = inviteImage(first);
  assert.equal(wide.origin, config.publicUrl);
  assert.equal(inviteImage(second).href, wide.href);
  assert.deepEqual(requests, [['1', 'backdrop']]);
  assert.ok(!wide.href.includes(record.inviteCode) && !wide.href.includes(serverId) && !wide.href.includes(id));
  const photo = await visitor.request(wide.pathname);
  assert.equal(photo.status, 200);
  assert.equal(photo.headers['cache-control'], 'no-store');
  assert.ok(photo.body === backdrop.toString());
  const revoked = t.mock.method(source.root, 'visible', async () => false);
  assert.ok(await withdrawn(wide.pathname), 'cached art still needs source access');
  revoked.mock.restore();
  select('2');
  assert.ok(await withdrawn(wide.pathname));
  const small = inviteImage(await card());
  assert.notEqual(small.href, wide.href);
  assert.ok((await visitor.request(small.pathname)).body === poster.toString());
  assert.deepEqual(requests.slice(1), [
    ['2', 'backdrop'],
    ['2', 'poster'],
  ]);
  select('3');
  const restricted = await card();
  assert.doesNotMatch(restricted, /Film 3|invite-art/);
  assert.deepEqual(requests.at(-1), ['3', 'backdrop']);
  assert.ok(await withdrawn(small.pathname));
  assert.equal(visitor.jar.size, 0);
});

test('even a host’s invite card waits for the matching Mystery reveal and honors invite blocks', async t => {
  const { fixture } = require('./helpers/account-app');
  const { app, browser } = await fixture(t, undefined, {
    guests: { enabled: true, defaultAllow: true, maxPerRoom: 10, sessionHours: 1 },
  });
  const host = browser(),
    visitor = browser();
  await host.discord();
  const id = (await host.post('/api/watch/rooms', { name: 'Surprise night' })).body.id;
  const { store, mystery, queue } = app.watch.roomState;
  const record = store.get(id);
  await store.edit(id, record.creatorId, record.revision, { action: 'mystery', enabled: true });
  const source = app.watch.providers.primary;
  const artwork = t.mock.method(source.root, 'artwork', async () => ({
    type: 'image/png',
    bytes: fs.readFileSync(path.join(__dirname, '../web/assets/app-icon-512.png')),
  }));
  const item = { serverId: await source.identity(), mediaId: '42', type: 'movie', title: 'Hidden film', duration: 60 };
  const { current } = await queue.playNow(id, record.creatorId, item);
  const room = app.watch.rooms.get(id);
  room.media = { ...item, id: item.mediaId, roomServerId: item.serverId, resources: new Map() };
  room.mediaEntryId = current.id;
  const card = async client => (await client.request('/join/' + record.inviteCode)).body.split('</head>')[0];
  for (const client of [host, visitor]) {
    const hidden = await card(client);
    assert.match(hidden, /Surprise night/);
    assert.doesNotMatch(hidden, /Hidden film|invite-art/);
  }
  assert.equal(artwork.mock.callCount(), 0);
  // The room post reads the same card, live and once the room closes.
  const { publications, cards } = app.watch;
  const post = () => publications.payload(publications.preview(store.get(id))).embeds[0].description;
  assert.match(post(), /^\*\*Up next: Mystery title\*\*\nStarting soon · 0 viewers$/);
  assert.equal(cards.watched(id, 0), '');
  mystery.repo.reveal(current.id, Date.now());
  assert.match(post(), /^\*\*Hidden film\*\*\n(?:Started <t:\d+:R>|Paused) · 0 viewers$/);
  const revealed = await card(visitor);
  assert.match(revealed, /Hidden film/);
  assert.equal(artwork.mock.callCount(), 1);
  const image = inviteImage(revealed).pathname;
  assert.equal((await visitor.request(image)).status, 200);
  room.mediaEntryId = (await queue.playNow(id, record.creatorId, item)).current.id;
  assert.doesNotMatch(await card(visitor), /Hidden film|invite-art/, 'a repeat is a new occurrence');
  assert.equal(cards.watched(id, 0), 'Hidden film', 'only the occurrence that started was watched');
  assert.equal(cards.watched(id, Date.now() + 1000), '');
  const cover = fs.readFileSync(path.join(__dirname, '../web/assets/discord-event-cover.png')).toString();
  assert.ok((await visitor.request(image)).body === cover);
  await visitor.discord('guest');
  const userId = (await visitor.request('/api/watch/me')).body.account.id;
  await store.block(id, ['user:' + userId]);
  assert.doesNotMatch(await card(visitor), /Surprise night|Hidden film/);
});

const embedOf = html =>
  JSON.parse(/<script id="discord:component-embed" type="application\/json">(.*?)<\/script>/.exec(html)[1]).component;

test('a planned night’s link previews that night, and sign-in rooms preview only their name', async t => {
  const { fixture } = require('./helpers/account-app');
  const { app, browser, config } = await fixture(t, undefined, {
    guests: { enabled: true, defaultAllow: true, maxPerRoom: 10, sessionHours: 1 },
  });
  const host = browser(),
    visitor = browser();
  await host.discord();
  const id = (await host.post('/api/watch/rooms', { name: 'Keaton Room', keepEmpty: true })).body.id;
  const starts = [24, 48].map(hours => Math.ceil((Date.now() + hours * 3600000) / 900000) * 900000);
  for (const [index, title] of ['First night', 'Second *night*'].entries()) {
    const result = await host.post('/api/watch/events', {
      room: id,
      discord: false,
      requestId: randomUUID(),
      title,
      description: '',
      startLocal: new Date(starts[index]).toISOString().slice(0, 16),
      durationMinutes: 120,
      timeZone: 'UTC',
    });
    assert.equal(result.body.status, 'applied', JSON.stringify(result.body));
  }
  await app.watch.remove(id);
  const { queue, store } = app.watch.roomState;
  const serverId = await app.watch.providers.primary.identity();
  const events = (await host.request('/api/watch/events')).body.events;
  const planned = events.find(event => event.title === 'Second *night*');
  store.registry.transaction(() =>
    queue.nights.appendWithin({ id: planned.key, roomId: id }, [
      { serverId, mediaId: '42', type: 'movie', title: 'The General', duration: 4786 },
    ]),
  );
  const link = title => new URL(events.find(event => event.title === title).invite);
  const second = link('Second *night*');
  const card = async url => (await visitor.request(url.pathname + url.search)).body.split('</head>')[0];

  t.mock.method(app.watch.providers.primary.root, 'artwork', async () => ({
    type: 'image/png',
    bytes: fs.readFileSync(path.join(__dirname, '../web/assets/app-icon-512.png')),
  }));

  const html = await card(second);
  assert.match(tag(html, 'og:title', 'property'), /Second \*night\*/);
  assert.match(tag(html, 'og:description', 'property'), /The General.*Guests welcome/);
  const embed = embedOf(html);
  const text = JSON.stringify(embed);
  assert.ok(text.includes(`<t:${starts[1] / 1000}:F>`), 'Discord shows the start in each reader’s zone');
  assert.ok(text.includes('Second \\\\*night'), 'names cannot format the card');
  assert.deepEqual(
    embed.components.at(-1).components.map(button => [button.label, button.url]),
    [['See lineup', config.publicUrl + second.pathname + second.search]],
  );
  // A link without a night's code counts down to the next one, as the lounge does.
  assert.match(tag(await card(new URL(second.pathname, second)), 'og:title', 'property'), /First night/);

  config.guests.requireSignIn = true;
  const signIn = await card(second);
  assert.match(tag(signIn, 'og:title', 'property'), /Keaton Room/);
  assert.match(tag(signIn, 'og:description', 'property'), /"Sign in to join\."/);
  assert.doesNotMatch(signIn, /The General|Second/);
  assert.equal(embedOf(signIn).components.at(-1).components[0].label, 'Sign in');
  assert.equal(
    embedOf(signIn).components.at(-1).components[0].url,
    config.publicUrl + second.pathname + second.search,
    'signing in still leads to that night',
  );
  config.guests.requireSignIn = false;

  // Opening the room before the first title starts keeps that title's picture.
  assert.match(await card(second), /invite-art/, 'closed');
  await host.post('/api/watch/rooms/' + id + '/reopen', {});
  await app.watch.events.activateForShowtime(id, planned.key);
  const opened = app.watch.cards.describe(store.get(id));
  assert.equal(opened.state, 'next');
  assert.equal(opened.name, 'Second *night*');
  assert.equal(opened.art.id, '42');
  assert.match(await card(new URL(second.pathname, second)), /invite-art/, 'open, with nothing playing yet');
  assert.equal(app.watch.publications.art(id), undefined, 'the post keeps the uburoom cover between titles');
});

test('an invite card stays inside Discord’s limits and cannot close its own script', () => {
  const { inviteCard } = require('../server/invite-card');
  const night = { start: '2027-01-03T01:00:00Z', timeZone: 'America/New_York' };
  const base = { code: 'abcdef-abcdef', access: 'open', night, open: false, state: 'planned' };
  const wild = inviteCard('https://x.example', {
    ...base,
    name: '</script>'.repeat(40),
    lineup: '</script>'.repeat(200),
  });
  assert.ok(!wild.discord || (Buffer.byteLength(wild.discord) <= 3000 && !wild.discord.includes('<')));
  const plain = inviteCard('https://x.example', {
    ...base,
    name: 'Silent Movie Saturday',
    lineup: 'The General (1926)',
  });
  assert.match(plain.description, /^Sat, Jan 2, 8:00\sPM EST\. The General \(1926\)\. Guests welcome\.$/);
  assert.ok(!plain.discord.includes('<'));
  // A night named after its only title says it once.
  const once = inviteCard('https://x.example', { ...base, name: 'The General', lineup: 'The General (1926)' });
  assert.equal(once.title, 'The General (1926)');
  assert.equal(once.discord.match(/The General/g).length, 1);
  assert.doesNotMatch(once.description, /The General/);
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

test('an open room reads the same painted by the server and drawn by the page', () => {
  const { roomFeature } = require('../shared/room-text.mjs');
  const now = Date.now(),
    playing = { id: 'home', name: 'Main room', title: 'The General (1926)', viewers: 3, startedAt: now - 24.5 * 60000 };
  const paint = room =>
    watchPage(template, {
      config: {},
      me: { status: 200, value: { defaultRoomId: 'home' } },
      rooms: { status: 200, value: { rooms: [room] } },
      lobby: true,
    });
  const html = paint(playing);
  assert.match(html, /<h1 id="lobby-title"[^>]*>The General \(1926\)</);
  assert.match(html, /id="lobby-detail"[^>]*>Main room · 24 minutes in · 3 viewers</);
  assert.match(html, /queue-empty-text"[^>]*>Join the main room to see what’s next\.</);
  assert.match(paint({ id: 'home', name: 'Film club' }), /Join Film club to see what’s next\./);

  assert.equal(roomFeature({ ...playing, startedAt: now + 500 }, now).detail, 'Main room · Just started · 3 viewers');
  assert.equal(
    roomFeature({ name: 'Sam’s room', title: 'Long', position: 5040, viewers: 1 }, now).detail,
    'Sam’s room · 1h 24m in · 1 viewer',
  );
  // A hidden Mystery title comes without its position.
  assert.equal(roomFeature({ name: 'A', title: 'Mystery', viewers: 2 }, now).detail, 'A · 2 viewers');
  assert.deepEqual(roomFeature({ name: 'A' }, now), { title: 'A', detail: 'Nobody’s here right now' });
});

test('saved queues say what is left, when it goes and when it was last watched', async () => {
  const { savedText, oldText, dayAgo, goesAway } = await import('../web/watch/rooms.js');
  const now = new Date(2026, 11, 30, 12).getTime(),
    ago = (days, hours = 0) => now - days * 86400000 - hours * 3600000;
  assert.deepEqual(
    [dayAgo(ago(0, 11), now), dayAgo(ago(0, 13), now), dayAgo(ago(3), now), dayAgo(ago(7), now)],
    ['today', 'yesterday', 'Sunday', 'Dec 23'],
  );
  assert.match(dayAgo(ago(400), now), /2025/);
  assert.equal(goesAway(now + 4.2 * 86400000, now), 'Goes away in 5 days');
  assert.equal(goesAway(now + 3600000, now), 'Goes away within a day');
  const base = { name: 'Alex’s room', lastAccessedAt: ago(3), queued: 0 };
  assert.deepEqual(
    savedText(
      { ...base, group: 'unfinished', title: 'The High Sign (1921)', remaining: 350, expiresAt: ago(-4.5) },
      now,
    ),
    { title: 'The High Sign (1921)', line: '6 minutes left', meta: 'Alex’s room · Goes away in 5 days' },
  );
  assert.deepEqual(savedText({ ...base, group: 'kept', title: 'The General (1926)', queued: 4 }, now), {
    title: 'Alex’s room',
    line: 'Next: The General (1926)',
    meta: '4 in the queue · Last watched Sunday',
  });
  assert.equal(
    oldText({ title: 'The High Sign (1921)', position: 850, queued: 0 }),
    'The High Sign (1921), 14 minutes in',
  );
  assert.equal(oldText({ queued: 0 }), 'Nothing playing');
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
