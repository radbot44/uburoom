// @ts-check
'use strict';
const { repositories } = require('./repositories');
const { sourceMediaKey } = require('./room/common');
const { PUBLIC_EARLY, isSecret, isUnseen } = require('./night-lineups');

/** What a hidden title reads as wherever a title would show. */
const MYSTERY_TITLE = 'Mystery title';

/**
 * Mystery lineups (docs/rooms-and-queues.md). A room's own preference and each watch night's are
 * separate inputs; for one night, Mystery is on when either is. People who curate the room (its
 * creator, assigned hosts, active administrators) always see the whole lineup. Everyone else sees
 * hidden titles only as a count and a runtime, until each occurrence's accepted start reveals it.
 * Reveal is recorded on the queue occurrence, so pause, seeking back, reconnecting and restarting
 * never hide it again, and advancing never reveals the next title early. A Mystery night's titles carry
 * their own secrecy, so they stay hidden when the night ends, or another starts, before they play.
 */
class RoomMystery {
  /** @param {any} rooms the server's WatchRooms */
  constructor(rooms) {
    this.rooms = rooms;
    /** @type {WeakMap<any, {at: number, timer: any}>} a future accepted start to reveal at */
    this.pending = new WeakMap();
  }
  get watch() {
    return this.rooms.watch;
  }
  get events() {
    return this.watch.events;
  }
  get repo() {
    return repositories(this.rooms.store.db).queue;
  }
  /**
   * The night whose preference applies to a room's queue: the one it is showing. A night still to come
   * has its own lineup, so its preference says nothing about the queue. A live room opened without a
   * night uses the room preference alone.
   * @param {string} roomId @param {{room?: any, eventKey?: string}} [context]
   */
  night(roomId, { room, eventKey } = {}) {
    if (!this.events) return null;
    if (room) {
      if (!room.night) return null;
      const event = this.events.get(room.night);
      return event && event.roomId === roomId && ['scheduled', 'active'].includes(event.state) ? event : null;
    }
    const event = this.events.selected(roomId, eventKey);
    return event?.state === 'active' ? event : null;
  }
  /** Whether Mystery is on for this room and night, or the room's queue still holds a title from one. */
  active(record, night) {
    if (record?.mystery || night?.mystery) return true;
    // A night still to come has a lineup of its own.
    return !!record?.id && night?.state !== 'scheduled' && this.repo.hasUnstarted(record.id);
  }
  /** Whether everyone may read this occurrence's title. */
  shown(entry) {
    if (!entry) return false;
    if (entry.revealedAt) return true;
    if (entry.state === 'planned' || isSecret(entry)) return false;
    const room = this.watch.rooms.get(entry.roomId);
    return !this.rooms.store.get(entry.roomId).mystery && !this.night(entry.roomId, { room })?.mystery;
  }
  /** Whether this person sees the lineup hidden. */
  hides(record, actor, night) {
    return this.active(record, night) && !this.events?.manager(record, actor);
  }
  /**
   * Whether this person sees a room's lineup hidden, in the context it is read in.
   * @param {string} roomId @param {any} actor @param {{room?: any, eventKey?: string}} [context]
   */
  hiddenFor(roomId, actor, context = {}) {
    const record = this.rooms.store.get(roomId);
    return this.hides(record, actor, this.night(roomId, context));
  }
  /**
   * How much of a room's past to keep from this person: 0 nothing (they curate it), 1 titles of a Mystery
   * night that never started, 2 (the room or its night is a Mystery) every title yet to start. This is
   * apart from whether the lineup is hidden (`hides`), which one leftover secret title is enough for.
   * @param {string} roomId @param {any} actor @param {{room?: any, eventKey?: string}} [context]
   * @returns {0|1|2}
   */
  hiding(roomId, actor, context = {}) {
    const record = this.rooms.store.get(roomId);
    if (this.events?.manager(record, actor)) return 0;
    return record.mystery || this.night(roomId, context)?.mystery ? 2 : 1;
  }
  /** Hidden titles as everyone else sees them: how many, and their runtime in whole minutes. */
  summary(entries) {
    const hidden = entries.filter(entry => entry && !this.shown(entry));
    return {
      count: hidden.length,
      runtime: Math.round(hidden.reduce((sum, entry) => sum + (entry.duration || 0), 0) / 60),
    };
  }
  /** Every pending occurrence of a room, for its summary. */
  pendingEntries(roomId) {
    return this.rooms.queue.pending(roomId);
  }
  /** A night's lineup for someone who sees it hidden: `items` as listed, `entries` in full. */
  lineup(entries, items) {
    const current = items.find(item => item.current);
    return {
      items: current && this.shown(entries.find(entry => entry.id === current.id)) ? [current] : [],
      mystery: this.summary(entries),
    };
  }
  /** A live queue summary as someone who sees it hidden reads it. */
  queueSummary(roomId, summary) {
    if (!summary) return summary;
    const entry = summary.current && this.rooms.queue.getEntry(summary.current.id);
    const current = this.shown(entry) ? summary.current : null;
    return {
      ...summary,
      current:
        current ||
        (summary.current ? { hidden: true, title: MYSTERY_TITLE, position: summary.current.position } : null),
      next:
        summary.next && !this.revealedEntry(roomId, summary.next.id)
          ? { hidden: true, title: MYSTERY_TITLE }
          : summary.next,
      lastHistory: this.revealedEntry(roomId, summary.lastHistory?.id) ? summary.lastHistory : null,
      mystery: this.summary([...(entry ? [entry] : []), ...this.pendingEntries(roomId)]),
    };
  }
  /** A room's view where nothing in the queue is hidden, but what it last left may never have started. */
  pastView(room, view) {
    const last = view.queueSummary?.lastHistory;
    if (!last || this.revealedEntry(room.roomId, last.id)) return view;
    return {
      ...view,
      queueSummary: { ...view.queueSummary, lastHistory: null },
      ...(view.ending ? { ending: this.ending(room, view.ending) } : {}),
    };
  }
  /** Whether the room's current occurrence, playing or saved, has yet to start. */
  currentUnrevealed(roomId) {
    const current = this.rooms.queue.current(roomId);
    return !!current && !this.shown(current);
  }
  /** Changes whenever a reveal changes what someone who sees the lineup hidden may read. */
  revealStamp(roomId) {
    const current = this.rooms.queue.current(roomId);
    return current ? `${current.id}/${this.shown(current) ? 1 : 0}` : 'none';
  }
  /** Whether the live room's video is the queue's current occurrence, still hidden. */
  currentHidden(room) {
    const current = this.rooms.queue.current(room.roomId);
    return !!current && this.playing(room, current) && !this.shown(current);
  }
  /** Whether the room's video is this occurrence. */
  playing(room, entry) {
    const media = room.media;
    return (
      !!media &&
      !!entry &&
      sourceMediaKey(entry.serverId, entry.mediaId) ===
        sourceMediaKey(media.roomServerId || media.serverId || 'local-demo', String(media.id))
    );
  }
  /**
   * A live room's view, redacted for someone who sees the lineup hidden. Playback still needs
   * the current video's stream, so its identity stays; its title and artwork wait for its start.
   */
  view(room, view) {
    const hiddenNow = this.currentHidden(room);
    const masked = { ...view, queueSummary: this.queueSummary(room.roomId, view.queueSummary) };
    if (hiddenNow) {
      masked.title = MYSTERY_TITLE;
      masked.subtitle = '';
      masked.chapters = [];
    }
    if (view.ending) masked.ending = this.ending(room, view.ending);
    if (view.autoplay?.countdown && !this.revealedEntry(room.roomId, room.autoplayCountdown?.nextEntryId))
      masked.autoplay = { ...view.autoplay, countdown: { ...view.autoplay.countdown, title: MYSTERY_TITLE } };
    masked.mystery = { ...masked.queueSummary?.mystery, current: !hiddenNow };
    return masked;
  }
  /** What the room just left and what comes next, without the titles still hidden. */
  ending(room, ending) {
    const { completed, next } = ending;
    const completedHidden = !!completed && !this.revealedEntry(room.roomId, completed.entryId);
    // A continuation offer is not part of the lineup; the queue's next title is. But the next
    // episode of a title still hidden names its show, so that offer waits for the reveal.
    const offerHidden = completedHidden && next?.source === 'offer';
    return {
      ...ending,
      ...(offerHidden ? { state: 'finished' } : {}),
      completed: completedHidden
        ? { hidden: true, title: MYSTERY_TITLE, subtitle: '', outcome: completed.outcome }
        : completed,
      next:
        next?.source === 'queue' && !this.revealedEntry(room.roomId, next.entryId)
          ? { hidden: true, source: 'queue', title: MYSTERY_TITLE, subtitle: '', uploadState: next.uploadState }
          : offerHidden
            ? null
            : next,
    };
  }
  unavailable(room, items) {
    return items.map((item, index) => {
      if (this.revealedEntry(room.roomId, item.id)) return item;
      const entry = item.id && this.rooms.queue.getEntry(item.id);
      const id = entry && entry.roomId === room.roomId ? entry.id : `hidden:${index}`;
      return { id, title: MYSTERY_TITLE, hidden: true };
    });
  }
  revealedEntry(roomId, entryId) {
    const entry = entryId && this.rooms.queue.getEntry(entryId);
    return !!entry && entry.roomId === roomId && this.shown(entry);
  }
  /**
   * A queue page for someone who sees it hidden: the summary, and what was already public when a
   * Mystery night started over it.
   */
  queuePage(roomId, page) {
    return {
      items: page.items.filter(item => this.shown(item)),
      total: page.total,
      queueRevision: page.queueRevision,
      mystery: this.summary(this.pendingEntries(roomId)),
    };
  }
  /** A journal entry for someone the room hides this much from (`hiding`). */
  journalEntry(roomId, entry, hiding) {
    const media = entry?.data?.media;
    if (!media || !hiding) return entry;
    // Something that has left the queue and history is remembered only here: `secret` says it had yet to start.
    const known = media.entryId && this.rooms.queue.getEntry(media.entryId);
    if (known?.roomId === roomId ? this.shown(known) : hiding === 1 && !media.secret) return entry;
    return { ...entry, data: { ...entry.data, media: { title: MYSTERY_TITLE, subtitle: '' } } };
  }
  /** The title a lobby card shows for a live room. */
  lobbyTitle(room, actor, title) {
    if (!title || !this.hiddenFor(room.roomId, actor, { room })) return title;
    return this.currentHidden(room) ? MYSTERY_TITLE : title;
  }
  /** The title a lobby card shows for a room that is not open, from its saved place. */
  savedTitle(record, actor) {
    const title = record.bookmark?.title || '';
    return title && this.currentUnrevealed(record.id) && this.hiddenFor(record.id, actor) ? MYSTERY_TITLE : title;
  }
  /**
   * After every room change: once the current occurrence's accepted start has passed, it is
   * revealed for good. A start still ahead (a synchronized countdown) is checked again then.
   * Returns whether the lineup or the visible suggestions changed.
   */
  observe(room) {
    if (!room.media || room.closed || room.frozen || room.state?.paused || room.initialGate) return false;
    const current = this.rooms.queue.current(room.roomId);
    if (!current || current.revealedAt > PUBLIC_EARLY || !this.playing(room, current)) return false;
    const now = this.watch.clock.now();
    if (room.startAt > now) {
      this.later(room, room.startAt);
      return false;
    }
    // Removing a matching suggestion on selection would identify a secret title.
    // Commit both changes together so no viewer sees an intermediate state.
    const active = this.active(this.rooms.store.get(room.roomId), this.night(room.roomId, { room }));
    return this.rooms.registry.transaction(() => {
      if (!this.repo.reveal(current.id, now).changes) return false;
      this.revealInJournal(room, current.id);
      const resolved = this.rooms.suggestions.resolvePlayingWithin(room.roomId, current);
      return resolved || active;
    });
  }
  /** Marks what the journal calls a title from now on, should the title leave the history before it does. */
  secrecy(entry) {
    return isUnseen(entry) ? { secret: true } : {};
  }
  /** A title that started is nobody's secret, in the entries from before it did too. */
  revealInJournal(room, entryId) {
    for (const entry of this.watch.journal(room)?.snapshot().entries || []) {
      const media = entry.data?.media;
      if (media?.entryId !== entryId || !media.secret) continue;
      delete media.secret;
      if (entry.seq <= (room.journalSavedSeq || 0))
        repositories(this.rooms.store.db).rooms.insertRoomJournalEntry(
          room.roomId,
          entry.seq,
          entry.at,
          JSON.stringify(entry),
        );
    }
  }
  /**
   * Whether any of these videos is still a secret in this room, so its deletion cannot name it.
   * @param {string} roomId @param {{serverId: string, mediaId: string}[]} identities
   */
  keepsSecret(roomId, identities) {
    const { queue } = this.rooms;
    const unseen = [queue.current(roomId), ...queue.pending(roomId), ...queue.history(roomId, { limit: 100 }).items];
    const nights = (this.events?.forRoom(roomId) || []).filter(event => event.mystery && event.state === 'scheduled');
    return [...unseen.filter(isUnseen), ...nights.flatMap(event => queue.nights.entries(event.id))].some(entry =>
      identities.some(
        item => sourceMediaKey(item.serverId, item.mediaId) === sourceMediaKey(entry.serverId, entry.mediaId),
      ),
    );
  }
  clear(room) {
    const pending = this.pending.get(room);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(room);
  }
  later(room, at) {
    const pending = this.pending.get(room);
    if (pending?.at === at) return;
    if (pending) clearTimeout(pending.timer);
    const timer = setTimeout(
      () => {
        this.pending.delete(room);
        if (this.watch.rooms.get(room.roomId) !== room || room.closed) return;
        void Promise.resolve(
          this.watch.coordinator.step(
            room,
            () => {
              if (this.watch.rooms.get(room.roomId) !== room || room.closed || !this.observe(room)) return;
              room.revision++;
              this.watch.changed(room, { lobby: true });
            },
            { quiet: true },
          ),
        ).catch(() => {});
      },
      Math.max(0, at - this.watch.clock.now()),
    );
    timer.unref?.();
    this.pending.set(room, { at, timer });
  }
}
module.exports = { RoomMystery, MYSTERY_TITLE };
