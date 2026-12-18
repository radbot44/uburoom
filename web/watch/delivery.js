import * as uburoomFallback from '../watch-fallback.js';
import * as uburoomPlayback from '../playback-policy.js';
import * as uburoomStreams from '../watch-streams.js';
import { canHandoff, splicePoint } from './hls-handoff.js';
import { $ } from './page.js';
import { store } from './store.js';

// Only the same moving room timeline can be carried across native decoders.
export function canPromoteFile(previous, next) {
  return (
    previous?.format === 'file' &&
    next?.format === 'hls' &&
    !!previous.mediaUrl &&
    !!next.mediaUrl &&
    previous.mediaUrl !== next.mediaUrl &&
    !!previous.id &&
    previous.id === next.id &&
    !!previous.epoch &&
    previous.epoch === next.epoch &&
    previous.readinessVersion === next.readinessVersion &&
    !!previous.mediaVersion &&
    previous.mediaVersion === next.mediaVersion &&
    previous.mediaServerId === next.mediaServerId &&
    !!previous.mediaId &&
    previous.mediaId === next.mediaId &&
    !previous.fallbackActive &&
    !next.fallbackActive &&
    !previous.state?.paused &&
    !next.state?.paused &&
    !previous.waitingForReady &&
    !next.waitingForReady &&
    previous.tracks?.audioId === next.tracks?.audioId
  );
}

// A check may destroy the hidden HLS client. Let it finish dispatching the
// fragment first. Keep polling for moving targets, errors and other formats.
export function watchPreparation(check) {
  let timer = setInterval(check, 100);
  let queued = false;
  return {
    buffered() {
      if (queued || timer === undefined) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (timer !== undefined) check();
      });
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },
  };
}

