'use strict';

const { randomUUID } = require('node:crypto');
const { validDirectSdp, sanitizeDirectIceServers } = require('../../shared/direct-file.mjs');
const { validOriginPublicKey } = require('../../shared/direct-integrity.mjs');

// Only title identity and runtime enter the durable queue. Each live room owns
// separate grants, and every new control socket gets a new opaque peer id.
const sessions = new WeakMap();
const sockets = new WeakMap();
const server = id => 'peer:' + id;
const fail = (message, status = 409) => {
  throw Object.assign(new Error(message), { status });
};

function files(watch, id) {
  const queue = watch.roomState.queue;
  const record = queue.room(id);
  let cached = watch.directFiles?.get(id);
  if (!cached || cached.revision !== record.queueRevision) {
    const filter = item => item?.serverId === server(id);
    const upcoming = queue.pending(id).filter(filter);
    const recent = queue.history(id, { limit: 100 }).items;
    const history = recent.filter(filter);
    const completed = filter(recent[0]) ? recent[0].mediaId : null;
    const current = queue.current(id);
    const all = [...upcoming, ...history];
    if (filter(current)) all.push(current);
    cached = {
      revision: record.queueRevision,
      upcoming,
      history,
      completed,
      all: new Map(all.map(item => [item.mediaId, item])),
    };
    watch.directFiles ??= new Map();
    if (watch.directFiles.size >= 64) watch.directFiles.delete(watch.directFiles.keys().next().value);
    watch.directFiles.set(id, cached);
  }
  return cached;
}

function session(room) {
  if (!sessions.has(room)) sessions.set(room, { pending: new Map(), grants: new Map() });
  return sessions.get(room);
}

// A room-private metadata provider. No server stream, media resource or URL.
function provider(watch, id) {
  const principal = server(id);
  const find = key => {
    const room = watch.rooms.get(id);
    if (!watch.ubuplayerEnabled() || watch.hub.config.directSharing === false || (room && !enabled(watch, room)))
      return undefined;
    return sessions.get(room)?.pending.get(key) || files(watch, id).all.get(key);
  };
  const item = key => find(key) || fail('Direct file is no longer in this room.');
  const scope = {
    kind: 'peer',
    principal,
    allows: key => Boolean(find(key)),
    playableItem: item,
    async prepare(key) {
      const { title, duration } = item(key);
      return {
        id: key,
        title,
        duration,
        type: 'movie',
        kind: 'peer',
        serverId: principal,
        format: 'local',
        resources: new Map(),
        principal,
        provider: scope,
      };
    },
    stop() {},
  };
  return { kind: 'peer', identity: () => principal, root: scope, scopeFor: () => scope };
}

function live(room) {
  const peers = new Map();
  for (const viewer of room.viewers.values()) {
    const socket = viewer.watchSocket;
    if (socket?.readyState !== 1 || viewer.access?.ok === false || !viewer.connected) continue;
    let peer = sockets.get(viewer);
    if (peer?.socket !== socket) {
      peer = { socket, id: randomUUID(), contributing: false };
      sockets.set(viewer, peer);
    }
    peers.set(peer.id, { viewer, peer });
  }
  return peers;
}

