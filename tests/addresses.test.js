'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { RESERVED, isReserved, lobbyPath, roomInPath, roomPath, safeReturn } = require('../shared/addresses.mjs');

test('the default room is the server’s own address and other rooms are their slugs', () => {
  const room = { id: 'aaaa', slug: 'movie-club' };
  assert.equal(roomPath(room, 'aaaa'), '/');
  assert.equal(roomPath(room, 'bbbb'), '/movie-club');
  assert.equal(roomPath(room), '/movie-club');
  assert.equal(roomPath({ id: 'aaaa', slug: 'setup' }), '/aaaa', 'a slug a page has since taken gives way to the ID');
  assert.equal(roomPath({ id: 'aaaa', slug: null }), '/aaaa');
  assert.equal(lobbyPath('aaaa'), '/lobby');
  assert.equal(lobbyPath(undefined), '/');
  assert.equal(roomInPath('/Movie_Club-2'), 'movie_club-2');
  for (const other of ['/', '/lobby', '/SETUP', '/join/ubumfa-ogdave', '/theme.js', '/a/b'])
    assert.equal(roomInPath(other), undefined, other);
});

test('a sign-in returns only to this server’s own pages', () => {
  for (const target of ['/', '/lobby', '/movie-club', '/movie-club?n=abcd1234', '/join/ubumfa-ogdave?n=abcd1234'])
    assert.equal(safeReturn(target), target);
  for (const target of [
    '//example.invalid',
    '/setup',
    '/api/me',
    '/movie-club?x=1',
    'https://example.invalid/',
    '',
    null,
  ])
    assert.equal(safeReturn(target), undefined, String(target));
});

// A page added at the root without its name reserved would hide a room that has it.
test('every address the server answers at its root is reserved from rooms', () => {
  const server = path.join(__dirname, '../server');
  const files = [
    server,
    path.join(server, 'http'),
    path.join(server, 'http/watch'),
    path.join(server, 'setup'),
  ].flatMap(folder =>
    fs
      .readdirSync(folder)
      .filter(name => name.endsWith('.js') && (folder !== server || name.endsWith('-http.js')))
      .map(name => path.join(folder, name)),
  );
  const found = new Set();
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    // Literal routes ('/setup/…') and patterns (/^\/setup\/…).
    for (const pattern of [/'\/([a-z_][a-z0-9_-]*)(?=['/])/g, /\/\^\\\/([a-z_][a-z0-9_-]*)(?=\\\/|\$|\/)/g])
      for (const [, name] of source.matchAll(pattern)) found.add(name);
  }
  assert.ok(found.size > 10, 'the routes were found');
  // Not addresses at the root: ends of longer ones, Discord's own, and `/room/…`, which only leads to a room's
  // current address, so a room called Room can have /room itself.
  const others = ['claim', 'oauth2', 'rollback', 'room'];
  assert.deepEqual(
    [...found].filter(name => !others.includes(name) && !isReserved(name)),
    [],
  );
  assert.equal(new Set(RESERVED).size, RESERVED.length);
});
