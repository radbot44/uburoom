import * as uburoomIcons from '../icons.js';
import * as uburoomPlayback from '../playback-policy.js';
import { $ } from './page.js';
import { store } from './store.js';
import { bindDisabledReasons, deniedReason, explainDisabled } from './room-role.js';
import { shortcutHelp } from '../watch-shortcuts.js';
import { captureCommand, sameCommandTarget } from './commands.js';

const readinessReasons = Object.freeze({
  preparing: 'preparing video',
  timing: 'lining up playback',
  autoplay: 'waiting to allow audio',
});

/* The transport bar: play state and labels, volume, the timeline with chapters and skip markers, and keyboard shortcuts. */
export function mount(host, deps) {
  let seekGesture;
  function currentGesture() {
    if (!seekGesture) return true;
    if (seekGesture.cancelled) return false;
    if (seekGesture.offline) return store.room.state === seekGesture.offline;
    return sameCommandTarget(store, seekGesture.target);
  }
  function cancelGesture() {
    if (seekGesture) seekGesture.cancelled = true;
    store.player.seekDragging = false;
    if ($('timeline-tooltip')) $('timeline-tooltip').hidden = true;
  }
  function dropVolume() {
    deps.time.clearTimeout(store.player.volumeTimer);
    store.player.volumeWanted = store.player.volumeDraft = undefined;
    store.player.volumeDragging = false;
  }
  // Toasts are hidden behind the readiness prompt. Keep the same local
  // recovery action available there without asking the room to change state.
  let fileRetry;
  function setFileRetry(retry) {
    fileRetry = retry;
    renderFileRetry();
  }
  function renderFileRetry() {
    const button = $('ready-retry');
    const inline = !!fileRetry && !$('readiness-choice').hidden;
    if (button.onclick === (fileRetry ?? null) && button.hidden === !inline) return;
    button.hidden = !inline;
    button.onclick = fileRetry ?? null;
    if (!fileRetry || inline) deps.toasts.dismiss('file-retry');
    else
      deps.toasts.show('file-retry', {
        type: 'error',
        title: 'Video interrupted',
        symbol: 'alert-triangle',
        persistent: true,
        action: { label: 'Retry', run: fileRetry },
      });
  }
  // A control waiting on the connection or a command is briefly disabled; only a lasting cause is explained.
  function explainTransport(available) {
    const state = store.room.state,
      can = available && state?.durable ? state.capabilities : undefined;
    const seek = !can
      ? ''
      : !can.seek
        ? deniedReason(state, 'seek', 'seek')
        : state.durationUnknown
          ? 'This video can’t be seeked.'
          : '';
    const skip = can && !can.chooseMedia ? deniedReason(state, 'skip', 'chooseMedia') : '';
    explainDisabled($('player-play'), can && !can.playPause ? deniedReason(state, 'play or pause', 'playPause') : '');
    for (const id of ['seek-back', 'seek-forward', 'timeline']) explainDisabled($(id), seek);
    explainDisabled($('previous'), skip, 'Restart / previous episode');
    explainDisabled($('next'), skip || (can && !state.hasNext ? 'Nothing is queued next.' : ''), 'Next video');
  }
  function renderTransport() {
    const stale = store.connection.contactStale && !store.room.state?.offlineLocal;
    const available = !store.connection.reconnecting && !stale && !!store.room.state?.mediaUrl,
      playback = available && store.room.state.canPlayback;
    for (const id of ['player-play', 'previous', 'seek-back', 'seek-forward'])
      $(id).disabled = !playback || store.room.pending;
    const canSeek = store.room.state?.durable ? available && store.room.state.capabilities.seek : playback;
    const timeline = $('timeline');
    timeline.disabled = !canSeek || !!store.room.state?.durationUnknown;
    // Keep keyboard focus on a range while a command settles. Disabling
    // the focused range would send its next arrow key to the whole room.
    timeline.setAttribute('aria-busy', String(!!store.room.pending));
    timeline.setAttribute('aria-disabled', String(timeline.disabled || store.room.pending));
    if (seekGesture && !seekGesture.cancelled && (timeline.disabled || store.room.pending || !currentGesture()))
      cancelGesture();
    if (store.room.state?.durable) {
      for (const id of ['seek-back', 'seek-forward'])
        $(id).disabled =
          !available || !store.room.state.capabilities.seek || !!store.room.state.durationUnknown || store.room.pending;
      $('previous').disabled = !available || !store.room.state.capabilities.chooseMedia || store.room.pending;
    }
    $('player-mute').disabled = !available || store.room.pending;
    $('player-volume').disabled = !available;
    $('next').disabled = !playback || !store.room.state?.hasNext || store.room.pending;
    if (store.room.state?.durable)
      $('next').disabled =
        !available || !store.room.state.hasNext || !store.room.state.capabilities.chooseMedia || store.room.pending;
    explainTransport(available);
    const isEmbed = store.room.state?.format === 'youtube-embed';
    $('quality').disabled =
      !available ||
      store.room.state?.mediaId === 'demo' ||
      isEmbed ||
      (store.room.state?.qualities?.length ?? 2) <= 1 ||
      store.room.pending ||
      store.stream.qualityPending;
    const canPiP = deps.supportsDocPiP || (deps.supportsVideoPiP && deps.surface.canRequestVideoPiP());
    const inPiP = !!store.player.pipWindow || document.pictureInPictureElement === deps.video;
    $('pip').disabled = !inPiP && (!available || isEmbed || !canPiP);
    $('fullscreen').disabled = $('theater').disabled = !!store.player.pipWindow;
    $('pip').setAttribute('aria-pressed', inPiP ? 'true' : 'false');
    $('pip').ariaLabel = isEmbed
      ? 'Picture-in-Picture is unavailable for YouTube embeds'
      : !canPiP
        ? 'Picture-in-Picture requires Document Picture-in-Picture support'
        : inPiP
          ? 'Exit Picture-in-Picture'
          : 'Picture-in-Picture';
    if ($('pip').disabled) $('pip').title = $('pip').ariaLabel;
    else $('pip').removeAttribute('title');
    const paused = uburoomPlayback.playbackPaused(store.room.state);
    $('stage').classList.toggle('paused', store.room.state?.state.paused !== false);
    $('stage').classList.toggle('blocked', store.player.autoplayBlocked);
    deps.glyph('player-play', paused ? 'play' : 'pause');
    $('player-play').setAttribute('aria-label', paused ? 'Play' : 'Pause');
    const isMuted = !!store.room.state?.state?.muted;
    renderVolumeIcon();
    // Player UI derives the speaker's name from this: Mute/Unmute, or Volume where it opens the phone panel.
    if ($('player-mute').getAttribute('aria-pressed') !== String(isMuted))
      $('player-mute').setAttribute('aria-pressed', String(isMuted));
    const joinBlocked =
      !store.player.autoplayBlocked &&
      (!playback ||
        store.room.pending ||
        !!store.room.state?.waitingForReady ||
        !!store.room.state?.waitingForHost ||
        !!store.room.state?.recovery);
    $('join-playback').disabled = joinBlocked;
    $('join-playback').hidden = !store.room.state?.mediaUrl || !!store.room.state?.readiness?.timedOut || joinBlocked;
    const centerLabel = store.player.autoplayBlocked ? 'Join playback' : paused ? 'Play' : 'Pause';
    deps.glyph('join-playback', store.player.autoplayBlocked || paused ? 'play' : 'pause');
    $('join-playback').setAttribute('aria-label', centerLabel);
    $('join-playback').title = centerLabel;
    const readiness = store.room.state?.readiness;
    const blockers = readiness?.blockers || [];
    const reasonText = index => readinessReasons[readiness?.reasons?.[index]];
    let readyStatus = deps.youtube?.isAdPlaying()
      ? 'YouTube ad playing — rejoining room when it ends…'
      : store.player.autoplayBlocked
        ? 'Use the center button to join on this device.'
        : store.room.state?.waitingForReady
          ? store.room.state?.readiness?.buffering
            ? 'Waiting for playback to buffer…'
            : 'Waiting for viewers…'
          : store.room.state?.startAt > store.room.state?.serverNow &&
              !(deps.time.serverNow() >= store.room.state.startAt)
            ? 'Starting together…'
            : '';
    if (blockers.length && !store.player.autoplayBlocked)
      readyStatus =
        blockers.length === 1 && reasonText(0)
          ? blockers[0] + ' is ' + reasonText(0) + '…'
          : 'Waiting for ' + blockers.join(', ') + '…';
    if (readiness?.timedOut)
      readyStatus = (store.room.state.durable ? store.room.state.capabilities?.chooseMedia : store.room.state.canManage)
        ? 'Some viewers need more time. Choose how to continue.'
        : 'Waiting for the host to choose how to continue.';
    if (store.room.state?.waitingForHost && store.room.state.mediaId)
      readyStatus = 'Playback is paused until a host joins.';
    if (store.connection.reconnecting && store.room.state?.mediaUrl) readyStatus = 'Reconnecting…';
    if (store.room.state?.ingest?.holding && !store.connection.reconnecting)
      readyStatus = holdingStatus(deps.expected());
    if (stale && store.room.state) readyStatus = 'Room not responding · checking connection…';
    $('ready-status').classList.toggle(
      'connection-warning',
      !!store.room.state && (stale || store.connection.reconnecting),
    );
    const copyStatus = $('copy-ready-status');
    const waitingForCopy = store.room.state?.peerRoom?.media && !store.room.state.mediaUrl;
    copyStatus.hidden = !waitingForCopy || !readyStatus;
    if (waitingForCopy) {
      if (copyStatus.textContent !== readyStatus) copyStatus.textContent = readyStatus;
      readyStatus = '';
    }
    for (const status of [$('ready-status'), $('compact-ready-status')]) {
      if (status.textContent !== readyStatus) status.textContent = readyStatus;
    }
    const recovery = store.room.state?.recovery;
    $('room-recovery').hidden = !recovery || !store.room.state?.mediaId;
    const serverNow = deps.time.serverNow();
    // Without a usable room clock the countdown holds its last value.
    if (recovery && serverNow !== undefined)
      $('room-recovery-message').textContent = recovery.missing
        ? 'Waiting for ' +
          recovery.missing +
          (recovery.missing === 1 ? ' viewer' : ' viewers') +
          ' · ' +
          Math.max(0, Math.ceil((recovery.until - serverNow) / 1000)) +
          ' seconds remaining. Playback is paused.'
        : store.room.state.waitingForHost
          ? 'Playback is paused until a host joins.'
          : 'Everyone is back. Playback is paused.';
    $('room-recovery-start').hidden = !store.room.state?.canPlayback;
    $('room-recovery-start').disabled = store.room.pending || !store.room.state?.mediaUrl;
    $('readiness-choice').hidden =
      !!store.room.state?.recovery ||
      !store.room.state?.readiness?.timedOut ||
      (!!store.room.state.mediaError && !store.room.state.readiness.canStart) ||
      !(store.room.state.durable ? store.room.state.capabilities?.chooseMedia : store.room.state.canManage);
    renderFileRetry();
    $('readiness-title').textContent = blockers.length ? 'Some viewers need more time' : 'Ready to continue?';
    const readinessMessage = blockers.length
      ? readiness.reasons?.some(Boolean)
        ? blockers.map((name, index) => name + ' is ' + (reasonText(index) || 'still getting ready') + '.').join(' ')
        : 'Waiting for ' + blockers.join(', ') + '.'
      : 'Everyone is ready. Playback stays paused until you choose.';
    if ($('readiness-message').textContent !== readinessMessage) $('readiness-message').textContent = readinessMessage;
    $('ready-start').disabled = store.room.pending || !store.room.state?.readiness?.canStart;
    $('ready-wait').disabled = $('ready-cancel').disabled = store.room.pending;
    if (store.room.state?.readiness?.timedOut) $('player-play').disabled = true;
    if (!store.player.volumeDragging)
      $('player-volume').value =
        store.player.volumeDraft ?? store.room.state?.state.volume ?? store.preferences.playerPreferences.volume;
    deps.renderTracks();
  }
  function clock(value = 0) {
    const seconds = Math.floor(value || 0),
      minutes = Math.floor(seconds / 60);
    return (
      (seconds >= 3600 ? Math.floor(minutes / 60) + ':' + String(minutes % 60).padStart(2, '0') : minutes) +
      ':' +
      String(seconds % 60).padStart(2, '0')
    );
  }
  function renderVolumeIcon() {
    deps.glyph(
      'player-mute',
      uburoomIcons.volumeName(
        store.player.volumeDraft ?? store.room.state?.state?.volume ?? Number($('player-volume').value),
        !!store.room.state?.state?.muted,
      ),
    );
  }
  function pumpVolume() {
    deps.time.clearTimeout(store.player.volumeTimer);
    if (store.player.volumeWanted === undefined || !store.room.selected || !store.room.state) return;
    const wait = Math.max(0, 500 - (deps.time.wall() - store.player.lastVolumeAt));
    if (store.room.pending || store.player.volumePending || wait) {
      store.player.volumeTimer = deps.time.setTimeout(pumpVolume, Math.max(100, wait));
      return;
    }
    const percent = store.player.volumeWanted;
    store.player.volumeWanted = undefined;
    store.player.lastVolumeAt = deps.time.wall();
    deps
      .execute({ action: 'media.volume.set', args: { percent } })
      .then(() => {
        if (store.player.volumeWanted === undefined && store.player.volumeDraft === percent)
          store.player.volumeDraft = undefined;
        renderTransport();
      })
      .catch(error => {
        dropVolume();
        deps.fail(error.message);
      });
  }
  $('player-volume').addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    store.player.volumeDragging = true;
  });
  $('player-volume').addEventListener('input', () => {
    store.player.volumeWanted = store.player.volumeDraft = Number($('player-volume').value);
    deps.savePlayerPreferences({ volume: store.player.volumeDraft, muted: false });
    renderVolumeIcon();
    pumpVolume();
  });
  // Ranges emit input as the value changes and change on commit. Sending
  // both schedules the same unmuting volume write a second time.
  for (const type of ['change', 'pointerup', 'pointercancel', 'lostpointercapture']) {
    $('player-volume').addEventListener(type, () => {
      store.player.volumeDragging = false;
    });
  }
  for (const [id, command] of [
    ['previous', { action: 'media.previous' }],
    ['seek-back', { action: 'media.seek.relative', args: { seconds: -15 } }],
    ['seek-forward', { action: 'media.seek.relative', args: { seconds: 15 } }],
    ['next', { action: 'media.next' }],
  ])
    $(id).addEventListener('click', () => deps.execute(command).catch(error => deps.fail(error.message)));
  for (const choice of ['start', 'wait', 'cancel'])
    $('ready-' + choice).addEventListener('click', () => {
      void deps
        .execute({ action: 'media.ready.' + choice, args: { readinessId: store.room.state?.readiness?.id } })
        .catch(error => deps.fail(error.message));
    });
  $('player-play').addEventListener('click', () =>
    deps
      .execute({
        action: uburoomPlayback.playbackPaused(store.room.state) ? 'media.play' : 'media.pause',
      })
      .catch(error => deps.fail(error.message)),
  );
  function toggleMute() {
    // A final level still waiting on the throttle must never unmute playback
    // later. Keep that level on the slider and apply it on explicit Unmute.
    if (store.room.state?.state.muted && store.player.volumeDraft !== undefined) {
      store.player.volumeWanted = store.player.volumeDraft;
      deps.savePlayerPreferences({ volume: store.player.volumeDraft, muted: false });
      pumpVolume();
      return;
    }
    deps.time.clearTimeout(store.player.volumeTimer);
    store.player.volumeWanted = undefined;
    deps
      .execute({ action: store.room.state?.state.muted ? 'media.unmute' : 'media.mute' })
      .catch(error => deps.fail(error.message));
  }
  $('player-mute').addEventListener('click', toggleMute);
  $('join-playback').addEventListener('click', async () => {
    if (store.player.autoplayBlocked) {
      await deps.unlockLocal();
      void deps.reportReadiness();
      if (store.room.state && !store.room.state.state.paused) void store.player.sync.synchronize();
    } else $('player-play').click();
  });
  $('quality').addEventListener('change', () => {
    const request = store.room.state;
    store.preferences.preferredQuality = $('quality').value;
    deps.savePlayerPreferences({ quality: store.preferences.preferredQuality });
    deps.choppyDetector.triggerCooldown(10000, deps.time.mono());
    if (store.player.choppyToastActive) {
      deps.toasts.dismiss('choppy', false);
      store.player.choppyToastActive = false;
    }
    // Choosing a quality starts over, so a fallback or local file from earlier cannot pin this viewer.
    store.stream.localFallbackAttempts = new Set();
    const change = () =>
      deps.execute({
        action: 'media.quality.set',
        args: {
          quality: store.preferences.preferredQuality,
          ubuplayer: deps.canUseUbuPlayer?.(),
          gpuTonemap: deps.canGpuTonemap?.(),
          reset: true,
        },
      });
    const local = store.room.state?.format === 'local' || store.stream.localFile;
    (local && deps.leaveLocalPlayback ? deps.leaveLocalPlayback(change) : change()).catch(error =>
      deps.qualityFailed(error.message, request),
    );
  });
  /**
   * The stretches of a video still arriving that can play now, projected from the room's
   * push-on-change anchor: only the one being sent grows, and never into the next.
   * @returns {[number, number][] | undefined}
   */
  function arrivedRanges() {
    const ingest = store.room.state?.ingest,
      duration = store.room.state?.state?.duration;
    if (!ingest || !(duration > 0) || !Array.isArray(ingest.ranges)) return undefined;
    const elapsed = Math.max(0, deps.time.serverNow() - ingest.at) / 1000;
    return ingest.ranges.map(([start, end], i) => {
      if (i !== ingest.growing) return [start, end];
      const next = ingest.ranges[i + 1]?.[0] ?? duration;
      return [start, Math.min(next, end + elapsed * (ingest.rate || 0))];
    });
  }
  const arrivedAt = (seconds, ranges) => ranges.some(([start, end]) => seconds >= start && seconds < end);
  /** How far a video still arriving plays from its start. */
  const arrivedFromStart = ranges => (ranges[0]?.[0] === 0 ? ranges[0][1] : 0);
  /**
   * Seeks land inside the arrived part when the sender cannot be asked for another, as the
   * server requires. A room upload's sender can: a seek anywhere waits there for it.
   */
  function seekable(seconds) {
    const ranges = arrivedRanges();
    if (!ranges || store.room.state.ingest.steerable) return seconds;
    return Math.min(seconds, Math.max(0, arrivedFromStart(ranges) - 2));
  }
  /** The status line while the whole room waits for the video to arrive. */
  function holdingStatus(position) {
    const ingest = store.room.state?.ingest,
      ranges = arrivedRanges();
    if (!ingest?.holding || !ranges) return '';
    if (ingest.stalled) return 'Upload stalled. Ask the sender to check the transfer or choose another video.';
    const stretch = ranges.find(([start, end]) => position >= start - 0.5 && position <= end + 0.5);
    if (stretch) return 'Waiting for more of the video to arrive · ' + clock(stretch[1]) + ' here so far';
    if (!Number.isFinite(ingest.readyIn)) return 'Waiting for this part of the video to arrive';
    const left = ingest.readyIn - Math.max(0, deps.time.serverNow() - ingest.at) / 1000;
    return (
      'Waiting for this part of the video to arrive · ' +
      (left < 60 ? 'Ready in ~' + Math.max(1, Math.ceil(left)) + ' s' : 'Ready in ~' + Math.round(left / 60) + ' min')
    );
  }
  function updateTimelineTooltip(event) {
    const tooltip = $('timeline-tooltip');
    if (!tooltip || !store.room.state?.state?.duration) return;
    const rect = $('timeline').getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const hoverSec = fraction * store.room.state.state.duration;
    const chapters = store.room.state.chapters || [];
    const chapter = chapters.find(ch => hoverSec >= ch.startTime && hoverSec < ch.endTime);
    const ranges = arrivedRanges();
    const missing = ranges && !arrivedAt(hoverSec, ranges);
    tooltip.textContent =
      (chapter ? chapter.title + ' · ' : '') +
      clock(hoverSec) +
      (!missing
        ? ''
        : store.room.state.ingest.steerable
          ? ' · Not here yet'
          : ' · Not here yet (' + clock(arrivedFromStart(ranges)) + ' arrived)');
    tooltip.hidden = false;
    const row = $('timeline-row') || $('timeline').parentElement;
    const rowRect = row.getBoundingClientRect();
    const left = event.clientX - rowRect.left;
    tooltip.style.setProperty('--x', Math.max(24, Math.min(rowRect.width - 24, left)) + 'px');
  }
  bindDisabledReasons($('timeline').closest('.transport'));
  $('timeline').addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary) return;
    if (store.room.pending || !store.room.state) {
      event.preventDefault();
      return;
    }
    seekGesture = store.room.state.offlineLocal ? { offline: store.room.state } : { target: captureCommand(store) };
    store.player.seekDragging = true;
    updateTimelineTooltip(event);
  });
  $('timeline').addEventListener('pointermove', updateTimelineTooltip);
  $('timeline').addEventListener('pointerleave', () => {
    if (!store.player.seekDragging && $('timeline-tooltip')) $('timeline-tooltip').hidden = true;
  });
  $('timeline').addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key))
      return;
    if (store.room.pending || store.player.seekDragging) event.preventDefault();
    else seekGesture = undefined;
  });
  $('timeline').addEventListener('input', () => {
    if (!currentGesture() || store.room.pending) return;
    $('time').textContent = clock($('timeline').value);
  });
  $('timeline').addEventListener('change', () => {
    const valid = currentGesture() && !$('timeline').disabled && !store.room.pending;
    seekGesture = undefined;
    if (!valid) {
      cancelGesture();
      return;
    }
    const seconds = seekable(Number($('timeline').value));
    store.player.seekDragging = false;
    if ($('timeline-tooltip')) $('timeline-tooltip').hidden = true;
    const token = (store.room.seekPendingToken = (store.room.seekPendingToken || 0) + 1);
    store.room.seekPendingValue = seconds;
    store.room.seekPendingUntil = deps.time.mono() + 1500;
    deps
      .execute({ action: 'media.seek.absolute', args: { seconds } })
      .catch(error => {
        deps.fail(error.message);
      })
      .finally(() => {
        if (store.room.seekPendingToken === token) {
          store.room.seekPendingValue = undefined;
          store.room.seekPendingUntil = 0;
        }
      });
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    $('timeline').addEventListener(type, () => {
      // Native change can follow pointerup. Keep the starting target until
      // change, a new pointer gesture or keyboard range adjustment.
      if (type === 'pointercancel') cancelGesture();
      store.player.seekDragging = false;
      if ($('timeline-tooltip')) $('timeline-tooltip').hidden = true;
    });
  }
  $('chapters')?.addEventListener('change', () => {
    const seconds = Number($('chapters').value);
    if (Number.isFinite(seconds)) {
      deps.execute({ action: 'media.seek.absolute', args: { seconds } }).catch(error => deps.fail(error.message));
    }
  });
  $('skip-marker')?.addEventListener('click', () => {
    const seekTo = Number($('skip-marker').dataset.seekTo);
    if (Number.isFinite(seekTo)) {
      $('skip-marker').hidden = true;
      deps
        .execute({ action: 'media.seek.absolute', args: { seconds: seekTo } })
        .catch(error => deps.fail(error.message));
    }
  });
  function handleStageKeydown(event) {
    if (
      event.defaultPrevented ||
      document.body.classList.contains('activity-pip') ||
      event.currentTarget.querySelector('dialog:modal')
    )
      return;
    if (shortcutHelp(event, { pip: true, subtitleTiming: true })) return;
    if (event.code === 'Escape' && !deps.drawer.hidden) {
      if (deps.drawer.querySelector(':popover-open')) return;
      deps.toggleDrawer(false);
      $('drawer-open').focus();
      return;
    }
    if (!deps.drawer.hidden && typeof event.target?.nodeType === 'number' && deps.drawer.contains(event.target)) return;
    const playerKey =
      event.target.closest?.('.transport .player-button, #player-volume, #timeline') &&
      ['KeyF', 'KeyT', 'KeyC', 'KeyM', 'KeyG', 'KeyH', 'KeyP', 'Backslash'].includes(event.code);
    if (
      !store.room.state ||
      event.repeat ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.isComposing ||
      event.target.closest?.('select,textarea,[contenteditable=true],[role=menu]') ||
      (!playerKey && event.target.closest?.('input'))
    )
      return;
    if (event.code === 'KeyP' && !$('pip').disabled && !$('pip').hidden) {
      event.preventDefault();
      $('pip').click();
      return;
    }
    if (!playerKey && event.target.closest?.('button')) return;
    if (event.code === 'KeyF' && !store.player.pipWindow) {
      event.preventDefault();
      $('fullscreen')?.click();
      return;
    }
    if (event.code === 'KeyT' && !store.player.pipWindow && store.player.layout !== 'phone') {
      event.preventDefault();
      $('theater')?.click();
      return;
    }
    if (event.code === 'KeyC' && store.room.state?.mediaUrl) {
      event.preventDefault();
      $('captions-toggle')?.click();
      return;
    }
    if (event.code === 'Space') {
      if (store.player.autoplayBlocked && store.room.state?.mediaUrl && !$('join-playback')?.disabled) {
        event.preventDefault();
        $('join-playback').click();
        return;
      }
      if (!store.room.state?.mediaUrl && !$('ending-stage')?.hidden && !$('ending-play')?.disabled) {
        event.preventDefault();
        $('ending-play')?.click();
        return;
      }
      if (store.room.state?.mediaUrl && !$('player-play')?.disabled) {
        event.preventDefault();
        deps
          .execute({
            action: uburoomPlayback.playbackPaused(store.room.state) ? 'media.play' : 'media.pause',
          })
          .catch(error => deps.fail(error.message));
        return;
      }
      return;
    }
    if (['ArrowLeft', 'ArrowRight'].includes(event.code) && store.room.state?.mediaUrl && !$('seek-back')?.disabled) {
      event.preventDefault();
      deps
        .execute({ action: 'media.seek.relative', args: { seconds: event.code === 'ArrowLeft' ? -15 : 15 } })
        .catch(error => deps.fail(error.message));
      return;
    }
    if (event.code === 'KeyM' && store.room.state?.mediaUrl && !$('player-mute')?.disabled) {
      event.preventDefault();
      toggleMute();
      return;
    }
    if (event.code === 'KeyG' || event.code === 'KeyH') {
      const step = event.shiftKey ? 0.1 : 0.5;
      const delta = event.code === 'KeyG' ? -step : step;
      if (deps.adjustSubtitleOffset?.({ delta, announce: true })) event.preventDefault();
      return;
    }
    if (event.code === 'Backslash' && !event.shiftKey) {
      if (deps.adjustSubtitleOffset?.({ reset: true, announce: true })) event.preventDefault();
      return;
    }
  }
  document.addEventListener('keydown', handleStageKeydown);
  deps.every(250, () => {
    const timeline = $('timeline'),
      duration = store.room.state?.state.duration || 0;
    let value;
    if (store.player.seekDragging) {
      value = Number(timeline.value);
    } else if (
      store.room.state?.offlineLocal ||
      ((store.connection.contactStale || store.connection.reconnecting) && store.room.state?.mediaUrl)
    ) {
      value = deps.activePlayer.currentTime();
    } else if (store.room.seekPendingValue !== undefined) {
      if (deps.time.mono() < store.room.seekPendingUntil) {
        value = store.room.seekPendingValue;
      } else {
        store.room.seekPendingValue = undefined;
        store.room.seekPendingUntil = 0;
        value = store.room.state ? deps.expected() : 0;
      }
    } else {
      value = store.room.state ? deps.expected() : 0;
    }
    if (!store.player.seekDragging) {
      timeline.value = value;
      $('time').textContent = clock(value);
      if (store.room.state?.durable && store.room.state.mediaUrl && duration > 0)
        deps.queueUI.updatePosition(value, duration);
    }
    const buffered = deps.youtube?.isActive() ? deps.youtube.bufferedRanges() : deps.surface.buffered();
    timeline.style.setProperty(
      '--timeline-fill',
      uburoomPlayback.timeline(buffered, duration, value, store.room.state?.chapters, arrivedRanges()),
    );
    // The whole room waits at the end of what has arrived, or in a part not here yet.
    const status = $('status'),
      holding = holdingStatus(value);
    if (status && (holding || status.dataset.ingest) && status.textContent !== holding) {
      status.textContent = holding;
      if (holding) status.dataset.ingest = '1';
      else delete status.dataset.ingest;
    }
    const chapters = store.room.state?.chapters || [];
    const currentChapter = chapters.find(ch => value >= ch.startTime && value < ch.endTime);
    if ($('chapters') && !$('chapters').disabled && $('chapters').value !== String(currentChapter?.startTime ?? '')) {
      $('chapters').value = String(currentChapter?.startTime ?? '');
    }
    const canSeek = store.room.state?.capabilities
      ? store.room.state.capabilities.seek !== false
      : !!store.room.state?.canPlayback;
    const markers = store.room.state?.markers || [];
    const activeMarker = canSeek && markers.find(m => value >= m.startTime && value < m.endTime - 0.5);
    const skipBtn = $('skip-marker');
    if (skipBtn) {
      if (activeMarker) {
        skipBtn.hidden = false;
        const label = activeMarker.type === 'credits' ? 'Skip credits' : 'Skip intro';
        $('skip-marker-label').textContent = label;
        skipBtn.setAttribute('aria-label', label);
        skipBtn.dataset.seekTo = String(activeMarker.endTime);
      } else {
        skipBtn.hidden = true;
      }
    }
    const active = deps.activePlayer;
    const loaded = Math.floor(active.bufferedAhead(active.currentTime()));
    timeline.setAttribute(
      'aria-valuetext',
      clock(value) + ' of ' + clock(duration) + ', ' + loaded + ' seconds buffered ahead',
    );
    timeline.title = store.room.pending ? 'Waiting for the current room command' : loaded + ' seconds buffered ahead';
  });
  return { clock, dropVolume, handleStageKeydown, pumpVolume, renderTransport, setFileRetry };
}