/* Delivery and fallback: the compatible-stream fallback, direct files and their proxy, and holding the current stream while a quality change prepares the next one. */
export function mount(host, deps) {
  async function compatibleFallback(reason, preferHLS = false, errorKind = undefined) {
    if (fallbackPlayback.active && fallbackPlayback.failed()) return;
    if (
      !store.room.state?.mediaUrl ||
      store.room.state.mediaId === 'demo' ||
      store.room.state.format === 'youtube-embed' ||
      store.room.state.format === 'local' ||
      store.stream.fallbackPending
    )
      return;
    // Plex would hand a file the browser already failed on only when it is standard 8-bit H.264 MP4/MOV/M4V.
    const skipPlex =
      !preferHLS &&
      store.room.state.format === 'file' &&
      /^(h264|avc1)$/i.test(store.room.state.videoCodec || '') &&
      !/^(mkv|matroska|mpegts|ts)$/i.test(store.room.state.container || '') &&
      Number(store.room.state.bitDepth || 8) <= 8;
    if (store.room.pending || store.stream.qualityPending) {
      if (store.stream.fallbackRetryTimer) return;
      const id = store.room.selected,
        version = store.room.state.mediaVersion,
        stream = store.room.state.streamVersion;
      store.stream.fallbackRetryTimer = deps.time.setTimeout(() => {
        store.stream.fallbackRetryTimer = undefined;
        if (
          store.room.selected === id &&
          store.room.state?.mediaVersion === version &&
          store.room.state?.streamVersion === stream
        )
          void compatibleFallback(reason, preferHLS);
      }, 200);
      return;
    }
    if (store.stream.localFallbackVersion !== store.room.state.mediaVersion) {
      store.stream.localFallbackVersion = store.room.state.mediaVersion;
      store.stream.localFallbackAttempts = new Set();
    }
    if (uburoomPlayback.localFormat(store.room.state.format))
      store.stream.localFallbackAttempts.add(store.room.state.format);
    if (store.room.state.format === 'hls')
      store.stream.localFallbackAttempts.add(store.room.state.compatible ? 'provider' : 'audio');
    const localCandidates = uburoomPlayback.fallbackCodecs(
      store.identity.config.localFormats || ['av1'],
      store.stream.localFallbackAttempts,
      mime => typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(mime),
    );
    const order = store.identity.config.outputs || [...localCandidates, 'provider'];
    const candidates = order.filter(output =>
      output === 'provider'
        ? !skipPlex && !store.stream.localFallbackAttempts.has('provider')
        : localCandidates.includes(output),
    );
    // H.264 or browser-supported HEVC with unplayable audio needs no new picture: uburoom, or a media
    // server with its own transcoder, copies the video and converts only the audio.
    const canCopyVideo =
      /^(h264|avc1|hevc|h265|hvc1|hev1)$/i.test(store.room.state.videoCodec || '') &&
      !uburoomPlayback.needsVideoConversion(
        store.room.state,
        type => deps.video.canPlayType(type),
        undefined,
        store.preferences.playerPreferences?.hdrMode,
      );
    if (
      preferHLS &&
      (order.includes('provider') || store.identity.config.copyVideo) &&
      canCopyVideo &&
      !store.stream.localFallbackAttempts.has('audio') &&
      !store.stream.localFallbackAttempts.has('provider')
    )
      candidates.unshift('audio');
    if (!candidates.length) {
      store.stream.av1?.destroy();
      store.stream.av1 = undefined;
      deps.surface.detachUbuPlayer();
      store.stream.ubuplayer?.destroy?.();
      store.stream.ubuplayer = undefined;
      deps.video.pause();
      store.player.playbackError =
        errorKind === 'conversion-memory-limit'
          ? reason
          : !order.length
            ? reason + " This server doesn't convert video, so this file can't play in this browser."
            : reason + ' No remaining compatible conversion is available. Check the server codec/encoder settings.';
      store.player.playbackErrorKind = errorKind;
      $('acceleration-help').hidden = !deps.activity;
      $('enable-acceleration').hidden = !store.connection.sdk;
      deps.fail(store.player.playbackError);
      return;
    }
    const id = store.room.selected,
      version = store.room.state.mediaVersion;
    store.stream.fallbackPending = true;
    deps.diagnosticSample('fallback');
    deps.holdLastFrame?.();
    store.stream.av1?.destroy();
    store.stream.av1 = undefined;
    deps.surface.detachUbuPlayer();
    store.stream.ubuplayer?.destroy?.();
    store.stream.ubuplayer = undefined;
    deps.stopHls('fallback');
    try {
      for (const codec of candidates) {
        if (store.room.selected !== id || store.room.state?.mediaVersion !== version) return;
        store.stream.localFallbackAttempts.add(codec);
        try {
          await deps.execute({
            action: 'media.quality.set',
            args: {
              quality:
                store.room.state.preferredQuality || store.preferences.preferredQuality || store.room.state.quality,
              ...(codec === 'audio' ? {} : { compatible: true }),
              fallback: codec,
              ubuplayer: false,
              gpuTonemap: false,
              reason: [reason, store.stream.fallbackDetail].filter(Boolean).join(' '),
            },
          });
          return;
        } catch (error) {
          if (store.room.selected !== id || store.room.state?.mediaVersion !== version) return;
          store.player.playbackError =
            reason +
            ' ' +
            (['provider', 'audio'].includes(codec) ? 'Media server' : codec.toUpperCase()) +
            ' fallback failed: ' +
            error.message;
          store.player.playbackErrorKind = errorKind;
        }
      }
      deps.fail(store.player.playbackError);
    } finally {
      store.stream.fallbackPending = false;
    }
  }
  async function proxyDirectFile() {
    if (!store.room.state?.directDelivery || store.stream.directRecovery || !navigator.onLine) return;
    const next = store.room.state,
      id = store.room.selected;
    const recovery = (async () => {
      try {
        await deps.call('room.delivery', {
          roomId: id,
          args: {
            viewerId: store.identity.viewerId,
            mediaVersion: next.mediaVersion,
            streamVersion: next.streamVersion,
          },
        });
        if (store.room.selected === id && store.room.state?.mediaVersion === next.mediaVersion)
          await deps.refreshState();
      } catch {
        if (store.room.selected === id && store.room.state?.streamVersion === next.streamVersion)
          deps.fail('Video delivery could not recover. Try joining the room again.');
      }
    })();
    store.stream.directRecovery = recovery;
    try {
      await recovery;
    } finally {
      if (store.stream.directRecovery === recovery) store.stream.directRecovery = undefined;
    }
  }
  async function attachDirectFile(next) {
    const controller = (store.stream.directProbe = new AbortController());
    const current = () =>
      !controller.signal.aborted &&
      store.room.selected === next.id &&
      store.room.state?.streamVersion === next.streamVersion &&
      store.stream.mediaSource === next.mediaUrl;
    try {
      // Prove CORS/range delivery before attaching native media. Do not follow a
      // redirect or send uburoom cookies/credentials to the Plex origin.
      const response = await fetch(next.mediaUrl, {
        headers: { Range: 'bytes=0-0' },
        mode: 'cors',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      });
      await response.body?.cancel();
      if (!current()) return;
      if (!response.ok) {
        await proxyDirectFile();
        return;
      }
      deps.video.crossOrigin = 'anonymous';
      deps.video.src = next.mediaUrl;
      store.stream.directStartupBegan = deps.time.mono();
      store.stream.directStartupTimer = deps.time.setTimeout(() => {
        store.stream.directStartupTimer = undefined;
        if (current() && deps.video.readyState < 2) void proxyDirectFile();
      }, 10000);
    } catch {
      if (current()) await proxyDirectFile();
    } finally {
      if (store.stream.directProbe === controller) store.stream.directProbe = undefined;
    }
  }
  // A quality change keeps the current stream playing from its buffer while the new one
  // loads out of sight, and swaps only once it reaches the room's position. A new stream
  // that is too slow falls back to the plain swap before the buffer runs out; one that fails
  // returns the viewer to the stream they had.
  const HOLD_LIMIT_MS = 20000,
    HOLD_RESERVE = 1.5,
    HOLD_PREPARE = 5,
    HOLD_READY = 2.5,
    HOLD_ATTEMPTS = 3;
  store.stream.lastQualityRequest = 0;
  const fallbackPlayback = uburoomFallback.create({
    supported: format =>
      typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(uburoomPlayback.LOCAL_CODECS[format]),
    prepare: (next, seconds) =>
      uburoomStreams.prepare(next, { target: deps.expected, seconds, hlsConfig: deps.hlsClientConfig }),
    swap: (_, prepared) => {
      store.stream.preparedStream = prepared;
      store.stream.lastQualityRequest = 0;
      deps.applyState(fallbackPlayback.display(), true);
    },
    record: (event, fields) => deps.diagnostics.record(event, fields),
    notify: (active, next) =>
      deps.toasts.show('fallback-stream', {
        title: active ? 'Switched to fallback to keep playing.' : 'Returned to your selected quality.',
        hint: active && next.tracks?.audioId !== next.fallbackStream?.defaultAudioId ? 'Using default audio.' : '',
        symbol: active ? 'down' : 'up',
        duration: 3000,
      }),
  });
  function canHoldStream(next) {
    const active = deps.activePlayer;
    if (
      deps.activity ||
      store.player.layout === 'phone' ||
      next?.format === 'youtube-embed' ||
      store.room.state?.format === 'youtube-embed' ||
      next?.format === 'local' ||
      store.room.state?.format === 'local' ||
      !(store.stream.hls || store.stream.av1 || store.stream.ubuplayer || canPromoteFile(store.room.state, next)) ||
      !store.room.state?.mediaUrl ||
      store.player.playbackError
    )
      return false;
    if (
      (store.stream.qualityPending?.action !== 'media.quality.set' &&
        (!store.stream.lastQualityRequest || deps.time.mono() - store.stream.lastQualityRequest > 10000)) ||
      active.readyState() < 3 ||
      active.bufferedAhead(active.currentTime()) <= HOLD_RESERVE + 1
    )
      return false;
    return (
      (next.format === 'hls' && typeof Hls !== 'undefined' && Hls.isSupported()) ||
      uburoomPlayback.localFormat(next.format) ||
      fileNeedsAudioStream(next)
    );
  }
  const fileNeedsAudioStream = next =>
    !(deps.canUseUbuPlayer?.() && store.stream.ubuplayerFailed !== next.mediaVersion) &&
    next.format === 'file' &&
    /^(h264|avc1|hevc|h265|hvc1|hev1)$/i.test(next.videoCodec || '') &&
    !uburoomPlayback.needsVideoConversion(
      next,
      type => deps.video.canPlayType(type),
      undefined,
      store.preferences.playerPreferences?.hdrMode,
    ) &&
    ((store.identity.config.outputs || ['provider']).includes('provider') || store.identity.config.copyVideo) &&
    uburoomPlayback.needsAudioConversion(next, type => deps.video.canPlayType(type));
  function holdStream(next) {
    const { preferredQuality, quality, format, compatible } = store.room.state;
    const hold = (store.stream.heldStream = {
      next,
      original: store.room.state,
      started: deps.time.mono(),
      previous: { quality: preferredQuality || quality, format, compatible },
    });
    deps.diagnostics.record('stream-hold', { format: next.format });
    store.stream.hls?.stopLoad();
    store.stream.av1?.hold();
    store.stream.ubuplayer?.hold();
    armHoldDeadline(hold);
    prepareHeldStream(hold);
  }
  function armHoldDeadline(hold) {
    const active = deps.activePlayer;
    const room = active.bufferedAhead(active.currentTime()) - HOLD_RESERVE;
    const wait = Math.max(0, Math.min(HOLD_LIMIT_MS, (room * 1000) / Math.max(active.playbackRate(), 1)));
    deps.time.clearTimeout(hold.timer);
    hold.timer = deps.time.setTimeout(() => {
      if (store.stream.heldStream !== hold) return;
      // A short deadline only means the old buffer ran low. Nothing at all after the full wait means it died.
      if (wait === HOLD_LIMIT_MS && hold.preparation && !hold.preparation.ahead() && !store.stream.qualityPending)
        void returnToPreviousStream(hold, 'timeout');
      else releaseStream('timeout');
    }, wait);
  }
  // The old stream keeps playing from its buffer while the server prepares it again.
  async function returnToPreviousStream(hold, end) {
    const { previous } = hold;
    // A hidden <video> failing an Original proves nothing: UbuPlayer or the normal fallback may play it.
    if (hold.returned || !previous?.quality || hold.next.format === 'file') return releaseStream(end);
    hold.returned = true;
    hold.stopChecking?.();
    hold.audio?.cancel();
    hold.audio = undefined;
    hold.preparation?.close();
    hold.preparation = undefined;
    armHoldDeadline(hold);
    const converted =
      previous.format === 'hls'
        ? previous.compatible
          ? 'provider'
          : undefined
        : previous.compatible && previous.format;
    try {
      await deps.execute({
        action: 'media.quality.set',
        args: {
          quality: previous.quality,
          ...(converted ? { compatible: true, fallback: converted } : { reset: true }),
        },
      });
      store.preferences.preferredQuality = previous.quality;
      deps.savePlayerPreferences?.({ quality: previous.quality });
      deps.diagnostics.record('stream-return', { holdEnd: end });
      deps.toasts.show('switch-failed', {
        title: "Couldn't switch. Staying on your previous quality.",
        symbol: 'alert-triangle',
        duration: 4000,
      });
    } catch {
      if (store.stream.heldStream === hold) releaseStream(end);
    }
  }
  function prepareHeldStream(hold) {
    const next = hold.next;
    hold.stopChecking?.();
    hold.audio?.cancel();
    hold.audio = undefined;
    hold.preparation?.close();
    hold.request?.abort();
    hold.cache = undefined;
    if (fileNeedsAudioStream(next)) return void requestAudioStream(hold);
    try {
      const watch = watchPreparation(check);
      hold.stopChecking = watch.stop;
      const preparation = (hold.preparation = uburoomStreams.prepare(next, {
        target: deps.expected,
        seconds: HOLD_PREPARE,
        attempts: HOLD_ATTEMPTS,
        hlsConfig: deps.hlsClientConfig,
        onFragmentBuffered: watch.buffered,
      }));
      hold.cache = preparation.cache;
      const quality = canHandoff(hold.original, next, 'quality');
      function check() {
        if (store.stream.heldStream !== hold || hold.preparation !== preparation) return;
        if (preparation.failed) {
          // The change that started the hold may still be settling; going back must wait for it.
          if (!store.stream.qualityPending) void returnToPreviousStream(hold, 'error');
          return;
        }
        const left = (next.state?.duration ?? Infinity) - deps.expected() - 0.5;
        let required = HOLD_READY;
        if (quality && store.stream.hls) {
          // A 2.5 s reserve can end just before the next usable keyframe.
          // Wait for the preparation to cross it, within the existing cap and deadline.
          const position = deps.video.currentTime;
          const end = position + uburoomPlayback.bufferedAhead(deps.video.buffered, position);
          const point = splicePoint(store.stream.hls.latestLevelDetails, position, end);
          if (point)
            required = Math.max(required, Math.max(point.boundary, point.audioBoundary) - deps.expected() + 0.25);
        }
        if (preparation.ahead() >= Math.max(0.5, Math.min(required, HOLD_PREPARE, left))) {
          if (!store.stream.ubuplayer && canPromoteFile(hold.original, hold.next)) startFileHandoff(hold);
          else releaseStream();
        }
      }
    } catch {
      releaseStream('error');
    }
  }
  // A native file has no MediaSource to transfer. Run the prepared HLS
  // decoder silently, align it to the moving room, then promote it in place.
  function startFileHandoff(hold) {
    const { preparation } = hold;
    const previous = deps.video;
    const video = preparation.element;
    const usable = () =>
      canPromoteFile(hold.original, hold.next) &&
      deps.video === previous &&
      !store.player.playbackError &&
      !previous.paused &&
      !previous.seeking &&
      !document.hidden &&
      !document.pictureInPictureElement &&
      document.fullscreenElement !== previous &&
      !previous.webkitDisplayingFullscreen &&
      !store.player.pipWindow &&
      !store.player.sync.timelinePending &&
      !store.connection.reconnecting &&
      store.room.seekPendingValue === undefined &&
      Number.isFinite(deps.expected());
    if (
      !usable() ||
      uburoomPlayback.needsVideoConversion(
        hold.next,
        type => previous.canPlayType(type),
        undefined,
        store.preferences.playerPreferences?.hdrMode,
      )
    )
      return releaseStream();
    hold.stopChecking();
    const started = deps.time.mono();
    try {
      hold.audio = deps.prepareVideoAudio(video);
      if (!hold.audio) return releaseStream();
      video.volume = previous.volume;
      video.muted = previous.muted;
      // The first HLS picture can follow the segment origin by a few frames.
      // Compensate only the measured lead, bounded to avoid trusting a bad PTS.
      const first = preparation.hlsDetails?.fragments?.[0];
      const lead = Math.max(0, Math.min(0.08, first?.elementaryStreams?.video?.startPTS || 0));
      const start = deps.expected() + lead + 0.08;
      video.currentTime = start;
      video.play().catch(() => {
        if (store.stream.heldStream === hold && hold.preparation === preparation) releaseStream();
      });
      const timer = setInterval(() => {
        if (store.stream.heldStream !== hold || hold.preparation !== preparation) return;
        if (preparation.failed) return void returnToPreviousStream(hold, 'error');
        if (!usable() || deps.time.mono() - started > 2000) return releaseStream();
        if (video.readyState < 3 || video.seeking || video.currentTime < start + 0.1 || !hold.audio.running()) return;
        const delta = video.currentTime - deps.expected() - lead;
        const rate = delta > 0.02 ? 0.8 : delta < -0.02 ? 1.2 : 1;
        if (video.playbackRate !== rate) {
          video.playbackRate = rate;
          return;
        }
        if (rate !== 1) return;
        const client = preparation.promote();
        if (!client) return releaseStream();
        video.volume = previous.volume;
        video.muted = previous.muted;
        deps.promoteVideo(video);
        hold.audio.promote(previous);
        hold.audio = undefined;
        store.player.playerWaiting = false;
        store.player.observationBreak++;
        deps.restartFrameWatch();
        releaseStream('ready', client);
      }, 30);
      hold.stopChecking = () => clearInterval(timer);
    } catch {
      releaseStream();
    }
  }
  // Plex copies H.264 and converts only the audio, so skip the file the browser cannot play.
  async function requestAudioStream(hold) {
    const started = deps.time.mono();
    while (store.stream.qualityPending && store.stream.heldStream === hold && deps.time.mono() - started < 3000)
      await new Promise(resolve => deps.time.setTimeout(resolve, 30));
    if (store.stream.heldStream !== hold) return;
    try {
      await deps.execute({
        action: 'media.quality.set',
        args: {
          quality: hold.next.preferredQuality || store.preferences.preferredQuality || hold.next.quality,
          fallback: 'audio',
          ubuplayer: false,
          gpuTonemap: false,
          reason: 'The browser does not support the original codecs.',
        },
      });
    } catch {
      if (store.stream.heldStream === hold) releaseStream('error');
    }
  }
  function dropHeldStream(adopt = false) {
    const hold = store.stream.heldStream;
    store.stream.heldStream = undefined;
    if (!hold) return;
    deps.time.clearTimeout(hold.timer);
    hold.request?.abort();
    hold.stopChecking?.();
    hold.audio?.cancel();
    hold.preparation?.close(adopt);
    const client = hold.client;
    hold.client = undefined;
    client?.destroy();
    // The hold is over either way: a player that survives it (kept, or reused for the
    // adopted stream) must fetch and seek again.
    store.stream.av1?.hold(false);
    store.stream.ubuplayer?.hold(false);
    if (!adopt) store.stream.hls?.startLoad(deps.expected());
    return hold;
  }
  function finishHeldStream(end) {
    const hold = dropHeldStream(true);
    if (!hold) return;
    store.stream.lastQualityRequest = 0;
    deps.diagnostics.record('stream-swap', {
      format: hold.next.format,
      holdEnd: end,
      prepared: end !== 'rollback' && !!hold.cache,
      elapsedMs: deps.time.mono() - hold.started,
    });
    return hold;
  }
  function releaseStream(end = 'ready', promoted = undefined) {
    const prepared = end === 'ready' && store.stream.heldStream?.preparation?.hlsDetails;
    const hold = finishHeldStream(end);
    if (!hold) return;
    if (hold.cache) {
      hold.cache.recording = false;
      store.stream.preparedStream = {
        url: hold.next.mediaUrl,
        cache: hold.cache,
        prepared,
        original: hold.original,
        promoted,
      };
    }
    deps.applyState(hold.next, true);
  }
  return {
    attachDirectFile,
    canHoldStream,
    compatibleFallback,
    dropHeldStream,
    fallbackPlayback,
    finishHeldStream,
    holdStream,
    prepareHeldStream,
    proxyDirectFile,
  };
}
