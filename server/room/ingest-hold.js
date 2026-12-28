// @ts-check
'use strict';
/** @typedef {import('../types').Room} Room */

const { randomUUID } = require('node:crypto');

// A video still arriving has the same gaps for every viewer, so reaching one is the room's
// condition, not one viewer's stall: the server holds the shared timeline just before the
// bytes run out, or at a seek into a part not here yet, and starts everyone together once the
// rest should keep up. When the sender can send any part (a room upload), the room says where
// it plays or waits, and that part comes next.

/** The room holds this many seconds before the last playable moment. */
const HOLD_MARGIN = 2;
/** Seeks must land this far inside the playable part. */
const SEEK_MARGIN = 2;
/** While the room holds, its published horizon moves once this much more has arrived. */
const HOLD_REPUBLISH_SECONDS = 3;
/** A held room's wait estimate is republished once it is off by this much (or a quarter). */
const READY_REPUBLISH_SECONDS = 5;
const PROGRESS_REVIEW_MS = 1000;

/**
 * Methods of Watch (server/watch.js), which composes these modules onto its prototype.
 */
module.exports = {
  /** Follows the room's media while it is still arriving. Runs in the room's mailbox. */
  watchIngest(room) {
    this.stopIngest(room);
    const media = room.media,
      ingest = media?.ingest;
    if (!ingest?.live && !ingest?.error) return;
    /** @type {any} */
    const watch = { media, stops: [], timer: undefined, progressTimer: undefined, reviewedAt: 0 };
    room.ingestWatch = watch;
    // The horizon anchor on the room's own clock; it changes only when published. While the
    // room holds, the bytes arrive slower than playback, so clients project no growth at all.
    const anchor = () => {
      const position = this.position(room);
      const ready = room.ingestHold ? ingest.readySeconds?.(position) : undefined;
      room.ingestAnchor = {
        at: this.clock.now(),
        ...ingest.horizon(),
        rate: room.ingestHold ? 0 : ingest.snapshot().rate,
        steerable: !!ingest.steerable,
        ...(ingest.stalled ? { stalled: true } : {}),
        ...(Number.isFinite(ready) ? { readyIn: Math.ceil(ready) } : {}),
      };
      watch.anchoredUntil = ingest.playableUntil(position);
    };
    watch.anchor = anchor;
    anchor();
    const step = publish =>
      void this.inRoom(
        room,
        () => {
          if (room.media !== media || room.ingestWatch !== watch) return;
          if (publish) {
            anchor();
            room.revision++;
            this.changed(room);
          }
          this.reviewIngest(room);
        },
        undefined,
      ).catch(() => {});
    watch.step = step;
    // The published horizon changes only on material drift or when the file completes.
    watch.stops.push(ingest.subscribe(() => step(true)));
    // Byte progress is reviewed at most once a second, always including the latest bytes.
    watch.stops.push(
      ingest.onProgress(() => {
        if (watch.progressTimer) return;
        const wait = Math.max(0, PROGRESS_REVIEW_MS - (this.clock.now() - watch.reviewedAt));
        watch.progressTimer = setTimeout(() => {
          watch.progressTimer = undefined;
          watch.reviewedAt = this.clock.now();
          step(false);
        }, wait);
        watch.progressTimer.unref?.();
      }),
    );
    this.reviewIngest(room);
  },
  stopIngest(room) {
    const watch = room.ingestWatch;
    if (!watch) return;
    watch.media.ingest?.want?.(room.roomId);
    clearTimeout(watch.timer);
    clearTimeout(watch.progressTimer);
    for (const stop of watch.stops) stop();
    room.ingestWatch = undefined;
    room.ingestHold = undefined;
    room.ingestAnchor = undefined;
  },
  /** Holds or releases the timeline for the arriving file, and times the next check. Runs in the mailbox. */
  reviewIngest(room) {
    const watch = room.ingestWatch,
      ingest = room.media?.ingest;
    if (!watch || !ingest) return;
    clearTimeout(watch.timer);
    const now = this.clock.now();
    if (ingest.error) {
      if (room.transition) {
        watch.timer = setTimeout(() => watch.step(false), 250);
        watch.timer.unref?.();
      } else if (!watch.failing) {
        watch.failing = true;
        void this.finishQueueMedia(room, {
          interruptedVersion: room.mediaVersion,
          reason: ingest.error.message,
        }).catch(() => {});
      }
      return;
    }
    if (!ingest.live) {
      const held = !!room.ingestHold;
      this.stopIngest(room);
      if (held) this.releaseIngestHold(room);
      else {
        room.revision++;
        this.changed(room);
      }
      return;
    }
    const position = this.position(room, now);
    // Where the room plays or waits is the part a steerable sender sends next.
    ingest.want?.(room.roomId, position);
    const horizon = ingest.playableUntil(position);
    const duration = room.media.duration || ingest.duration;
    const running = !room.state.paused || room.initialGate;
    if (room.ingestHold) {
      // A seek while held moves the wait (the room stays paused, so no gate starts).
      const moved = room.ingestHold.position !== position;
      room.ingestHold.position = position;
      if (ingest.canPlayFrom(position)) this.releaseIngestHold(room);
      else if (
        moved ||
        horizon - (watch.anchoredUntil ?? 0) >= HOLD_REPUBLISH_SECONDS ||
        readyMoved(room.ingestAnchor, ingest.readySeconds?.(position), now)
      ) {
        watch.anchor();
        room.revision++;
        this.changed(room);
      }
      return;
    }
    if (!running || horizon >= duration) return;
    if (position >= horizon - HOLD_MARGIN) {
      this.holdForIngest(room, now);
      return;
    }
    // Without more bytes, playback reaches the margin at this time; progress reviews sooner.
    const ms = Math.max(250, (horizon - HOLD_MARGIN - position) * 1000);
    watch.timer = setTimeout(() => watch.step?.(false), Math.min(ms, 60_000));
    watch.timer.unref?.();
  },
  holdForIngest(room, now = this.clock.now()) {
    room.position = this.position(room, now);
    room.changedAt = now;
    room.startAt = room.pauseAt = undefined;
    room.state.paused = true;
    // The release starts a fresh readiness gate; none waits (or times out) meanwhile.
    room.initialGate = false;
    room.bufferingViewerId = undefined;
    room.readinessTimedOut = false;
    room.readinessStartAt = undefined;
    room.ingestHold = { since: now, position: room.position };
    room.ingestWatch?.anchor?.();
    room.revision++;
    this.changed(room);
  },
  releaseIngestHold(room) {
    room.ingestHold = undefined;
    room.ingestWatch?.anchor?.();
    if (!room.manualPaused) {
      // Start together, through the same gate a seek during playback uses.
      room.readinessVersion = randomUUID();
      room.initialGate = true;
      room.state.paused = true;
      this.beginReadiness(room);
      room.initialViewers = new Set(room.viewers.keys());
      for (const viewer of room.viewers.values()) viewer.ready = false;
    }
    room.revision++;
    this.changed(room);
    this.review(room);
  },
  /**
   * Refuses a seek past the arrived part of a video whose sender cannot be sent there, and
   * resolves play and pause while the room holds for it. A seek into a part a steerable
   * sender has not sent yet is admitted: the review holds the room there and asks for it.
   * Runs in the mailbox during admission.
   * @returns {any} a reply, or undefined to admit the command normally
   */
  admitIngest(room, action, args, actor) {
    const ingest = room.media?.ingest;
    if (!ingest?.live) return;
    if (action === 'media.seek.absolute' || action === 'media.seek.relative') {
      if (ingest.steerable) return;
      const requested = action === 'media.seek.absolute' ? args.seconds : this.position(room) + args.seconds;
      const horizon = ingest.playableDuration();
      if (requested > Math.max(0, horizon - SEEK_MARGIN))
        return {
          status: 'unavailable',
          message: `This video is still arriving; it can play up to ${clock(horizon)} so far.`,
        };
      return;
    }
    if (!room.ingestHold || !['media.play', 'media.toggle'].includes(action)) return;
    if (!this.hub.authorize(actor, room, 'playPause').ok)
      return { status: 'forbidden', message: 'Playback control requires permission.' };
    // Toggling while the room waits pauses it; playing clears that pause and keeps waiting.
    room.manualPaused = action === 'media.toggle' && !room.manualPaused;
    room.revision++;
    this.changed(room);
    this.reviewIngest(room);
    return {
      status: 'applied',
      message: room.manualPaused ? 'Paused.' : 'Playback continues once more of the video arrives.',
    };
  },
};

/** Whether a held room's published wait estimate is now wrong enough to republish. */
function readyMoved(anchor, ready, now) {
  const known = Number.isFinite(ready);
  if (known !== Number.isFinite(anchor?.readyIn)) return true;
  if (!known) return false;
  const projected = anchor.readyIn - (now - anchor.at) / 1000;
  return Math.abs(projected - ready) >= Math.max(READY_REPUBLISH_SECONDS, ready / 4);
}

function clock(seconds) {
  const whole = Math.max(0, Math.floor(seconds)),
    h = Math.floor(whole / 3600),
    m = Math.floor((whole % 3600) / 60),
    s = String(whole % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}