function prune(watch, room, peers, index) {
  const grants = session(room).grants;
  const allowed = new Set(index.upcoming.map(item => item.mediaId));
  if (room.media?.kind === 'peer') allowed.add(room.media.id);
  if (!room.media && index.completed) allowed.add(index.completed);
  for (const [key, grant] of grants) {
    const owner = peers.get(grant.source);
    if (!allowed.has(key) || !peers.size || (owner && !watch.hub.authorize(owner.viewer.actor, room, 'queue.add').ok)) {
      revoke(peers, grant);
      grants.delete(key);
    } else if (!owner) grant.source = '';
  }
  return grants;
}
function send(peer, message) {
  if (peer.socket.readyState === 1) peer.socket.send(JSON.stringify(message));
}
function revoke(peers, grant) {
  for (const { peer } of peers.values()) send(peer, { type: 'file.revoked', fileId: grant.fileId, shareId: grant.id });
}
function enabled(watch, room) {
  if (!room.saved || !watch.ubuplayerEnabled() || watch.hub.config.directSharing === false) return false;
  const { mystery, store } = watch.roomState;
  return !mystery.active(store.get(room.roomId), mystery.night(room.roomId, { room }));
}
function snapshot(watch, room, viewer) {
  if (!enabled(watch, room)) return;
  const peers = live(room);
  const self = sockets.get(viewer);
  if (!self || !peers.has(self.id)) return;
  const index = files(watch, room.roomId);
  const grants = prune(watch, room, peers, index);
  const file = item => ({ fileId: item.mediaId, id: item.id, duration: item.duration });
  const canChooseMedia = watch.hub.authorize(viewer.actor, room, 'queue.add').ok;
  return {
    roomId: room.roomId,
    mediaVersion: room.mediaVersion,
    media: room.media?.kind === 'peer' ? { fileId: room.media.id, id: index.all.get(room.media.id)?.id } : null,
    you: { peerId: self.id, contributing: self.contributing, canChooseMedia },
    directIce: { iceServers: sanitizeDirectIceServers(watch.hub.config.directStun) },
    directShares: [...grants.values()].map(({ owner, ...s }) => ({ ...s, originOnline: !!s.source })),
    viewers: [...peers.values()].map(({ peer, viewer: v }) => ({
      peerId: peer.id,
      personId: v.userId,
      name: v.name,
      contributing: peer.contributing,
    })),
    upcoming: index.upcoming.map(file),
    history: index.history.map(file),
  };
}

