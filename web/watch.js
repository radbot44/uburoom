import { createUbuPlayerAdapter, createVideoElementAdapter } from '../shared/sync/player-adapter.mjs';
import { createMediaSurface } from './media-surface.js';
import { hlsOrigin } from './watch/hls-handoff.js';
import * as uburoomPlayback from './playback-policy.js';
import * as uburoomTiming from '../shared/sync/timing.mjs';
import * as uburoomSyncQuality from '../shared/sync/quality.mjs';
import * as uburoomEvents from './watch-events.js';
import * as uburoomIcons from './icons.js';
import * as uburoomLibrary from './watch-library.js';
import { pageStartup } from './watch-startup.js';
import * as uburoomLobbyEvents from './watch-lobby-events.js';
import * as uburoomQueueUI from './watch-queue-ui.js';
import { mountPeerFiles } from './watch/peer-files.js';
import * as uburoomRoomUploads from './watch-room-uploads.js';
import * as uburoomRoomUI from './watch-rooms-ui.js';
import * as uburoomShare from './watch-share.js';
import * as uburoomToasts from './watch-toasts.js';
import * as uburoomWatchFeedback from './watch-feedback.js';
import { createAttention } from './watch-attention.js';
import { createStageCardManager } from './watch-stage-cards.js';
import { mountActivityHub } from './watch-activity.js';
import { roomJournal } from './watch/journal.js';
import { $ } from './watch/page.js';
import { lobbyPath, roomInPath, roomPath } from '../shared/addresses.mjs';
import { store } from './watch/store.js';
import * as preferences from './watch/preferences.js';
import * as syncWiring from './watch/sync-wiring.js';
import * as syncQualityReport from './watch/sync-quality.js';
import * as diagnostics from './watch/diagnostics.js';
import * as tracksMenu from './watch/tracks-menu.js';
import * as ending from './watch/ending.js';
import * as connection from './watch/connection.js';
import * as layout from './watch/layout.js';
import * as session from './watch/session.js';
import * as delivery from './watch/delivery.js';
import * as player from './watch/player.js';
import * as youtubePlayer from './watch/youtube-player.js';
import * as room from './watch/room.js';
import * as commands from './watch/commands.js';
import * as roomResync from './watch/room-resync.js';
import * as recovery from './watch/recovery.js';
import * as transportBar from './watch/transport-bar.js';
import * as lobby from './watch/lobby.js';
import * as lobbyStage from './watch/lobby-stage.js';
import * as rooms from './watch/rooms.js';
import * as lounge from './watch/lounge.js';
import * as nightQueue from './watch/night-queue.js';
import * as account from './watch/account.js';
import * as offline from './watch/offline.js';
import { createOfflineCatalog } from './watch/offline-catalog.js';
import { createDownloadManager } from './watch/downloads.js';
import * as downloadsUIModule from './watch/downloads-ui.js';
import * as offlinePlayerModule from './watch/offline-player.js';

import { createScheduler } from './watch/scheduler.js';
import { createTime } from './watch/time.js';
import * as scrollbars from './watch-scrollbars.js';
import * as sidebar from './watch-sidebar.js';

scrollbars.mount();
sidebar.mount();
const time = createTime();
const scheduler = createScheduler({ now: time.mono });
// The recorder behind this viewer's sync-quality reports (shared/sync/quality.mjs).
const syncQuality = uburoomSyncQuality.create();
const deps = {
  startup: pageStartup(document),
  fail,
  qualityFailed,
  refreshPlaybackError,
  fetchArtwork,
  glyph,
  renderScheduleButton,
  syncRoomUrl,
  every: scheduler.every,
  time,
  syncQuality,
};
store.identity.viewerId = (() => {
  try {
    const raw = sessionStorage.getItem('uburoom.reconnectViewer');
    sessionStorage.removeItem('uburoom.reconnectViewer');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.id === 'string' && time.wall() - parsed.at < 60000) {
        store.identity.viewerAccount = parsed.account;
        return parsed.id;
      }
    }
  } catch {}
  return crypto.randomUUID();
})();
const params = new URLSearchParams(location.search);
deps.params = params;
const activity = params.has('frame_id');
deps.activity = activity;
function syncRoomUrl(id, slug) {
  if (activity) return;
  const currentSlug =
    slug ||
    (store.room.state?.id === id ? store.room.state?.slug : undefined) ||
    store.lobby.knownRooms.find(r => r.id === id)?.slug;
  const home = store.identity.me?.defaultRoomId;
  const target = id ? roomPath({ id, slug: currentSlug }, home) : lobbyPath(home);
  if (location.pathname !== target || location.search) {
    history.replaceState(history.state, '', target + location.hash);
  }
}
// The selected room's two lanes as last received: {roomId, viewerId, room, viewer}, each
// lane {version, state} (shared/wire-protocol.mjs).

