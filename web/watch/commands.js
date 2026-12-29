// @ts-check
import * as uburoom from '../../shared/engine.mjs';
import { $ } from './page.js';
import { store } from './store.js';

/** @param {typeof store} state */
export function captureCommand({ room, connection, stream, identity }) {
  const { transport } = connection;
  return {
    transport,
    socket: transport.socket,
    connectionId: transport.connectionId,
    viewerId: identity.viewerId,
    id: room.selected,
    epoch: room.state.epoch,
    mediaVersion: room.state.mediaVersion,
    source: stream.mediaSource,
  };
}

/**
 * @param {typeof store} state
 * @param {ReturnType<typeof captureCommand>} request
 */
export function sameCommandTarget({ room, connection, stream, identity, lobby }, request) {
  const { transport } = connection;
  return (
    !!room.state &&
    room.selected === request.id &&
    room.state.epoch === request.epoch &&
    room.state.mediaVersion === request.mediaVersion &&
    stream.mediaSource === request.source &&
    !lobby.switchingRoom &&
    !connection.reconnecting &&
    transport === request.transport &&
    transport.ready &&
    transport.socket === request.socket &&
    transport.connectionId === request.connectionId &&
    identity.viewerId === request.viewerId
  );
}

/**
 * @param {typeof store} state
 * @param {ReturnType<typeof captureCommand>} request
 * @param {{valid:boolean,serverTime:number}} now
 * @param {number} expiresAt
 */
export function commandCurrent(state, request, now, expiresAt) {
  return sameCommandTarget(state, request) && now.valid && now.serverTime < expiresAt;
}

