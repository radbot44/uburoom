import * as uburoomPlayback from '../playback-policy.js';
import { hlsTarget } from './hls-handoff.js';
import { $ } from './page.js';
import { store } from './store.js';

/* Player recovery: HLS session refresh and error recovery with bounded retries, the held last frame through stream swaps, and the grace period when the room connection drops. */
export function mount(host, deps) {
  // The picture stays on the last frame through the gap the swap cannot avoid. The first
  // frame of a new stream is the anchor, so wait for the real one at the room's position.
  let frameHold, frameHoldTimer, frameHoldShown, frameHoldWait;
  function holdLastFrame() {
    const surface = deps.surface;
    // A second change cancels the first one's frame callback, so the held picture waits again.
    if (frameHold && !frameHold.hidden) return awaitNewFrame();
    const canvas = surface.canvasElement();
    // UbuPlayer draws at the size of its canvas, which keeps the last picture after the player stops.
    const picture = canvas && (surface.isUbuPlayer() || !canvas.hidden) ? canvas : undefined;
    const stopped = picture && !surface.isUbuPlayer();
    if (!stopped && (surface.readyState() < 2 || !surface.width())) return;
    if (!frameHold) {
      frameHold = document.createElement('canvas');
      frameHold.id = 'frame-hold';
      frameHold.classList.add('frame-hold');
      frameHold.hidden = true;
      (canvas || deps.video).after(frameHold);
    }
    const activeEl = picture || surface.activeElement();
    frameHold.width = picture?.width || surface.width();
    frameHold.height = picture?.height || surface.height();
    frameHold.style.scale = activeEl?.style?.scale || '';
    frameHold.style.translate = activeEl?.style?.translate || '';
    const context = frameHold.getContext('2d');
    if (stopped) {
      try {
        context.drawImage(picture, 0, 0);
      } catch {
        return;
      }
    } else if (!surface.drawCurrentFrameTo(context)) return;
    frameHold.hidden = false;
    frameHoldShown = deps.time.mono();
    awaitNewFrame();
  }
  function awaitNewFrame() {
    const surface = deps.surface,
      wait = (frameHoldWait = {});
    deps.time.clearTimeout(frameHoldTimer);
    frameHoldTimer = deps.time.setTimeout(releaseLastFrame, 8000);
    const shown = () => {
      if (frameHold.hidden || wait !== frameHoldWait) return;
      if (store.player.sync.timelinePending || surface.seeking() || surface.readyState() < 2)
        return void surface.requestFrame(shown);
      releaseLastFrame();
    };
    if (surface.supportsFrameCallback()) queueMicrotask(() => surface.requestFrame(shown));
    else {
      const oncePlaying = () => {
        surface.removeEventListener('playing', oncePlaying);
        if (wait === frameHoldWait) releaseLastFrame();
      };
      surface.addEventListener('playing', oncePlaying);
    }
  }
  function releaseLastFrame() {
    deps.time.clearTimeout(frameHoldTimer);
    if (frameHold && !frameHold.hidden)
      deps.diagnostics.record('frame-hold-end', { elapsedMs: deps.time.mono() - frameHoldShown });
    if (frameHold) frameHold.hidden = true;
  }
  function cancelHlsRetry() {
    deps.time.clearTimeout(store.stream.hlsRecoveryTimer);
    // A fired timer can still be waiting for an authorized snapshot.
    store.stream.hlsRecoveryTimer = undefined;
  }
  function cancelDeferredHlsRefresh(client) {
    if (!client) return;
    deps.time.clearTimeout(client.refreshRetryTimer);
    client.refreshRetryTimer = client.refreshRetryFragment = undefined;
  }
  function resetHlsRecovery() {
    cancelDeferredHlsRefresh(store.stream.hls);
    cancelHlsRetry();
    deps.time.clearTimeout(store.stream.hlsNativeErrorTimer);
    store.stream.hlsNativeErrorTimer = undefined;
    store.stream.hlsNetworkRetries = 0;
    store.stream.hlsNetworkFailure = undefined;
    store.stream.hlsNetworkInterrupted = false;
  }
  function stopHls(reason) {
    if (store.stream.hls) deps.diagnosticSample('hls-stop', { reason });
    resetHlsRecovery();
    const client = store.stream.hls;
    store.stream.hls = undefined;
    client?.destroy();
  }
  function restartHlsForSeek(target) {
    if (store.player.sync.timelinePending) return;
    if (
      !store.stream.hls ||
      !store.stream.hlsNetworkInterrupted ||
      store.room.state?.mediaUrl !== store.stream.mediaSource ||
      uburoomPlayback.bufferedAhead(deps.video.buffered, target) > 0.05
    )
      return;
    // A new authorized room seek supersedes the old segment's retry timer.
    // stopLoad keeps MediaSource and its cached ranges attached.
    if (store.stream.hls.refreshRetryFragment) cancelDeferredHlsRefresh(store.stream.hls);
    cancelHlsRetry();
    store.stream.hlsNetworkRetries = 0;
    if (store.player.playbackError === store.stream.hlsNetworkFailure) store.player.playbackError = '';
    store.stream.hlsNetworkFailure = undefined;
    store.stream.hlsNetworkInterrupted = false;
    store.stream.hls.stopLoad();
    store.stream.hls.startLoad(target);
  }
  async function refreshHlsSession(client, fragment) {
    if (
      store.stream.hls !== client ||
      store.room.state?.format !== 'hls' ||
      store.room.state.mediaUrl !== store.stream.mediaSource ||
      store.stream.hlsRefreshPending
    )
      return;
    // A dead Plex session costs nothing until its buffered media is needed, and
    // replacing it discards that media, so keep playing what is already here.
    const buffered = uburoomPlayback.bufferedAhead(deps.video.buffered, deps.video.currentTime) >= 15;
    if (store.room.pending || store.stream.qualityPending || buffered) {
      // A second expiry supersedes the failed fragment, even if a timer is already running.
      client.refreshRetryFragment = fragment;
      if (client.refreshRetryTimer !== undefined) return;
      const room = store.room.selected,
        version = store.room.state.mediaVersion,
        stream = store.room.state.streamVersion;
      client.refreshRetryTimer = deps.time.setTimeout(
        () => {
          client.refreshRetryTimer = undefined;
          if (
            store.stream.hls === client &&
            store.room.selected === room &&
            store.room.state?.mediaVersion === version &&
            store.room.state?.streamVersion === stream
          )
            void refreshHlsSession(client, client.refreshRetryFragment);
        },
        buffered ? 2000 : 200,
      );
      return;
    }
    cancelDeferredHlsRefresh(client);
    if (store.stream.hlsRefreshVersion !== store.room.state.mediaVersion) {
      store.stream.hlsRefreshVersion = store.room.state.mediaVersion;
      store.stream.hlsRefreshTimes = [];
    }
    const now = deps.time.wall();
    store.stream.hlsRefreshTimes = store.stream.hlsRefreshTimes.filter(time => now - time < 60000);
    if (store.stream.hlsRefreshTimes.length >= 3) return;
    store.stream.hlsRefreshTimes.push(now);
    store.stream.hlsRefreshPending = true;
    deps.diagnosticSample('stream-refresh');
    const version = store.room.state.mediaVersion,
      streamVersion = store.room.state.streamVersion;
    try {
      await deps.execute({ action: 'media.stream.refresh', args: { mediaVersion: version, streamVersion } });
      deps.diagnosticSample('stream-refresh-ok');
    } catch {
      deps.diagnosticSample('stream-refresh-failed');
      if (store.room.state?.directHls && store.room.state?.streamVersion === streamVersion) void deps.proxyDirectFile();
      // The old buffered media can still play. HLS's bounded network retry
      // reports an error if delivery does not return in time.
    } finally {
      store.stream.hlsRefreshPending = false;
    }
  }
  function handleHlsFragmentBuffered(client, fragment) {
    if (
      store.stream.hls !== client ||
      !store.room.state?.state ||
      store.room.state.mediaUrl !== store.stream.mediaSource
    )
      return;
    if (store.player.sync.timelinePending) {
      // Plex advertises estimated segment durations. Starting a fresh transmuxer
      // in the middle normalizes its first PTS against that estimate, moving the
      // actual pictures relative to currentTime. Anchor every private stream at
      // segment zero before seeking, keeping that origin for the stream lifetime.
      const target = deps.expected();
      store.player.sync.anchor(target);
      if (target > 0.65) {
        client.startLoad(hlsTarget(client, target));
      }
      client.resumeBuffering();
      void store.player.sync.synchronize();
    }
    // A buffered fragment from an obsolete seek does not establish that the
    // shared playback position can advance again.
    const target = deps.expected(),
      ahead = uburoomPlayback.bufferedAhead(deps.video.buffered, hlsTarget(client, target));
    if (ahead <= 0.05 || ahead + 0.05 < Math.min(0.5, Math.max(0, store.room.state.state.duration - target))) return;
    if (store.room.state.waitingForReady || store.room.state.readiness) void deps.reportReadiness();
    // A single 404/410 can recover in hls.js. Do not replace a healthy stream
    // when its buffer later falls below 15 seconds, including at the movie's end.
    const failed = client.refreshRetryFragment;
    if (
      Number.isInteger(failed?.sn) &&
      fragment?.sn === failed.sn &&
      fragment.type === failed.type &&
      fragment.level === failed.level &&
      fragment.cc === failed.cc
    )
      cancelDeferredHlsRefresh(client);
    cancelHlsRetry();
    const resume = !!store.stream.hlsNetworkFailure && store.player.playbackError === store.stream.hlsNetworkFailure;
    store.stream.hlsNetworkRetries = 0;
    store.stream.hlsNetworkFailure = undefined;
    store.stream.hlsNetworkInterrupted = false;
    if (resume) {
      deps.diagnosticSample('buffer-recovered');
      store.player.playbackError = '';
      deps.fail('');
      void store.player.sync.synchronize();
    }
  }
  function handleHlsError(client, data) {
    if (store.stream.hls !== client) return;
    const detail = uburoomPlayback.hlsErrorDetail(data, Hls.ErrorDetails);
    deps.diagnosticSample('hls-error', {
      fatal: !!data.fatal,
      status: data.response?.code,
      category:
        data.type === Hls.ErrorTypes.NETWORK_ERROR
          ? 'network'
          : data.type === Hls.ErrorTypes.MEDIA_ERROR
            ? 'media'
            : 'other',
      detail,
      hlsMaxBufferSize: client.config?.maxBufferSize,
      hlsMaxBufferLength: client.config?.maxBufferLength,
      hlsMaxMaxBufferLength: client.config?.maxMaxBufferLength,
      hlsBackBufferLength: client.config?.backBufferLength,
    });
    if (store.room.state?.directHls && data.fatal && data.type === Hls.ErrorTypes.NETWORK_ERROR) {
      client.stopLoad();
      if (
        (detail === 'fragment' || [404, 410].includes(data.response?.code)) &&
        (store.stream.hlsRefreshVersion !== store.room.state.mediaVersion || !store.stream.hlsRefreshTimes.length)
      ) {
        void refreshHlsSession(client);
      } else void deps.proxyDirectFile();
      return;
    }
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
      store.stream.hlsNetworkInterrupted = true;
      // A vanished Plex conversion can be reported as a nonfatal fragment
      // error while hls.js is still spending its own retry budget.
      if ([404, 410].includes(data.response?.code)) void refreshHlsSession(client, data.frag);
    }
    if (data.fatal && data.type === Hls.ErrorTypes.NETWORK_ERROR) return scheduleHlsRetry(client);
    const codecIncompatible = [
      Hls.ErrorDetails.BUFFER_ADD_CODEC_ERROR,
      Hls.ErrorDetails.BUFFER_INCOMPATIBLE_CODECS_ERROR,
      Hls.ErrorDetails.MANIFEST_INCOMPATIBLE_CODECS_ERROR,
    ].some(code => code && data.details === code);
    // hls.js also resets MediaSource internally on nonfatal reset events.
    if (data.details === Hls.ErrorDetails.MEDIA_SOURCE_REQUIRES_RESET && !data.fatal) {
      if (spendHlsRecovery()) {
        store.player.sync.prepare?.({ timeline: true });
        client.startLoad(store.player.sync.timelinePending ? 0 : hlsTarget(client, deps.expected()));
        return;
      }
    } else if (!data.fatal && !codecIncompatible) return;
    else if (!codecIncompatible && data.type === Hls.ErrorTypes.MEDIA_ERROR && spendHlsRecovery()) {
      // Retry the current authorized stream once. No shared command or timeline change.
      store.stream.hlsRecoveryTimer = deps.time.setTimeout(() => {
        if (store.stream.hls === client && store.room.state?.mediaUrl === store.stream.mediaSource) {
          store.player.sync.prepare?.({ timeline: true });
          client.recoverMediaError();
          client.startLoad(store.player.sync.timelinePending ? 0 : hlsTarget(client, deps.expected()));
        }
      }, 0);
      return;
    }
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR || data.details === Hls.ErrorDetails.MEDIA_SOURCE_REQUIRES_RESET) {
      store.stream.fallbackDetail = [
        data.details,
        data.sourceBufferName,
        data.frag?.type,
        data.frag ? 'sn ' + data.frag.sn : '',
        (data.error || data.err)?.message,
        'at ' + deps.video.currentTime + '/' + deps.expected(),
      ]
        .filter(Boolean)
        .join(' ');
      void deps.compatibleFallback(
        ['quota-exceeded', 'buffer-full', 'buffer-append'].includes(detail)
          ? 'The browser could not append video data.'
          : 'The browser media pipeline failed.',
      );
      return;
    }
    stopHls('fatal');
    store.player.playbackError =
      data.type === Hls.ErrorTypes.MEDIA_ERROR
        ? 'The browser could not decode the video stream (' +
          data.details +
          '). Try enabling hardware acceleration or use the website.'
        : 'The video stream could not load (' + data.details + '). Check the connection and try again.';
    deps.fail(store.player.playbackError);
  }
  // Three quick attempts, then three low-frequency attempts. Keep the
  // private stream and its buffered media attached throughout recovery.
  function scheduleHlsRetry(client) {
    cancelHlsRetry();
    if (store.stream.hlsNetworkRetries >= 3)
      store.stream.hlsNetworkFailure = 'The video stream could not load. Check the connection and try again.';
    if (store.stream.hlsNetworkRetries >= 6) return;
    const attempt = store.stream.hlsNetworkRetries++,
      delay = attempt < 3 ? 1000 * 2 ** attempt : 15000 * 2 ** (attempt - 3);
    deps.diagnostics.record('retry-scheduled', { attempt: attempt + 1, delayMs: delay });
    const source = store.stream.mediaSource,
      version = store.room.state?.mediaVersion,
      stream = store.room.state?.streamVersion,
      room = store.room.selected,
      epoch = store.room.state?.epoch,
      viewer = store.identity.viewerId;
    let timer;
    const current = () =>
      store.stream.hlsRecoveryTimer === timer &&
      store.stream.hls === client &&
      store.room.state?.state &&
      store.room.selected === room &&
      store.room.state.epoch === epoch &&
      store.identity.viewerId === viewer &&
      store.stream.mediaSource === source &&
      store.room.state.mediaUrl === source &&
      store.room.state.mediaVersion === version &&
      store.room.state.streamVersion === stream;
    const online = () => navigator.onLine !== false && !store.connection.reconnecting;
    const recent = () => deps.time.mono() - store.room.receivedAt <= 3000;
    async function retry() {
      if (!current()) return;
      // Quiet rooms can go 20 seconds without a push. Ask for an authorized
      // snapshot now. An unsuccessful request spends this attempt's budget.
      if (online() && !recent()) {
        const readiness = store.room.state.readinessVersion;
        const result = await deps.refreshState();
        if (!current()) return;
        // A cached seek or buffering pause can change the readiness gate
        // without restarting the loader. The next attempt owns that target.
        if (online() && (!result.ok || !recent() || store.room.state.readinessVersion !== readiness))
          return scheduleHlsRetry(client);
      }
      if (!online()) {
        deps.diagnostics.record('retry-deferred', { attempt: attempt + 1, delayMs: delay });
        timer = store.stream.hlsRecoveryTimer = deps.time.setTimeout(retry, delay);
        return;
      }
      const target = store.player.sync.timelinePending ? 0 : deps.expected();
      // A rejoin can restore the snapshot before clock confidence returns.
      if (!Number.isFinite(target)) return scheduleHlsRetry(client);
      if (target < 0 || target >= store.room.state.state.duration) return;
      // Once the delivery error pauses local playback, normal synchronization
      // is suspended. Retarget MSE too, or hls.js can refill the old position.
      const position = store.player.sync.timelinePending ? 0 : hlsTarget(client, target);
      if (deps.video.readyState >= 1 && Math.abs(deps.video.currentTime - position) > 0.65)
        deps.video.currentTime = position;
      deps.diagnosticSample('retry-start', { attempt: attempt + 1 });
      store.stream.hlsRecoveryTimer = undefined;
      client.startLoad(position);
    }
    timer = store.stream.hlsRecoveryTimer = deps.time.setTimeout(retry, delay);
  }
  // One in-place recovery per quiet minute: failures this close together are one
  // problem, but an unrelated failure much later must not force a conversion.
  function spendHlsRecovery() {
    const now = deps.time.mono();
    if (now - store.stream.hlsRecoveryAt >= 60000) store.stream.hlsRecoveryCount = 0;
    store.stream.hlsRecoveryAt = now;
    return store.stream.hlsRecoveryCount++ === 0;
  }
  // Waits as long as the host buffering notice, so a brief stream replacement stays quiet.
  const accessRetryToast = 'playback-access-retry';
  const streamKey = view => JSON.stringify([view?.id, view?.mediaVersion, view?.streamVersion]);
  let grantAttempt, spentGrant;

  // A native file with a network error cannot resume just because provider
  // probes succeed again. Reload only this viewer, after a fresh room snapshot.
  let fileFailure;
  function clearFileRetry() {
    if (!fileFailure) return;
    deps.time.clearTimeout(fileFailure.timer);
    fileFailure = undefined;
    deps.setFileRetry(undefined);
  }
  function retryFile() {
    const failure = (fileFailure ??= {
      key: streamKey(store.room.state),
      viewer: store.identity.viewerId,
      source: store.stream.mediaSource,
      attempts: 0,
    });
    const current = () =>
      fileFailure === failure &&
      store.identity.viewerId === failure.viewer &&
      store.room.selected === store.room.state?.id &&
      streamKey(store.room.state) === failure.key &&
      store.room.state?.mediaUrl === failure.source &&
      store.stream.mediaSource === failure.source;
    if (!current() || failure.timer !== undefined) return;
    store.stream.readyVersion = undefined;
    if (failure.attempts >= 4) {
      store.player.playbackError = 'The video could not load. Check the connection and retry.';
      deps.fail(store.player.playbackError);
      deps.setFileRetry(() => {
        if (!current()) return;
        clearFileRetry();
        store.player.playbackError = '';
        deps.fail('');
        retryFile();
      });
      return;
    }
    const delay = 1000 * 2 ** failure.attempts++;
    deps.diagnostics.record('retry-scheduled', { attempt: failure.attempts, delayMs: delay });
    failure.timer = deps.time.setTimeout(async () => {
      if (!current()) return;
      const result = await deps.refreshState();
      if (!current()) return;
      failure.timer = undefined;
      if (!result.ok || store.connection.reconnecting) return retryFile();
      deps.reloadNativeFile();
    }, delay);
  }

  function clearGrantRecovery() {
    grantAttempt?.controller?.abort();
    grantAttempt = spentGrant = undefined;
    deps.toasts.dismiss(accessRetryToast);
  }

  function expiredPlayer(attempt) {
    return (
      grantAttempt === attempt &&
      store.room.selected === attempt.roomId &&
      streamKey(store.room.state) === attempt.key &&
      store.stream[attempt.slot] === attempt.decoder
    );
  }

  function showGrantRetry(attempt) {
    if (!expiredPlayer(attempt)) return;
    store.player.playbackError = 'Playback access could not be restored. Use Retry to try again.';
    deps.fail(store.player.playbackError);
    deps.toasts.show(accessRetryToast, {
      type: 'error',
      symbol: 'alert-triangle',
      persistent: true,
      title: 'Playback access expired',
      hint: store.player.playbackError,
      action: {
        label: 'Retry',
        run: () => {
          if (!expiredPlayer(attempt)) return;
          deps.toasts.dismiss(accessRetryToast);
          store.player.playbackError = '';
          deps.fail('');
          void refreshGrant(attempt);
        },
      },
    });
  }

  async function refreshGrant(attempt) {
    attempt.controller?.abort();
    const controller = (attempt.controller = new AbortController());
    attempt.armed = true;
    const lanes = store.connection.roomLanes;
    attempt.viewerVersion = lanes?.viewer.version;
    attempt.lanes = lanes;
    try {
      const result = await deps.refreshState({ signal: controller.signal });
      if (controller.signal.aborted || !expiredPlayer(attempt)) return;
      if (['access-lost', 'rejoin-required'].includes(result.reason)) {
        clearGrantRecovery();
        return;
      }
      // Even a successful ack cannot substitute for an authorized viewer lane.
      // Keep waiting for that lane after a timeout so a late snapshot can recover.
      showGrantRetry(attempt);
    } catch {
      if (!controller.signal.aborted) showGrantRetry(attempt);
    }
  }

  function recoverGrant(decoder, slot) {
    const view = store.room.state;
    if (!decoder || store.stream[slot] !== decoder || !view || view.id !== store.room.selected) return;
    grantAttempt?.controller?.abort();
    const key = streamKey(view);
    const attempt = (grantAttempt = { roomId: view.id, mediaVersion: view.mediaVersion, key, slot, decoder });
    if (spentGrant === key) showGrantRetry(attempt);
    else {
      spentGrant = key;
      void refreshGrant(attempt);
    }
  }

  function rebuildExpiredGrant(next, local) {
    const attempt = grantAttempt;
    if (!attempt) return false;
    if (next.id !== attempt.roomId || next.mediaVersion !== attempt.mediaVersion || !next.mediaUrl) {
      clearGrantRecovery();
      return false;
    }
    if (local || !expiredPlayer(attempt)) return false;
    const lanes = store.connection.roomLanes;
    if (
      !lanes ||
      lanes.roomId !== next.id ||
      lanes.viewerId !== store.identity.viewerId ||
      lanes.viewer.state.mediaVersion !== next.mediaVersion ||
      lanes.viewer.state.streamVersion !== next.streamVersion
    )
      return false;
    if (lanes === attempt.lanes && lanes.viewer.version <= attempt.viewerVersion) return false;
    if (!attempt.armed && streamKey(next) === attempt.key && next.mediaUrl === store.stream.mediaSource) return false;
    attempt.rebuilding = true;
    return true;
  }

  function grantFrame(decoder) {
    if (!grantAttempt?.rebuilding || grantAttempt.decoder === decoder) return;
    if (store.room.state?.id !== grantAttempt.roomId || store.room.state?.mediaVersion !== grantAttempt.mediaVersion)
      return;
    grantAttempt.controller?.abort();
    grantAttempt = undefined;
    store.player.playbackError = '';
    deps.fail('');
    deps.toasts.dismiss(accessRetryToast);
  }

  function renderProviderNotice(active) {
    if (!active) {
      deps.time.clearTimeout(store.stream.providerNoticeTimer);
      store.stream.providerNoticeTimer = undefined;
      if (store.stream.providerNoticeShown) deps.toasts.dismiss('provider-problem');
      store.stream.providerNoticeShown = false;
      return;
    }
    if (store.stream.providerNoticeShown || store.stream.providerNoticeTimer) return;
    store.stream.providerNoticeTimer = deps.time.setTimeout(() => {
      store.stream.providerNoticeTimer = undefined;
      store.stream.providerNoticeShown = true;
      deps.toasts.show('provider-problem', {
        type: 'error',
        title: 'Media server connection problem',
        hint: 'Playback should resume once the media server recovers.',
        symbol: 'refresh',
        persistent: true,
      });
    }, 3000);
  }
  function connectionLost(details = {}) {
    deps.diagnostics.record('control-disconnected', {
      socketCloseCode: details.code,
      connectionId: details.connectionId,
      connectionAttempt: details.connectionAttempt,
      connectionAgeMs: details.connectionAgeMs,
      closeInitiator: details.closeInitiator,
      socketCloseClean: details.clean,
      socketWasReady: details.wasReady,
      visibility: document.visibilityState,
    });
    if (store.connection.reconnecting) return;
    store.connection.reconnecting = true;
    store.connection.stateRequestSequence++;
    // Also cancel scheduled play/pause alarms and return a temporary rate
    // correction to normal while the authorized room snapshot is unavailable.
    if (store.player.sync) store.player.sync.event('offline');
    else deps.time.clock.reset();
    deps.resetSyncQuality();
    deps.queueUI.rememberPosition();

    if (store.room.state) {
      store.room.state = {
        ...store.room.state,
        enabled: false,
        reachable: false,
        participants: store.room.state.participants?.map(person => ({
          ...person,
          syncQuality: { status: 'disconnected', sessions: [] },
        })),
      };
      deps.roomUI?.closeTelemetryCard?.();
    }
    deps.renderTransport();
    deps.renderBrowsing();
    deps.renderVisibility();
    document.title = document.title.replace(/^🟢 /, '');
    deps.time.clearTimeout(store.connection.disconnectGraceTimer);
    store.connection.disconnectGraceTimer = deps.time.setTimeout(() => {
      if (!store.connection.reconnecting) return;
      const buffered = deps.activePlayer.bufferedAhead(deps.activePlayer.currentTime());
      if (buffered > 2) {
        store.connection.disconnectExtended = true;
        deps.diagnostics.record('disconnect-extended', { bufferAhead: buffered });
        store.stream.hls?.stopLoad();
        showDisconnectToast();
      } else {
        deps.diagnostics.record('disconnect-expired', { bufferAhead: buffered });
        fullPlayerClear();
      }
    }, deps.DISCONNECT_GRACE_MS);
  }
  function showDisconnectToast() {
    deps.toasts.show('reconnect', {
      title: 'Disconnected from room',
      hint: 'Reconnecting…',
      symbol: 'refresh',
      loading: true,
    });
  }
  function hideDisconnectToast() {
    deps.toasts.dismiss('reconnect');
  }
  function fullPlayerClear() {
    deps.time.clearTimeout(store.connection.disconnectGraceTimer);
    store.connection.disconnectGraceTimer = undefined;
    store.connection.disconnectExtended = false;
    hideDisconnectToast();
    deps.clearPlayer('control-disconnected');
    deps.renderStageMode();
    if (store.room.selected) {
      $('empty-title').textContent = 'Reconnecting to your room…';
      $('empty-hint').textContent = 'Your library and queue position are kept.';
    }
    deps.fail('Disconnected. Reconnecting…');
  }
  return {
    cancelDeferredHlsRefresh,
    clearFileRetry,
    retryFile,
    retryingFile: () => !!fileFailure,
    clearGrantRecovery,
    connectionLost,
    fullPlayerClear,
    handleHlsError,
    handleHlsFragmentBuffered,
    grantFrame,
    hideDisconnectToast,
    holdLastFrame,
    releaseLastFrame,
    refreshHlsSession,
    rebuildExpiredGrant,
    recoverGrant,
    renderProviderNotice,
    resetHlsRecovery,
    restartHlsForSeek,
    showDisconnectToast,
    stopHls,
  };
}