const DISCONNECT_GRACE_MS = 8000;
deps.DISCONNECT_GRACE_MS = DISCONNECT_GRACE_MS;
store.identity.pageBootstrap = JSON.parse($('watch-bootstrap')?.textContent || 'null');
if (store.identity.pageBootstrap?.config) store.identity.config = store.identity.pageBootstrap.config;
if (store.identity.pageBootstrap?.me?.status === 200) store.identity.me = store.identity.pageBootstrap.me.value;
// Whether the page starts by entering a room. When the server painted the lobby, it already decided not to.
store.identity.directRoomEntry = Boolean(
  (!activity &&
    !store.identity.pageBootstrap?.lobby &&
    (store.identity.pageBootstrap?.targetRoom?.id ||
      roomInPath(location.pathname) ||
      new URLSearchParams(location.search).has('room'))) ||
  store.identity.pageBootstrap?.me?.value?.guestRoomId,
);

if (store.identity.directRoomEntry && store.identity.me) deps.startup.expectRoom();
store.player.theater = document.body.classList.contains('theater');
const supportsDocPiP = typeof window.documentPictureInPicture?.requestWindow === 'function';
deps.supportsDocPiP = supportsDocPiP;
const supportsVideoPiP =
  typeof document !== 'undefined' &&
  !!document.pictureInPictureEnabled &&
  typeof HTMLVideoElement.prototype.requestPictureInPicture === 'function';
deps.supportsVideoPiP = supportsVideoPiP;
const supportsPiP = supportsDocPiP || supportsVideoPiP;
deps.supportsPiP = supportsPiP;

store.player.lastPresentationBreak = time.mono();
const bufferingViewers = new Map(),
  suppressedBuffering = new Set();
deps.bufferingViewers = bufferingViewers;
deps.suppressedBuffering = suppressedBuffering;

deps.video = $('video');
const videoOrigin = () => hlsOrigin(store.stream.hls);
const surface = createMediaSurface({
  video: deps.video,
  stage: $('stage'),
  canvas: $('ubuplayer-canvas'),
  videoOrigin,
});
deps.surface = surface;
// Room commands, feedback and captions use source time. Keep HLS buffer
// operations and video element seeks in the decoder's own coordinates.
function nativeAdapter(video) {
  const native = createVideoElementAdapter(video, { bufferedAhead: uburoomPlayback.bufferedAhead });
  return {
    ...native,
    currentTime: surface.currentTime,
    duration: () => Math.max(0, native.duration() - videoOrigin()),
    seek: seconds => native.seek(seconds + videoOrigin()),
    bufferedAhead: position => native.bufferedAhead(position + videoOrigin()),
    isBufferedAt: (position, tolerance) => native.isBufferedAt(position + videoOrigin(), tolerance),
  };
}
let videoAdapter = nativeAdapter(deps.video);
deps.promoteVideo = video => {
  deps.video = video;
  videoAdapter = nativeAdapter(video);
  surface.replaceVideo(video);
};
let cachedUbuInstance, cachedUbuAdapter;
function getUbuPlayerAdapter() {
  const inst = surface.ubuplayer() || store.stream.ubuplayer;
  if (inst !== cachedUbuInstance || !cachedUbuAdapter) {
    cachedUbuInstance = inst;
    cachedUbuAdapter = createUbuPlayerAdapter(inst, { bufferedAhead: uburoomPlayback.bufferedAhead });
  }
  return cachedUbuAdapter;
}
deps.youtube = youtubePlayer.mount($('stage'), deps);
const currentAdapter = () =>
  deps.youtube.isActive() ? deps.youtube.adapter : surface.isUbuPlayer() ? getUbuPlayerAdapter() : videoAdapter;
