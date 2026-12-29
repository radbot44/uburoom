// @ts-check
'use strict';
/** @typedef {import('../types').Room} Room */
/** @typedef {import('../types').Viewer} Viewer */
/** @typedef {import('../types').Actor} Actor */
/** @typedef {import('../types').RoomDescriptor} RoomDescriptor */
/** @typedef {import('../types').EngineCommand} EngineCommand */
/** @typedef {{room: Room, kind: 'preload'|'transition'|'cleanup', controller: AbortController, signal: AbortSignal, committing: boolean, promise: Promise<any>}} MediaWork */
/** @typedef {{countdown: any, mediaId: string, startAt: number, viewers: Map<string, any>, work?: MediaWork, dropped?: boolean, media?: any, fallbackStream?: InstanceType<typeof import('../fallback-stream').FallbackStream>, source?: Promise<any>}} Preload */

const { randomUUID } = require('node:crypto');
const Engine = require('../../shared/engine.mjs');
const RoomPolicy = require('../room-policy');
const { clearPlaybackEnd } = require('../playback-end');
const { RoomAuthority, applyReadinessDecision, applyTimelineCommand } = require('../../shared/sync');
const { expired, later } = require('./common');

function supersedePlay(room) {
  room.playPauseGeneration = (room.playPauseGeneration ?? 0) + 1;
}

/**
 * Room commands: admission in the room's mailbox, application and acknowledgement.
 * Methods of Watch (server/watch.js), which composes these modules onto its prototype.
 */
