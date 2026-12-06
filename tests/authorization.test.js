'use strict';
// Core Hub.authorize() boundary invariants across room visibility, guest room binding,
// host presence / idle rules, Admin mode, and creator/host/viewer permissions.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Hub } = require('../server/core');
const RoomPolicy = require('../server/room-policy');

const ROOM = '00000000-0000-4000-8000-000000000001';
const OTHER_ROOM = '00000000-0000-4000-8000-000000000002';
const ID = {
  owner: '00000000-0000-4000-8000-0000000000a0',
  creator: '00000000-0000-4000-8000-0000000000a1',
  host: '00000000-0000-4000-8000-0000000000a2',
  viewer: '00000000-0000-4000-8000-0000000000a3',
  invitee: '00000000-0000-4000-8000-0000000000a4',
  absent: '00000000-0000-4000-8000-0000000000a5',
  guest: '00000000-0000-4000-8000-0000000000a6',
  otherGuest: '00000000-0000-4000-8000-0000000000a7',
};

const ACTORS = {
  creator: { userId: ID.creator, watchViewerId: 'creator-tab' },
  host: { userId: ID.host, watchViewerId: 'host-tab' },
  viewer: { userId: ID.viewer, watchViewerId: 'viewer-tab' },
  invitee: { userId: ID.invitee, watchViewerId: 'invitee-tab' },
  absent: { userId: ID.absent },
  guest: { userId: ID.guest, watchViewerId: 'guest-tab', guestRoomId: ROOM },
  otherGuest: { userId: ID.otherGuest, guestRoomId: OTHER_ROOM },
  admin: { userId: ID.owner, admin: true },
  adminOff: { userId: ID.owner },
};

function makeFixture({
  visibility = 'public',
  hostPresent = true,
  idle = false,
  permissions = RoomPolicy.policy(),
} = {}) {
  const now = Date.now();
  const saved = { id: ROOM, creatorId: ID.creator, hosts: [ID.host], invited: [ID.invitee], visibility, permissions };
  const room = { ...saved, roomId: ROOM, saved, viewers: new Map() };
  for (const name of ['viewer', 'invitee', 'guest']) {
    room.viewers.set(`${name}-tab`, { userId: ID[name], at: now, actor: ACTORS[name] });
  }
  if (hostPresent) {
    room.viewers.set('host-tab', { userId: ID.host, at: now, actor: ACTORS.host });
  }
  const createHub = actor => {
    const hub = new Hub({ ownerId: ID.owner });
    hub.access = { isMember: () => true };
    hub.guestMembers = id => new Set(id === ROOM ? [ID.guest] : []);
    hub.watchIdle = id => id === ROOM && idle;
    hub.adminMode = !!actor.admin;
    return hub;
  };
  const auth = (name, action) => {
    const { admin, ...actor } = ACTORS[name];
    return createHub(ACTORS[name]).authorize(actor, room, action);
  };
  return { auth };
}

test('public vs private room visibility gates view, remain, and capabilities without leaking to outsiders', () => {
  const pub = makeFixture({ visibility: 'public' });
  assert.equal(pub.auth('viewer', 'room.view').ok, true);
  assert.equal(pub.auth('absent', 'room.view').ok, true);
  assert.equal(pub.auth('absent', 'media.play').reason, 'room');
  assert.equal(pub.auth('viewer', 'room.remain').ok, true);

  const priv = makeFixture({ visibility: 'private' });
  assert.equal(priv.auth('viewer', 'room.view').reason, 'room');
  assert.equal(priv.auth('viewer', 'room.remain').reason, 'room');
  assert.equal(priv.auth('viewer', 'media.play').reason, 'room');
  assert.equal(priv.auth('invitee', 'room.view').ok, true);
  assert.equal(priv.auth('invitee', 'room.remain').ok, true);
  assert.equal(priv.auth('host', 'room.view').ok, true);
  assert.equal(priv.auth('creator', 'room.view').ok, true);
});