deps.activePlayer = {
  get hasFrameEvidence() {
    return currentAdapter().hasFrameEvidence !== false;
  },
  get bufferModel() {
    return currentAdapter().bufferModel || 'ranges';
  },
  get supportsRateSync() {
    return currentAdapter().supportsRateSync !== false;
  },
  isAdPlaying: () => Boolean(currentAdapter().isAdPlaying?.()),
  readyState: () => currentAdapter().readyState(),
  currentTime: () => currentAdapter().currentTime(),
  seek: seconds => currentAdapter().seek(seconds),
  duration: () => currentAdapter().duration(),
  paused: () => currentAdapter().paused(),
  ended: () => currentAdapter().ended(),
  seeking: () => currentAdapter().seeking(),
  playbackRate: () => currentAdapter().playbackRate(),
  setPlaybackRate(rate) {
    const adapter = currentAdapter();
    if (adapter === videoAdapter && rate !== adapter.playbackRate()) deps.armNativeAudioJoin?.();
    adapter.setPlaybackRate(rate);
  },
  setAudio(volumeUnit, muted) {
    const adapter = currentAdapter();
    const video = deps.video;
    // Room updates reapply the same volume. Only a real, audible change needs
    // the worklet's short smoothing window. Leave mute and unmute immediate.
    if (
      adapter === videoAdapter &&
      !video.paused &&
      !video.muted &&
      !muted &&
      Number.isFinite(volumeUnit) &&
      Math.abs(video.volume - volumeUnit) > 0.0001
    )
      deps.armNativeAudioJoin?.();
    adapter.setAudio(volumeUnit, muted);
  },
  play: () => currentAdapter().play(),
  pause: () => currentAdapter().pause(),
  measureStart: () => currentAdapter().measureStart?.(),
  bufferedAhead: position => currentAdapter().bufferedAhead(position),
  isBufferedAt: (position, tolerance) => currentAdapter().isBufferedAt(position, tolerance),
};
store.player.subtitleLayout = () => {};
// Button artwork first: modules append their own parts (badges, spinners) to some of these buttons.
function glyph(id, symbol) {
  const target = $(id);
  if (!target || target.firstElementChild?.dataset.ubuIcon === uburoomIcons.resolveName(symbol)) return;
  target.replaceChildren(uburoomIcons.icon(target.ownerDocument || document, symbol));
}
for (const pair of [
  ['refresh', 'refresh'],
  ['room-symbol', 'armchair-2'],
  ['fullscreen', 'fullscreen'],
  ['join-playback', 'play'],
  ['player-play', 'play'],
  ['previous', 'start'],
  ['seek-back', 'back'],
  ['seek-forward', 'forward'],
  ['next', 'end'],
  ['player-mute', 'volume'],
  ['theater', 'theater'],
  ['pip', 'pip'],
  ['tracks-open', 'settings'],
  ['tracks-close', 'close'],
  ['drawer-symbol', 'drawer'],
  ['media-symbol', 'clapperboard'],
  ['drawer-close', 'close'],
  ['server-settings-open', 'adjustments-horizontal'],
  ['browser-symbol', 'open'],
  ['skip-marker-icon', 'player-track-next'],
])
  glyph(...pair);
Object.assign(deps, session.mount(document, deps));
Object.assign(deps, preferences.mount(document, deps));
Object.assign(deps, syncQualityReport.mount(document, deps));
Object.assign(deps, syncWiring.mount(document, deps));
Object.assign(deps, diagnostics.mount($('stage'), deps));
Object.assign(deps, tracksMenu.mount($('tracks-dialog'), deps));
const toasts = uburoomToasts.create($('watch-toasts'), { stage: $('stage') });
deps.toasts = toasts;
deps.journal = roomJournal;
deps.receiveJournal = message =>
  message.roomId === store.connection.roomLanes?.roomId ? roomJournal.apply(message) : { gap: false };