module.exports = {
  /**
   * Runs one phase of a command in the room's mailbox (see the coordinator's `step`):
   * its admission, which checks and reserves, or the completion of work that ran
   * outside. Resolves with the step's value, or `gone` when the room is no longer live.
   * @param {Room} room
   * @param {(room: Room) => any} step
   * @param {any} [gone]
   * @param {{actor?: any, action?: string, how?: string, reason?: string, mediaEndReason?: string}} [cause]
   * @param {string} [viewerId] When only this viewer's settings are being edited.
   * @returns {Promise<any>}
   */
  async inRoom(room, step, gone = expired(), cause = undefined, viewerId = undefined) {
    // A Play can commit on admission or after the provider check. In either
    // case authorization still runs as the elected viewer.
    if (cause?.action === 'media.play' && cause.actor?.watchHostResume) cause = { ...cause, reason: 'handoff' };
    let ran = false;
    const result = await this.coordinator.step(
      room,
      live => {
        ran = true;
        return step(live);
      },
      { cause, viewerId },
    );
    if (!ran) return gone;
    if (result.error) throw result.error;
    return result.value;
  },
  /**
   * A room command. Its admission runs in the room's mailbox, so a command that went
   * stale while queued (its epoch, deadline or permission changed) is refused as it is
   * dequeued. Admission answers at once or returns the work to run outside the mailbox;
   * that work comes back to the mailbox to apply its result.
   * @param {any} room
   * @param {any} input
   * @param {Actor} actor
   * @param {import('../core').Ticket} ticket
   */
  async execute(room, input, actor, ticket) {
    if (this.shuttingDown || room.closed) return { status: 'unavailable', message: 'Room is closing.' };
    const command = Engine.validate(input),
      declared = /** @type {NonNullable<ReturnType<typeof Engine.command>>} */ (Engine.command(command.action));
    this.roomState.store.healthy();
    if (declared.service === 'publish' || declared.service === 'unpublish')
      return this.publications.command(room, command.action, actor, ticket);
    if (command.action === 'room.kick') return this.kick(room, command.args.userId, actor, ticket);
    const admitted = await this.inRoom(
      room,
      () => this.admit(room, command, declared, actor, ticket),
      expired(),
      { actor, action: command.action },
      declared.scope === 'personal' ? actor.watchViewerId : undefined,
    );
    return typeof admitted === 'function' ? admitted() : admitted;
  },
  async kick(room, userId, actor, ticket) {
    // A durable queue transition finishes first; who is in the room is decided after it.
    if (room.transition?.commit) await room.transition.commit.catch(() => {});
    if (actor.watchCurrent && !(await actor.watchCurrent())) return expired();
    const admitted = await this.inRoom(room, () => {
      if (!this.hub.current(ticket)) return expired();
      const record = this.roomState.store.get(room.roomId);
      if (
        !this.hub.authorize(actor, room, 'kickParticipants').ok ||
        !RoomPolicy.canKickParticipant(record, actor.userId, userId, { isAdmin: this.hub.isAdmin(actor) })
      )
        return { status: 'forbidden', message: 'You cannot kick this participant.' };
      const viewers = [...room.viewers.entries()].filter(([, viewer]) => viewer.userId === userId);
      if (!viewers.length) return { status: 'unavailable', message: 'This participant has already left.' };
      const targetName = viewers[0][1].name || 'Participant';
      this.record(room, {
        kind: 'people.removed',
        actor,
        audience: 'kickParticipants',
        data: { target: { id: userId, name: targetName } },
      });
      void this.coordinator.dispatch(room, { type: 'kick', userId });
      return { record, viewers };
    });
    if (!admitted.viewers) return admitted;
    const { record, viewers } = admitted;
    if (room.closed) await room.removal;
    // Kicking a guest ends their guest access; kicking someone invited into a
    // private room revokes the invite. Either way they stay out until the code changes.
    const guest = this.hub.guestMembers(room.roomId).has(userId);
    if (guest) {
      const devices = viewers.map(([, viewer]) => viewer.actor.device).filter(Boolean);
      await this.roomState.store.block(room.roomId, ['user:' + userId, ...devices.map(device => 'device:' + device)]);
      await this.hub.endGuestSessions(room.roomId, [userId]);
      return { status: 'applied', message: 'Guest removed.' };
    }
    if (room.visibility === 'private' && record.invited?.includes(userId)) {
      const revoked = await this.roomState.store.revokeInvite(room.roomId, userId);
      await this.inRoom(room, () => this.roomState.apply(room, revoked), undefined);
      return { status: 'applied', message: 'Participant removed and their invite revoked.' };
    }
    return { status: 'applied', message: 'Participant removed. They may rejoin.' };
  },
  /**
   * A command's admission, inside the mailbox: it never waits. Returns the answer, or
   * the work to run outside the mailbox (a function resolving with the answer).
   * @returns {any}
   */
  admit(room, command, declared, actor, ticket) {
    const { action, args } = command;
    if (!this.hub.current(ticket)) return expired();
    // A newer pause or break may have arrived during admission, before Play could reserve its own generation.
    if (
      ticket.expectedPlayPauseGeneration !== undefined &&
      ticket.expectedPlayPauseGeneration !== (room.playPauseGeneration ?? 0)
    )
      return expired();
    if (room.frozen && !action.startsWith('queue.'))
      return { status: 'unavailable', message: 'Rejoin the room before controlling playback.' };
    // Owner decision 4: while a durable transition is committing, commands are answered, not queued.
    if (room.transition?.commit)
      return { status: 'unavailable', message: 'Wait for the current queue transition to finish.' };
    if (!room.media && ['media.play', 'media.toggle'].includes(action) && this.nextCandidate(room.roomId)) {
      if (!this.hub.authorize(actor, room, 'playPause').ok && !this.hub.authorize(actor, room, 'chooseMedia').ok) {
        return { status: 'forbidden', message: 'Starting the next video requires permission.' };
      }
      this.cancelAutoplay(room);
      clearPlaybackEnd(room);
      return later(this.changeQueueMedia(room, { action: 'media.next', args: {} }, actor, ticket));
    }
    if (!room.media && (room.autoplayCountdown || room.uploadWaitIntent !== undefined) && action === 'media.pause') {
      if (!this.hub.authorize(actor, room, 'playPause').ok)
        return { status: 'forbidden', message: 'Pausing requires playback permission.' };
      this.cancelAutoplay(room, actor);
      room.manualPaused = true;
      room.endedVersion = undefined;
      return { status: 'applied', message: 'Autoplay paused.' };
    }
    if (!room.media && room.endedVersion) {
      const endpointCompleted =
        action === 'media.seek.end' ||
        (action === 'media.seek.absolute' && args.seconds > 0) ||
        (action === 'media.seek.relative' && args.seconds > 0);
      if (endpointCompleted) {
        if (!this.hub.authorize(actor, room, 'chooseMedia').ok)
          return {
            status: 'forbidden',
            message: 'Skipping or finishing the current video requires Skip / replay permission.',
          };
        return { status: 'applied', message: 'Current video finished.' };
      }
      if (action.startsWith('media.seek.')) return { status: 'unavailable', message: 'Choose a video first.' };
    }
    const endpointSeek =
      room.media &&
      !room.media.durationUnknown &&
      (action === 'media.seek.end' ||
        (action === 'media.seek.absolute' && args.seconds >= room.media.duration) ||
        (action === 'media.seek.relative' && this.position(room) + args.seconds >= room.media.duration));
    const pausedPlayback = room.state.paused || (room.initialGate && room.manualPaused);
    const endpointPlay =
      room.media &&
      !room.media.durationUnknown &&
      (action === 'media.play' || (action === 'media.toggle' && pausedPlayback)) &&
      (room.endedVersion === room.mediaVersion || this.position(room) >= room.media.duration - 0.1);
    if (endpointSeek || endpointPlay) {
      if (
        (endpointSeek || (endpointPlay && room.endedVersion !== room.mediaVersion)) &&
        !this.hub.authorize(actor, room, 'chooseMedia').ok
      ) {
        return {
          status: 'forbidden',
          message: 'Skipping or finishing the current video requires Skip / replay permission.',
        };
      }
      if (!room.viewers.size || room.transition)
        return { status: 'unavailable', message: 'Wait for an available viewing room.' };
      this.cancelAutoplay(room);
      clearPlaybackEnd(room);
      if (room.recovery) this.roomState.finishRecovery(room);
      room.manualPaused = false;
      room.endedVersion = undefined;
      const finishing = this.finishQueueMedia(room, { mediaVersion: room.mediaVersion, epoch: room.epoch });
      return async () => {
        return (await finishing) ? { status: 'applied', message: 'Current video finished.' } : expired();
      };
    }
    // After the endpoint check, so finishing an arriving video still skips to the next.
    const ingestReply = this.admitIngest(room, action, args, actor);
    if (ingestReply) return ingestReply;
    if (action.startsWith('queue.')) return later(this.queueCommand(room.roomId, command, actor, ticket));
    if (action.startsWith('media.autoplay.')) {
      this.cancelAutoplay(room, action === 'media.autoplay.cancel' ? actor : undefined);
      // The switch affects what follows this video, not its decoded timeline.
      if (action === 'media.autoplay.cancel') {
        clearPlaybackEnd(room);
        room.endedVersion = undefined;
      }
      const applied = { status: 'applied', message: 'Autoplay updated.' };
      if (action !== 'media.autoplay.set') return applied;
      return async () => {
        const result = await this.roomState.queue.setAutoplay(room.roomId, actor.userId, args.enabled);
        const next = await this.inRoom(
          room,
          () => {
            this.roomState.apply(room, this.roomState.store.get(room.roomId));
            if (result.changed)
              this.record(room, { kind: 'queue.autoplay', actor, data: { enabled: result.autoplay } });
            return args.enabled && !room.media && !!this.nextCandidate(room.roomId);
          },
          false,
        );
        if (next) await this.startAutoplayCountdown(room);
        return applied;
      };
    }
    if (!actor.watchQueueAdvance && declared.persists) {
      this.cancelAutoplay(room);
      clearPlaybackEnd(room);
      if (action !== 'media.next') room.endedVersion = undefined;
    }
    if (['media.load', 'media.next', 'media.previous'].includes(action))
      return later(this.changeQueueMedia(room, command, actor, ticket));
    this.settle(room);
    if (action.startsWith('media.ready.')) {
      if (!this.hub.authorize(actor, room, 'chooseMedia').ok)
        return { status: 'unavailable', message: 'This readiness choice expired.' };
      const outcome = applyReadinessDecision(room, action, args.readinessId, {
        now: this.clock.now(),
        monoNow: performance.now(),
      });
      if (outcome.status !== 'applied') return { status: outcome.status, message: outcome.message };
      this.review(room);
      return { status: 'applied', message: outcome.message };
    }
    if (
      room.readinessTimedOut &&
      !room.bufferingViewerId &&
      ['media.play', 'media.toggle', 'media.pause'].includes(action)
    )
      return { status: 'unavailable', message: 'The host must choose whether to start, wait or cancel.' };
    if (declared.scope === 'personal') return this.personal(room, command, declared, actor, ticket);
    if (
      actor.watchAutoplayVersion &&
      (room.manualPaused ||
        room.mediaVersion !== actor.watchAutoplayVersion ||
        room.readinessVersion !== actor.watchReadinessVersion)
    )
      return { status: 'unavailable', message: 'Autoplay was cancelled.' };
    if (!action.startsWith('room.') && action !== 'media.load' && !room.viewers.size)
      return { status: 'unavailable', message: 'No viewer is connected.' };
    if (action.startsWith('media.') && action !== 'media.load' && !room.media)
      return { status: 'unavailable', message: 'Choose a video first.' };
    if (action === 'room.visibility' && this.roomState.isDefault(room.roomId))
      return { status: 'forbidden', message: 'The default room is always public.' };
    if (action === 'room.visibility')
      // The durable edit runs outside; its result is applied back inside.
      return async () => {
        const record = await this.roomState.store.edit(room.roomId, actor.userId, room.saved.revision, {
          action: 'visibility',
          visibility: args.visibility,
        });
        const reply = await this.inRoom(
          room,
          () => {
            this.roomState.apply(room, record);
            this.record(room, {
              kind: 'room.visibility',
              actor,
              audience: 'roomSettings',
              data: { visibility: args.visibility },
            });
            void this.coordinator.dispatch(room, { type: 'visibility' });
            return this.applyCommand(room, command, actor);
          },
          expired(),
          { actor, action: command.action },
        );
        return this.acknowledge(room, declared, reply);
      };
    // A seek also cancels autoplay, but does not supersede Play.
    if (['media.play', 'media.toggle', 'media.pause'].includes(action)) supersedePlay(room);
    const generation = room.playPauseGeneration;
    if (
      ['media.play', 'media.toggle'].includes(action) &&
      !(action === 'media.toggle' && room.bufferingViewerId) &&
      room.media?.kind !== 'demo'
    ) {
      // The provider confirms the file outside the mailbox; the play applies only to the same video.
      const version = room.mediaVersion,
        media = room.media;
      return async () => {
        // An outage must not stop anyone resuming media already buffered. A file
        // the provider confirms is missing still refuses, and access is checked below.
        let provider,
          unconfirmed = false;
        try {
          provider = await this.streamScope(actor, media, room.roomId);
          if (provider.playableItem) await provider.playableItem(media.id);
        } catch (error) {
          if (!this.providerFailed(error, media.roomServerId)) throw error;
          unconfirmed = true;
        }
        if (
          !(await this.canView(room, actor)) ||
          (!unconfirmed && (await this.streamScope(actor, media, room.roomId)).principal !== provider.principal)
        )
          return expired();
        const reply = await this.inRoom(
          room,
          () =>
            !this.hub.current(ticket) || room.mediaVersion !== version || generation !== room.playPauseGeneration
              ? expired()
              : this.applyCommand(room, command, actor),
          expired(),
          { actor, action: command.action },
        );
        return this.acknowledge(room, declared, reply);
      };
    }
    const reply = this.applyCommand(room, command, actor);
    return () => this.acknowledge(room, declared, reply);
  },
  /** Applies an admitted timeline or room command to the live room, inside its mailbox. */
  applyCommand(room, command, actor) {
    const { action } = command;
    const now = this.clock.now();
    if (RoomAuthority.activityForCommand(action)) {
      /** @type {{poll: any, winner: any} | undefined} */
      let closedPoll;
      const outcome = RoomAuthority.applyActivityCommand(room, command, actor, {
        now,
        onBreakPause: (liveRoom, at) => {
          // Even an already-paused room can have a Play waiting on its provider.
          supersedePlay(liveRoom);
          if (liveRoom.media && (!liveRoom.state?.paused || !liveRoom.manualPaused)) {
            applyTimelineCommand(liveRoom, { action: 'media.pause', args: {} }, { now: at });
          }
        },
        onPollClosed: (_liveRoom, poll, winner) => {
          if (poll?.onClose !== 'results' && winner?.media) closedPoll = { poll, winner };
        },
      });
      if (outcome.status !== 'applied') {
        if (outcome.status === 'expired') this.review(room);
        return {
          status: outcome.status === 'expired' ? 'unavailable' : outcome.status,
          message: outcome.message,
        };
      }
      if (outcome.journal?.length) {
        for (const entry of outcome.journal) this.record(room, entry);
      }
      if (outcome.changed) {
        room.revision++;
        room.lastActivity = now;
        this.review(room);
      }
      if (closedPoll) {
        void this.executePollWinAction(room, closedPoll.poll, closedPoll.winner);
      }
      return {
        status: 'applied',
        changed: outcome.changed,
      };
    }
    if (
      room.recovery &&
      (['media.pause', 'media.play', 'media.toggle'].includes(action) || action.startsWith('media.seek.'))
    )
      this.roomState.finishRecovery(room);
    if (!applyTimelineCommand(room, command, { now, autoplayVersion: actor.watchAutoplayVersion })) {
      room.position = this.position(room, now);
      room.changedAt = now;
    }
    if (action.startsWith('room.')) room.epoch = randomUUID();
    room.revision++;
    room.lastActivity = now;
    // A seek or play may move the room onto, or away from, the end of an arriving video.
    if (room.ingestWatch) this.reviewIngest(room);
    // The review is the room's next event; the acknowledgement reads the room after it.
    this.review(room);
    return { status: 'applied' };
  },
  /**
   * Executes a media poll's winning queue/play action as the poll's creator,
   * re-authorizing at close time. On failure, records a truthful `actionError` on the poll.
   * @param {Room} room
   * @param {any} poll
   * @param {any} winner
   */
  async executePollWinAction(room, poll, winner) {
    const setError = async message => {
      await this.inRoom(
        room,
        () => {
          const active = room.activities?.get('poll');
          if (active && active.id === poll.id) {
            active.actionError = message;
            room.revision++;
            this.changed(room);
          }
        },
        undefined,
      );
    };
    try {
      if (this.rooms.get(room.roomId) !== room || room.closed) return;
      const creator =
        poll.creatorActor || (poll.creatorId ? { userId: poll.creatorId, name: poll.creatorName || 'Host' } : null);
      if (!creator?.userId) return setError('Poll creator is unavailable.');
      const canView = this.hub.authorize(creator, room, 'room.view').ok;
      const neededCapability = poll.onClose === 'playNow' ? 'chooseMedia' : 'addQueue';
      const canAct = canView && this.hub.authorize(creator, room, neededCapability).ok;
      if (!canAct) {
        return setError('Poll creator no longer has permission to run this action.');
      }
      const playNow = poll.onClose === 'playNow';
      const suggestionId = winner.media?.suggestionId;
      const hasPendingSuggestion = !!suggestionId && !!this.roomState?.suggestions.get(room.roomId, suggestionId);
      const command = hasPendingSuggestion
        ? {
            action: playNow ? 'queue.suggestion.playNow' : 'queue.suggestion.accept',
            args: { suggestionId },
          }
        : {
            action: playNow ? 'queue.playNow' : 'queue.add',
            args: { item: winner.media },
          };
      const epoch = room.epoch;
      const outcome = await this.hub.dispatch(
        {
          ...creator,
          watchCurrent: async () =>
            (!creator.watchCurrent || (await creator.watchCurrent())) &&
            this.rooms.get(room.roomId) === room &&
            room.epoch === epoch &&
            !room.closed,
        },
        { ...command, roomId: room.roomId },
      );
      if (outcome.status !== 'applied') {
        await setError(outcome.message || 'Could not apply poll winner.');
      }
    } catch (error) {
      await setError(error?.message || 'Could not apply poll winner.');
    }
  },
  /**
   * Once the command's review has run: for a command the table marks `persists`,
   * acknowledges only after the room's save is confirmed.
   */
  async acknowledge(room, declared, reply) {
    if (reply.status !== 'applied') return reply;
    if (declared.persists) await this.roomState.save(room);
    return { status: 'applied', message: 'Viewing room updated.', state: Engine.snapshot(room.state) };
  },
};
