import * as uburoom from '../../shared/engine.mjs';
import { authorityEpoch } from '../../shared/wire-protocol.mjs';
import { planHlsHandoff, beginHlsHandoff, handoffPending, hlsTarget } from './hls-handoff.js';
import { uburoomAV1 } from '../watch-av1.js';
import { embeddedSubtitleOptions } from '../watch-subtitles.js';
import { UbuPlayer, HttpRangeReader, HybridRangeReader, warmUbuPlayerGpu } from '../ubuplayer.js';
import * as uburoomControls from '../watch-controls.js';
import * as uburoomDialogs from '../watch-dialogs.js';
import * as uburoomIcons from '../icons.js';
import { panelFor } from '../watch-menu.js';
import * as uburoomPlayback from '../playback-policy.js';
import * as uburoomPopover from '../watch-popover.js';
import { $ } from './page.js';
import { store } from './store.js';
import { pickRole } from './room-role.js';
import { busyElsewhere } from '../../shared/landing.mjs';

/* The room as shown: applying each new view of the room, the stage and panels that follow it, viewers who are buffering, invites and room notices. */
export function mount(host, deps) {
  const qualityStatus = $('quality-status');
  const qualityInfo = panelFor(qualityStatus, 'Playback quality');
  qualityInfo.classList.add('quality-info');
  function showQualityNotice(message = '') {
    if (qualityInfo.textContent === message) return;
    if (!message && qualityInfo.matches(':popover-open')) qualityInfo.hidePopover();
    qualityStatus.hidden = !message;
    qualityInfo.textContent = $('quality-notice').textContent = message;
  }
  // The viewer's HDR choice in Player settings (web/watch/preferences.js).
  const hdrMode = () => store.preferences.playerPreferences?.hdrMode;
  /** Derive mutually exclusive stage overlay visibility (playing, ending, or empty/lobby) from current state. */
  function renderStageMode() {
    const state = store.room.state;
    const bootingMedia = Boolean(
      !state && store.identity.directRoomEntry && store.identity.pageBootstrap?.targetRoom?.media,
    );
    const isPlaying = Boolean((state?.mediaUrl && store.stream.mediaSource) || state?.offlineLocal || bootingMedia);
    const isEnding = Boolean(
      !isPlaying &&
      state &&
      !state.mediaUrl &&
      state.ending &&
      !store.connection.reconnecting &&
      !deps.nightQueue?.stage(state),
    );
    $('stage').classList.toggle('ending-active', isEnding);
    $('ending-stage').hidden = !isEnding;
    $('empty-stage').hidden = isPlaying || isEnding;
    deps.renderEnding(isEnding ? state : { ending: null });
  }
  /** Where people are, for someone who arrived alone in the default room with nothing on. */
  function elsewhere(state) {
    if (!state || state.mediaId || state.viewers > 1 || state.id !== store.identity.me?.defaultRoomId) return undefined;
    return busyElsewhere(store.lobby.knownRooms);
  }
  // An idle room says what this person can do next; one whose queue stops at a watch night says which night that is.
  function idleText(state) {
    const busy = elsewhere(state),
      role = pickRole(state);
    const hint =
      role === 'suggest'
        ? 'Suggest a video for this room.'
        : role === 'watch'
          ? 'Hosts choose what plays here.'
          : state.serverLink
            ? 'Copy the link to invite people.'
            : state.invite
              ? 'Send the invite to bring people in.'
              : '';
    return {
      title: role === 'choose' ? 'Choose something to watch' : 'Nothing is playing yet',
      hint: busy ? `${busy.viewers} ${busy.viewers === 1 ? 'person' : 'people'} in ${busy.name}` : hint,
    };
  }
  /** Keeps the way to a busier room current as the room list changes. */
  function renderElsewhere() {
    const state = store.room.state,
      plain =
        !!state && !state.mediaId && !state.peerRoom?.media && !$('empty-stage').classList.contains('night-stage');
    const busy = plain && elsewhere(state);
    $('empty-elsewhere').hidden = !busy;
    if (!plain) return;
    // A phone's stage has room for two buttons; sharing is also beside the room's name.
    $('empty-share').hidden = !!busy || !(state.invite || state.serverLink);
    const { hint } = idleText(state);
    if ($('empty-hint').textContent !== hint) $('empty-hint').textContent = hint;
  }
  $('empty-elsewhere').addEventListener('click', async () => {
    const button = $('empty-elsewhere'),
      room = elsewhere(store.room.state);
    if (!room || button.disabled) return;
    button.disabled = true;
    try {
      await deps.selectRoom(room.id);
    } catch (error) {
      uburoomPopover.show(button, { text: error.message, state: 'error' });
    } finally {
      button.disabled = false;
    }
  });
  // Browsing is the main action only where it can lead to a video for the room.
  function renderBrowseWeight(nightStart = false) {
    const quiet = nightStart || pickRole(store.room.state) === 'watch';
    $('empty-browse').classList.toggle('primary', !quiet);
    $('empty-browse').classList.toggle('quiet', quiet);
  }
  function renderNightStage() {
    const state = store.room.state,
      stage = $('empty-stage'),
      night = store.connection.reconnecting ? undefined : deps.nightQueue?.stage(state);
    const was = stage.classList.contains('night-stage');
    if (!night && !was) return;
    stage.classList.toggle('night-stage', !!night);
    $('empty-kicker').hidden = !night;
    $('empty-start').hidden = !night?.start;
    const browse = $('empty-browse'),
      label = night?.browse || 'Browse media';
    if (browse.textContent.trim() !== label)
      browse.replaceChildren(
        uburoomIcons.icon(document, label === 'Browse media' ? 'media' : 'playlist-add'),
        document.createTextNode(label),
      );
    renderBrowseWeight(!!night?.start);
    if (!night && (!state || state.mediaId || store.connection.reconnecting)) return;
    const text = night || idleText(state);
    for (const [id, value] of [
      ['empty-kicker', night?.kicker || ''],
      ['empty-title', text.title],
      ['empty-hint', text.hint],
    ])
      if ($(id).textContent !== value) $(id).textContent = value;
    if (night) $('empty-share').hidden = true;
  }
  function renderVisibility() {
    renderStageMode();
    $('empty-hint').hidden = !store.identity.me;
    const inRoom = Boolean(store.room.state || store.identity.directRoomEntry);
    document.body.classList.toggle('outside-room', !inRoom);
    document.body.classList.toggle(
      'idle-player',
      !store.room.state?.mediaId &&
        !(store.identity.directRoomEntry && store.identity.pageBootstrap?.targetRoom?.media),
    );
    $('current-room').hidden = !inRoom;
    $('rooms').hidden = true;
    $('refresh').hidden = true;
    $('room-bar').hidden = !store.identity.me && $('auth-overlay').hidden;
    $('create').hidden = inRoom || store.identity.me?.canCreateRooms === false;
    $('close-room').hidden = !inRoom;
    // Painted while the page enters a room, and usable once it has.
    $('close-room').disabled = !store.room.selected;
    $('lobby-create').hidden = store.identity.me?.canCreateRooms === false;
    const heading = $('options-title');
    const roomName = store.room.state
      ? store.room.state.roomName || 'Room'
      : store.identity.directRoomEntry && store.identity.pageBootstrap?.targetRoom?.name
        ? store.identity.pageBootstrap.targetRoom.name
        : 'Room';
    if (heading && heading.textContent !== roomName) {
      heading.textContent = roomName;
      heading.title = roomName;
    }
    deps.rooms.render();
    const audience = $('room-audience');
    const room = store.room.state;
    // Only the exception is worth the space beside the name.
    audience.hidden = !room?.durable || room.visibility !== 'private';
    if (room?.durable) {
      const label = room.visibility === 'private' ? 'Invite only' : 'Everyone here';
      if (audience.textContent !== label) audience.textContent = label;
      audience.title = room.visibility === 'private' ? 'Only invited people can join' : 'All server members can join';
      $('room-share').setAttribute('aria-describedby', 'room-audience');
    }
    const shareable = !!(store.room.state?.invite || store.room.state?.serverLink);
    $('room-share').hidden = !shareable;
    if ($('empty-share'))
      $('empty-share').hidden = !inRoom || !document.body.classList.contains('idle-player') || !shareable;
    deps.renderScheduleButton();
    if (store.room.state) {
      if (!$('room-share').firstChild)
        uburoomControls.content($('room-share'), { icon: 'share', label: 'Share room', iconOnly: true });
      $('room-share').setAttribute('aria-label', 'Share room');
      if (!$('room-schedule').firstChild) {
        uburoomControls.content($('room-schedule'), {
          icon: 'calendar-event',
          label: 'Schedule in this room',
        });
        $('room-schedule').setAttribute('aria-label', 'Schedule in this room');
        $('room-schedule').title = 'Schedule in this room';
      }
      // A downloaded video playing offline has no room, so nobody to count.
      const offline = !!store.room.state.offlineLocal;
      const maxViewers = store.room.state.maxMembers || 20;
      // Everyone is listed below, so the count is worth the space only when places are running out.
      const nearlyFull = !offline && maxViewers - store.room.state.viewers <= 2;
      const viewersCount = nearlyFull ? store.room.state.viewers + '/' + maxViewers : '';
      if ($('room-people-open')) {
        $('room-people-open').textContent = viewersCount;
        $('room-people-open').hidden = !nearlyFull;
        $('room-people-open').setAttribute('aria-label', nearlyFull ? 'Viewers (' + viewersCount + ')' : 'Viewers');
        $('room-people-open').title = store.room.state.durable ? 'Room settings: Viewers' : '';
      }
    } else if ($('room-people-open')) {
      $('room-people-open').textContent = '';
      $('room-people-open').hidden = true;
      $('room-people-open').setAttribute('aria-label', 'Viewers');
      $('room-people-open').title = '';
    }
    deps.roomUI.render();
    renderHumanCheckPrompt();
    deps.queueUI.render(store.room.state?.queueSummary);
    deps.nightQueue.render();
    renderNightStage();
    renderElsewhere();
    deps.roomUploadsUI?.syncRoomState?.(store.room.state);
    deps.library?.refreshSuggestions?.();
    for (const id of ['nights-panel', 'options-panel', 'queue-panel', 'library-panel'])
      $(id).inert = !store.identity.me;
    $('options-panel').hidden = !$('room-lobby').hidden || (!store.identity.me && $('auth-overlay').hidden);
    deps.lobbyEvents.render();
    if ($('watch-settings')) {
      $('watch-settings').hidden = !store.room.state || !store.room.state.canManage;
      $('watch-settings').inert = !store.room.state;
      $('watch-settings').setAttribute('aria-disabled', String(!store.room.state));
    }
    $('admin-end-room').hidden = true;
    deps.updateSectionTabs();
    checkBufferingViewers();
    if (!store.room.selected || !store.room.state) void deps.clearRichPresence?.();
  }
  function checkBufferingViewers() {
    if (!store.room.state?.mediaUrl || !store.room.state?.canPlayback) {
      for (const id of deps.bufferingViewers.keys()) deps.toasts.dismiss('buffering-' + id);
      deps.bufferingViewers.clear();
      store.room.voluntarilyPausedFor = null;
      return;
    }
    const isPaused = !!store.room.state.pauseAt || store.room.state.state.paused !== false;
    const participants = store.room.state.participants || [];
    const activeIds = new Set();

    for (const person of participants) {
      if (person.id === store.identity.me?.userId) continue;
      activeIds.add(person.id);

      const sessions = person.syncQuality?.sessions || [];
      const isBuffering =
        sessions.some(s => s.current && s.status === 'buffering') || person.syncQuality?.status === 'buffering';

      if (isBuffering && !isPaused) {
        if (!deps.bufferingViewers.has(person.id)) {
          deps.bufferingViewers.set(person.id, deps.time.wall());
        } else {
          const elapsed = deps.time.wall() - deps.bufferingViewers.get(person.id);
          if (elapsed >= 3000 && !deps.suppressedBuffering.has(person.id)) {
            deps.toasts.show('buffering-' + person.id, {
              title: person.name + ' is buffering…',
              hint: 'Playback continues for other viewers.',
              symbol: 'loader-4',
              loading: true,
              action: {
                label: 'Pause to wait',
                run: () => {
                  store.room.voluntarilyPausedFor = person.id;
                  deps.toasts.dismiss('buffering-' + person.id);
                  deps.execute({ action: 'media.pause' }).catch(err => deps.fail(err.message));
                },
              },
              onDismiss: () => {
                deps.suppressedBuffering.add(person.id);
              },
            });
          }
        }
      } else {
        if (deps.bufferingViewers.has(person.id)) {
          deps.bufferingViewers.delete(person.id);
          deps.suppressedBuffering.delete(person.id);
          deps.toasts.dismiss('buffering-' + person.id);

          if (store.room.voluntarilyPausedFor === person.id) {
            store.room.voluntarilyPausedFor = null;
            deps.toasts.show('recovered-' + person.id, {
              title: person.name + ' is ready',
              hint: 'Playback was paused to wait.',
              symbol: 'check',
              duration: 8000,
              action: {
                label: 'Resume playback',
                run: () => {
                  deps.execute({ action: 'media.play' }).catch(err => deps.fail(err.message));
                },
              },
            });
          }
        }
      }
    }

    for (const id of deps.bufferingViewers.keys()) {
      if (!activeIds.has(id)) {
        deps.bufferingViewers.delete(id);
        deps.suppressedBuffering.delete(id);
        deps.toasts.dismiss('buffering-' + id);
        if (store.room.voluntarilyPausedFor === id) store.room.voluntarilyPausedFor = null;
      }
    }
  }
  deps.every(1000, checkBufferingViewers);
  // Shares the room invite: Discord's share link inside an Activity (falling back to
  // its invite dialog), the device share sheet in a browser, else the clipboard.
  async function shareInvite(
    invite = store.room.state?.invite,
    roomName = store.room.state?.roomName || 'Room',
    { copy = false, current = () => true } = {},
  ) {
    if (!invite) return;
    const message = 'Join me in ' + roomName + ' on uburoom';
    if (!copy && deps.activity && store.connection.sdk) {
      try {
        await store.connection.sdk.commands.shareLink({ message, custom_id: invite.code });
        return;
      } catch {
        try {
          await store.connection.sdk.commands.openInviteDialog();
          return;
        } catch {
          /* Fall back to copying below. */
        }
      }
    }
    if (!copy && !deps.activity && navigator.share) {
      try {
        await navigator.share({ title: roomName, text: message, url: invite.url });
        return;
      } catch (error) {
        if (error.name === 'AbortError') return;
      }
    }
    const anchor = $('room-share-copy') || $('room-share-url-input');
    try {
      await navigator.clipboard.writeText(invite.url);
      if (!current()) return;
      if (anchor && anchor.offsetParent !== null) {
        uburoomPopover.show(anchor, { text: 'Invite link copied', state: 'success' });
      } else {
        deps.toasts.show('room-invite', {
          title: 'Invite link copied',
          hint: 'Code: ' + invite.code,
          symbol: 'check',
          duration: 4000,
        });
      }
    } catch {
      if (anchor && anchor.offsetParent !== null) {
        uburoomPopover.show(anchor, { text: "Couldn't copy invite", state: 'error' });
      } else {
        deps.toasts.show('room-invite', {
          type: 'error',
          title: "Couldn't copy the invite",
          hint: invite.url,
          symbol: 'copy',
          duration: 12000,
        });
      }
    }
  }
  async function shareRoom(anchor) {
    const link = store.room.state?.serverLink;
    if (!link) return deps.roomShare.open(store.room.selected);
    try {
      await navigator.clipboard.writeText(link);
      uburoomPopover.show(anchor, { text: 'Link copied', state: 'success' });
    } catch {
      uburoomPopover.show(anchor, { text: "Couldn't copy the link", state: 'error' });
    }
  }
  $('room-share').addEventListener('click', () => void shareRoom($('room-share')));
  $('empty-share')?.addEventListener('click', () => void shareRoom($('empty-share')));
  $('room-schedule').addEventListener('click', () => {
    void deps.roomEvents.open({
      roomId: store.room.selected,
      roomName: store.room.state?.roomName,
      onChange: () => deps.lobbyEvents.refresh(),
    });
  });
  let unavailableNotices = new Set();
  function unavailableToasts(items = []) {
    const ids = new Set(items.map(item => 'unavailable:' + item.id));
    for (const id of unavailableNotices) if (!ids.has(id)) deps.toasts.dismiss(id);
    for (const item of items) {
      const id = 'unavailable:' + item.id;
      if (!unavailableNotices.has(id))
        deps.toasts.show(id, {
          type: 'error',
          title: item.title + ' is unavailable.',
          symbol: 'film',
          persistent: true,
        });
    }
    unavailableNotices = ids;
  }
  // A host's report carries the room's viewer spread, at most once a minute while it changes.
  let lastSpreadDiagnostic = { at: 0, samples: undefined };
  function recordSyncSpread(spread) {
    if (
      !spread ||
      spread.samples === lastSpreadDiagnostic.samples ||
      deps.time.wall() - lastSpreadDiagnostic.at < 60000
    )
      return;
    deps.diagnostics.record('sync-spread', {
      spreadP50Ms: spread.p50Ms,
      spreadP95Ms: spread.p95Ms,
      spreadWithin50Percent: spread.within50Percent,
      spreadWithin100Percent: spread.within100Percent,
      spreadSamples: spread.samples,
      spreadPlayers: spread.players,
    });
    lastSpreadDiagnostic = { at: deps.time.wall(), samples: spread.samples };
  }
  // Local rerenders can start from an already decorated view. Keep the
  // original track list and URL so that clearing or changing the overlay
  // restores the room track and never appends a second copy of the file.
  const roomTracks = new WeakMap();
  function enrichLocalView(view) {
    const original = roomTracks.get(view.tracks);
    if (original) view = { ...view, ...original, localSubtitleKey: undefined };
    if (store.stream.localFile?.leaving && view.format !== 'local' && view.mediaUrl) {
      store.stream.localFile.prepared?.dispose?.();
      store.stream.localFile = undefined;
    }
    if (store.stream.localFile && store.stream.localFile.mediaVersion !== view.mediaVersion) {
      store.stream.localFile.prepared?.dispose?.();
      store.stream.localFile = undefined;
    }
    if (
      store.stream.localSidecarSubtitle &&
      (store.stream.localSidecarSubtitle.mediaVersion !== view.mediaVersion ||
        store.stream.localSidecarSubtitle.room !== view.id)
    ) {
      store.stream.localSidecarSubtitle = undefined;
    }
    const sidecar =
      store.stream.localSidecarSubtitle?.mediaVersion === view.mediaVersion ? store.stream.localSidecarSubtitle : null;
    const isLocalMode = view.format === 'local' || store.stream.localFile?.mediaVersion === view.mediaVersion;
    const ubuAllowed = deps.canUseUbuPlayer
      ? deps.canUseUbuPlayer({ localFile: isLocalMode })
      : store.identity.config?.ubuplayer !== false;
    // UbuPlayer may play this (as the fallback when <video> cannot): start WebGPU now, not at its first frame.
    if (ubuAllowed) warmUbuPlayerGpu();
    if (!ubuAllowed && store.stream.localFile) {
      store.stream.localFile.prepared?.dispose?.();
      store.stream.localFile = undefined;
    }
    const localFile =
      ubuAllowed && view.format === 'local' && store.stream.localFile?.mediaVersion === view.mediaVersion
        ? store.stream.localFile
        : null;
    if (view.format === 'local' && !localFile) {
      // Tab reloaded (or UbuPlayer was disabled) while server held local delivery: omit mediaUrl so the player stays idle until applyState resets delivery to auto.
      return { ...view, mediaUrl: undefined };
    }
    if (!localFile && !sidecar) return view;
    const serverSubs = (view.tracks?.subtitles || []).map(s =>
      localFile && s.delivery === 'burn' ? { ...s, available: false } : s,
    );
    const embeddedSubs = localFile
      ? (localFile.probed.subtitleTracks || []).map(s => ({
          ...s,
          title: [s.title, 'Local file'].filter(Boolean).join(' · '),
        }))
      : [];
    const sidecarSub = sidecar
      ? [
          {
            id: 'local-sidecar',
            codec: sidecar.spec.format,
            delivery: sidecar.spec.format,
            language: 'und',
            languageName: 'Local file',
            title: sidecar.name,
            available: true,
          },
        ]
      : [];
    const mergedSubs = [...sidecarSub, ...embeddedSubs, ...serverSubs];
    const audioRows = localFile ? localFile.probed.audioTracks || [] : view.tracks?.audio || [];
    const activeAudioId = localFile ? localFile.audioId || audioRows[0]?.id : view.tracks?.audioId;
    const activeSubId =
      localFile?.subtitleId === 'off'
        ? undefined
        : localFile?.subtitleId && mergedSubs.some(s => s.id === localFile.subtitleId)
          ? localFile.subtitleId
          : sidecar?.selected
            ? 'local-sidecar'
            : view.tracks?.subtitleId;
    const activeAudio = audioRows.find(a => a.id === activeAudioId);
    const localSubtitleKey =
      activeSubId === 'local-sidecar' && sidecar
        ? sidecar.spec.key
        : activeSubId && String(activeSubId).startsWith('local-s-') && localFile
          ? `${localFile.key}:${activeSubId}`
          : undefined;
    const enriched = {
      ...view,
      ...(localFile
        ? {
            mediaUrl: localFile.key,
            localFileName: localFile.name,
            chapters: view.chapters?.length ? view.chapters : localFile.probed.chapters || [],
            videoCodec: localFile.probed.video?.codec || view.videoCodec,
            audioCodec: activeAudio?.codec || view.audioCodec,
            deliveryInfo: {
              ...view.deliveryInfo,
              format: 'local',
              reason: 'local-file',
              videoCodec: localFile.probed.video?.codec,
              audioCodec: activeAudio?.codec,
              width: localFile.probed.video?.width,
              height: localFile.probed.video?.height,
              hdr: !!localFile.probed.video?.hdr,
              hdrKind: localFile.probed.video?.hdrKind || 'sdr',
            },
          }
        : {}),
      ...(localSubtitleKey || localFile?.subtitleId === 'off' ? { subtitleUrl: undefined, localSubtitleKey } : {}),
      tracks: {
        audio: audioRows,
        subtitles: mergedSubs,
        audioChoice: localFile ? activeAudioId || 'auto' : view.tracks?.audioChoice || 'auto',
        subtitleChoice:
          activeSubId || (localFile?.subtitleId === 'off' ? 'off' : view.tracks?.subtitleChoice || 'auto'),
        audioId: activeAudioId,
        subtitleId: activeSubId,
        subtitleOffset: view.tracks?.subtitleOffset || 0,
        subtitleDelivery: mergedSubs.find(s => s.id === activeSubId)?.delivery || view.tracks?.subtitleDelivery,
        subtitleMode: localFile ? 'auto' : view.tracks?.subtitleMode || 'auto',
        subtitleError: localSubtitleKey ? undefined : view.tracks?.subtitleError,
      },
    };
    roomTracks.set(enriched.tracks, { tracks: view.tracks, subtitleUrl: view.subtitleUrl });
    return enriched;
  }
  /**
   * When a video loads, this browser may already have it: the file this tab uploaded, or a
   * download. Playing that copy spares the server streaming the video back here. The file
   * this tab uploaded comes first: it is the original and needs no folder permission. "Use
   * room stream" opts out for the video. A room already delivering locally to this browser
   * without a file here (after a reload, say) goes back to the room stream.
   */
  async function attachLocalCopy(next) {
    const version = next.mediaVersion;
    const serverId = next.mediaServerId || next.queueSummary?.current?.serverId || '';
    const wanted = () =>
      store.room.state?.mediaVersion === version && store.stream.localState.optOutVersion !== version;
    const ubuAllowed = deps.canUseUbuPlayer
      ? deps.canUseUbuPlayer({ localFile: true })
      : store.identity.config?.ubuplayer !== false;
    const announce = title =>
      deps.toasts.show('local-copy-active', {
        title,
        symbol: 'check',
        duration: 5000,
        action: {
          label: 'Use room stream',
          run: () => {
            deps.toasts.dismiss('local-copy-active');
            void deps.useRoomStream?.();
          },
        },
      });
    let attached = store.stream.localFile?.mediaVersion === version;
    if (ubuAllowed && wanted() && !attached) {
      const uploaded = deps.roomUploadsUI?.localFile?.(serverId, next.mediaId);
      if (uploaded) {
        attached = await deps.attachLocalCopy(uploaded, version, { origin: 'upload' });
        if (attached && wanted()) announce('Playing the file you uploaded');
      }
      const personal = deps.direct?.localForEntry(next.queueSummary?.current?.id);
      if (!attached && wanted() && personal)
        attached = await deps.attachLocalCopy(personal, version, { origin: 'picked' });
      if (!attached && wanted() && next.deliveryInfo?.originalTag && deps.downloads?.roomCopy) {
        await deps.downloads.init?.();
        const rec = wanted() && deps.downloads.roomCopy(serverId, next.mediaId, next.deliveryInfo).ready;
        const originalTag = next.deliveryInfo.originalTag;
        const label =
          rec && (rec.kind === 'converted' ? rec.qualityLabel || rec.quality || 'Converted copy' : 'Original');
        const opened = rec ? await deps.downloads.openFile(rec) : {};
        if (opened.file && opened.file.size === rec.size && wanted()) {
          attached = await deps.attachLocalCopy(opened.file, version, { origin: 'download', label, originalTag });
          if (attached && wanted()) announce('Playing from your download');
        } else if (opened.needsPermission && wanted()) {
          deps.toasts.show('local-download-permission', {
            title: 'Allow folder access to play your download locally',
            symbol: 'folder',
            duration: 12000,
            action: {
              label: 'Allow',
              run: async () => {
                deps.toasts.dismiss('local-download-permission');
                const permission = await deps.downloads.requestFolderPermission('read', rec);
                if (permission !== 'granted' || !wanted()) return;
                const retry = await deps.downloads.openFile(rec);
                if (retry.file && retry.file.size === rec.size && wanted())
                  await deps.attachLocalCopy(retry.file, version, { origin: 'download', label, originalTag });
              },
            },
          });
        }
      }
    }
    if (
      next.format === 'local' &&
      !next.mediaUrl &&
      store.room.state?.mediaVersion === version &&
      store.stream.localFile?.mediaVersion !== version
    )
      void deps
        .execute({ action: 'media.delivery.set', args: { mode: 'auto', mediaVersion: version } })
        .catch(() => {});
  }

  function applyState(next, local = false) {
    // A local rerender (for example, removing a sidecar subtitle) does not
    // confirm access or end the grace period on a disconnected socket.
    const wasExtended = !local && store.connection.disconnectExtended;
    const resumed = !local && store.connection.reconnecting;
    if (!local) {
      if (next.id !== store.room.selected) return;
      next = deps.fallbackPlayback.receive(next, resumed);
      deps.roomShare?.syncInvite(next);
      deps.time.clearTimeout(store.connection.disconnectGraceTimer);
      store.connection.disconnectGraceTimer = undefined;
      store.connection.disconnectExtended = false;
      deps.hideDisconnectToast();
      store.connection.reconnecting = false;
      store.room.receivedAt = deps.time.mono();
    }
    next = enrichLocalView(next);
    store.player.sync.transition(next);
    deps.diagnostics.state(next);
    recordSyncSpread(next.syncSpread);
    const grantRebuild = deps.rebuildExpiredGrant(next, local);
    const { mediaChanged, seamless, changed } = uburoomPlayback.streamChange(
      store.stream,
      store.room.state,
      next,
      grantRebuild,
    );
    const hold = store.stream.heldStream;
    const rollback = hold?.returned && next.mediaUrl !== hold.next.mediaUrl;
    const ready = local && store.stream.preparedStream?.url === next.mediaUrl && store.stream.preparedStream;
    const promoted = changed && !mediaChanged && ready?.promoted;
    const handoff =
      changed &&
      !mediaChanged &&
      !grantRebuild &&
      (!local || ready?.prepared) &&
      !resumed &&
      (!hold || rollback) &&
      !store.player.playbackError &&
      !store.player.sync.timelinePending &&
      store.room.seekPendingValue === undefined &&
      planHlsHandoff(
        store.stream.hls,
        deps.video,
        ready?.original || hold?.original || store.room.state,
        next,
        rollback,
        ready?.prepared,
      );
    let released = false;
    if (hold && handoff) {
      // The returning stream can load its own anchor while the old buffer
      // plays. A second hidden player would decode that same stream twice.
      deps.finishHeldStream('rollback');
    } else if (hold) {
      const held = hold.next;
      if (
        next.id === held.id &&
        next.mediaVersion === held.mediaVersion &&
        next.readinessVersion === held.readinessVersion &&
        next.state?.paused === store.room.state?.state?.paused
      ) {
        const replaced = next.mediaUrl !== held.mediaUrl;
        hold.next = next;
        if (store.room.state) {
          store.room.state = {
            ...next,
            format: store.room.state.format,
            container: store.room.state.container,
            quality: store.room.state.quality,
            videoCodec: store.room.state.videoCodec,
            audioCodec: store.room.state.audioCodec,
            compatible: store.room.state.compatible,
            streamVersion: store.room.state.streamVersion,
            mediaUrl: store.room.state.mediaUrl,
            directHls: store.room.state.directHls,
            directDelivery: store.room.state.directDelivery,
            deliveryInfo: store.room.state.deliveryInfo,
          };
        }
        if (replaced) deps.prepareHeldStream(hold);
        return;
      }
      // Someone seeked, paused or changed the video, so the new stream is needed now.
      deps.dropHeldStream();
      released = true;
    }
    // Only a timeline nobody changed may keep the old stream playing; a pause or seek, or a
    // hold just released for one, applies to the player now.
    if (
      !released &&
      !local &&
      changed &&
      !grantRebuild &&
      !mediaChanged &&
      !handoff &&
      !handoffPending(store.stream.hls) &&
      next.state?.paused === store.room.state?.state?.paused &&
      deps.canHoldStream(next)
    )
      return void deps.holdStream(next);
    const qualityContextChanged =
      !!store.room.state &&
      (store.room.state.mediaVersion !== next.mediaVersion ||
        store.room.state.streamVersion !== next.streamVersion ||
        store.room.state.id !== next.id ||
        store.room.state.epoch !== next.epoch);
    const preserveChoppiness =
      !!store.room.state &&
      store.room.state.id === next.id &&
      store.room.state.mediaVersion === next.mediaVersion &&
      !!next.mediaUrl;
    if (qualityContextChanged && (!changed || handoff || promoted)) {
      deps.resetSyncQuality();
      deps.choppyDetector.interrupt();
      store.player.capabilityProbeVersion++;
      store.player.capabilityProbeKey = undefined;
    }
    if (store.room.seekPendingValue !== undefined && (changed || next.id !== store.room.selected)) {
      store.room.seekPendingValue = undefined;
      store.room.seekPendingUntil = 0;
      store.room.seekPendingToken = (store.room.seekPendingToken || 0) + 1;
    }
    const previousTarget = store.room.state ? deps.expected() : undefined,
      previousRevision = store.room.state?.revision,
      previousMediaVersion = store.room.state?.mediaVersion,
      previousReadinessVersion = store.room.state?.readinessVersion;
    // Return before attaching an embed: adopting a running iframe reloads it.
    if (store.player.pipWindow && (next.format === 'youtube-embed' || (!next.mediaUrl && !next.ending)))
      deps.closeDocumentPiP();
    if (store.player.trackContext && store.player.trackContext.mediaVersion !== next.mediaVersion) {
      store.player.playerUI.reset();
      $('tracks-dialog').close();
      store.player.trackContext = undefined;
    }
    if (next.canManage && next.mediaId && next.mediaVersion !== deps.videoCheck.media) {
      deps.videoCheck.media = next.mediaVersion;
      deps.videoCheck.report = undefined;
      queueMicrotask(() => void deps.loadVideoCheck());
    }
    if (store.room.state && authorityEpoch(store.room.state.epoch) !== authorityEpoch(next.epoch)) deps.dropVolume();
    store.room.state = next;
    if (!local) deps.direct?.update(next);
    if (
      !local &&
      !next.offlineLocal &&
      !next.peerRoom?.media &&
      next.mediaId &&
      next.mediaVersion &&
      next.format !== 'youtube-embed' &&
      store.stream.localState.autoCheckedVersion !== next.mediaVersion
    ) {
      store.stream.localState.autoCheckedVersion = next.mediaVersion;
      void attachLocalCopy(next);
    }
    if (store.room.selected) deps.syncRoomUrl(store.room.selected, next.slug);
    unavailableToasts(next.unavailableMedia);
    deps.renderProviderNotice(next.providerNotice);
    if (store.player.playerUI.settingsOpen())
      store.player.trackContext = { mediaVersion: next.mediaVersion, streamVersion: next.streamVersion };
    if (seamless) {
      store.stream.mediaSource = next.mediaUrl;
      store.stream.av1.switchStream(next.mediaUrl);
    }
    if (changed) {
      const buildUbuSource = (view, existingPlayer) => {
        if (!view.mediaUrl) return null;
        if (view.format === 'local') {
          const canUbu = deps.canUseUbuPlayer
            ? deps.canUseUbuPlayer({ localFile: true })
            : store.identity.config?.ubuplayer !== false;
          if (!canUbu || store.stream.localFile?.mediaVersion !== view.mediaVersion) return null;
          const localFile = store.stream.localFile;
          const prepared = existingPlayer ? null : localFile.prepared || null;
          if (!existingPlayer) localFile.prepared = null;
          const audioChain = deps.ensureAudioProcessingInput?.();
          const wantHdr = uburoomPlayback.supportsHdrDisplay(undefined, hdrMode());
          return {
            prepared,
            input: { file: localFile.file, reader: localFile.reader, prepared },
            onError: (message, error) => {
              if (view.peerRoom?.media && error?.kind === 'codec-unsupported')
                return deps.direct.unsupported(localFile, message);
              store.player.playbackError = message;
              deps.toasts.show('local-file-error', {
                type: 'error',
                title: 'Local file playback stopped',
                hint: message,
                symbol: 'alert-triangle',
                persistent: true,
                action: {
                  label: 'Use room stream',
                  run: () => {
                    deps.toasts.dismiss('local-file-error');
                    void deps.useRoomStream?.();
                  },
                },
              });
            },
            options: {
              duration: localFile.probed.duration || view.state?.duration,
              volume: (view.state?.volume ?? store.preferences.playerPreferences?.volume ?? 100) / 100,
              muted: Boolean(view.state?.muted ?? store.preferences.playerPreferences?.muted),
              targetHdr: wantHdr,
              peakDetect: store.preferences.playerPreferences?.videoTonemap !== 'static',
              debandMode: store.preferences.playerPreferences?.videoDeband || 'auto',
              scalingMode: store.preferences.playerPreferences?.videoScaling || 'high',
              bufferPreset: store.preferences.playerPreferences?.ubuplayerBuffer || 'auto',
              audioContext: audioChain?.audioContext,
              audioDestination: audioChain?.destination,
              downstreamAudioLatencySec: audioChain?.downstreamAudioLatencySec || 0,
              audioId: view.tracks?.audioId,
              serverAudioIds: undefined,
              audioMode: store.preferences.playerPreferences?.audioMode || 'normal',
              audioOutput: store.preferences.playerPreferences?.audioOutput || 'auto',
              onAudioStateChange: () => {
                deps.applyAudioMode?.();
                deps.renderTracks?.();
              },
              subtitleId: String(view.tracks?.subtitleId || '').startsWith('local-s-') ? view.tracks.subtitleId : null,
              ...embeddedSubtitleOptions({
                getCaptions: () => deps.captions,
                key: id => `${localFile.key}:${id}`,
                isCurrent: () => store.stream.localFile === localFile,
              }),
            },
          };
        }
        if (view.format === 'file') {
          const canUseUbu =
            (deps.canUseUbuPlayer ? deps.canUseUbuPlayer() : uburoomPlayback.supportsUbuPlayer()) &&
            store.stream.ubuplayerFailed !== view.mediaVersion;
          const canGpuTonemap =
            canUseUbu && (deps.canGpuTonemap ? deps.canGpuTonemap() : uburoomPlayback.supportsGpuTonemap());
          const ubuCaps = { ubuplayer: canUseUbu, gpuTonemap: canGpuTonemap };
          if (
            !canUseUbu ||
            uburoomPlayback.needsCompatible(
              view,
              type => deps.video.canPlayType(type),
              undefined,
              hdrMode(),
              ubuCaps,
            ) ||
            !uburoomPlayback.needsUbuPlayer(view, type => deps.video.canPlayType(type), undefined, hdrMode(), ubuCaps)
          ) {
            return null;
          }
          const audioChain = deps.ensureAudioProcessingInput?.();
          const wantHdr = uburoomPlayback.supportsHdrDisplay(undefined, hdrMode());
          const serverId = view.mediaServerId || view.queueSummary?.current?.serverId || '';
          const mediaId = view.mediaId || '';
          const buildReader = signal => {
            const http = new HttpRangeReader(view.mediaUrl, {
              direct: !!view.directDelivery,
              fileSize: view.deliveryInfo?.fileSize,
              duration: view.state?.duration,
              signal,
            });
            if (store.stream.localState.optOutVersion === view.mediaVersion) return http;
            const ranges = deps.downloads?.roomCopy?.(serverId, mediaId, view.deliveryInfo).ranges;
            return ranges
              ? new HybridRangeReader({ ...ranges, fileSize: view.deliveryInfo.fileSize, fallback: http })
              : http;
          };
          return {
            buildReader,
            input: {
              url: view.mediaUrl,
              direct: !!view.directDelivery,
              fileSize: view.deliveryInfo?.fileSize,
            },
            onError: (message, error, playerRef) => {
              if (store.stream.ubuplayer !== playerRef || store.room.selected !== view.id) return;
              if (error?.kind === 'direct-failed') {
                void deps.proxyDirectFile();
                return;
              }
              if (error?.kind === 'grant-expired') {
                deps.recoverGrant(playerRef, 'ubuplayer');
                return;
              }
              store.stream.ubuplayerFailed = view.mediaVersion;
              void deps.compatibleFallback(message, error?.kind !== 'codec-unsupported');
            },
            options: {
              duration: view.state?.duration,
              volume: (view.state?.volume ?? store.preferences.playerPreferences?.volume ?? 100) / 100,
              muted: Boolean(view.state?.muted ?? store.preferences.playerPreferences?.muted),
              targetHdr: wantHdr,
              peakDetect: store.preferences.playerPreferences?.videoTonemap !== 'static',
              debandMode: store.preferences.playerPreferences?.videoDeband || 'auto',
              scalingMode: store.preferences.playerPreferences?.videoScaling || 'high',
              bufferPreset: store.preferences.playerPreferences?.ubuplayerBuffer || 'auto',
              audioContext: audioChain?.audioContext,
              audioDestination: audioChain?.destination,
              downstreamAudioLatencySec: audioChain?.downstreamAudioLatencySec || 0,
              audioId: view.tracks?.audioId,
              subtitleId: null,
              audioMode: store.preferences.playerPreferences?.audioMode || 'normal',
              audioOutput: store.preferences.playerPreferences?.audioOutput || 'auto',
              onAudioStateChange: () => {
                deps.applyAudioMode?.();
                deps.renderTracks?.();
              },
              serverAudioIds: (view.tracks?.audio || []).map(a => a.id),
            },
          };
        }
        return null;
      };

      const activeUbu = store.stream.ubuplayer && !store.stream.ubuplayer.destroyed ? store.stream.ubuplayer : null;
      const inPlaceUbu = activeUbu ? buildUbuSource(next, activeUbu) : null;
      if (activeUbu && inPlaceUbu) {
        // Plug-and-play source swap: keep Worker, libav WASM, GPU renderer, and AudioWorklet alive.
        store.stream.mediaVersion = next.mediaVersion;
        store.stream.mediaSource = next.mediaUrl;
        store.player.sync.reset();
        deps.resetSyncQuality();
        store.player.observing = false;
        store.player.observationBreak++;
        store.player.playerWaiting = false;
        if (mediaChanged) {
          deps.captions.reset();
          store.player.trackActionError = '';
          deps.setSubtitleLoading(false);
          deps.toasts.dismiss('subtitle-error');
          store.player.subtitleErrorNotice = undefined;
        }
        renderStageMode();
        const swapInput = inPlaceUbu.buildReader
          ? { ...inPlaceUbu.input, readerFactory: inPlaceUbu.buildReader }
          : inPlaceUbu.input;
        const swap = activeUbu.setSource(swapInput, inPlaceUbu.options, (message, error) =>
          inPlaceUbu.onError(message, error, activeUbu),
        );
        const sourceGen = activeUbu.sourceGen;
        void swap.catch(err => activeUbu.fail(err, sourceGen));
        deps.restartFrameWatch();
      } else {
        if (handoff || promoted) {
          deps.resetHlsRecovery();
        } else {
          if (!mediaChanged) deps.holdLastFrame();
          else if (previousMediaVersion !== next.mediaVersion) deps.releaseLastFrame?.();
          deps.clearPlayer('state-change', !mediaChanged, preserveChoppiness);
        }
        store.stream.mediaVersion = next.mediaVersion;
        store.stream.mediaSource = next.mediaUrl;
        if (next.mediaUrl) {
          renderStageMode();
          const freshUbu = buildUbuSource(next, null);
          if (next.format === 'youtube-embed') {
            deps.youtube.attach(next);
          } else if (freshUbu) {
            try {
              const decoder = deps.surface.attachUbuPlayer(canvas => {
                let player;
                const input = freshUbu.buildReader
                  ? { ...freshUbu.input, readerFactory: freshUbu.buildReader }
                  : freshUbu.input;
                player = new UbuPlayer(
                  canvas,
                  input,
                  deps.expected,
                  (message, error) => freshUbu.onError(message, error, player),
                  freshUbu.options,
                );
                return player;
              });
              store.stream.ubuplayer = decoder;
            } finally {
              freshUbu.prepared?.dispose?.();
            }
            deps.watchFrames();
          } else if (next.format !== 'local') {
            const canUseUbu =
              (deps.canUseUbuPlayer ? deps.canUseUbuPlayer() : uburoomPlayback.supportsUbuPlayer()) &&
              store.stream.ubuplayerFailed !== next.mediaVersion;
            const canGpuTonemap =
              canUseUbu && (deps.canGpuTonemap ? deps.canGpuTonemap() : uburoomPlayback.supportsGpuTonemap());
            const ubuCaps = { ubuplayer: canUseUbu, gpuTonemap: canGpuTonemap };
            if (
              (next.format === 'file' &&
                uburoomPlayback.needsCompatible(
                  next,
                  type => deps.video.canPlayType(type),
                  undefined,
                  hdrMode(),
                  ubuCaps,
                )) ||
              (next.format === 'hls' &&
                uburoomPlayback.needsVideoConversion(next, type => deps.video.canPlayType(type), undefined, hdrMode()))
            ) {
              const videoUnsupported = uburoomPlayback.needsVideoConversion(
                next,
                type => deps.video.canPlayType(type),
                undefined,
                hdrMode(),
                next.format === 'file' ? ubuCaps : false,
              );
              const reason =
                next.hdrKind === 'dovi-p5' && videoUnsupported
                  ? 'Dolby Vision Profile 5 is not supported directly by this browser.'
                  : next.hdr && videoUnsupported && hdrMode() === 'sdr'
                    ? 'SDR chosen in Player settings; converting HDR to SDR.'
                    : next.hdr && videoUnsupported && !uburoomPlayback.supportsHdrDisplay(undefined, hdrMode())
                      ? 'HDR Original requires an HDR display; converting to SDR.'
                      : 'The browser does not support the original codecs.';
              queueMicrotask(() => {
                if (store.room.state === next) void deps.compatibleFallback(reason, !videoUnsupported);
              });
            } else if (uburoomPlayback.localFormat(next.format)) {
              // With no other codec to try, giving up ends playback, so ride out a slow
              // or briefly unavailable source for about 40 seconds instead of 7.
              const alternatives = uburoomPlayback.fallbackCodecs(
                store.identity.config.localFormats || ['av1'],
                new Set([next.format]),
                mime => typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(mime),
              );
              try {
                const decoder = new uburoomAV1(
                  deps.video,
                  next.mediaUrl,
                  deps.expected,
                  (message, error) => {
                    if (store.stream.av1 !== decoder) return;
                    if (error?.kind === 'grant-expired') {
                      deps.recoverGrant(decoder, 'av1');
                      return;
                    }
                    void deps.compatibleFallback(message, false, error?.kind);
                  },
                  alternatives.length ? 3 : 8,
                  {
                    cache:
                      store.stream.preparedStream?.url === next.mediaUrl
                        ? store.stream.preparedStream.cache
                        : undefined,
                  },
                );
                store.stream.av1 = decoder;
                store.stream.preparedStream = undefined;
              } catch (error) {
                void deps.compatibleFallback('Converted WebM transport unavailable: ' + error.message);
              }
            } else if (next.format === 'hls' && typeof Hls === 'undefined') {
              store.stream.mediaVersion = store.stream.mediaSource = undefined;
              void deps
                .ensureHls()
                .then(() => {
                  if (store.room.state === next) applyState(next, true);
                })
                .catch(error => deps.fail(error.message));
            } else if (next.format === 'hls' && Hls.isSupported()) {
              if (!handoff && !promoted) store.player.sync.prepare({ timeline: true });
              const cache =
                store.stream.preparedStream?.url === next.mediaUrl ? store.stream.preparedStream.cache : undefined;
              store.stream.preparedStream = undefined;
              const client = (store.stream.hls = promoted || new Hls(deps.hlsClientConfig(next, cache)));
              client.on(Hls.Events.ERROR, (_, data) => deps.handleHlsError(client, data));
              client.on(Hls.Events.LEVEL_LOADED, (_, data) => {
                if (store.stream.hls !== client) return;
                const level = client.levels[data.level];
                // Only declared output metadata, never source dimensions or a guessed
                // profile/frame rate. Single media playlists commonly lack these.
                void deps.probePlaybackCapabilities(
                  {
                    type: 'media-source',
                    video: {
                      contentType: `video/mp4; codecs="${level?.videoCodec || ''}"`,
                      width: level?.width,
                      height: level?.height,
                      bitrate: level?.bitrate,
                      framerate: level?.frameRate,
                    },
                  },
                  client,
                );
              });
              // Finish appending the anchor without requesting segment one before
              // the target seek; aborting that speculative load adds recovery noise.
              client.on(Hls.Events.FRAG_LOADED, () => {
                if (store.stream.hls === client && store.player.sync.timelinePending) client.pauseBuffering();
              });
              client.on(Hls.Events.FRAG_BUFFERED, (_, data) => deps.handleHlsFragmentBuffered(client, data.frag));
              client.on(Hls.Events.BUFFER_FLUSHING, (_, data) => {
                if (store.stream.hls === client)
                  deps.diagnosticSample('hls-buffer-flushing', { target: data.startOffset, position: data.endOffset });
              });
              if (handoff) {
                beginHlsHandoff(handoff, client, next.mediaUrl, () => {
                  // Rebuild only the still-current delivery. A later choice owns its own player.
                  queueMicrotask(() => {
                    if (
                      store.stream.hls !== client ||
                      store.stream.heldStream ||
                      store.room.state?.mediaUrl !== next.mediaUrl
                    )
                      return;
                    store.stream.mediaSource = undefined;
                    applyState(store.room.state, true);
                  });
                });
              } else if (!promoted) {
                client.loadSource(next.mediaUrl);
                client.attachMedia(deps.video);
              }
              if (next.directHls)
                store.stream.directStartupTimer = deps.time.setTimeout(() => {
                  if (
                    store.stream.hls === client &&
                    store.room.state?.streamVersion === next.streamVersion &&
                    deps.video.readyState < 2
                  )
                    void deps.proxyDirectFile();
                }, 12000);
            } else if (next.directHls)
              queueMicrotask(() => {
                if (store.room.state === next) void deps.proxyDirectFile();
              });
            else if (next.directDelivery) {
              deps.watchFrames();
              void deps.attachDirectFile(next);
            } else if (!String(next.mediaUrl).startsWith('local:')) {
              deps.watchFrames();
              deps.video.removeAttribute('crossorigin');
              deps.video.src = next.mediaUrl;
            }
            if (!store.stream.ubuplayer && (uburoomPlayback.localFormat(next.format) || next.format === 'hls')) {
              deps.watchFrames();
            }
            if (next.format === 'file' && !store.stream.ubuplayer)
              void deps.probePlaybackCapabilities({ type: 'file' });
          }
        }
      }
    }
    const nextTarget = deps.expected();
    const sharedSeekRequested =
      !changed &&
      !store.player.sync.timelinePending &&
      ((next.readinessVersion !== undefined &&
        next.readinessVersion !== previousReadinessVersion &&
        !next.readiness?.buffering) ||
        (previousTarget !== undefined && Math.abs(nextTarget - previousTarget) > 1.5));
    if (
      !changed &&
      !sharedSeekRequested &&
      previousRevision !== undefined &&
      previousRevision !== next.revision &&
      previousTarget !== undefined &&
      nextTarget !== undefined &&
      Math.abs(nextTarget - previousTarget) > 0.65
    )
      store.player.sync.sharedSeek();
    if (sharedSeekRequested) {
      deps.choppyDetector.interrupt();
      store.player.sync.sharedSeek();
      const position = hlsTarget(store.stream.hls, nextTarget);
      if (
        store.stream.hls &&
        (store.player.sync.preparationUntil || uburoomPlayback.bufferedAhead(deps.video.buffered, position) <= 0.05)
      ) {
        if (store.stream.hls.refreshRetryFragment) deps.cancelDeferredHlsRefresh(store.stream.hls);
        store.stream.hls.startLoad(position);
      } else {
        deps.restartHlsForSeek(position);
      }
    } else if (wasExtended && !changed && store.stream.hls) {
      store.stream.hls.startLoad(hlsTarget(store.stream.hls, nextTarget));
    }
    if (!changed && store.stream.ubuplayer && next.tracks?.audioId) {
      store.stream.ubuplayer.selectAudio(next.tracks.audioId);
    }
    deps.captions.update(next);
    queueMicrotask(() => {
      if (store.room.state === next) void deps.restorePlayerSubtitles(next);
    });
    if (next.mediaError) store.player.playbackError = next.mediaError;
    const isIdle = !next.mediaUrl;
    renderStageMode();
    $('title').textContent = isIdle ? next.roomName || 'Room' : next.title;
    $('details').textContent = isIdle ? '' : next.subtitle;
    $('viewers').textContent =
      (next.night?.state === 'active' && next.mediaId ? next.night.title + ' · ' : '') +
      next.viewers +
      (next.viewers === 1 ? ' viewer' : ' viewers');
    $('viewers').title = (next.roomName ? next.roomName + ' · ' : '') + 'Live controller: ' + next.hostName;
    if (!next.peerRoom?.media || mediaChanged || !$('stage').classList.contains('direct-unsupported'))
      $('empty-title').textContent = next.peerRoom?.media ? next.title : idleText(next).title;
    // The peer transfer renderer owns the progress hint between room updates.
    if (!next.peerRoom?.media) $('empty-hint').textContent = idleText(next).hint;
    else if (mediaChanged) $('empty-hint').textContent = '';
    $('empty-browse').hidden = !isIdle || !next.canBrowse;
    if (!$('empty-stage').classList.contains('night-stage')) renderBrowseWeight();
    if ($('empty-share')) {
      $('empty-share').hidden = !isIdle || !(next.invite || next.serverLink);
      const shareLabel = next.serverLink ? 'Copy link' : 'Invite';
      if ($('empty-share').lastChild?.textContent !== shareLabel) $('empty-share').lastChild.textContent = shareLabel;
    }
    $('close-room').hidden = false;
    $('close-room').disabled = false;
    $('timeline').max = next.durationUnknown ? 100 : next.state.duration || 60;
    $('duration').textContent = next.durationUnknown ? '--:--' : deps.clock(next.state.duration);
    const chaptersSelect = $('chapters');
    if (chaptersSelect) {
      const chapters = next.chapters || [];
      chaptersSelect.disabled = !chapters.length;
      const existingOpts = [...chaptersSelect.options];
      for (let i = existingOpts.length - 1; i >= chapters.length; i--) existingOpts[i].remove();
      chapters.forEach((ch, i) => {
        const opt = chaptersSelect.options[i] || document.createElement('option');
        const val = String(ch.startTime);
        if (opt.value !== val) opt.value = val;
        if (opt.textContent !== ch.title) opt.textContent = ch.title;
        const end = ch.endTime || next.state.duration || ch.startTime;
        const caption = deps.clock(ch.startTime) + ' – ' + deps.clock(end);
        if (opt.dataset.caption !== caption) opt.dataset.caption = caption;
        if (!opt.parentNode) chaptersSelect.append(opt);
      });
    }
    showQualityNotice(next.qualityNotice || '');
    deps.renderMediaInformation(next);
    const maximum = !next.fallbackActive && uburoomPlayback.convertedOriginal(next);
    const maxMbps =
      maximum && next.deliveryInfo?.bitrateCeiling > 0 ? Math.round(next.deliveryInfo.bitrateCeiling / 1000) : null;
    const choices = (next.qualities || uburoom.QUALITIES).map(q =>
      maximum && q.id === 'direct'
        ? { ...q, label: maxMbps ? 'Maximum · ' + maxMbps + ' Mbps' : q.label.replace(/^Original/, 'Maximum') }
        : q,
    );
    const isLocalFile = next.format === 'local';
    $('quality-detail').textContent = isLocalFile
      ? 'Picking a quality switches back to the room stream.'
      : next.fallbackActive
        ? 'Using fallback · ' + next.fallbackStream.height + 'p · ' + next.fallbackStream.bitrate + ' Mbps'
        : maximum
          ? 'Converted to ' +
            (next.deliveryInfo.videoCodec || 'another format').toUpperCase() +
            ' at the highest quality available.'
          : '';
    $('quality-detail').hidden = !isLocalFile && !maximum && !next.fallbackActive;
    const qualitySelect = $('quality');
    qualitySelect.disabled = isLocalFile || !next.mediaId || next.format === 'youtube-embed';
    if (
      JSON.stringify([...qualitySelect.options].map(o => [o.value, o.textContent])) !==
      JSON.stringify(choices.map(q => [q.id, q.label]))
    ) {
      const previous = qualitySelect.value;
      const existingById = new Map([...qualitySelect.options].map(o => [o.value, o]));
      for (const [id, opt] of existingById) {
        if (!choices.some(q => q.id === id)) opt.remove();
      }
      let cursor = qualitySelect.firstChild;
      for (const q of choices) {
        let option = existingById.get(q.id);
        if (!option) {
          option = document.createElement('option');
          option.value = q.id;
        }
        if (option.textContent !== q.label) option.textContent = q.label;
        if (option !== cursor) qualitySelect.insertBefore(option, cursor);
        cursor = option.nextSibling;
      }
      if (choices.some(q => q.id === previous)) qualitySelect.value = previous;
    }
    if (
      next.mediaUrl &&
      !store.room.pending &&
      !store.stream.qualityPending &&
      qualitySelect.ownerDocument.activeElement !== qualitySelect
    )
      qualitySelect.value = uburoom.qualityId(next.quality);
    deps.renderBrowsing();
    document.title = next.title + ' · uburoom';
    if (store.player.pipWindow) store.player.pipWindow.document.title = document.title;
    renderVisibility();
    deps.renderTransport();
    deps.updatePipVisibility?.();
    if (resumed) {
      deps.queueUI.restorePosition();
      deps.diagnostics.record('control-reconnected', {
        connectionId: store.connection.transport?.connectionId,
        connectionAttempt: store.connection.transport?.connectionAttempt,
      });
    }
    store.player.observing = !!next.mediaUrl;
    void deps.syncRichPresence?.();
    void store.player.sync.synchronize();
  }
  function activityBusy() {
    return !!store.room.pending || store.connection.contactStale || store.connection.reconnecting;
  }
  function sendActivityCommand(anchor, action, args = {}) {
    return deps.execute({ action, args }).catch(error => {
      dialogError(anchor, error.message);
    });
  }
  function clearHumanCheck(checkId = store.room.state?.humanCheck?.id, anchor = $('human-check-clear')) {
    return sendActivityCommand(anchor, 'check.clear', checkId ? { checkId } : {});
  }
  function replyHumanCheck(anchor, status) {
    const checkId = store.room.state?.humanCheck?.id;
    if (checkId) return sendActivityCommand(anchor, 'check.reply', { status, checkId });
  }
  function setActivityText(id, value) {
    const element = $(id);
    if (element.textContent !== value) element.textContent = value;
  }
  /**
   * The ready check's card on the video, in the same place and style as the room's other readiness
   * choices (which take precedence over it). Viewers answer here; people who can play start or cancel here.
   */
  function renderHumanCheckCard(state, check) {
    const readyButton = $('human-check-ready');
    const holdButton = $('human-check-hold');
    const playButton = $('human-check-play');
    const clearButton = $('human-check-clear');
    const selfId = state.actorId || store.identity.me?.account?.id || store.identity.me?.userId;
    const admitted = (Array.isArray(state.participants) ? state.participants : []).filter(
      person => person.present && !person.pending,
    );
    const answers = check.answers && typeof check.answers === 'object' ? check.answers : {};
    const ready = admitted.filter(person => answers[person.id] === 'ready');
    const holding = admitted.filter(person => answers[person.id] === 'hold');
    const waiting = admitted.filter(person => !answers[person.id]);
    const names = people => people.map(person => person.name).join(', ');
    const everyone = admitted.length > 0 && ready.length === admitted.length;
    const myAnswer = selfId ? answers[selfId] : undefined;
    const answering = admitted.some(person => person.id === selfId) && check.askedBy !== selfId;
    const busy = activityBusy();
    setActivityText('human-check-prompt-title', everyone ? 'Everyone is ready' : 'Ready to play?');
    setActivityText(
      'human-check-prompt-meta',
      [
        ready.length + ' of ' + admitted.length + ' ready',
        holding.length ? names(holding) + (holding.length === 1 ? ' needs' : ' need') + ' a moment' : '',
        waiting.length ? 'Waiting for ' + names(waiting) : '',
        check.askedByName ? 'Asked by ' + check.askedByName : '',
      ]
        .filter(Boolean)
        .join(' · '),
    );
    readyButton.hidden = holdButton.hidden = !answering;
    readyButton.disabled = holdButton.disabled = busy;
    readyButton.setAttribute('aria-pressed', String(myAnswer === 'ready'));
    holdButton.setAttribute('aria-pressed', String(myAnswer === 'hold'));
    // Play never starts by itself: whoever can play chooses when, as with the other readiness choices.
    playButton.hidden = !state.canCheck || !state.canPlayback || !state.mediaUrl || !state.state?.paused;
    playButton.disabled = busy || !!state.waitingForReady;
    clearButton.hidden = !state.canCheck;
    clearButton.disabled = busy;
  }
  function renderBreakCard(state, brk) {
    const now = deps.time.serverNow();
    const selfId = state.actorId || store.identity.me?.account?.id || store.identity.me?.userId;
    const admitted = (Array.isArray(state.participants) ? state.participants : []).filter(
      person => person.present && !person.pending,
    );
    const answers = brk.answers && typeof brk.answers === 'object' ? brk.answers : {};
    const ready = admitted.filter(person => answers[person.id] === 'ready');
    const holding = admitted.filter(person => answers[person.id] === 'hold');
    const myAnswer = selfId ? answers[selfId] : undefined;
    const busy = activityBusy();
    const fmt = ms => {
      const s = Math.max(0, Math.ceil(ms / 1000));
      return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    };
    let title = 'Intermission';
    if (now !== undefined && brk.resumingAt > now) {
      const secs = Math.max(1, Math.ceil((brk.resumingAt - now) / 1000));
      title = `Resuming in ${secs}s…`;
    } else if (now !== undefined) {
      title = brk.breakEndsAt > now ? `Intermission · back in ${fmt(brk.breakEndsAt - now)}` : 'Ready to resume?';
    }
    setActivityText('break-card-title', title);
    setActivityText(
      'break-card-meta',
      [
        `${ready.length} of ${admitted.length} ready`,
        holding.length ? `${holding.map(p => p.name).join(', ')} need${holding.length === 1 ? 's' : ''} a moment` : '',
        brk.autoResume ? 'Auto-resume on' : '',
      ]
        .filter(Boolean)
        .join(' · '),
    );
    const readyBtn = $('break-ready');
    const holdBtn = $('break-hold');
    const resumeBtn = $('break-resume');
    const extendBtn = $('break-extend');
    const endBtn = $('break-end');
    readyBtn.disabled = holdBtn.disabled = busy;
    readyBtn.setAttribute('aria-pressed', String(myAnswer === 'ready'));
    holdBtn.setAttribute('aria-pressed', String(myAnswer === 'hold'));
    const canManage = !!brk.can?.play || !!state.canCheck;
    resumeBtn.hidden = !canManage || !state.canPlayback || !state.mediaUrl;
    resumeBtn.disabled = busy;
    extendBtn.hidden = !canManage;
    extendBtn.disabled = busy;
    endBtn.hidden = !canManage;
    endBtn.disabled = busy;
  }
  let stopActivityTick;
  function syncActivityTick() {
    const hasCountdown = store.room.state?.activities?.some(
      activity =>
        (activity.kind === 'check' && activity.mode === 'break') ||
        (activity.kind === 'poll' && activity.status === 'open' && Number.isFinite(activity.closesAt)),
    );
    if (hasCountdown) {
      stopActivityTick ??= deps.every(1000, renderHumanCheckPrompt);
    } else if (stopActivityTick) {
      stopActivityTick();
      stopActivityTick = undefined;
    }
  }
  /** @type {Map<string, HTMLButtonElement>} */
  const pollTileNodes = new Map();
  const optionsEl = $('poll-card-options');
  // Mobile scrollbars disappear between gestures. Show the cue only when
  // choices extend beyond the visible list, without moving the actions.
  function updatePollScrollHint() {
    // A clipped tile border alone doesn't hide a choice.
    const last = optionsEl.lastElementChild?.querySelector('.poll-option-head');
    $('poll-scroll-hint').hidden =
      !last || last.getBoundingClientRect().bottom <= optionsEl.getBoundingClientRect().bottom + 1;
  }
  new ResizeObserver(updatePollScrollHint).observe(optionsEl);
  optionsEl.addEventListener('scroll', updatePollScrollHint, { passive: true });
  let renderedPollId = '',
    expandedVote;
  const expandPoll = $('poll-expand');
  function expandVote() {
    const poll = store.room.state?.activities?.find(a => a.kind === 'poll');
    if (!poll) return;
    expandedVote = poll.myVote;
    $('poll-card').classList.remove('poll-voted');
  }
  expandPoll.addEventListener('click', () => {
    expandVote();
    optionsEl.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
  });
  let pollTooltip;
  function hidePollTooltip(tile = pollTooltip?.tile) {
    if (!pollTooltip || pollTooltip.tile !== tile) return;
    pollTooltip.feedback.dismiss();
    pollTooltip = undefined;
  }
  function renderPollCard(state, poll) {
    const now = deps.time.serverNow();
    const closeBtn = $('poll-close-btn');
    const clearBtn = $('poll-clear-btn');
    const errorEl = $('poll-card-error');
    const total = Number(poll.totalVotes || 0);
    const fmt = ms => {
      const s = Math.max(0, Math.ceil(ms / 1000));
      return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    };
    setActivityText('poll-card-title', poll.question || 'Poll');
    const metaParts = [];
    if (poll.status === 'open') {
      metaParts.push(poll.closesAt && poll.closesAt > now ? `${fmt(poll.closesAt - now)} left` : 'Open');
    } else if (poll.status === 'tie') {
      metaParts.push(total ? 'Tie · Host picks' : 'No votes · Host picks');
    } else {
      const winner = poll.options.find(o => o.id === poll.winnerOptionId);
      metaParts.push(winner ? `Winner: ${winner.label}` : 'Closed');
      if (poll.tieBrokenBy === 'random') metaParts.push(total ? 'Random tie-break' : 'Random pick');
    }
    if (total || poll.status !== 'tie') metaParts.push(`${total} ${total === 1 ? 'vote' : 'votes'}`);
    metaParts.push(`${poll.options.length} options`);
    setActivityText('poll-card-summary', metaParts.join(' · '));

    if (errorEl) {
      setActivityText('poll-card-error', poll.actionError || '');
      errorEl.hidden = !poll.actionError;
    }

    // Preserve tile DOM nodes by option.id for the same poll so live vote updates never steal focus!
    if (renderedPollId !== poll.id) {
      hidePollTooltip();
      renderedPollId = poll.id;
      expandedVote = undefined;
      pollTileNodes.clear();
      optionsEl.replaceChildren();
      optionsEl.scrollTop = 0;
    }
    // Shrink only after the room acknowledges this viewer's vote. A
    // deliberate reopen survives other people's votes and timer updates.
    const choice = poll.options.find(option => option.id === poll.myVote);
    const compact = !!choice && poll.status === 'open' && !poll.actionError && expandedVote !== poll.myVote;
    const hadFocus = optionsEl.contains(document.activeElement);
    $('poll-card').classList.toggle('poll-voted', compact);
    if (compact) {
      setActivityText('poll-expand', 'Voted for ' + choice.label + ' · Change');
      if (hadFocus && expandPoll.getClientRects().length) expandPoll.focus({ preventScroll: true });
    }
    const canManage = !!poll.can?.close;
    const isTiePick = poll.status === 'tie' && canManage;
    for (const opt of poll.options) {
      let tile = pollTileNodes.get(opt.id);
      if (!tile) {
        tile = document.createElement('button');
        tile.type = 'button';
        tile.className = 'poll-option-tile';
        tile.dataset.optionId = opt.id;
        const bar = document.createElement('span');
        bar.className = 'poll-option-bar';
        const head = document.createElement('span');
        head.className = 'poll-option-head';
        const label = document.createElement('span');
        label.className = 'poll-option-label';
        const count = document.createElement('span');
        count.className = 'poll-option-count';
        head.append(label, count);
        tile.append(bar, head);
        const showVoters = () => {
          const names = tile.getAttribute('aria-description');
          if (!names) return;
          const feedback = uburoomPopover.show(tile, { state: 'tooltip', text: names, duration: 0 });
          if (feedback) pollTooltip = { tile, feedback };
        };
        tile.addEventListener('pointerenter', event => {
          if (event.pointerType !== 'touch') showVoters();
        });
        tile.addEventListener('pointerleave', () => {
          if (!tile.matches(':focus-visible')) hidePollTooltip(tile);
        });
        tile.addEventListener('focus', () => {
          if (tile.matches(':focus-visible')) showVoters();
        });
        tile.addEventListener('blur', () => {
          if (!tile.matches(':hover')) hidePollTooltip(tile);
        });
        tile.addEventListener('click', () => {
          if (tile.getAttribute('aria-disabled') === 'true') return;
          const active = store.room.state?.activities?.find(a => a.kind === 'poll');
          if (!active) return;
          if (active.status === 'open') {
            void sendActivityCommand(tile, 'poll.vote', { pollId: active.id, optionId: opt.id });
          } else if (active.status === 'tie' && active.can?.close && active.tiedOptionIds?.includes(opt.id)) {
            void sendActivityCommand(tile, 'poll.close', { pollId: active.id, winnerOptionId: opt.id });
          }
        });
        pollTileNodes.set(opt.id, tile);
        optionsEl.append(tile);
      }
      const list = Array.isArray(poll.voters?.[opt.id]) ? poll.voters[opt.id] : [];
      const pct = total > 0 ? Math.round((list.length / total) * 100) : 0;
      const bar = /** @type {HTMLElement} */ (tile.querySelector('.poll-option-bar'));
      const labelEl = tile.querySelector('.poll-option-label');
      const countEl = tile.querySelector('.poll-option-count');
      bar.style.width = `${pct}%`;
      if (labelEl) {
        const prefix = poll.winnerOptionId === opt.id ? '★ ' : '';
        const text = prefix + opt.label;
        if (labelEl.textContent !== text) labelEl.textContent = text;
      }
      if (countEl) {
        const countText =
          isTiePick && poll.tiedOptionIds?.includes(opt.id)
            ? total
              ? `Pick (${list.length})`
              : 'Pick'
            : `${list.length}`;
        if (countEl.textContent !== countText) countEl.textContent = countText;
      }
      const names = list.map(voter => voter.name).join(', ');
      if ((tile.getAttribute('aria-description') || '') !== names) {
        if (names) {
          tile.setAttribute('aria-description', names);
          if (pollTooltip?.tile === tile) pollTooltip.feedback.update(names);
        } else {
          tile.removeAttribute('aria-description');
          hidePollTooltip(tile);
        }
      }
      tile.classList.toggle('poll-option-winner', poll.winnerOptionId === opt.id);
      tile.setAttribute('aria-pressed', String(poll.myVote === opt.id));
      tile.setAttribute(
        'aria-disabled',
        String(
          activityBusy() ||
            poll.status === 'closed' ||
            (poll.status === 'tie' && (!isTiePick || !poll.tiedOptionIds?.includes(opt.id))),
        ),
      );
    }
    if (closeBtn) {
      closeBtn.hidden = !canManage || poll.status !== 'open';
      closeBtn.disabled = activityBusy();
    }
    if (clearBtn) {
      clearBtn.hidden = !canManage;
      clearBtn.disabled = activityBusy();
    }
  }
  function dialogError(anchor, message, placement) {
    return uburoomPopover.show(anchor, { state: 'error', text: message, placement });
  }

  function validateField(input, message) {
    input.focus();
    // Focusing an offscreen field scrolls the dialog. Show feedback after that scroll
    // so the shared popover's scroll dismissal does not hide it as soon as it opens.
    requestAnimationFrame(() => {
      if (document.activeElement !== input) return;
      const feedback = dialogError(input, message, 'bottom');
      if (feedback) input.addEventListener('input', feedback.dismiss, { once: true });
    });
  }

  async function submitRoomTool(dialog, button, command) {
    if (dialog.getAttribute('aria-busy') === 'true') return;
    dialog.setAttribute('aria-busy', 'true');
    const loading = uburoomPopover.show(button, { state: 'loading', text: 'Working…' });
    let submitted = false;
    try {
      await deps.execute(command);
      loading?.dismiss();
      submitted = true;
    } catch (error) {
      dialogError(button, error.message);
    } finally {
      dialog.removeAttribute('aria-busy');
    }
    if (submitted) uburoomDialogs.close(dialog, 'submitted');
  }

  for (const name of ['break', 'announce', 'poll']) {
    for (const action of ['cancel', 'dismiss']) {
      $(name + '-' + action).addEventListener('click', () => uburoomDialogs.close($(name + '-dialog')));
    }
  }

  function openPollDialog(prefill = undefined) {
    const dialog = $('poll-dialog');
    const questionInput = $('poll-question');
    const optionsWrap = $('poll-options-inputs');
    const onCloseGroup = $('poll-on-close-group');
    if (dialog.open) return;
    const roomId = store.room.selected;
    const fromQueue = $('poll-fill-queue');
    const fromSuggestions = $('poll-fill-suggestions');
    const maxOptions = 6;
    let draftRevision = 0;

    /** @type {Array<{label: string, media?: any}>} */
    let draftOptions =
      Array.isArray(prefill?.options) && prefill.options.length >= 2
        ? prefill.options.slice(0, maxOptions)
        : [{ label: '' }, { label: '' }];
    let durationSeconds = null;
    let onClose = 'queueNext';
    let tieRule = 'host';

    questionInput.value = prefill?.question || (draftOptions.every(o => o.media) ? 'What should we watch next?' : '');

    const syncOnCloseVisibility = () => {
      const allMedia = draftOptions.length >= 2 && draftOptions.every(o => !!o.media);
      if (onCloseGroup) onCloseGroup.hidden = !allMedia;
    };

    function addRemoveButtons() {
      if (draftOptions.length <= 2) return;
      draftOptions.forEach((_, index) => {
        const row = optionsWrap.children[index];
        if (row.querySelector('button')) return;
        row.append(
          uburoomControls.button(document, {
            icon: 'x',
            label: `Remove option ${index + 1}`,
            iconOnly: true,
            action: () => {
              draftOptions.splice(index, 1);
              renderDraftOptions();
              optionsWrap.querySelectorAll('input')[Math.min(index, draftOptions.length - 1)].focus();
            },
          }),
        );
      });
    }

    function appendOptionRow(option) {
      const row = document.createElement('div');
      row.className = 'poll-option-row';
      const input = document.createElement('input');
      input.type = 'text';
      input.maxLength = 100;
      input.autocomplete = 'off';
      input.value = option?.label || '';
      const index = optionsWrap.children.length;
      const label = () => {
        input.required = !!option;
        input.placeholder = option ? `Option ${index + 1}` : 'Type to add an option';
        input.setAttribute('aria-label', input.placeholder);
      };
      label();
      const update = event => {
        draftRevision++;
        if (option) {
          option.label = input.value;
        } else if (!event.isComposing && input.value.trim()) {
          // Promote this same input so typing, selection and focus stay in place.
          option = { label: input.value };
          draftOptions.push(option);
          label();
          addRemoveButtons();
          if (draftOptions.length < maxOptions) appendOptionRow();
          syncOnCloseVisibility();
        }
      };
      input.addEventListener('input', update);
      input.addEventListener('compositionend', update);
      row.append(input);
      optionsWrap.append(row);
    }

    function renderDraftOptions() {
      draftRevision++;
      optionsWrap.replaceChildren();
      draftOptions.forEach(appendOptionRow);
      addRemoveButtons();
      if (draftOptions.length < maxOptions) appendOptionRow();
      syncOnCloseVisibility();
    }

    const form = $('poll-form');
    const setPressed = (selector, attr, val) => {
      dialog.querySelectorAll(selector).forEach(el => {
        el.setAttribute('aria-pressed', String(el.getAttribute(attr) === String(val ?? '')));
      });
    };
    setPressed('.poll-timer-chip', 'data-seconds', '');
    setPressed('.poll-action-chip', 'data-action', onClose);
    setPressed('.poll-tie-chip', 'data-tie', tieRule);
    for (const group of dialog.querySelectorAll('.activity-form-choices')) uburoomControls.segmented(group);

    dialog.querySelectorAll('.poll-timer-chip').forEach(btn => {
      btn.onclick = () => {
        const raw = btn.getAttribute('data-seconds');
        durationSeconds = raw ? Number(raw) : null;
        setPressed('.poll-timer-chip', 'data-seconds', raw || '');
      };
    });
    dialog.querySelectorAll('.poll-action-chip').forEach(btn => {
      btn.onclick = () => {
        onClose = btn.getAttribute('data-action') || 'queueNext';
        setPressed('.poll-action-chip', 'data-action', onClose);
      };
    });
    dialog.querySelectorAll('.poll-tie-chip').forEach(btn => {
      btn.onclick = () => {
        tieRule = btn.getAttribute('data-tie') || 'host';
        setPressed('.poll-tie-chip', 'data-tie', tieRule);
      };
    });
    const fill = (options, defaultQuestion) => {
      uburoomPopover.dismiss();
      draftOptions = options;
      if (!questionInput.value.trim()) questionInput.value = defaultQuestion;
      renderDraftOptions();
    };
    fromSuggestions.onclick = () => {
      const options = deps.queueUI.suggestionPollOptions();
      if (options.length < 2) {
        dialogError(fromSuggestions, 'You need at least 2 suggestions.');
        return;
      }
      fill(options, 'Which suggestion should we watch next?');
    };
    fromQueue.onclick = async function fillQueue() {
      const revision = ++draftRevision;
      const sameDraft = () =>
        dialog.open && fromQueue.onclick === fillQueue && store.room.selected === roomId && draftRevision === revision;
      try {
        const { items, total } = await deps.call('room.queue', { roomId, args: { limit: 100 } });
        if (!sameDraft()) return;
        const choices = [];
        const seen = new Set();
        for (const [index, { serverId, mediaId, type, title }] of items.entries()) {
          // Keep separately named queue entries, but never put two identical
          // choices on the ballot. The poll displays at most 100 characters.
          const label = title.slice(0, 100).trim();
          const key = JSON.stringify([serverId, mediaId, label]);
          if (seen.has(key)) continue;
          seen.add(key);
          choices.push({ label, rank: index + 1, media: { serverId, mediaId, type, title } });
          if (choices.length === maxOptions) break;
        }
        if (choices.length < 2) {
          dialogError(
            fromQueue,
            total > items.length
              ? 'The first 100 queue entries need at least two different videos for a poll.'
              : 'Queue at least two different videos for a poll.',
          );
          return;
        }
        fill(
          choices.map(({ label, rank, media }) => ({
            label: choices.some(other => other.rank !== rank && other.label === label)
              ? ('#' + rank + ' · ' + label).slice(0, 100)
              : label,
            media,
          })),
          'Which queued video should we watch next?',
        );
      } catch (error) {
        if (sameDraft()) dialogError(fromQueue, error.message);
      }
    };
    form.onsubmit = event => {
      event.preventDefault();
      if (dialog.getAttribute('aria-busy') === 'true') return;
      const question = questionInput.value.trim();
      if (!question) return validateField(questionInput, 'Enter a poll question.');
      const emptyOption = draftOptions.findIndex(opt => !opt.label.trim());
      if (emptyOption >= 0) {
        validateField(optionsWrap.querySelectorAll('input')[emptyOption], 'Enter a poll option.');
        return;
      }
      const options = draftOptions.map((opt, idx) => ({ ...opt, id: `opt-${idx + 1}` }));
      const allMedia = options.every(opt => !!opt.media);
      void submitRoomTool(dialog, $('poll-submit'), {
        action: 'poll.start',
        args: { question, options, durationSeconds, onClose: allMedia ? onClose : 'results', tieRule },
      });
    };

    renderDraftOptions();
    uburoomDialogs.open(dialog);
  }
  $('room-poll-btn')?.addEventListener('click', () => openPollDialog());
  $('poll-close-btn')?.addEventListener('click', event => {
    const poll = store.room.state?.activities?.find(a => a.kind === 'poll');
    if (poll) void sendActivityCommand(event.currentTarget, 'poll.close', { pollId: poll.id });
  });
  $('poll-clear-btn')?.addEventListener('click', event => {
    const poll = store.room.state?.activities?.find(a => a.kind === 'poll');
    if (poll) void sendActivityCommand(event.currentTarget, 'poll.clear', { pollId: poll.id });
  });
  $('poll-minimize')?.addEventListener('click', event => {
    const poll = store.room.state?.activities?.find(a => a.kind === 'poll');
    if (poll?.id) {
      deps.attention?.dismiss(poll.id);
      const activity = $('room-activity-btn');
      if (activity.getClientRects().length) {
        if (!event.detail) activity.focus();
        uburoomPopover.show(activity, { text: 'Reopen poll in Activity', state: 'success' });
      }
    }
  });
  if (deps.stageCards) {
    deps.stageCards.register({
      kind: 'poll',
      element: () => $('poll-card'),
      getActivity: state => (Array.isArray(state?.activities) ? state.activities.find(a => a.kind === 'poll') : null),
      render: renderPollCard,
      hide: hidePollTooltip,
    });
    deps.stageCards.register({
      kind: 'break',
      element: () => $('break-card'),
      getActivity: state =>
        Array.isArray(state?.activities) ? state.activities.find(a => a.kind === 'check' && a.mode === 'break') : null,
      render: renderBreakCard,
    });
    deps.stageCards.register({
      kind: 'check',
      element: () => $('human-check-prompt'),
      getActivity: state =>
        (Array.isArray(state?.activities)
          ? state.activities.find(a => a.kind === 'check' && a.mode !== 'break')
          : null) || (state?.humanCheck && state.humanCheck.mode !== 'break' ? state.humanCheck : null),
      render: renderHumanCheckCard,
    });
    deps.stageCards.register({
      kind: 'announcement',
      element: () => $('stage-announcement-banner'),
      getActivity: state =>
        Array.isArray(state?.activities) ? state.activities.find(a => a.kind === 'announcement') : null,
      render: (_state, ann) => {
        setActivityText('stage-announcement-sender', ann.senderName || 'Host');
        setActivityText('stage-announcement-text', ann.text || '');
      },
    });
  }
  $('stage-announcement-dismiss')?.addEventListener('click', () => {
    const ann = store.room.state?.activities?.find(a => a.kind === 'announcement');
    if (ann?.id) deps.attention?.dismiss(ann.id);
  });
  {
    const announceBtn = $('room-announce-btn');
    const dialog = $('announce-dialog');
    const form = $('announce-form');
    const input = $('announce-text');
    const count = $('announce-count');
    const pin = $('announce-pin');
    if (announceBtn && dialog && form && input) {
      const updateCount = () => {
        if (count) count.textContent = `${input.value.length} / 140`;
      };
      input.addEventListener('input', updateCount);
      announceBtn.addEventListener('click', () => {
        input.value = '';
        if (pin) pin.checked = false;
        updateCount();
        uburoomDialogs.open(dialog, announceBtn);
      });
      form.addEventListener('submit', event => {
        event.preventDefault();
        const text = input.value.replace(/\s+/g, ' ').trim();
        if (!text) return validateField(input, 'Enter an announcement.');
        void submitRoomTool(dialog, $('announce-submit'), {
          action: 'announce.send',
          args: { text, pinned: pin.checked },
        });
      });
    }
  }
  let promptedCheck;
  function announceWaitingCheck(state, visibleId) {
    const pollVisible = state?.activities?.some(item => item.kind === 'poll' && item.id === visibleId);
    let id;
    if (pollVisible && !store.connection.contactStale && !store.connection.reconnecting) {
      const self = state.actorId || store.identity.me?.account?.id || store.identity.me?.userId;
      id = deps.attention
        .compute(state, self, deps.time.serverNow())
        .items.find(
          item => item.kind === 'check' && item.activity.mode !== 'break' && item.needsMe && !item.dismissed,
        )?.id;
    }
    if (id === promptedCheck) return;
    promptedCheck = id;
    if (!id) return deps.toasts.dismiss('waiting-check');
    // Do not replace a poll beneath an in-progress vote. The viewer can switch
    // cards explicitly without hunting for the Activity badge below the fold.
    deps.toasts.show('waiting-check', {
      title: 'Ready to play?',
      symbol: 'users-check',
      persistent: true,
      action: {
        label: 'Show',
        run: () => {
          if (promptedCheck !== id || !deps.stageCards.open(id, store.room.state)) return;
          const card = $('human-check-prompt');
          card.scrollIntoView({ block: 'center', behavior: 'instant' });
          $('human-check-ready').focus({ preventScroll: true });
        },
      },
    });
  }
  function renderHumanCheckPrompt() {
    const state = store.room.state;
    if (deps.stageCards) {
      const visible = deps.stageCards.sync(state);
      announceWaitingCheck(state, visible);
    } else {
      const prompt = $('human-check-prompt');
      const check = state?.humanCheck || null;
      if (!state || !check) {
        prompt.hidden = true;
      } else {
        renderHumanCheckCard(state, check);
        prompt.hidden = false;
      }
    }
    deps.activityHub?.sync?.();
    syncActivityTick();
  }
  $('break-ready')?.addEventListener('click', event => void replyHumanCheck(event.currentTarget, 'ready'));
  $('break-hold')?.addEventListener('click', event => void replyHumanCheck(event.currentTarget, 'hold'));
  $('break-resume')?.addEventListener('click', event => void sendActivityCommand(event.currentTarget, 'media.play'));
  $('break-extend')?.addEventListener(
    'click',
    event =>
      void sendActivityCommand(event.currentTarget, 'break.extend', {
        minutes: 5,
        checkId: store.room.state?.humanCheck?.id,
      }),
  );
  $('break-end')?.addEventListener(
    'click',
    event => void sendActivityCommand(event.currentTarget, 'break.end', { checkId: store.room.state?.humanCheck?.id }),
  );
  $('break-minimize')?.addEventListener('click', () => {
    const brk = store.room.state?.activities?.find(a => a.kind === 'check' && a.mode === 'break');
    if (brk?.id) deps.attention?.dismiss(brk.id);
  });
  {
    const dialog = $('break-dialog');
    const form = $('break-form');
    const autoResume = $('break-auto-resume');
    const customMinutes = $('break-custom-minutes');
    const askNow = $('break-ask-now');
    const chips = [...dialog.querySelectorAll('.break-chip')];
    for (const group of dialog.querySelectorAll('.activity-form-choices')) uburoomControls.segmented(group);
    const syncBreakChips = () => {
      const raw = customMinutes.value.trim();
      const selected = /^\d+$/.test(raw) ? String(Number(raw)) : '';
      for (const button of chips) {
        button.setAttribute('aria-pressed', String(button.dataset.minutes === selected));
      }
    };
    const startBreak = (anchor, minutes) =>
      submitRoomTool(dialog, anchor, { action: 'break.start', args: { minutes, autoResume: autoResume.checked } });
    syncBreakChips();
    askNow.addEventListener('click', () => void submitRoomTool(dialog, askNow, { action: 'check.ask' }));
    for (const button of chips) {
      button.addEventListener('click', () => {
        uburoomPopover.dismiss();
        customMinutes.value = button.dataset.minutes || '';
        syncBreakChips();
      });
    }
    customMinutes.addEventListener('input', syncBreakChips);
    dialog.addEventListener('close', () => {
      form.reset();
      syncBreakChips();
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!customMinutes.validity.valid) return validateField(customMinutes, 'Enter 1 to 120 whole minutes.');
      void startBreak($('break-start'), customMinutes.valueAsNumber);
    });
  }
  $('human-check-ready').addEventListener('click', event => void replyHumanCheck(event.currentTarget, 'ready'));
  $('human-check-hold').addEventListener('click', event => void replyHumanCheck(event.currentTarget, 'hold'));
  $('human-check-play').addEventListener('click', event => void sendActivityCommand(event.currentTarget, 'media.play'));
  $('human-check-clear').addEventListener('click', () => void clearHumanCheck());
  $('human-check-minimize')?.addEventListener('click', () => {
    const state = store.room.state;
    const check =
      (Array.isArray(state?.activities) ? state.activities.find(a => a.kind === 'check') : null) || state?.humanCheck;
    if (check?.id) deps.attention?.dismiss(check.id);
  });
  return {
    applyState,
    clearHumanCheck,
    renderHumanCheckPrompt,
    renderStageMode,
    renderElsewhere,
    renderVisibility,
    replyHumanCheck,
    openPollDialog,
    expandVote,
    shareInvite,
    unavailableToasts,
  };
}