/* Room commands through the shared validated command engine: one control at a time, fresh mapped deadlines, never queued while reconnecting. */
export function mount(host, deps) {
  let pendingRequest;
  /** @param {import('./store.js').RoomCommand} command */
  async function execute(command) {
    if (store.room.state?.offlineLocal && deps.offlinePlayer) {
      return deps.offlinePlayer.executeOffline(command);
    }
    if (store.connection.contactStale) throw new Error('Room not responding. Wait for the connection to return.');
    if (store.connection.reconnecting || !store.connection.transport?.ready)
      throw new Error('Reconnecting. Wait for the room connection.');
    if (store.lobby.switchingRoom) throw new Error('Wait for the room to open.');
    if (!store.room.selected || !store.room.state || store.room.pending)
      throw new Error('Wait for an available viewing room');
    const qualityChange = command.action === 'media.quality.set',
      // These change only this viewer's stream, so the room's controls keep working meanwhile.
      streamChange =
        qualityChange || ['media.tracks.set', 'media.delivery.set', 'media.stream.refresh'].includes(command.action),
      volumeChange = command.action === 'media.volume.set';
    if (volumeChange && store.player.volumePending) throw new Error('Wait for your volume update to finish.');
    if (
      store.stream.qualityPending &&
      [
        'media.quality.set',
        'media.tracks.set',
        'media.delivery.set',
        'media.stream.refresh',
        'media.load',
        'media.next',
        'media.previous',
      ].includes(command.action)
    )
      throw new Error('Wait for your stream to finish loading.');
    const request = captureCommand(store);
    const { viewerId, id, epoch } = request;
    const streamRequest = streamChange ? { ...request, action: command.action } : undefined;
    if (streamChange) {
      store.stream.qualityPending = streamRequest;
      if (qualityChange) store.stream.lastQualityRequest = deps.time.mono();
    } else if (volumeChange) store.player.volumePending = true;
    else {
      pendingRequest = request;
      store.room.pending = true;
    }
    try {
      const timing = deps.time.clock.read();
      if (!timing.valid)
        throw new Error('Playback timing is refreshing. Retry the control after the next room update.');
      const expiresAt = timing.serverTime + 2500;
      if (
        (command.action === 'media.play' || (command.action === 'media.toggle' && !store.room.state.waitingForReady)) &&
        store.room.state.state.paused &&
        (store.player.autoplayBlocked || store.stream.readyVersion !== store.room.state.mediaVersion) &&
        deps.expected() < store.room.state.state.duration - 0.1
      ) {
        const unlocked = await deps.unlockLocal();
        const now = deps.time.clock.read();
        if (
          unlocked === false ||
          pendingRequest !== request ||
          !store.room.pending ||
          !commandCurrent(store, request, now, expiresAt)
        )
          return { status: 'unavailable' };
      }
      deps.fail('');
      // Volume only gates the next slider write. A personal stream change
      // disables track/quality controls but leaves room actions available.
      if (!volumeChange) deps.renderTransport();
      if (!volumeChange && !streamChange) deps.renderHumanCheckPrompt?.();
      if (
        command.action.startsWith('media.seek') ||
        [
          'media.load',
          'media.next',
          'media.previous',
          'queue.history.replay',
          'queue.playNow',
          'queue.suggestion.playNow',
        ].includes(command.action)
      )
        deps.choppyDetector.interrupt();
      deps.diagnosticSample('command-start', { action: command.action });
      const { prepares, loadsFirstItem } = uburoom.command(command.action) || {};
      // A missing viewer URL can mean the room is idle. Allow the longer wait in that case.
      const possiblyIdle = store.room.state?.durable && !store.room.state.mediaUrl;
      const preparing =
        prepares === true || prepares === 'personal' || (possiblyIdle && (prepares === 'idle' || loadsFirstItem));
      const result = await deps.roomLink.command(
        id,
        { viewerId, epoch, expiresAt, command },
        preparing ? { timeoutMs: 120000 } : {},
      );
      if (store.room.selected !== id) return { status: 'unavailable' };
      if (result.status !== 'applied') {
        // The menu saves a quality optimistically. A refused replacement kept
        // the old stream, so retain its preference on the next join too.
        const state = store.room.state;
        if (
          qualityChange &&
          result.status === 'failed' &&
          store.stream.qualityPending === streamRequest &&
          state?.epoch === epoch &&
          state?.mediaVersion === request.mediaVersion &&
          store.stream.mediaSource === request.source &&
          state?.preferredQuality &&
          store.preferences.preferredQuality === command.args?.quality
        ) {
          store.stream.lastQualityRequest = 0;
          store.preferences.preferredQuality = state.preferredQuality;
          deps.savePlayerPreferences({ quality: state.preferredQuality });
        }
        throw new Error(result.message);
      }
      deps.diagnostics.record('command-ok', { action: command.action });
      // Slider input already saved the level. A late volume acknowledgement
      // must not overwrite a subsequent Mute or a newer slider value.
      if (['media.mute', 'media.unmute'].includes(command.action) && store.player.volumeWanted === undefined)
        deps.savePlayerPreferences({ muted: command.action === 'media.mute' });
      if (command.action === 'media.reporting.set') {
        const change = {};
        if (typeof command.args?.activity === 'boolean') change.plexReporting = command.args.activity;
        if (typeof command.args?.watchState === 'boolean') change.plexWatchState = command.args.watchState;
        deps.savePlayerPreferences(change);
      }
      if (command.action === 'room.visibility') await deps.refreshRooms();
      return result;
    } catch (error) {
      deps.diagnostics.record('command-failed', { action: command.action });
      if ((qualityChange || command.action.startsWith('check.')) && store.room.selected === id)
        await deps.refreshState();
      throw error;
    } finally {
      if (streamChange) {
        if (store.stream.qualityPending === streamRequest) store.stream.qualityPending = false;
      } else if (volumeChange) store.player.volumePending = false;
      else if (pendingRequest === request) {
        pendingRequest = undefined;
        store.room.pending = false;
      }
      if (qualityChange && store.room.selected === id && store.room.state?.mediaUrl)
        $('quality').value = uburoom.qualityId(store.room.state.quality);
      // Every pushed room view still renders in applyState. Here only the
      // controls affected by this request's pending flag need to refresh.
      if (!volumeChange && !streamChange) {
        deps.renderLibrary();
        deps.renderVisibility();
      }
      if (!volumeChange) deps.renderTransport();
      deps.pumpVolume();
    }
  }
  return { execute };
}