test('guest sessions are bound to their single room across view, remain, and commands', () => {
  for (const visibility of ['public', 'private']) {
    const { auth } = makeFixture({ visibility });
    assert.equal(auth('guest', 'room.view').ok, true);
    assert.equal(auth('guest', 'room.remain').ok, true);
    assert.equal(auth('guest', 'room.host').ok, false);
    assert.equal(auth('guest', 'media.quality.set').ok, true);
    assert.equal(auth('otherGuest', 'room.view').reason, 'room');
    assert.equal(auth('otherGuest', 'room.remain').reason, 'room');
    assert.equal(auth('otherGuest', 'media.play').reason, 'room');
  }
});

test('hostless playback commands require a present host unless continueWithoutHost is granted, while idle allows queue/add', () => {
  const noContinue = makeFixture({
    hostPresent: false,
    idle: false,
    permissions: RoomPolicy.policy({ viewer: { playPause: true, chooseMedia: true, continueWithoutHost: false } }),
  });
  assert.equal(noContinue.auth('viewer', 'media.play').reason, 'permission');
  assert.equal(noContinue.auth('viewer', 'media.next').reason, 'permission');
  assert.equal(noContinue.auth('viewer', 'media.load').ok, true);
  assert.equal(noContinue.auth('host', 'media.play').ok, true);

  const withContinue = makeFixture({
    hostPresent: false,
    idle: false,
    permissions: RoomPolicy.policy({
      viewer: { playPause: true, seek: true, chooseMedia: true, addQueue: true, continueWithoutHost: true },
    }),
  });
  assert.equal(withContinue.auth('viewer', 'media.play').ok, true);
  assert.equal(withContinue.auth('viewer', 'media.next').ok, true);

  const idlePermitted = makeFixture({
    hostPresent: false,
    idle: true,
    permissions: RoomPolicy.policy({ viewer: { playPause: false, chooseMedia: false, addQueue: true } }),
  });
  assert.equal(idlePermitted.auth('viewer', 'media.load').reason, 'permission');
  assert.equal(idlePermitted.auth('viewer', 'addQueue').ok, true);
});

test('Admin mode bypasses room restrictions while adminOff behaves as an ordinary non-member viewer', () => {
  const priv = makeFixture({ visibility: 'private', hostPresent: false });
  assert.equal(priv.auth('admin', 'room.view').ok, true);
  assert.equal(priv.auth('admin', 'room.remain').ok, true);
  assert.equal(priv.auth('admin', 'room.host').ok, true);
  assert.equal(priv.auth('admin', 'media.play').ok, true);
  assert.equal(priv.auth('admin', 'room.kick').ok, true);

  assert.equal(priv.auth('adminOff', 'room.view').reason, 'room');
  assert.equal(priv.auth('adminOff', 'room.remain').reason, 'room');
  assert.equal(priv.auth('adminOff', 'room.host').reason, 'permission');
  assert.equal(priv.auth('adminOff', 'media.play').reason, 'room');
});

test('creator, host, and present viewer roles enforce personal vs room capability boundaries', () => {
  const { auth } = makeFixture({ visibility: 'public', hostPresent: true });
  assert.equal(auth('creator', 'room.host').ok, true);
  assert.equal(auth('host', 'room.host').ok, true);
  assert.equal(auth('host', 'room.kick').ok, true);
  assert.equal(auth('viewer', 'room.host').reason, 'permission');
  assert.equal(auth('viewer', 'room.kick').reason, 'permission');
  assert.equal(auth('viewer', 'media.play').ok, true);
  assert.equal(auth('viewer', 'media.seek.absolute').reason, 'permission');
  assert.equal(auth('viewer', 'media.next').reason, 'permission');
  assert.equal(auth('viewer', 'media.quality.set').ok, true);
  assert.equal(auth('absent', 'media.quality.set').reason, 'room');
  assert.equal(auth('viewer', 'check.reply').ok, true);
  assert.equal(auth('viewer', 'poll.vote').ok, true);
});
