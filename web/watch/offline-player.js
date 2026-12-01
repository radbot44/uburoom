// @ts-check
/* Standalone offline player (Phase 4): plays downloaded local files directly in UbuPlayer (BlobRangeReader)
 * with no server connection, reusing the stage, transport bar, keyboard shortcuts, fullscreen, PiP,
 * audio mode, speakers setting, and embedded audio/subtitle tracks. */
import { UbuPlayer, probeLocalFile, warmUbuPlayerGpu } from '../ubuplayer.js';
import * as uburoomPlayback from '../playback-policy.js';
import { $ } from './page.js';
import { store } from './store.js';

/**
 * @param {Document} doc
 * @param {any} deps
 */
export function mount(doc, deps) {
  let tickTimer;
  let mediaVersion = 0;

  function stopTick() {
    if (tickTimer) {
      deps.time.clearInterval(tickTimer);
      tickTimer = undefined;
    }
  }

  function currentPlayer() {
    return store.stream.ubuplayer;
  }

  function updateTimeline() {
    const state = store.room.state;
    const ubu = currentPlayer();
    if (!state?.offlineLocal || !ubu) return;
    const pos = Number.isFinite(ubu.currentTime) ? ubu.currentTime : state.state.position || 0;
    const dur = Number.isFinite(ubu.duration) && ubu.duration > 0 ? ubu.duration : state.state.duration || 0;
    state.state.position = pos;
    if (dur > 0) state.state.duration = dur;
    state.state.paused = Boolean(ubu.paused);
    const tl = $('timeline');
    if (tl && !tl.matches(':active')) {
      tl.max = String(dur || 0);
      tl.value = String(pos || 0);
    }
    const timeEl = $('time');
    if (timeEl && typeof deps.clock === 'function') {
      timeEl.textContent = deps.clock(pos) + ' / ' + deps.clock(dur);
    }
    deps.renderTransport?.();
  }

  function stop() {
    stopTick();
    if (!store.room.state?.offlineLocal) return;
    deps.clearPlayer?.('offline-stop');
    store.room.state = undefined;
    document.body.classList.add('idle-player');
    if ($('empty-stage')) $('empty-stage').hidden = false;
    if ($('title')) $('title').textContent = '';
    if ($('details')) $('details').textContent = '';
    deps.renderTransport?.();
  }

  /** Play a ready download record locally without a server. */
  async function playRecord(record) {
    if (!record) throw new Error('Download record not found');
    let opened = await deps.downloads.openFile(record);
    if (opened.needsPermission) {
      const perm = await deps.downloads.requestFolderPermission('read');
      if (perm !== 'granted') throw new Error('Folder access is required to play this download.');
      opened = await deps.downloads.openFile(record);
    }
    if (!opened.file) {
      throw new Error('This downloaded file could not be found. It may have been moved or deleted.');
    }
    const file = opened.file;
    warmUbuPlayerGpu();
    const probed = await probeLocalFile(file, { ubuplayerEnabled: true, keepPrepared: true });
    const prepared = probed.prepared || null;
    if (!probed.webCodecsSupported) {
      prepared?.dispose?.();
      throw new Error(
        `This browser cannot hardware-decode ${(probed.video?.codec || 'the').toUpperCase()} video in ${file.name}.`,
      );
    }

    stopTick();
    deps.clearPlayer?.('offline-play');

    const audioTracks = probed.audioTracks || [];
    const subtitleTracks = probed.subtitleTracks || [];
    const defaultAudioId = audioTracks[0]?.id;
    const prefs = store.preferences.playerPreferences || {};
    const volume = Number.isFinite(prefs.volume) ? prefs.volume : 100;
    const muted = Boolean(prefs.muted);
    const duration = probed.duration || 0;
    const ver = ++mediaVersion;

    const offlineState = {
      offlineLocal: true,
      id: 'offline',
      roomName: 'Offline playback',
      mediaId: record.mediaId,
      serverId: record.serverId,
      mediaVersion: ver,
      streamVersion: 1,
      format: 'local',
      mediaUrl: 'offline://' + record.localId,
      localFileName: record.fileName,
      title: record.title || record.fileName,
      subtitle: record.subtitle || 'Playing from download',
      canPlayback: true,
      canManage: false,
      durable: false,
      hasNext: false,
      chapters: probed.chapters || [],
      qualities: [],
      state: {
        paused: false,
        position: 0,
        duration,
        volume,
        muted,
      },
      tracks: {
        audio: audioTracks,
        subtitles: subtitleTracks,
        audioChoice: defaultAudioId || 'auto',
        audioId: defaultAudioId,
        subtitleChoice: 'off',
        subtitleId: undefined,
        subtitleOffset: 0,
        subtitleMode: 'auto',
      },
      deliveryInfo: {
        format: 'local',
        reason: 'local-file',
        videoCodec: probed.video?.codec,
        audioCodec: audioTracks[0]?.codec,
        width: probed.video?.width,
        height: probed.video?.height,
        hdr: !!probed.video?.hdr,
        hdrKind: probed.video?.hdrKind || 'sdr',
      },
    };

    store.room.state = offlineState;
    store.stream.mediaVersion = ver;
    store.stream.mediaSource = offlineState.mediaUrl;
    document.body.classList.remove('idle-player');
    if ($('empty-stage')) $('empty-stage').hidden = true;
    if ($('ending-stage')) $('ending-stage').hidden = true;
    if ($('title')) $('title').textContent = offlineState.title;
    if ($('details')) $('details').textContent = offlineState.subtitle;

    const audioChain = deps.ensureAudioProcessingInput?.();
    const wantHdr = uburoomPlayback.supportsHdrDisplay(undefined, prefs.hdrMode);

    store.stream.ubuplayer = deps.surface.attachUbuPlayer(
      canvas =>
        new UbuPlayer(
          canvas,
          { file, prepared },
          () => offlineState.state.position || 0,
          message => {
            store.player.playbackError = message;
            deps.toasts?.show('offline-player-error', {
              type: 'error',
              title: 'Offline playback stopped',
              hint: message,
              symbol: 'alert-triangle',
              persistent: true,
            });
          },
          {
            duration,
            volume: volume / 100,
            muted,
            targetHdr: wantHdr,
            peakDetect: prefs.videoTonemap !== 'static',
            debandMode: prefs.videoDeband || 'auto',
            scalingMode: prefs.videoScaling || 'high',
            bufferPreset: prefs.ubuplayerBuffer || 'auto',
            audioContext: audioChain?.audioContext,
            audioDestination: audioChain?.destination,
            downstreamAudioLatencySec: audioChain?.downstreamAudioLatencySec || 0,
            audioId: defaultAudioId,
            audioMode: prefs.audioMode || 'normal',
            audioOutput: prefs.audioOutput || 'auto',
            onAudioStateChange: () => {
              deps.applyAudioMode?.();
              deps.renderTracks?.();
            },
            // Embedded subtitles render the same way as a local file in a room.
            onSubtitleInit: subMsg => {
              void deps.captions?.setLocalSubtitle({
                key: `offline:${record.localId}:${subMsg.subtitleId}`,
                format: subMsg.format,
                data: subMsg.header,
                fonts: subMsg.fonts,
                pushStream: subMsg.format === 'pgs',
              });
            },
            onSubtitleReset: () => deps.captions?.resetLocalRenderer?.(),
            onSubtitleCues: cues => deps.captions?.appendLocalCues(cues),
            onSubtitleData: (_fmt, bytes) => void deps.captions?.appendLocalData(bytes),
          },
        ),
    );

    const ubu = store.stream.ubuplayer;
    ubu.addEventListener?.('ended', () => {
      offlineState.state.paused = true;
      updateTimeline();
    });

    deps.updatePipVisibility?.();
    deps.renderTracks?.();
    deps.renderTransport?.();

    try {
      await ubu.play();
    } catch {
      offlineState.state.paused = true;
      deps.renderTransport?.();
    }

    tickTimer = deps.time.setInterval(updateTimeline, 250);
    updateTimeline();
    $('stage')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }

  /** Handle transport/track commands locally when playing a downloaded file offline. */
  async function executeOffline(command) {
    const state = store.room.state;
    const ubu = currentPlayer();
    if (!state?.offlineLocal || !ubu) return { status: 'unavailable' };

    const action = command?.action;
    const args = command?.args || {};

    if (action === 'media.play') {
      await ubu.play();
      state.state.paused = false;
    } else if (action === 'media.pause') {
      ubu.pause();
      state.state.paused = true;
    } else if (action === 'media.toggle') {
      if (ubu.paused) {
        await ubu.play();
        state.state.paused = false;
      } else {
        ubu.pause();
        state.state.paused = true;
      }
    } else if (action === 'media.seek.absolute') {
      const target = Math.max(0, Math.min(state.state.duration || 0, Number(args.position) || 0));
      ubu.currentTime = target;
      state.state.position = target;
    } else if (action === 'media.seek.relative') {
      const current = Number.isFinite(ubu.currentTime) ? ubu.currentTime : state.state.position || 0;
      const target = Math.max(0, Math.min(state.state.duration || 0, current + (Number(args.seconds) || 0)));
      ubu.currentTime = target;
      state.state.position = target;
    } else if (action === 'media.volume.set') {
      const pct = Math.max(0, Math.min(100, Number(args.percent) || 0));
      ubu.volume = pct / 100;
      ubu.muted = false;
      state.state.volume = pct;
      state.state.muted = false;
      deps.savePlayerPreferences?.({ volume: pct, muted: false });
    } else if (action === 'media.mute' || action === 'media.unmute') {
      const nextMuted = action === 'media.mute';
      ubu.muted = nextMuted;
      state.state.muted = nextMuted;
      deps.savePlayerPreferences?.({ muted: nextMuted });
    } else if (action === 'media.tracks.set') {
      // The tracks menu sends the same arguments as for a room.
      if (args.audioId !== undefined) {
        const audio = state.tracks.audio || [];
        const audioId = args.audioId === 'auto' ? (audio.find(a => a.default) || audio[0])?.id : String(args.audioId);
        if (audioId) {
          state.tracks.audioId = audioId;
          state.tracks.audioChoice = args.audioId;
          ubu.selectAudio?.(audioId);
        }
      }
      if (args.subtitleId !== undefined) {
        const subtitleId = args.subtitleId && args.subtitleId !== 'off' ? String(args.subtitleId) : undefined;
        state.tracks.subtitleId = subtitleId;
        state.tracks.subtitleChoice = subtitleId || 'off';
        ubu.selectSubtitle?.(subtitleId || null);
        if (!subtitleId) await deps.captions?.setLocalSubtitle(null);
      }
      deps.renderTracks?.();
    }
    updateTimeline();
    return { status: 'applied' };
  }

  return {
    playRecord,
    executeOffline,
    stop,
  };
}