async function request(watch, room, viewer, socket, args, current) {
  const { action, epoch, expiresAt, peerId } = args;
  const actor = viewer.actor;
  const valid = () =>
    watch.rooms.get(room.roomId) === room &&
    !room.closed &&
    room.epoch === epoch &&
    Number.isFinite(expiresAt) &&
    expiresAt >= watch.clock.now() &&
    expiresAt <= watch.clock.now() + 30000 &&
    viewer.watchSocket === socket &&
    room.viewers.get(viewer.viewerId) === viewer &&
    socket?.readyState === 1;
  if (!enabled(watch, room) || !valid() || !(await current()) || !valid()) fail('Room changed. Try again.');
  const peers = live(room);
  const self = peers.get(peerId);
  if (!self || self.viewer !== viewer) fail('Room connection changed.', 403);
  const index = files(watch, room.roomId);
  const grants = prune(watch, room, peers, index);
  const { fileId, shareId, size, originKey } = args;
  const grant = [...grants.values()].find(s => s.id === shareId);
  if (action === 'file.uploaded') {
    const entry = index.all.get(fileId);
    const uploads = watch.providers.roomUploads;
    const roomId = room.roomId;
    const uploadReady = () =>
      valid() && !!uploads && uploads.readyEntry(roomId, args.mediaId)?.uploadedBy === actor.userId;
    if (!uploadReady() || !watch.hub.authorize(actor, room, 'chooseMedia').ok) fail('Upload unavailable.', 403);
    if (!entry || entry.id !== args.entryId || !['pending', 'current'].includes(entry.state)) fail('Queue changed.');
    const raw = { mediaId: args.mediaId, serverId: uploads.serverFor(roomId) };
    if (entry.state === 'current') {
      const outcome = await watch.changeQueueMedia(
        room,
        { action: 'media.load', args: raw },
        { ...actor, watchViewerId: viewer.viewerId, watchCurrent: current },
        undefined,
        { replacePeer: entry, uploadReady },
      );
      if (outcome.status !== 'applied') fail(outcome.message);
    } else {
      const item = await watch.resolvePlayableQueueItem(actor, raw, { roomId });
      if (
        !(await current()) ||
        !uploadReady() ||
        room.transition ||
        !watch.hub.authorize(actor, room, 'chooseMedia').ok
      )
        fail('Room changed.');
      await watch.roomState.queue.attachUpload(roomId, actor.userId, entry, item);
      watch.roomState.apply(room, watch.roomState.store.get(roomId));
      room.revision++;
      watch.changed(room);
      watch.warmQueue(roomId);
    }
    return {};
  }
  if (action === 'file.signal') {
    const target = peers.get(args.to);
    const { pair, kind, sdp } = args;
    if (
      !grant ||
      !target ||
      target === self ||
      (![peerId, args.to].includes(grant.source) && !self.peer.contributing && !target.peer.contributing) ||
      typeof pair !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(pair) ||
      !['offer', 'answer', 'close'].includes(kind) ||
      (kind !== 'close' &&
        !validDirectSdp(sdp, { allowServerReflexive: !!sanitizeDirectIceServers(watch.hub.config.directStun).length }))
    )
      fail('Direct connection unavailable.');
    send(target.peer, { type: 'file.signal', from: peerId, pair, shareId, kind, ...(kind === 'close' ? {} : { sdp }) });
    return {};
  }
  if (action === 'file.contribute') {
    const contributing = args.enabled === true;
    if (self.peer.contributing === contributing) return {};
    self.peer.contributing = contributing;
  } else if (action === 'file.stop') {
    if (!grant || grant.owner !== actor.userId) fail('Only the sender can stop sharing.', 403);
    grants.delete(grant.fileId);
    revoke(peers, grant);
  } else if (action === 'file.add' || action === 'file.share') {
    if (!watch.hub.authorize(actor, room, 'queue.add').ok) fail('Queue permission required.', 403);
    const ownCopies = action === 'file.add' && args.ownCopies === true;
    if (!Number.isSafeInteger(size) || size < 1 || size > 2 ** 40 || (!ownCopies && !validOriginPublicKey(originKey)))
      fail('Invalid file.', 400);
    let key = fileId;
    if (action === 'file.add') {
      key = randomUUID();
      const title = typeof args.title === 'string' ? args.title.trim().slice(0, 180) : '';
      if (!title || !Number.isFinite(args.duration) || args.duration <= 0) fail('Invalid video.', 400);
      const item = { mediaId: key, serverId: server(room.roomId), title, duration: args.duration, type: 'movie' };
      const { pending } = session(room);
      pending.set(key, item);
      try {
        const result = await watch.hub.dispatch(
          { ...actor, watchViewerId: viewer.viewerId, watchCurrent: current },
          { roomId: room.roomId, action: 'queue.add', args: { item }, expiresAt },
          { room, epoch },
        );
        if (result.status !== 'applied') fail(result.message || 'Could not add file.');
      } finally {
        pending.delete(key);
      }
      if (
        !(await current()) ||
        viewer.watchSocket !== socket ||
        socket.readyState !== 1 ||
        watch.rooms.get(room.roomId) !== room ||
        !watch.hub.authorize(actor, room, 'queue.add').ok
      )
        fail('Room changed.');
    } else if (room.media?.id !== key && !index.upcoming.some(item => item.mediaId === key)) fail('File unavailable.');
    if (!files(watch, room.roomId).all.has(key)) fail('File removed.');
    if (ownCopies) return { fileId: key };
    const old = grants.get(key);
    // Automatic reconnect may reclaim its exact grant, never create a new one.
    if (shareId && (old?.id !== shareId || old.originKey !== originKey || old.size !== size))
      fail('Share unavailable.');
    if (old && (old.source || old.owner !== actor.userId)) fail('Already shared.');
    const id = old && old.originKey === originKey && old.size === size ? old.id : randomUUID();
    if (old && old.id !== id) revoke(peers, old);
    const extension =
      typeof args.extension === 'string' && /^(mp4|m4v|mov|webm|mkv|ts|m2ts|avi|mpg|mpeg|wmv)$/.test(args.extension)
        ? args.extension
        : undefined;
    grants.set(key, {
      id,
      fileId: key,
      size,
      originKey,
      extension,
      source: peerId,
      sourceName: viewer.name,
      owner: actor.userId,
    });
    watch.changed(room);
    return { fileId: key, shareId: id };
  } else fail('Unknown file action.', 400);
  watch.changed(room);
  return {};
}
function removed(room, viewer, kicked = false) {
  sockets.delete(viewer);
  const grants = sessions.get(room)?.grants;
  if (!grants?.size) return;
  if (!room.viewers.size) grants.clear();
  else if (kicked) {
    for (const [key, grant] of grants) {
      if (grant.owner !== viewer.userId) continue;
      revoke(live(room), grant);
      grants.delete(key);
    }
  }
}

module.exports = { provider, snapshot, request, removed };