const attention = createAttention({
  onChange: () => {
    deps.renderHumanCheckPrompt();
  },
});
const stageCards = createStageCardManager({
  isSystemCardVisible: () => !$('room-recovery')?.hidden || !$('readiness-choice')?.hidden,
  attention,
});
function reopenActivity(id) {
  if (store.room.state?.activities?.some(activity => activity.kind === 'poll' && activity.id === id)) deps.expandVote();
  if (!stageCards.open(id, store.room.state)) return false;
  deps.renderHumanCheckPrompt();
  deps.toggleDrawer(false);
  const reveal = () =>
    requestAnimationFrame(() => {
      const card = document.querySelector(
        '.human-check-prompt:not([hidden]), #stage-announcement-banner:not([hidden])',
      );
      if (!card) return;
      card.scrollIntoView({ block: 'center', behavior: 'instant' });
      card
        .querySelector('button:not([hidden], :disabled, #poll-expand, #human-check-clear)')
        ?.focus({ preventScroll: true });
    });
  // The Activity dialog restores focus to its opener on close. Tools uses a popover.
  if ($('activity-panel').open) $('activity-panel').addEventListener('close', reveal, { once: true });
  else reveal();
  return true;
}
const activityHub = mountActivityHub({
  button: $('room-activity-btn'),
  badge: $('room-activity-badge'),
  menuDot: $('drawer-open-badge'),
  panel: $('activity-panel'),
  journal: roomJournal,
  attention,
  getState: () => store.room.state,
  getSelfId: () => store.room.state?.actorId || store.identity.me?.account?.id || store.identity.me?.userId,
  getServerNow: time.serverNow,
  onReopenActivity: reopenActivity,
});
deps.attention = attention;
deps.stageCards = stageCards;
deps.activityHub = activityHub;
roomJournal.subscribe(change => {
  if (change.full || !change.added.length) return;
  const myId = store.room.state?.actorId || store.identity.me?.account?.id || store.identity.me?.userId;
  const now = time.serverNow();
  if (now === undefined) return;
  for (const entry of change.added) {
    if ((myId && entry.actor?.id === myId) || now - entry.at >= 3000) continue;
    const details = uburoomWatchFeedback.journalToastDetails(entry);
    if (details) toasts.show('participant', details);
  }
});
function renderNotifications() {
  const button = $('notifications-toggle');
  button.setAttribute('aria-pressed', String(toasts.enabled));
  button.title = toasts.enabled ? 'Hide room notifications' : 'Show room notifications';
  button.replaceChildren(uburoomIcons.icon(document, toasts.enabled ? 'bell' : 'bell-off'));
}
$('notifications-toggle').onclick = () => {
  toasts.setEnabled(!toasts.enabled);
  renderNotifications();
};
renderNotifications();
// A night's cover travels by HTTP: room connection messages are small.
function coverHeaders(extra = {}) {
  const headers = { ...extra };
  if (store.identity.token) headers.Authorization = 'Bearer ' + store.identity.token;
  if (store.identity.me?.csrf) headers['X-CSRF-Token'] = store.identity.me.csrf;
  return headers;
}
const roomEvents = uburoomEvents.mount({
  request: (...args) => deps.call(...args),
  artwork: fetchArtwork,
  every: scheduler.every,
  showMedia: () => deps.showPlanner(),
  showNight: (...args) => deps.showNight(...args),
  async askStart(roomId, title, asking) {
    await deps.nightActions.enter(roomId);
    return deps.nightQueue.askStart({ title }, asking);
  },
  startNight: (night, when) => deps.nightActions.start(night, when),
  planningChanged: () => {
    deps.library?.refreshNight();
    deps.updateSectionTabs?.();
  },
  async uploadCover(blob) {
    const response = await fetch('/api/watch/events/covers', {
      method: 'POST',
      headers: coverHeaders({ 'Content-Type': blob.type }),
      body: blob,
      signal: AbortSignal.timeout(30000),
    });
    const value = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(value.error || 'The cover could not be uploaded.');
    return value.cover;
  },
  async coverImage(url) {
    const response = await fetch(url, { headers: coverHeaders(), signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('The cover could not be loaded.');
    return response.blob();
  },
  // Where the scheduler sends someone who cannot post to Discord yet; both open over it.
  openAccount: () => {
    const button = document.getElementById('identity');
    if (!button || button.disabled || button.hidden) return false;
    button.click();
    return true;
  },
  openServerSettings: () => {
    const button = document.getElementById('server-settings-open');
    if (!button || button.hidden) return false;
    button.click();
    return true;
  },
  canOpenServerSettings: () => document.getElementById('server-settings-open')?.hidden === false,
  canOpenAccount: () => {
    const button = document.getElementById('identity');
    return !!button && !button.disabled && !button.hidden;
  },
});
deps.roomEvents = roomEvents;
// What a watch night's row, the lobby's stage and the header's list can do with a night.
deps.nightActions = {
  async join(event) {
    if (store.lobby.outside && event.roomId === store.identity.me?.defaultRoomId) return deps.rejoinHome();
    await deps.selectRoom(event.roomId);
    if (!store.room.state || store.room.selected !== event.roomId) throw new Error('Room unavailable');
  },
  // A closed room's lounge shows the night's lineup; hosts stage it there.
  async lineup(event) {
    if (
      !(await deps.lounge.enter(event.roomId, { eventKey: event.key })) &&
      !store.room.selected &&
      !store.lobby.lounge
    )
      throw new Error('That watch night isn’t available. Try again.');
    if (!store.room.selected && store.lobby.lounge?.roomId === event.roomId) deps.selectSection('queue');
  },
  async manageLineup(event) {
    if (store.room.selected === event.roomId && deps.nightQueue.show(event.key, { arrange: true })) return;
    if (store.room.selected && !(await deps.leaveToLobby())) return;
    await deps.nightActions.lineup(event);
  },
  // Into a room, opening it if need be, without starting any of its nights.
  async enter(roomId) {
    if (store.room.selected === roomId) return;
    if (store.lobby.outside && roomId === store.identity.me?.defaultRoomId) await deps.rejoinHome();
    else {
      const opened = await deps.call('room.reopen', { roomId, args: {} }, { timeoutMs: 35000 });
      await deps.selectRoom(opened.id);
    }
    if (!store.room.state || store.room.selected !== roomId) throw new Error('Room unavailable');
  },
  // A night planned for now: into its room, and its first video ready to play.
  async start(night, when) {
    await deps.nightActions.enter(night.roomId);
    return deps.nightQueue.begin(night, { when, paused: true });
  },
  // Opening from a night opens the room for that night (its Mystery applies while it is live).
  async open(event) {
    const args = event.qualifiesShowtime
      ? { eventKey: event.key, ...(event.eventVersion ? { eventVersion: event.eventVersion } : {}) }
      : {};
    const opened = await deps.call('room.reopen', { roomId: event.roomId, args }, { timeoutMs: 35000 });
    await deps.selectRoom(opened.id);
    if (!store.room.state) throw new Error('Room unavailable');
  },
};
const lobbyEvents = uburoomLobbyEvents.mount({
  request: (...args) => deps.call(...args),
  schedule: options => roomEvents.open(options),
  actions: deps.nightActions,
  currentNight: () => store.room.state?.night?.key,
  currentState: () => store.room.state,
  changed: () => {
    renderScheduleButton();
    deps.nightQueue?.render();
    deps.lounge.resolve();
    deps.lobbyStage.render();
  },
});
deps.lobbyEvents = lobbyEvents;
// The Tools schedule button appears only for people who can schedule here: hosts on a scheduling tier.
function renderScheduleButton() {
  $('room-schedule').hidden = !store.room.state?.durable || !store.room.state?.canManage || !lobbyEvents.canSchedule();
  roomUI?.syncToolsVisibility?.();
}
const roomShare = uburoomShare.mount({
  request: (...args) => deps.call(...args),
  share: (...args) => deps.shareInvite(...args),
  canNativeShare: Boolean(activity || typeof navigator?.share === 'function'),
  openLink: async url => {
    if (activity && store.connection.sdk) {
      const result = await store.connection.sdk.commands.openExternalLink({ url });
      if (!result.opened) throw new Error('Discord could not open the post.');
    } else window.open(url, '_blank', 'noopener,noreferrer');
  },
});
deps.roomShare = roomShare;
const roomUI = uburoomRoomUI.mount({
  toasts,
  request: (...args) => deps.call(...args),
  every: deps.every,
  command: (id, envelope) => deps.roomLink.command(id, envelope),
  getState: () => {
    const state = store.room.state;
    if (!store.connection.contactStale || !state || state.offlineLocal) return state;
    return {
      ...state,
      participants: state.participants?.map(person => ({
        ...person,
        syncQuality: { status: 'stale', reason: 'room-unreachable', sessions: [] },
      })),
    };
  },
  getMe: () => store.identity.me,
  execute: (...args) => deps.execute(...args),
  share: (invite, name, id) => roomShare.open(id || store.room.selected),
  onShowHumanCheck: reopenActivity,
  onClearHumanCheck: (checkId, anchor) => deps.clearHumanCheck(checkId, anchor),
  join: async id => {
    await deps.selectRoom(id);
    if (!store.room.state) throw new Error('Room unavailable');
  },
  changed: async () => {
    await deps.refreshRooms();
    if (store.room.selected) await deps.refreshState();
  },
  openSaved: () => deps.rooms.openSaved(),
  fail,
  createDraft: options => deps.createRoom(options),
  draftChanged: options => deps.draftEdited(options),
});
deps.roomUI = roomUI;
async function fetchArtwork(path, signal) {
  const response = await fetch(path, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
    headers: store.identity.token ? { Authorization: 'Bearer ' + store.identity.token } : {},
  });
  if (!response.ok) throw new Error('Artwork unavailable');
  return response.blob();
}
deps.direct = mountPeerFiles(store, deps);
const roomUploadsUI = uburoomRoomUploads.mount({
  direct: deps.direct,
  getState: () => store.room.state,
  getToken: () => store.identity.token,
  getCsrf: () => store.identity.me?.csrf,
  addToQueue: (item, trigger) => queueUI.add(item, trigger),
  addBulkToQueue: (item, trigger) => queueUI.bulk(item, trigger),
  playNow: item => queueUI.playNow(item),
  suggestMedia: item =>
    deps.execute({
      action: 'queue.suggest',
      args: { item: { id: String(item.mediaId || item.id), ...(item.serverId ? { serverId: item.serverId } : {}) } },
    }),
  openLibraryItem: item => {
    deps.selectSection('media');
    return library?.openItem(item, { outside: true });
  },
  onLibraryUploaded: target => library?.onLibraryUploaded(target),
  onUploadRemoved: item => library?.onUploadRemoved(item),
  onTransferStateChange: transfer => queueUI?.setUploadProgress?.(transfer),
  returnToVideo: () => deps.returnToVideo?.(),
  artwork: fetchArtwork,
  resolveYouTubeUrl: (url, server) => deps.call('library.resolve', { args: { url, ...(server ? { server } : {}) } }),
  openYouTubeLink: async url => {
    deps.selectSection('media');
    await library?.openYouTubeLink(url);
  },
});
deps.roomUploadsUI = roomUploadsUI;
const queueUI = uburoomQueueUI.mount($('queue-content'), {
  onQueuePage: () => deps.library?.refreshQueuePosition(),
  selectQueue: () => {
    if (store.player.immersive) deps.toggleDrawer(true);
    deps.selectSection('queue');
  },
  contactStale: () =>
    (store.connection.contactStale || store.connection.reconnecting) && !store.room.state?.offlineLocal,
  toasts,
  startup: deps.startup,
  every: deps.every,
  request: (...args) => deps.call(...args),
  homeRoom: () => deps.rooms?.homeName() && deps.rooms.homeInSentence(),
  getState: () => store.room.state,
  getMe: () => store.identity.me,
  canCreateRooms: () => store.identity.me?.canCreateRooms !== false,
  fail,
  execute: (...args) => deps.execute(...args),
  getSettingsState: () => roomUI.playbackContext(),
  saveSettings: change => roomUI.savePlayback(change),
  openRoomUploads: trigger => roomUploadsUI.open(trigger),
  fileDrop: roomUploadsUI.fileDrop,
  openPoll: prefill => deps.openPollDialog?.(prefill),
  browseMedia: (...args) => deps.browseMedia(...args),
  openLibraryItem: item => {
    deps.selectSection('media');
    return library?.openItem(item, { outside: true });
  },
  artwork: fetchArtwork,
  changed: async () => {
    if (store.room.selected) await deps.refreshState();
  },
});
deps.queueUI = queueUI;
Object.assign(deps, ending.mount($('ending-stage'), deps));
// The catalog kept for offline browsing: the signed-in account's, never a guest's or the Discord Activity's.
const offlineCatalog = createOfflineCatalog();
deps.offlineCatalog = offlineCatalog;
const downloads = createDownloadManager({
  getCsrf: () => store.identity.me?.csrf,
  getAccountId: () => store.identity.me?.account?.id,
  getConfig: () => store.identity.config,
  isActivity: () => !!activity,
});
deps.downloads = downloads;
deps.keepCatalog = me => {
  if (!activity && me?.account?.id && !me.guestRoomId) {
    void offlineCatalog.use(me.account.id, me.name || '');
    void downloads.useAccount(me.account.id);
  }
};
const library = uburoomLibrary.mount($('library-content'), {
  getQueuePage: () => (store.room.state ? queueUI.upcomingPage() : store.lobby.lounge?.view?.lineup),
  showQueueEntry: (page, index) =>
    store.room.state
      ? queueUI.showQueueEntry(page, index, () => deps.selectSection('queue'))
      : deps.lounge.showQueueEntry(page, index),
  moveQueueEntryNext: queueUI.moveQueueEntryNext,
  lookupQueueRank: (roomId, rankFor) => deps.call('room.queue', { roomId, args: { rankFor } }),
  startup: deps.startup,
  request: (op, args, signal) => {
    const state = store.room.state;
    if (state?.managedRoomUploads && state.durable && state.id === store.room.selected && !offlineCatalog.state.offline)
      return deps.call(op, { args: { room: state.id, ...args } }, { signal });
    return offlineCatalog.request(op, args, () => deps.call(op, { args }, { signal }));
  },
  artwork: (path, signal) => offlineCatalog.art(path, () => fetchArtwork(path, signal)),
  initialLibrary:
    store.identity.pageBootstrap?.library?.status === 200 ? store.identity.pageBootstrap.library.value : undefined,
  initialAccount: store.identity.pageBootstrap?.me?.value?.account?.id,
  initialShelves: store.identity.pageBootstrap?.shelves,
  syncRoomLocation: () => syncRoomUrl(store.room.selected || store.lobby.lounge?.roomId),
  // Staging a closed room's lineup, Play puts the video first and Add queues it; playback waits for the room.
  load: (item, options) =>
    deps.lounge.player()?.staging
      ? deps.lounge.stage(item, { first: true })
      : store.room.selected
        ? deps.loadLibraryItem(item, options)
        : deps.startRoom(item, options),
  addToQueue: async (item, trigger, options) => {
    if (deps.lounge.player()?.staging) return void (await deps.lounge.stage(item, { trigger }));
    if (!store.room.selected || !store.room.state?.durable) return;
    await queueUI.add(item, trigger, options);
  },
  suggestMedia: item => {
    const ref = { id: String(item.mediaId || item.id), ...(item.serverId ? { serverId: item.serverId } : {}) };
    return deps.lounge.player()
      ? deps.lounge.suggestion({ action: 'suggest', item: ref })
      : deps.execute({ action: 'queue.suggest', args: { item: ref } });
  },
  agreeSuggestion: (suggestionId, agree) =>
    deps.lounge.player()
      ? deps.lounge.suggestion({ action: 'suggestion.agree', suggestionId, agree })
      : deps.execute({ action: 'queue.suggestion.agree', args: { suggestionId, agree } }),
  addBulkToQueue: (item, trigger) =>
    deps.lounge.player()?.staging ? deps.lounge.bulk(item, trigger) : queueUI.bulk(item, trigger),
  close: (...args) => deps.returnToVideo(...args),
  getPlayer: () => store.room.state || deps.lounge?.player(),
  isAdmin: () => !!store.identity.me?.adminMode,
  fetchUploadTargets: () => roomUploadsUI.fetchTargets(),
  fetchUploadIntake: roomId => roomUploadsUI.fetchIntake(roomId),
  openLibraryUpload: (target, trigger) => roomUploadsUI.openLibrary(target, trigger),
  openUploadsDialog: trigger => roomUploadsUI.openWithDraft({ trigger }),
  openUploadsWithDraft: draft => roomUploadsUI.openWithDraft(draft),
  deleteLibraryItem: (serverId, mediaId) => roomUploadsUI.deleteLibraryItem(serverId, mediaId),
  promoteRoomUpload: (roomId, mediaId) => roomUploadsUI.promoteRoomUpload(roomId, mediaId),
  canDownload: item =>
    downloads.serverEnabled() &&
    !offlineCatalog.state.offline &&
    Boolean(store.identity.me && !store.identity.me.guestRoomId) &&
    Boolean(item?.serverId && item?.id && item.id !== 'demo' && item.uploadScope !== 'room'),
  hasDownload: item => Boolean(item?.id && downloads.readyFor(item.serverId || '', item.id)),
  downloadStatus: item => (item?.id ? downloads.latestFor(item.serverId || '', item.id) : undefined),
  openDownload: (item, trigger) => {
    const existing = item?.id ? downloads.latestFor(item.serverId || '', item.id) : undefined;
    if (existing && ['queued', 'preparing', 'downloading', 'verifying', 'paused', 'ready'].includes(existing.status)) {
      deps.downloadsUI?.openDownloadsDialog();
    } else {
      void deps.downloadsUI?.openOptions(item, trigger);
    }
  },
  // Listed wherever downloading is offered, and anywhere something is already saved.
  downloadsStatus: () => {
    const me = store.identity.me || store.identity.pageBootstrap?.me?.value,
      saved = downloads.list();
    return {
      shown: saved.length > 0 || (downloads.serverEnabled() && !!me?.account && !me.guestRoomId),
      active: downloads.activeCount(),
      ready: saved.filter(record => record.status === 'ready').length,
    };
  },
  openDownloads: () => deps.downloadsUI?.openDownloadsDialog(),
  playOffline: async item => {
    const rec = item?.id ? downloads.readyFor(item.serverId || '', item.id) : undefined;
    if (!rec) return;
    await deps.offlinePlayer?.playRecord(rec);
  },
  // A title's details schedule a watch night around it: here, or in the Main room from the lobby.
  night: roomEvents.planner,
  canSchedule: () => lobbyEvents.canSchedule() && !store.identity.me?.guestRoomId,
  scheduleItem: item =>
    roomEvents.open({
      media: item,
      ...(store.room.state?.durable && store.room.state.canManage
        ? { roomId: store.room.selected, roomName: store.room.state.roomName }
        : {}),
      onChange: () => lobbyEvents.refresh(),
    }),
});
deps.library = library;
downloads.subscribe(() => library.refreshDownloads?.());
if (store.identity.pageBootstrap?.me?.status === 200 && store.identity.pageBootstrap.library?.status === 200) {
  deps.keepCatalog(store.identity.pageBootstrap.me.value);
  offlineCatalog.seed('library.browse', {}, store.identity.pageBootstrap.library.value);
  if (store.identity.pageBootstrap.shelves)
    offlineCatalog.seed('library.shelves', {}, store.identity.pageBootstrap.shelves);
}
// Errors go to the menu's error line. In fullscreen they never take over the screen:
// they show as a toast with a way to the fix (the menu by default). The Discord
// Activity has no fullscreen of its own, so it still opens the menu.
// A healthy room update can arrive between a refused quality change and
// the next paint. Only keep that notice while this viewer is on the same stream.
let refusedStream;
function samePlayback(view) {
  const current = store.room.state;
  return (
    view &&
    current &&
    current.id === view.id &&
    current.epoch === view.epoch &&
    current.mediaVersion === view.mediaVersion &&
    current.streamVersion === view.streamVersion
  );
}
function qualityFailed(message, request) {
  if (store.player.playbackError || !samePlayback(request)) return;
  fail(message);
  const { id, epoch, mediaVersion, streamVersion } = request;
  refusedStream = { id, epoch, mediaVersion, streamVersion };
}
function refreshPlaybackError() {
  if (!store.player.playbackError && samePlayback(refusedStream)) return;
  fail(store.player.playbackError);
}
function fail(message, action) {
  refusedStream = undefined;
  const changed = $('error').textContent !== message;
  $('error').textContent = message;
  // The error line clears whenever a command starts; a toast stays its full time so it can be read.
  if (!message || !changed) return;
  if (store.player.pipWindow || document.fullscreenElement === $('stage')) {
    toasts.show('player-error', {
      type: 'error',
      title: message,
      symbol: 'alert-triangle',
      duration: 12000,
      action: action || (!store.player.pipWindow && { label: 'Open menu', run: () => deps.toggleDrawer(true) }),
    });
  } else if (store.player.immersive && !document.body.classList.contains('activity-pip')) deps.toggleDrawer(true);
}
// A person's own Plex sign-in stopped working, for example after a Plex password change.
deps.plexReconnect = message =>
  toasts.show('plex-reconnect', {
    type: 'error',
    title: message,
    symbol: 'alert-triangle',
    persistent: true,
    action: {
      label: 'Reconnect Plex',
      run: async () => {
        if (deps.activity) return void deps.openInBrowser({ account: true, connectPlex: true });
        try {
          const { url } = await deps.api('/api/account/plex/connect', {});
          location.assign(url);
        } catch (error) {
          toasts.show('plex-reconnect', { type: 'error', title: error.message, symbol: 'alert-triangle' });
        }
      },
    },
  });
Object.assign(deps, connection.mount(document, deps));
Object.assign(deps, transportBar.mount($('stage'), deps));
Object.assign(deps, layout.mount(document.body, deps));
Object.assign(deps, delivery.mount($('stage'), deps));
Object.assign(deps, player.mount($('stage'), deps));
Object.assign(deps, recovery.mount($('stage'), deps));
Object.assign(deps, room.mount(document, deps));
Object.assign(deps, commands.mount(document, deps));
Object.assign(deps, roomResync.mount(document, deps));
Object.assign(deps, rooms.mount(document, deps));
Object.assign(deps, lobbyStage.mount($('room-lobby'), deps));
Object.assign(deps, lobby.mount(document, deps));
Object.assign(deps, lounge.mount($('lounge'), deps));
Object.assign(deps, nightQueue.mount(deps));
Object.assign(deps, offline.mount(document, deps));
deps.offlinePlayer = offlinePlayerModule.mount(document, deps);
deps.downloadsUI = downloadsUIModule.mount(document, {
  downloads,
  isOffline: () => offlineCatalog.state.offline,
  playDownload: async rec => {
    if (offlineCatalog.state.offline || !store.room.selected) {
      await deps.offlinePlayer.playRecord(rec);
    } else {
      await deps.loadLibraryItem({ id: rec.mediaId, serverId: rec.serverId, title: rec.title });
    }
  },
  toasts,
});
void downloads.init();
// The controller captures the player and transport callbacks before the session can join a room.
deps.initializeSync();
deps.renderVisibility();
deps.renderTransport();
const entry = deps.start().catch(error => {
  deps.startup.cancelEntry();
  if (!$('auth-loading').hidden) {
    $('auth-title').hidden = false;
    $('auth-title').textContent = 'Couldn’t load uburoom';
    $('auth-status').textContent = error.message;
    $('auth-retry').hidden = false;
  } else fail(error.message);
});
deps.startup.shell.wait('session', entry);
Object.assign(deps, account.mount($('account-dialog'), deps));
deps.startup.shell.ready();

// Names the browser runners in scripts/ read or set through page.evaluate. The page used to be one
// classic script, so these were its globals; now only this list is reachable, as accessors.
const harnessState = {
  token: 'identity',
  me: 'identity',
  config: 'identity',
  identityGeneration: 'identity',
  transport: 'connection',
  reconnecting: 'connection',
  selected: 'room',
  state: 'room',
  pending: 'room',
  hls: 'stream',
  mediaSource: 'stream',
  hlsNetworkRetries: 'stream',
  hlsNetworkFailure: 'stream',
  hlsRefreshTimes: 'stream',
  providerNoticeShown: 'stream',
  av1: 'stream',
  ubuplayer: 'stream',
  playbackError: 'player',
  playerWaiting: 'player',
  sync: 'player',
  theater: 'player',
  immersive: 'player',
  videoFrames: 'player',
  trackNotice: 'player',
};
for (const [name, area] of Object.entries(harnessState))
  Object.defineProperty(globalThis, name, {
    configurable: true,
    get: () => store[area][name],
    set: value => (store[area][name] = value),
  });
for (const name of [
  'api',
  'applyState',
  'captions',
  'decodedFrames',
  'diagnosticSample',
  'diagnostics',
  'execute',
  'expected',
  'fail',
  'hideDisconnectToast',
  'library',
  'queueUI',
  'refreshState',
  'reportReadiness',
  'roomLink',
  'selectRoom',
  'showDisconnectToast',
  'surface',
  'toasts',
  'video',
])
  Object.defineProperty(globalThis, name, { configurable: true, get: () => deps[name] });
Object.assign(globalThis, { uburoomPlayback, uburoomTiming, playbackClock: time.clock });
