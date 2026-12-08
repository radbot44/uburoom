'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { watchPage } = require('../server/watch-page');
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
  assert.ok(html.includes('href="/room/room"'));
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
  assert.ok(!unauthHtml.includes('/room/'));
  assert.ok(unauthHtml.includes('id="welcome"'));
  assert.throws(
    () => watchPage(template.replace('id="reopen"', 'id="reopen-drifted"'), initial),
    /watch\.html template target missing/,
  );
});
