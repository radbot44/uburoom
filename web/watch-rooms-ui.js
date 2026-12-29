/* Saved rooms and role settings; safe DOM, no player or transport ownership. */
import * as uburoomControls from './watch-controls.js';
import * as uburoomDialogs from './watch-dialogs.js';
import * as uburoomIcons from './icons.js';
import * as uburoomMenu from './watch-menu.js';
import * as uburoomPopover from './watch-popover.js';
import { mountRoomSync } from './watch-room-sync.js';
import { CAPABILITIES, PRESET_NAMES, policy, preset } from '../shared/sync/policy.mjs';
import * as uburoomSyncQuality from '../shared/sync/quality.mjs';

const labels = {
  playPause: 'Play / pause',
  seek: 'Seek',
  chooseMedia: 'Skip / replay',
  addQueue: 'Add to queue',
  suggestMedia: 'Suggest media',
  editQueue: 'Reorder or remove queued videos',
  autoplay: 'Manage auto-play',
  roomSettings: 'Room settings',
  closeRoom: 'Close room for everyone',
  deleteRoom: 'Permanently delete room',
  continueWithoutHost: 'Continue without hosts',
  addHosts: 'Add hosts',
  kickParticipants: 'Kick viewers',
  announce: 'Send announcements',
  runPolls: 'Run polls',
};
const descriptions = {
  chooseMedia: 'Skip to another video in the queue or replay a video from history.',
  suggestMedia: 'Suggest videos for a host or queue editor to add.',
  roomSettings: 'Edit the room’s name, visibility and capacity.',
  closeRoom: 'End live viewing and save playback progress.',
  deleteRoom: 'Permanently delete this room and its saved history.',
  addHosts: 'Appoint additional hosts; cannot remove other hosts.',
  kickParticipants: 'Remove viewers from the room. Removed guests need a new invite.',
  announce: 'Show a stage banner announcement to everyone in the room.',
  runPolls: 'Start and close room polls for viewers to vote on.',
  allHosts:
    'Everyone admitted uses host permissions, except guests. Only the room’s creator can change this; explicit host assignments are kept.',
};
function presetPolicy(name) {
  return preset(PRESET_NAMES.includes(name) ? name : 'host-control');
}
// The chooser and Advanced preview the same policy. Only a deliberate edit
// overrides the server's defaults. Keep Advanced edits off the account snapshot.
function newRoomPolicy(defaults, draft = {}) {
  return draft.permissionPreset ? preset(draft.permissionPreset) : policy(draft.permissions ?? defaults);
}
function presetName(permissions) {
  return (
    PRESET_NAMES.find(name => {
      const policy = preset(name);
      return ['host', 'viewer'].every(role => CAPABILITIES.every(key => permissions[role][key] === policy[role][key]));
    }) || 'custom'
  );
}
export function queuePresetHint(guests = false) {
  return (
    (guests ? 'Everyone, including guests, can ' : 'Everyone can ') +
    'play, pause, seek, choose videos, edit the queue and change Auto-play, even without a host. Only hosts can remove viewers or change other room settings.'
  );
}
function sortPeople(people, selfId) {
  const rank = { creator: 0, host: 1, viewer: 2 };
  return [...people].sort(
    (a, b) =>
      Number(b.id === selfId) - Number(a.id === selfId) ||
      rank[a.role] - rank[b.role] ||
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) ||
      a.id.localeCompare(b.id),
  );
}
function mount({
  toasts,
  request,
  every,
  getState,
  getMe,
  join,
  command,
  changed,
  showChooser,
  fail,
  createDraft,
  draftChanged,
  execute,
  share,
  onShowHumanCheck,
  onClearHumanCheck,
}) {
  const $ = id => document.getElementById(id),
    dialog = $('room-settings-dialog'),
    // The lobby travels with the stage into Document Picture-in-Picture.
    lobbyReopen = $('lobby-reopen');
  const controls = uburoomControls;
  controls.keepFocusVisible($('room-settings-panels'));
  const visibilityHints = {
    private: 'Hosts and invited viewers can join.',
    public: 'Eligible viewers can find and join this room.',
  };
  controls.reserveHint($('room-visibility-details'), visibilityHints);
  // Room snapshots repeat while playback advances. A dismissed warning stays
  // dismissed until the problem changes, but the settings badge survives.
  let warningRoom,
    saveWarning = '';
  function renderSaveWarning(state) {
    const message = state?.saveError || '';
    if (message === saveWarning && (!message || warningRoom === state.id)) return;
    warningRoom = state?.id;
    saveWarning = message;
    const settings = $('room-settings-open');
    settings.classList.toggle('room-save-warning', !!message);
    settings.title = message ? 'Room settings · ' + message : 'Room settings';
    settings.setAttribute('aria-label', settings.title);
    if (message)
      toasts.show('room-save', { type: 'error', title: message, symbol: 'alert-triangle', persistent: true });
    else toasts.dismiss('room-save');
  }
  const roomSync = mountRoomSync({ request, every, getState });
  controls.content($('refresh'), { label: 'Refresh rooms', icon: 'refresh', iconOnly: true });
  let details,
    section = 'general',
    renameDraft = '',
    visibilityDraft,
    draftRoom,
    generation = 0,
    busy = false,
    offset = 0,
    total = 0,
    savedGeneration = 0;
  let activeTelemetryPersonId = null,
    activeTelemetryAnchor = null,
    activeTelemetryRoster = null,
    telemetryCardElement = null;

  function humanReason(reason) {
    switch (reason) {
      case 'healthy':
        return 'Playback in sync with room timeline';
      case 'buffer-stall':
        return 'Experiencing video buffer stall';
      case 'rate-adjusted':
        return 'Fine speed adjustment applied';
      case 'jump-correction':
        return 'Periodic sync jump applied';
      case 'awaiting-measurements':
        return 'Calibrating playback clock';
      case 'measurement-interrupted':
        return 'Playback interrupted';
      case 'room-unreachable':
        return 'Your device is waiting for the room to respond';
      case 'clock-unavailable':
        return 'Waiting for the playback clock';
      case 'position-timing-estimate':
        return 'Sync is estimated from the playback position.';
      case 'paused':
        return 'This device is paused.';
      case 'measurement-stale':
      case 'measurement-expired':
        return 'Waiting for a new sync reading';
      case 'stream-changed':
        return 'Video stream changed';
      case 'no-sessions':
        return 'No active client connections';
      case 'measurements-unavailable':
        return 'Measurements unavailable';
      default:
        return reason ? 'Waiting for a current sync reading.' : 'Timing compared with the room clock.';
    }
  }

  // Viewer health for hosts. The shared sync core decides the issue; this only words it.
  const ISSUE_LABELS = {
    error: 'Player error',
    stalling: 'Recent stalls',
    'low-buffer': 'Low buffer',
    'dropping-frames': 'Dropped frames',
    'out-of-sync': 'Low sync score',
  };
  const FORMAT_LABELS = { hls: 'HLS', file: 'Direct file', av1: 'AV1', vp9: 'VP9', vp8: 'VP8' };
  const BROWSER_LABELS = {
    chrome: 'Chrome',
    edge: 'Edge',
    firefox: 'Firefox',
    safari: 'Safari',
    other: 'Another browser',
  };
  const DEVICE_LABELS = { desktop: 'desktop', phone: 'phone', tablet: 'tablet', tv: 'TV' };
  const ERROR_LABELS = {
    network: 'network',
    decode: 'decoding',
    media: 'unsupported media',
    other: 'unknown cause',
    'conversion-memory-limit': 'server conversion memory limit',
  };
  const seconds = value => Math.round(value * 10) / 10 + ' s';
  function offsetText(ms) {
    const size = Math.abs(Math.round(ms));
    return size < 20 ? 'In sync' : size + ' ms ' + (ms > 0 ? 'ahead' : 'behind');
  }
  function qualityText(health) {
    const match = /^(\d+)p([\d.]+)$/.exec(health.quality || '');
    const quality =
      health.quality === 'original' ? 'Original' : match ? match[1] + 'p · ' + match[2] + ' Mbps' : health.quality;
    return [quality, FORMAT_LABELS[health.format]].filter(Boolean).join(' · ');
  }
  function issueSession(sync) {
    const matches = sync.sessions?.filter(s => s.issue === sync.issue) || [];
    return matches.find(s => !s.heldIssueAgeMs) || matches[0];
  }
  function issueText(sync) {
    const age = issueSession(sync)?.heldIssueAgeMs;
    return ISSUE_LABELS[sync.issue] + (age ? ' · ' + Math.max(1, Math.round(age / 1000)) + 's ago' : '');
  }
  function healthRows(health) {
    const rows = [];
    if (health.quality || health.format) rows.push(['Quality', qualityText(health)]);
    if (Number.isFinite(health.bufferAhead)) rows.push(['Buffered', seconds(health.bufferAhead) + ' ahead']);
    if (Number.isFinite(health.stalls))
      rows.push([
        'Stalls',
        health.stalls || health.stalledSeconds
          ? health.stalls +
            ' in the last minute' +
            (Number.isFinite(health.stalledSeconds) ? ' (' + seconds(health.stalledSeconds) + ')' : '')
          : 'None in the last minute',
      ]);
    if (Number.isFinite(health.droppedPercent)) rows.push(['Dropped frames', health.droppedPercent + '%']);
    if (Number.isFinite(health.offsetMs)) rows.push(['Latest offset', offsetText(health.offsetMs)]);
    if (Number.isFinite(health.reconnects)) rows.push(['Reconnects', String(health.reconnects)]);
    if (health.browser || health.device)
      rows.push([
        'Device',
        health.device === 'activity'
          ? 'Discord Activity'
          : (BROWSER_LABELS[health.browser] || 'Browser') + ' on ' + (DEVICE_LABELS[health.device] || 'unknown device'),
      ]);
    if (health.error) rows.push(['Error', ERROR_LABELS[health.error]]);
    return rows;
  }
  function humanFreshness(freshnessMs) {
    if (!Number.isFinite(freshnessMs)) return 'Freshness unknown';
    const sec = Math.round(freshnessMs / 1000);
    if (sec < 2) return 'Updated just now';
    if (sec < 60) return 'Updated ' + sec + 's ago';
    return 'Updated ' + Math.round(sec / 60) + 'm ago';
  }
  const NO_RECENT_SYNC_REASONS = new Set([
    'no-sessions',
    'measurements-unavailable',
    'measurement-expired',
    'room-unreachable',
    'measurement-stale',
    'measurement-interrupted',
  ]);
  function needsPlayingSample(sync) {
    return getState()?.state?.paused === false && sync?.measurementFreshnessMs > uburoomSyncQuality.RECENT_EVIDENCE_MS;
  }
  function isUnmeasuredSync(sync) {
    if (!sync || typeof sync !== 'object' || needsPlayingSample(sync)) return true;
    if (!Number.isFinite(sync.score) || sync.score < 0 || sync.score > 1) return true;
    if (sync.confidence === 'provisional' || sync.reason === 'clock-unavailable') return true;
    if (sync.confidence === 'confident') return false;
    return (
      ['no-sessions', 'measurements-unavailable', 'measurement-expired'].includes(sync.reason) ||
      (!!sync.sessions?.length && sync.sessions.every(session => session.status === 'disconnected'))
    );
  }
  function unmeasuredSyncLabel(sync, person) {
    const status = sync?.status;
    const reason = sync?.reason;
    if (
      (person && !person.present) ||
      NO_RECENT_SYNC_REASONS.has(reason) ||
      ['stale', 'disconnected', 'offline', 'error'].includes(status)
    ) {
      return 'No recent sync data';
    }
    return 'Calibrating';
  }

  function closeTelemetryCard() {
    if (activeTelemetryAnchor) {
      activeTelemetryAnchor.setAttribute('aria-expanded', 'false');
      activeTelemetryAnchor = null;
    }
    activeTelemetryPersonId = null;
    activeTelemetryRoster = null;
    if (telemetryCardElement) {
      telemetryCardElement.remove();
      telemetryCardElement = null;
    }
  }

  function renderTelemetryCard(person, anchorBtn, roomState, inSettings = false) {
    if (!person || !anchorBtn) {
      closeTelemetryCard();
      return;
    }
    const wasFocusedInCard = !!telemetryCardElement?.contains(document.activeElement);
    const focusedActionId = wasFocusedInCard ? document.activeElement?.id : null;
    const isOpening = !telemetryCardElement || activeTelemetryPersonId !== person.id;
    activeTelemetryPersonId = person.id;
    activeTelemetryAnchor = anchorBtn;
    activeTelemetryRoster = anchorBtn.closest('.room-roster');
    anchorBtn.setAttribute('aria-expanded', 'true');

    let card = telemetryCardElement;
    if (!card) {
      card = document.createElement('div');
      card.className = 'viewer-telemetry-card';
      card.setAttribute('role', 'dialog');
    }
    card.setAttribute('aria-label', 'Viewer info for ' + person.name);

    let header = card.querySelector('.telemetry-card-header');
    let closeBtn = header?.querySelector('.telemetry-card-close');
    const roleGlyph = person.role === 'creator' ? 'creator' : person.role === 'host' ? 'host' : 'user';
    const roleLabel = person.role === 'creator' ? 'Host (creator)' : person.role === 'host' ? 'Host' : 'Viewer';
    if (!header || header.dataset.roleGlyph !== roleGlyph) {
      card.replaceChildren();
      header = node('div', card, undefined, 'telemetry-card-header');
      header.dataset.roleGlyph = roleGlyph;
      const userRow = node('div', header, undefined, 'telemetry-card-user');
      const roleIcon = uburoomIcons.icon(document, roleGlyph);
      roleIcon.classList.add('telemetry-user-icon');
      userRow.append(roleIcon);
      node('strong', userRow, person.name, 'telemetry-user-name');
      const roleTag = node('span', userRow, roleLabel, 'telemetry-role-tag');
      if (person.role === 'creator') roleTag.classList.add('leader');

      closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'icon-button telemetry-card-close';
      closeBtn.setAttribute('aria-label', 'Close viewer info');
      closeBtn.append(uburoomIcons.icon(document, 'close'));
      closeBtn.addEventListener('click', event => {
        event.stopPropagation();
        const targetAnchor = activeTelemetryAnchor;
        closeTelemetryCard();
        targetAnchor?.focus();
      });
      header.append(closeBtn);
    } else {
      const userName = header.querySelector('.telemetry-user-name');
      if (userName) userName.textContent = person.name;
      const roleTag = header.querySelector('.telemetry-role-tag');
      if (roleTag) {
        roleTag.textContent = roleLabel;
        roleTag.classList.toggle('leader', person.role === 'creator');
      }
    }

    // A sync update can arrive between pointerdown and pointerup. Refresh
    // just the readings, leaving unchanged actions connected throughout.
    const readings = header.nextElementSibling || node('div', card);
    readings.replaceChildren();
    if (person.runningPlayback) node('div', readings, 'Running playback', 'hint');
    const sync =
      person.syncQuality && typeof person.syncQuality === 'object'
        ? person.syncQuality
        : { status: 'unknown', reason: 'measurements-unavailable', sessions: [] };
    const unmeasured = isUnmeasuredSync(sync);
    const score = Number.isFinite(sync.score) && sync.score >= 0 && sync.score <= 1 ? sync.score : 1;
    const level = sync.level || uburoomSyncQuality.level(score, sync.lastKnownLevel) || 'excellent';
    const scorePct = Math.round(score * 100);

    const sessions = Array.isArray(sync.sessions) ? sync.sessions.filter(s => s && s.status !== 'disconnected') : [];
    const primarySession = sessions[0] || {};
    const waiting = needsPlayingSample(primarySession);
    const reason = waiting ? 'measurement-stale' : sync.reason || primarySession.reason;
    const status =
      waiting || reason === 'clock-unavailable' || reason === 'room-unreachable'
        ? 'checking'
        : primarySession.status || (sync.status === 'disconnected' || !person.present ? 'offline' : 'unknown');

    const statusRow = node('div', readings, undefined, 'telemetry-status-row');
    const statusPill = node('span', statusRow, 'Device · ' + status, 'telemetry-status-pill');
    statusPill.dataset.status = status;

    const scoreBadge = node(
      'span',
      statusRow,
      unmeasured
        ? unmeasuredSyncLabel(sync, person)
        : 'Sync ' + scorePct + '% (' + (level.charAt(0).toUpperCase() + level.slice(1)) + ')',
      'telemetry-score-badge',
    );
    if (!unmeasured) scoreBadge.dataset.quality = level;

    // Health: the device with the issue first, otherwise the first device that reported.
    const healthSession = (sync.issue ? issueSession(sync) : sessions.find(s => s.health)) || {};
    if (sync.issue && !waiting) {
      const issueLine = node('div', readings, undefined, 'telemetry-issue');
      issueLine.dataset.issue = sync.issue === 'error' ? 'error' : 'warning';
      const issueIcon = uburoomIcons.icon(document, 'alert-triangle');
      issueIcon.setAttribute('aria-hidden', 'true');
      issueLine.append(issueIcon);
      node('span', issueLine, issueText(sync));
    }
    if (healthSession.health) {
      const list = node('dl', readings, undefined, 'telemetry-health');
      for (const [label, value] of healthRows(healthSession.health)) {
        node('dt', list, label);
        node('dd', list, value);
      }
    }
    const detailsBox = node('div', readings, undefined, 'telemetry-details-box');
    node(
      'p',
      detailsBox,
      waiting
        ? 'Waiting for a fresh playback reading from this device.'
        : sync.issue === 'out-of-sync'
          ? 'The score reflects recent timing, buffering and corrections over the last minute.'
          : sync.issue === 'low-buffer' && !healthSession.heldIssueAgeMs
            ? 'This device reported little video buffered ahead.'
            : status === 'paused' && getState()?.state?.paused === false
              ? 'The room is playing while this device is paused.'
              : humanReason(reason || (unmeasured ? 'measurements-unavailable' : undefined)),
      'telemetry-reason-text',
    );
    if (!unmeasured)
      node(
        'p',
        detailsBox,
        humanFreshness(sync.measurementFreshnessMs ?? primarySession.measurementFreshnessMs),
        'telemetry-freshness-text',
      );

    if (sessions.length > 1) {
      const sessionList = node('div', readings, undefined, 'telemetry-session-list');
      node('p', sessionList, 'Connected devices (' + sessions.length + '):', 'telemetry-session-title');
      sessions.forEach((s, idx) => {
        const sRow = node('div', sessionList, undefined, 'telemetry-session-row');
        const sUnmeasured = isUnmeasuredSync(s);
        const sScore = Math.round(Math.max(0, Math.min(1, s.score || 0)) * 100);
        node('span', sRow, 'Device ' + (idx + 1) + ' · ' + (s.status || 'unknown'), 'telemetry-session-device');
        const sBadge = node(
          'span',
          sRow,
          sUnmeasured ? unmeasuredSyncLabel(s, person) : sScore + '%',
          'telemetry-session-score',
        );
        if (!sUnmeasured) sBadge.dataset.quality = s.level || 'excellent';
      });
    }

    const self = roomState?.actorId || getMe()?.account?.id;
    const caps = roomState?.capabilities || {};
    const canKickHosts = (roomState?.roomRole || roomState?.role) === 'creator' || !!getMe()?.adminMode;
    const controlsDisabled = rosterBusy || (inSettings && busy);
    const allowed =
      !inSettings &&
      person.role !== 'creator' &&
      !person.passGuest &&
      (person.explicitHost ? person.id === self || caps.manageHosts : caps.addHosts);
    const kickable =
      !inSettings &&
      !!caps.kickParticipants &&
      person.present &&
      person.id !== self &&
      person.role !== 'creator' &&
      (person.role !== 'host' || canKickHosts);
    const actionKey = JSON.stringify([
      roomState?.id,
      person.id,
      self,
      person.pending,
      person.explicitHost,
      !!allowed,
      !!kickable,
    ]);
    let actions = card.querySelector('.viewer-info-actions');
    if (actions && actions.dataset.key !== actionKey) {
      actions.remove();
      actions = null;
    }
    if (allowed || kickable) {
      actions ||= node('div', card, undefined, 'viewer-info-actions');
      actions.dataset.key = actionKey;
      if (allowed) {
        const label = person.pending
          ? 'Remove assignment'
          : person.explicitHost
            ? person.id === self
              ? 'Give up host role'
              : 'Remove host'
            : 'Make host';
        const hostBtn =
          actions.querySelector('#viewer-info-host-action') ||
          controls.button(document, {
            label,
            icon: person.explicitHost ? 'user' : 'host',
            responsive: false,
          });
        hostBtn.disabled = controlsDisabled;
        hostBtn.onclick = () => void personAction(person, roomState, inSettings, false, anchorBtn);
        hostBtn.id = 'viewer-info-host-action';
        hostBtn.classList.add('viewer-info-action');
        if (!hostBtn.parentNode) actions.append(hostBtn);
      }
      if (kickable) {
        const kickBtn =
          actions.querySelector('#viewer-info-kick-action') ||
          node('button', actions, undefined, 'danger-button viewer-info-action viewer-info-kick');
        kickBtn.id = 'viewer-info-kick-action';
        kickBtn.type = 'button';
        kickBtn.disabled = controlsDisabled;
        kickBtn.setAttribute('aria-label', 'Kick ' + person.name);
        kickBtn.title = 'Kick ' + person.name;
        if (!kickBtn.firstChild) kickBtn.append(uburoomIcons.icon(document, 'karate'), document.createTextNode('Kick'));
        kickBtn.onclick = () => void personAction(person, roomState, inSettings, true, $('room-people-open'));
      }
    }

    const modal = anchorBtn.closest('dialog[open]');
    const hostParent = modal || document.fullscreenElement || document.body;
    if (card.parentNode !== hostParent) hostParent.append(card);
    telemetryCardElement = card;

    const rect = anchorBtn.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    let left = rect.right - cardRect.width;
    if (left < 10) left = 10;
    if (left + cardRect.width > window.innerWidth - 10) left = window.innerWidth - cardRect.width - 10;
    let top = rect.bottom + 6;
    if (top + cardRect.height > window.innerHeight - 10) {
      top = rect.top - cardRect.height - 6;
    }
    card.style.setProperty('--x', Math.round(left) + 'px');
    card.style.setProperty('--y', Math.max(10, Math.round(top)) + 'px');
    card.onkeydown = event => {
      if (event.key !== 'Tab') return;
      const focusables = [...card.querySelectorAll('button:not(:disabled)')];
      if (!focusables.length) return;
      event.preventDefault();
      const index = focusables.indexOf(document.activeElement);
      const next = event.shiftKey
        ? focusables[(index <= 0 ? focusables.length : index) - 1]
        : focusables[(index + 1) % focusables.length];
      next.focus();
    };
    if (isOpening) closeBtn.focus({ preventScroll: true });
    else if (wasFocusedInCard) {
      const nextTarget = (focusedActionId && card.querySelector('#' + CSS.escape(focusedActionId))) || closeBtn;
      nextTarget.focus({ preventScroll: true });
    }
  }

  document.addEventListener(
    'keydown',
    event => {
      if (
        event.key === 'Escape' &&
        telemetryCardElement &&
        event.target.closest?.('dialog[open]') === telemetryCardElement.closest('dialog[open]')
      ) {
        event.preventDefault();
        event.stopPropagation();
        const anchor = activeTelemetryAnchor;
        closeTelemetryCard();
        anchor?.focus();
      }
    },
    true,
  );
  // Firefox can exit fullscreen without delivering an Escape key event.
  document.addEventListener('fullscreenchange', closeTelemetryCard);
  document.addEventListener('pointerdown', event => {
    if (
      telemetryCardElement &&
      !telemetryCardElement.contains(event.target) &&
      !activeTelemetryAnchor?.contains(event.target)
    ) {
      closeTelemetryCard();
    }
  });
  function node(tag, parent, text, className) {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    parent?.append(element);
    return element;
  }
  function button(parent, text, action, disabled = false) {
    if (parent.id === 'room-settings-nav') {
      const control = node('button', parent, text, 'quiet watch-focus');
      control.type = 'button';
      control.disabled = disabled;
      control.addEventListener('click', action);
      return control;
    }
    const settings = text === 'Settings';
    const control = controls.button(document, {
      label: settings ? 'Room settings' : text,
      icon: settings ? 'settings' : text === 'Join' ? 'login' : text === 'Reopen' ? 'reopen' : undefined,
      iconOnly: settings,
      action,
      disabled,
    });
    parent.append(control);
    return control;
  }
  let rosterBusy = false,
    humanCheckBusy = false,
    panelRosterExpanded = false,
    rosterRoom;
  const lessButton = $('room-participants-less'),
    toolsButton = $('room-tools-btn'),
    toolsMenu = $('room-tools-menu'),
    showCheckButton = $('room-human-check-show'),
    humanCheckButton = $('room-human-check-ask'),
    announceButton = $('room-announce-btn'),
    pollButton = $('room-poll-btn');
  const moreButton = node('button', null, '', 'room-roster-more');
  moreButton.id = 'room-participants-more';
  moreButton.type = 'button';
  moreButton.addEventListener('click', event => {
    panelRosterExpanded = true;
    renderLivePeople();
    if (event.detail === 0) lessButton?.focus();
  });
  lessButton?.addEventListener('click', event => {
    panelRosterExpanded = false;
    renderLivePeople();
    if (event.detail === 0) moreButton.focus();
  });
  controls.content(showCheckButton, { icon: 'users-check', label: 'Show check' });
  showCheckButton.addEventListener('click', () => {
    const check = getState()?.humanCheck;
    if (check && !onShowHumanCheck(check.id))
      uburoomPopover.show(toolsButton, { text: 'Finish the playback prompt first.' });
  });
  controls.content(humanCheckButton, { icon: 'users-check', label: 'Readiness check' });
  if (announceButton) controls.content(announceButton, { icon: 'speakerphone', label: 'Announce' });
  if (pollButton) controls.content(pollButton, { icon: 'chart-bar', label: 'Poll' });
  humanCheckButton.addEventListener('click', () => {
    const state = getState();
    const active =
      (Array.isArray(state?.activities) ? state.activities.find(a => a.kind === 'check') : null) || state?.humanCheck;
    if (active) {
      void runHumanCheckAction(() => onClearHumanCheck?.(active.id, humanCheckButton));
      return;
    }
    uburoomDialogs.open($('break-dialog'), humanCheckButton);
  });
  if (toolsButton && toolsMenu) uburoomMenu.attach(toolsButton, toolsMenu, { menu: true });
  function syncToolsVisibility() {
    if (!toolsButton || !toolsMenu) return;
    const visible = Boolean(getState() && toolsMenu.querySelector('button:not([hidden])'));
    toolsButton.hidden = !visible;
    if (!visible && toolsMenu.matches(':popover-open')) toolsMenu.hidePopover();
  }
  const settingsRoster = $('room-current-people'),
    settingsFrame = document.createElement('div');
  settingsFrame.className = 'room-roster-frame';
  settingsRoster.before(settingsFrame);
  settingsFrame.append(settingsRoster);
  const settingsExpand = controls.button(document, { icon: 'chevron', label: 'Expand viewers', iconOnly: true });
  settingsExpand.id = 'room-settings-participants-expand';
  settingsExpand.hidden = true;
  settingsFrame.append(settingsExpand);
  const settingsRosterView = { roster: settingsRoster, frame: settingsFrame, button: settingsExpand };
  settingsRosterView.button.classList.add('room-roster-expand');
  settingsRosterView.button.setAttribute('aria-controls', settingsRosterView.roster.id);
  settingsRosterView.button.addEventListener('click', () => {
    settingsRosterView.frame.classList.toggle('expanded');
    updateRosterSize();
  });
  new ResizeObserver(updateRosterSize).observe(settingsRosterView.roster);
  function updateRosterSize() {
    const { roster, frame, button } = settingsRosterView;
    // Measure only viewer rows so OverlayScrollbars helpers and bottom expand padding do not trigger false overflow.
    const style = getComputedStyle(roster);
    const innerHeight =
      roster.clientHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0);
    const rowsHeight = [...roster.querySelectorAll(':scope > .room-person')].reduce(
      (height, row) => height + row.offsetHeight,
      0,
    );
    const overflow = rowsHeight > innerHeight + 1;
    const expanded = frame.classList.contains('expanded');
    button.hidden = !overflow && !expanded;
    frame.classList.toggle('has-overflow', overflow || expanded);
    button.setAttribute('aria-expanded', String(expanded));
    button.setAttribute('aria-label', expanded ? 'Show fewer viewers' : 'Expand viewers');
    button.title = button.getAttribute('aria-label');
  }
  async function confirmHostAddition(name, value) {
    return (
      (value.roomRole || value.role) !== 'host' ||
      !!getMe()?.adminMode ||
      (await confirm(
        'Make ' +
          name +
          ' a host? You cannot remove their host role afterward. Only the room’s creator or an administrator can remove it.',
        { title: 'Add a host?', confirmLabel: 'Make host' },
      ))
    );
  }
  async function personAction(person, value, inSettings, kick = false, trigger = null) {
    if (rosterBusy || (inSettings && busy)) return;
    if (person.pending) {
      await edit({ action: 'host.pending.remove', provider: person.provider, subject: person.subject });
      return;
    }
    const self = person.id === (value.actorId || getMe()?.account?.id);
    if (!kick && !person.explicitHost && !(await confirmHostAddition(person.name, value))) return;
    if (
      kick &&
      !(await confirm(
        'Remove ' +
          person.name +
          ' from this room? ' +
          (person.guest ? 'They’ll need a new invite to rejoin.' : 'They may rejoin.'),
        {
          title: 'Remove viewer?',
          confirmLabel: 'Remove viewer',
          destructive: true,
        },
      ))
    )
      return;
    if (
      !kick &&
      self &&
      person.explicitHost &&
      !(await confirm(
        value.permissions?.allHosts || value.allHosts
          ? 'Remove your explicit host assignment? You will remain a host while All hosts is on.'
          : 'Give up your host role? You may lose access to this room if it is private or closed.',
        { title: 'Remove host assignment?', confirmLabel: 'Remove assignment' },
      ))
    )
      return;
    const change = {
      action: person.explicitHost ? (self ? 'host.leave' : 'host.remove') : 'host.add',
      userId: person.id,
    };
    if (!kick && inSettings) {
      await edit(change);
      return;
    }
    if (rosterBusy) return;
    const id = value.id;
    rosterBusy = true;
    if (trigger && !inSettings)
      uburoomPopover.show(trigger, { text: kick ? 'Removing…' : 'Saving…', state: 'loading' });
    renderLivePeople();
    if (inSettings) {
      renderSettings();
      setSettingsStatus('Removing viewer…');
    }
    try {
      if (inSettings ? details?.id !== id : getState()?.id !== id) throw new Error('Room changed; try again');
      if (kick) {
        const kickCommand = { action: 'room.kick', args: { userId: person.id } };
        const result = inSettings
          ? await command(id, { epoch: value.epoch, expiresAt: Date.now() + 2900, command: kickCommand })
          : await execute(kickCommand);
        if (result.status !== 'applied') throw new Error(result.message);
      } else {
        const current = await request('room.settings', { roomId: id });
        if (getState()?.id !== id) throw new Error('Room changed; try again');
        await request('room.settings.edit', { roomId: id, args: { revision: current.revision, change } });
      }
      await changed();
      if (inSettings && dialog.open && details?.id === id) {
        await open(id, 'people');
        setSettingsStatus('Viewer removed', true);
      }
      if (trigger && !inSettings)
        uburoomPopover.show(trigger, {
          text: kick ? 'Viewer removed' : 'Host role saved',
          state: 'success',
        });
    } catch (error) {
      if (inSettings && dialog.open && details?.id === id) setSettingsStatus(error.message, false, true);
      else if (getState()?.id === id) {
        if (trigger && !inSettings) uburoomPopover.show(trigger, { text: error.message, state: 'error' });
        fail(error.message);
      }
    } finally {
      rosterBusy = false;
      renderLivePeople();
      if (inSettings && dialog.open && details?.id === id) {
        const notice = $('room-settings-status').textContent;
        renderSettings();
        $('room-settings-status').textContent = notice;
      }
    }
  }
  async function runHumanCheckAction(action) {
    if (humanCheckBusy || typeof action !== 'function') return;
    humanCheckBusy = true;
    renderHumanCheckButton();
    try {
      await action();
    } finally {
      humanCheckBusy = false;
      renderHumanCheckButton();
    }
  }
  function renderHumanCheckButton() {
    const state = getState();
    const check = state?.activities?.find(activity => activity.kind === 'check') || state?.humanCheck;
    const active = !!check;
    const admitted = (state?.participants || []).some(person => person.present && !person.pending);
    const label = active ? 'Cancel ready check' : 'Ask if everyone is ready';
    controls.content(humanCheckButton, { icon: 'users-check', label: active ? 'Cancel check' : 'Readiness check' });
    showCheckButton.hidden = !active || check.mode === 'break';
    humanCheckButton.hidden = !state?.canCheck;
    humanCheckButton.disabled = humanCheckBusy || (!active && !admitted);
    humanCheckButton.setAttribute('aria-pressed', String(active));
    humanCheckButton.setAttribute('aria-label', label);
    humanCheckButton.title = label;
    if (announceButton) {
      announceButton.hidden = !state?.capabilities?.announce;
    }
    if (pollButton) {
      pollButton.hidden = !state?.capabilities?.runPolls;
    }
    syncToolsVisibility();
  }
  // One viewer's answer to the ready check: an icon beside their name, nothing until they answer.
  function humanCheckStatus(status) {
    const badge = document.createElement('span');
    badge.className = 'room-check-status';
    badge.dataset.checkStatus = status;
    const label = status === 'ready' ? 'Ready' : 'Needs a moment';
    badge.title = label;
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', label);
    badge.append(uburoomIcons.icon(document, status === 'ready' ? 'check' : 'clock'));
    return badge;
  }
  function renderPeople(roster, people, value, inSettings = false) {
    const self = value.actorId || getMe()?.account?.id,
      caps = value.capabilities || {};
    const canHost =
      inSettings &&
      !!(caps.addHosts || caps.manageHosts || people.some(person => person.id === self && person.explicitHost));
    const canKick = inSettings && !!caps.kickParticipants,
      canKickHosts = (value.roomRole || value.role) === 'creator' || !!getMe()?.adminMode;
    const peopleView = people.map(p => {
      const sq = p.syncQuality;
      return [
        p.id,
        p.name,
        p.role,
        p.explicitHost,
        p.pending,
        p.provider,
        p.present,
        !!p.guest,
        !!p.passGuest,
        sq && typeof sq === 'object'
          ? [
              sq.status,
              sq.score,
              sq.level,
              sq.confidence,
              sq.reason,
              sq.lastKnownLevel,
              sq.issue,
              sq.sessions?.map(s => [
                s.score,
                s.level,
                s.lastKnownLevel,
                s.status,
                s.confidence,
                s.reason,
                s.issue,
                s.heldIssueAgeMs && Math.max(1, Math.round(s.heldIssueAgeMs / 1000)),
                p.id === activeTelemetryPersonId ? s.health : undefined,
              ]),
            ]
          : null,
      ];
    });
    const live = getState();
    const betweenTitles = live?.id === value.id && live?.ending && !live.mediaId;
    const showSync = !betweenTitles && (!inSettings || !!(value.active || (live?.id === value.id && !value.draft)));
    if (!showSync && activeTelemetryRoster === roster) closeTelemetryCard();
    const humanCheck = !inSettings ? value.humanCheck || null : null;
    const checkAnswers = humanCheck?.answers && typeof humanCheck.answers === 'object' ? humanCheck.answers : null;
    if (!inSettings && people.length <= 10) panelRosterExpanded = false;
    const hasOverflow = !inSettings && people.length > 10;
    const collapsedOverflow = hasOverflow && !panelRosterExpanded;
    const signature = JSON.stringify([
      value.id,
      showSync,
      peopleView,
      self,
      caps,
      rosterBusy,
      inSettings && busy,
      canKickHosts,
      !inSettings && panelRosterExpanded,
      humanCheck ? [humanCheck.id, checkAnswers] : null,
    ]);
    if (roster.dataset.signature === signature) return;
    roster.dataset.signature = signature;
    roster.classList.add('room-roster');
    roster.classList.toggle('has-sync', showSync);
    roster.classList.toggle('can-host', canHost);
    roster.classList.toggle('can-kick', canKick);
    const sortedPeople = sortPeople(people, self);
    const displayedPeople = collapsedOverflow ? sortedPeople.slice(0, 9) : sortedPeople;
    const controlsDisabled = rosterBusy || (inSettings && busy);
    const levels = { excellent: 'Excellent', good: 'Good', fair: 'Fair', poor: 'Poor' };
    const icons = { excellent: 'wifi', good: 'wifi-2', fair: 'wifi-1', poor: 'wifi-0' };
    controls.reconcileList(roster, displayedPeople, {
      key: person => String(person.id),
      create(entry) {
        const row = node('div', null, undefined, 'room-person');
        const roleCell = node('span', row, undefined, 'room-roster-role');
        const nameCell = node('span', row, undefined, 'room-roster-name-cell');
        const username = node('span', nameCell, '', 'room-roster-name');
        const roleSmall = inSettings ? node('small', nameCell, '', 'hint') : null;
        const leader = node('span', nameCell, undefined, 'room-running-playback');
        leader.title = 'Running playback';
        leader.setAttribute('role', 'img');
        leader.setAttribute('aria-label', leader.title);
        leader.append(uburoomIcons.icon(document, 'play'));
        return {
          el: row,
          refs: {
            value,
            roleCell,
            roleMode: null,
            roleActionBtn: null,
            roleHoverIcon: null,
            roleStaticGlyph: null,
            nameCell,
            username,
            roleSmall,
            leader,
            checkBadge: null,
            checkStatus: null,
            qualityBtn: null,
            qualityIconName: null,
            kickCell: null,
            kickBtn: null,
            kickLabel: null,
          },
        };
      },
      patch(entry) {
        const { el: row, item: person, refs } = entry;
        refs.value = value;
        const personId = String(person.id);
        if (row.dataset.personId !== personId) row.dataset.personId = personId;
        const allowed =
          inSettings &&
          person.role !== 'creator' &&
          !person.passGuest &&
          (person.explicitHost ? person.id === self || caps.manageHosts : caps.addHosts);
        const kickable =
          inSettings &&
          canKick &&
          person.present &&
          person.id !== self &&
          person.role !== 'creator' &&
          (person.role !== 'host' || canKickHosts);
        const answer = humanCheck && person.present && !person.pending ? checkAnswers?.[person.id] : undefined;
        const showPersonSync = showSync && person.present && !person.pending;
        const sync =
          showPersonSync && person.syncQuality && typeof person.syncQuality === 'object'
            ? person.syncQuality
            : { status: 'unknown', reason: 'measurements-unavailable', sessions: [] };

        const roleName =
          person.role === 'creator'
            ? 'Host (creator)'
            : person.role === 'host'
              ? 'Host'
              : person.guest
                ? 'Guest'
                : 'Viewer';
        const glyph =
          person.role === 'creator'
            ? 'creator'
            : person.role === 'host'
              ? 'host'
              : person.guest
                ? 'user-question'
                : 'user';
        if (refs.roleCell.title !== roleName) refs.roleCell.title = roleName;
        if (refs.roleCell.getAttribute('aria-label') !== roleName) refs.roleCell.setAttribute('aria-label', roleName);
        if (allowed) {
          const label = person.pending
            ? 'Remove assignment'
            : person.explicitHost
              ? person.id === self
                ? 'Give up host role'
                : 'Remove host'
              : 'Make host';
          const fullLabel = label + ': ' + person.name;
          if (refs.roleMode !== 'action' || !refs.roleActionBtn) {
            const actionBtn = controls.button(document, {
              label: fullLabel,
              icon: glyph,
              iconOnly: true,
              disabled: controlsDisabled,
              action: () => void personAction(entry.item, refs.value, inSettings, false, actionBtn),
            });
            actionBtn.classList.add('room-host-action');
            refs.roleCell.replaceChildren(actionBtn);
            refs.roleActionBtn = actionBtn;
            refs.roleHoverIcon = null;
            refs.roleStaticGlyph = null;
            refs.roleMode = 'action';
          } else {
            controls.content(refs.roleActionBtn, { label: fullLabel, icon: glyph, iconOnly: true });
            refs.roleActionBtn.disabled = controlsDisabled;
          }
          const isPromote = person.role === 'viewer';
          refs.roleActionBtn.classList.toggle('room-host-promote', isPromote);
          if (isPromote) {
            if (!refs.roleHoverIcon || !refs.roleActionBtn.contains(refs.roleHoverIcon)) {
              const hover = uburoomIcons.icon(document, 'host');
              hover.classList.add('room-host-hover');
              refs.roleActionBtn.append(hover);
              refs.roleHoverIcon = hover;
            }
          } else if (refs.roleHoverIcon) {
            refs.roleHoverIcon.remove();
            refs.roleHoverIcon = null;
          }
          const actionId = (inSettings ? 'room-host-' : 'room-roster-host-') + person.id;
          if (refs.roleActionBtn.id !== actionId) refs.roleActionBtn.id = actionId;
        } else if (refs.roleMode !== 'static' || refs.roleStaticGlyph !== glyph) {
          refs.roleCell.replaceChildren(uburoomIcons.icon(document, glyph));
          refs.roleActionBtn = null;
          refs.roleHoverIcon = null;
          refs.roleStaticGlyph = glyph;
          refs.roleMode = 'static';
        }

        controls.setRosterName(refs.username, person.name, {
          guest: person.guest,
          self: !inSettings && person.id === self,
        });
        refs.leader.hidden = !person.runningPlayback;
        if (refs.roleSmall) {
          const smallText = roleName + (!person.present && !person.pending ? ' · Away' : '');
          if (refs.roleSmall.textContent !== smallText) refs.roleSmall.textContent = smallText;
        }
        const wantedCheck = answer === 'ready' || answer === 'hold' ? answer : null;
        if (wantedCheck !== refs.checkStatus) {
          refs.checkBadge?.remove();
          refs.checkBadge = wantedCheck ? humanCheckStatus(wantedCheck) : null;
          if (refs.checkBadge) refs.nameCell.append(refs.checkBadge);
          refs.checkStatus = wantedCheck;
        }
        let userTitle = person.name;
        if (person.guest) userTitle += ' · Guest (name not verified)';
        if (person.pending) {
          userTitle += ' · Awaiting ' + (person.provider === 'discord' ? 'Discord' : 'Plex') + ' sign-in';
        }
        if (refs.username.title !== userTitle) refs.username.title = userTitle;
        if (person.guest || person.pending) {
          if (refs.username.getAttribute('aria-label') !== userTitle) {
            refs.username.setAttribute('aria-label', userTitle);
          }
        } else {
          refs.username.removeAttribute('aria-label');
        }

        if (showPersonSync) {
          const unmeasured = isUnmeasuredSync(sync);
          const score = Number.isFinite(sync.score) && sync.score >= 0 && sync.score <= 1 ? sync.score : 1;
          const level = sync.level || uburoomSyncQuality.level(score, sync.lastKnownLevel) || 'excellent';
          const sessions = Array.isArray(sync.sessions)
            ? sync.sessions.filter(
                session =>
                  session &&
                  Number.isFinite(session.score) &&
                  session.status !== 'disconnected' &&
                  session.status !== 'stale',
              )
            : [];
          const scoreLines = sessions.length
            ? sessions.map(session => {
                if (isUnmeasuredSync(session)) return 'Sync quality: ' + unmeasuredSyncLabel(session, person);
                const val = Math.max(0, Math.min(1, session.score));
                const sessionLevel =
                  uburoomSyncQuality.level(val, session.level || session.lastKnownLevel) || 'excellent';
                return 'Sync quality: ' + Math.round(val * 100) + '% (' + levels[sessionLevel] + ')';
              })
            : [
                'Sync quality: ' +
                  (unmeasured
                    ? unmeasuredSyncLabel(sync, person)
                    : Math.round(score * 100) + '% (' + levels[level] + ')'),
              ];
          const tooltip = scoreLines.join('\n');
          if (!refs.qualityBtn) {
            const quality = node('button', null, undefined, 'room-roster-sync-quality');
            quality.type = 'button';
            quality.setAttribute('aria-haspopup', 'dialog');
            quality.addEventListener('click', event => {
              event.stopPropagation();
              if (activeTelemetryPersonId === entry.item.id) closeTelemetryCard();
              else renderTelemetryCard(entry.item, quality, refs.value, inSettings);
            });
            refs.nameCell.after(quality);
            refs.qualityBtn = quality;
            refs.qualityIconName = null;
          }
          const quality = refs.qualityBtn;
          if (!unmeasured) {
            if (quality.dataset.quality !== level) quality.dataset.quality = level;
          } else {
            delete quality.dataset.quality;
          }
          const confidence =
            sync.confidence === 'confident'
              ? 'confident'
              : sync.confidence === 'provisional'
                ? 'provisional'
                : 'reduced';
          if (quality.dataset.confidence !== confidence) quality.dataset.confidence = confidence;
          const expanded = activeTelemetryPersonId === person.id && activeTelemetryRoster === roster ? 'true' : 'false';
          if (quality.getAttribute('aria-expanded') !== expanded) quality.setAttribute('aria-expanded', expanded);
          const warning = sync.issue && issueText(sync);
          const nextTitle = warning ? warning + '\n' + tooltip : tooltip;
          const nextAria = 'Sync details for ' + person.name + ': ' + nextTitle.replace(/\n/g, ', ');
          if (sync.issue) {
            if (!inSettings && quality.dataset.issueLabel !== warning) quality.dataset.issueLabel = warning;
            const issueKind = sync.issue === 'error' ? 'error' : 'warning';
            if (quality.dataset.issue !== issueKind) quality.dataset.issue = issueKind;
          } else {
            delete quality.dataset.issue;
            delete quality.dataset.issueLabel;
          }
          if (quality.title !== nextTitle) quality.title = nextTitle;
          if (quality.getAttribute('aria-label') !== nextAria) quality.setAttribute('aria-label', nextAria);
          const iconName = sync.issue ? 'alert-triangle' : icons[level] || 'wifi';
          if (refs.qualityIconName !== iconName) {
            const qualityIcon = uburoomIcons.icon(document, iconName);
            qualityIcon.setAttribute('aria-hidden', 'true');
            quality.replaceChildren(qualityIcon);
            refs.qualityIconName = iconName;
          }
        } else if (refs.qualityBtn) {
          refs.qualityBtn.remove();
          refs.qualityBtn = null;
          refs.qualityIconName = null;
        }

        row.classList.toggle('has-kick', !!kickable);
        if (kickable) {
          const kickLabel = 'Kick ' + person.name;
          if (!refs.kickCell || !refs.kickBtn) {
            const cell = node('span', row, undefined, 'room-roster-action');
            const kickBtn = controls.button(document, {
              label: kickLabel,
              icon: 'karate',
              iconOnly: true,
              disabled: controlsDisabled,
              action: () => void personAction(entry.item, refs.value, inSettings, true, kickBtn),
            });
            kickBtn.classList.add('watch-header-control');
            cell.append(kickBtn);
            refs.kickCell = cell;
            refs.kickBtn = kickBtn;
            refs.kickLabel = kickLabel;
          } else {
            if (refs.kickLabel !== kickLabel) {
              controls.content(refs.kickBtn, { label: kickLabel, icon: 'karate', iconOnly: true });
              refs.kickLabel = kickLabel;
            }
            refs.kickBtn.disabled = controlsDisabled;
          }
          const kickId = (inSettings ? 'room-settings-kick-' : 'room-kick-') + person.id;
          if (refs.kickBtn.id !== kickId) refs.kickBtn.id = kickId;
        } else if (refs.kickCell) {
          refs.kickCell.remove();
          refs.kickCell = null;
          refs.kickBtn = null;
          refs.kickLabel = null;
        }

        if (activeTelemetryPersonId === person.id && (!activeTelemetryRoster || activeTelemetryRoster === roster)) {
          const quality = refs.qualityBtn;
          if (quality) {
            queueMicrotask(() => {
              if (activeTelemetryPersonId === person.id && activeTelemetryRoster === roster && quality.isConnected)
                renderTelemetryCard(person, quality, value, inSettings);
            });
          }
        }
      },
    });
    if (
      activeTelemetryPersonId &&
      activeTelemetryRoster === roster &&
      !displayedPeople.some(person => person.id === activeTelemetryPersonId)
    ) {
      closeTelemetryCard();
    }
    if (!inSettings) {
      const rowCount =
        sortedPeople.length <= 5
          ? Math.max(1, sortedPeople.length)
          : collapsedOverflow
            ? 5
            : Math.ceil(sortedPeople.length / 2);
      roster.style.setProperty('--roster-rows', String(rowCount));
      if (collapsedOverflow) {
        const hiddenCount = sortedPeople.length - 9;
        moreButton.textContent = '+' + hiddenCount + ' more';
        moreButton.setAttribute('aria-label', 'Show ' + hiddenCount + ' more viewers');
        roster.append(moreButton);
      } else {
        moreButton.remove();
      }
      if (lessButton) lessButton.hidden = !(hasOverflow && panelRosterExpanded);
    }
  }
  function renderSettingsPeople(value, liveState = getState()) {
    if (!value) return;
    const isLiveCurrent = !!(liveState && !value.draft && liveState.id === value.id);
    const liveParticipants = isLiveCurrent && Array.isArray(liveState.participants) ? liveState.participants : null;
    const liveById = new Map((liveParticipants || []).map(p => [p.id, p]));
    const viewerById = new Map((value.viewers || []).map(v => [v.id, v]));
    const peopleById = new Map();
    for (const person of value.candidates || []) {
      const live = liveById.get(person.id);
      const viewer = viewerById.get(person.id);
      const present = liveParticipants ? !!live?.present : viewerById.has(person.id);
      peopleById.set(person.id, {
        ...person,
        role:
          person.id === value.creator.id
            ? 'creator'
            : value.hosts.some(host => host.id === person.id) || (value.permissions.allHosts && !person.passGuest)
              ? 'host'
              : 'viewer',
        explicitHost: value.hosts.some(host => host.id === person.id),
        present,
        runningPlayback: live?.runningPlayback,
        syncQuality: live?.syncQuality ?? viewer?.syncQuality,
      });
    }
    for (const live of liveParticipants || []) {
      if (!live.present || peopleById.has(live.id)) continue;
      peopleById.set(live.id, live);
    }
    const people = [...peopleById.values()];
    people.push(
      ...(value.pendingHosts || []).map(person => ({
        ...person,
        id: 'pending-' + person.provider + '-' + person.subject,
        role: 'host',
        explicitHost: true,
        present: false,
        pending: true,
      })),
    );
    const viewerLimit = Math.min(
      value.maxMembers || value.serverMaxMembers || getMe()?.roomLimits?.maxMembers || 20,
      value.serverMaxMembers || getMe()?.roomLimits?.maxMembers || 20,
    );
    const presentCount = isLiveCurrent
      ? (liveState.viewers ?? people.filter(person => person.present && !person.pending).length)
      : new Set((value.viewers || []).map(person => person.id)).size;
    $('room-viewer-count').textContent = 'Viewers (' + presentCount + '/' + viewerLimit + ')';
    renderPeople($('room-current-people'), people, value, true);
    updateRosterSize();
  }
  // A new viewer must not move a queue button out from under the pointer.
  // Hold just the roster's measured space while the queue is in use. The
  // contents, presence and count still update immediately.
  const queuePanel = $('queue-panel');
  const participants = $('room-participants');
  function holdRoster() {
    if (document.body.dataset.tabs === 'on' || participants.style.height || !participants.offsetHeight) return;
    participants.style.height = participants.offsetHeight + 'px';
    participants.style.overflow = 'auto';
  }
  function releaseRoster() {
    if (queuePanel.matches(':hover, :focus-within')) return;
    participants.style.height = '';
    participants.style.overflow = '';
  }
  queuePanel.addEventListener('pointerenter', event => {
    if (event.pointerType === 'mouse') holdRoster();
  });
  queuePanel.addEventListener('pointerleave', releaseRoster);
  queuePanel.addEventListener('focusin', holdRoster);
  queuePanel.addEventListener('focusout', () => requestAnimationFrame(releaseRoster));

  function renderLivePeople() {
    const state = getState();
    if (rosterRoom !== state?.id) {
      rosterRoom = state?.id;
      panelRosterExpanded = false;
    }
    renderHumanCheckButton();
    // Retained membership is useful in Settings but does not count as a connected viewer.
    renderPeople(
      $('room-participants'),
      (state?.participants || []).filter(person => person.present || person.pending),
      state || {},
    );
    if (dialog.open && details && !details.draft && details.id === state?.id) renderSettingsPeople(details, state);
    roomSync.render(state);
  }
  let openedFromSaved = false,
    draftRecord;
  const popups = uburoomDialogs,
    confirm = popups.confirm;
  const show = target => popups.open(target);
  let capacityDraft;
  popups.register(dialog, {
    busy: () => busy || rosterBusy,
    dirty: () =>
      !!details &&
      (renameDraft !== details.name ||
        (capacityDraft !== undefined &&
          Number(capacityDraft) !== Number(details.maxMembers || $('room-member-limit').max))),
  });
  popups.register($('room-dialog'), { busy: () => busy });
  async function loadSaved(nextOffset = offset) {
    if (!getMe()?.durableRooms) {
      $('room-reopen').hidden = true;
      return;
    }
    const ticket = ++savedGeneration;
    offset = nextOffset;
    $('room-chooser-refresh').classList.add('spinning');
    try {
      const result = await request('rooms.saved', { args: { offset } });
      if (ticket !== savedGeneration || !$('room-dialog').open || busy) return;
      total = result.total;
      const savedContainer = $('saved-rooms');
      controls.reconcileList(savedContainer, result.rooms, {
        key: room => String(room.id),
        create(entry) {
          const row = node('div', null, undefined, 'saved-room');
          const copy = node('div', row);
          const nameEl = node('strong', copy, '');
          const statusEl = node('p', copy, '', 'hint');
          const lastActiveEl = node('p', copy, '', 'hint');
          const actions = node('div', row, undefined, 'room-actions');
          const primaryBtn = button(actions, 'Reopen', async () => {
            const room = entry.item;
            const currentRoom = room.active && getState()?.id === room.id;
            if (currentRoom) {
              $('room-dialog').close('cancel');
              return;
            }
            if (busy) return;
            busy = true;
            savedGeneration++;
            const original = [...actions.querySelectorAll('button')];
            original.forEach(control => (control.disabled = true));
            $('room-saved-status').textContent = room.active ? 'Joining room…' : 'Opening room…';
            $('room-dialog').setAttribute('aria-busy', 'true');
            try {
              const opened = room.active
                ? room
                : await request('room.reopen', { roomId: room.id }, { timeoutMs: 35000 });
              await join(opened.id);
              $('room-dialog').close('reopened');
            } catch (error) {
              $('room-dialog-error').textContent = error.message;
            } finally {
              busy = false;
              $('room-chooser-refresh').classList.remove('spinning');
              $('room-dialog').removeAttribute('aria-busy');
              $('room-saved-status').textContent = '';
              original.forEach(control => (control.disabled = false));
            }
          });
          button(actions, 'Settings', () => {
            openedFromSaved = true;
            $('room-dialog').close('settings');
            void open(entry.item.id);
          });
          return {
            el: row,
            refs: { nameEl, statusEl, retentionEl: null, lastActiveEl, primaryBtn, primaryLabel: 'Reopen' },
          };
        },
        patch(entry) {
          const { el: row, item: room, refs } = entry;
          const roomId = String(room.id);
          const currentRoom = room.active && getState()?.id === room.id;
          if (row.dataset.roomId !== roomId) row.dataset.roomId = roomId;
          if (refs.nameEl.textContent !== room.name) refs.nameEl.textContent = room.name;
          const statusText =
            (room.recovering ? 'Recovering' : room.active ? 'Open' : 'Closed') +
            ' · ' +
            (room.title ? room.title + ' · Paused at ' + format(room.position) : 'No video selected');
          if (refs.statusEl.textContent !== statusText) refs.statusEl.textContent = statusText;
          if (room.retentionReason) {
            if (!refs.retentionEl) {
              refs.retentionEl = node('small', null, '', 'hint');
              refs.statusEl.after(refs.retentionEl);
            }
            if (refs.retentionEl.textContent !== room.retentionReason) {
              refs.retentionEl.textContent = room.retentionReason;
            }
          } else if (refs.retentionEl) {
            refs.retentionEl.remove();
            refs.retentionEl = null;
          }
          const lastText =
            'Last active ' +
            new Date(room.lastAccessedAt).toLocaleString() +
            ' · ' +
            room.members +
            ' / ' +
            room.maxMembers +
            ' people';
          if (refs.lastActiveEl.textContent !== lastText) refs.lastActiveEl.textContent = lastText;
          const nextLabel = currentRoom ? 'Cancel' : room.active ? 'Join' : 'Reopen';
          if (refs.primaryLabel !== nextLabel) {
            controls.content(refs.primaryBtn, {
              label: nextLabel,
              icon: nextLabel === 'Join' ? 'login' : nextLabel === 'Reopen' ? 'reopen' : undefined,
            });
            refs.primaryLabel = nextLabel;
          }
        },
      });
      $('room-saved-status').textContent =
        total > 50
          ? offset + 1 + '–' + Math.min(offset + 50, total) + ' of ' + total
          : total
            ? ''
            : 'No saved rooms yet.';
      $('room-saved-pagination').hidden = $('room-saved-previous').hidden = $('room-saved-next').hidden = total <= 50;
      $('room-saved-previous').disabled = offset === 0;
      $('room-saved-next').disabled = offset + 50 >= total;
    } catch (error) {
      if (ticket === savedGeneration) $('room-saved-status').textContent = error.message;
    } finally {
      if (ticket === savedGeneration) $('room-chooser-refresh').classList.remove('spinning');
    }
  }
  function format(position) {
    const seconds = Math.floor(position || 0);
    return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  }
  async function open(id, targetSection = 'general') {
    const switchingRoom = !dialog.open || details?.id !== id;
    if (switchingRoom) {
      $('room-settings-name').textContent = $('room-role').textContent = '';
      $('room-host-disclosure').open = $('room-dates').open = false;
      clearSearch();
      $('room-person-search').value = '';
    }
    selectSection(targetSection);
    const ticket = ++generation;
    visibilityDraft = undefined;
    if (switchingRoom) {
      details = undefined;
      $('room-settings-content').hidden = true;
    }
    setSettingsStatus('Loading room settings…');
    if (!dialog.open) show(dialog);
    try {
      const result = await request('room.settings', { roomId: id });
      if (ticket !== generation || !dialog.open) return;
      details = result;
      if (draftRoom !== id) {
        renameDraft = result.name;
        capacityDraft = undefined;
        draftRoom = id;
      }
      setSettingsStatus('');
      renderSettings();
    } catch (error) {
      if (ticket === generation && dialog.open) setSettingsStatus(error.message, false, true);
    }
  }
  function draftOptions() {
    if (!draftRecord) return {};
    return {
      keepEmpty: !!draftRecord.keepEmpty,
      maxMembers: draftRecord.maxMembers ?? null,
      name: draftRecord.name,
      visibility: draftRecord.visibility,
      ...(draftRecord.permissionsEdited ? { permissions: structuredClone(draftRecord.permissions) } : {}),
      autoplay: draftRecord.autoplay.enabled,
    };
  }
  function openDraft(options) {
    const person = { id: getMe().account.id, name: getMe().name };
    const base = draftRecord || {
      canSetAllHosts: true,
      allHosts: false,
      actorId: person.id,
      pendingHosts: [],
      id: 'draft-' + crypto.randomUUID(),
      draft: true,
      creator: person,
      candidates: [person],
      hosts: [],
      viewers: [],
      role: 'creator',
      active: false,
      hasLiveRoom: false,
      hasBookmark: false,
      revision: 0,
      permissions: newRoomPolicy(getMe().roomPermissionDefaults, options),
      autoplay: { enabled: true },
      queueSummary: { queueRevision: 0 },
      capabilities: Object.fromEntries(
        [...Object.keys(labels), 'manageHosts', 'managePermissions', 'transferCreator'].map(key => [
          key,
          !['deleteRoom', 'closeRoom', 'transferCreator'].includes(key),
        ]),
      ),
    };
    draftRecord = { ...base, name: options.name?.trim() || 'Room', visibility: options.visibility };
    details = draftRecord;
    capacityDraft = undefined;
    visibilityDraft = undefined;
    draftRoom = details.id;
    renameDraft = details.name;
    openedFromSaved = false;
    generation++;
    selectSection('general');
    if (!dialog.open) show(dialog);
    setSettingsStatus('');
    renderSettings();
  }
  async function savePlayback(change) {
    if (!details) throw new Error('Open room settings first');
    const release = popups.hold(dialog);
    try {
      const target = details,
        id = target.id;
      if (target.draft) {
        if (change.autoplay !== undefined) target.autoplay.enabled = change.autoplay;
        draftRecord = target;
        draftChanged?.(draftOptions());
        renderSettings();
        return target;
      }
      let result;
      if (getState()?.id === id && target.active) {
        await execute({ action: 'media.autoplay.set', args: { enabled: change.autoplay } });
        result = await request('room.settings', { roomId: id });
      } else
        result = await request('room.settings.edit', {
          roomId: id,
          args: { revision: target.revision, change: { action: 'autoplay', enabled: change.autoplay } },
        });
      if (details?.id === id && dialog.open) {
        details = result;
        renderSettings();
      }
      await changed();
      return result;
    } finally {
      release();
    }
  }
  let searchTimer,
    searchGeneration = 0,
    searchIndex = -1,
    searchButtons = [];
  function renderSearchResults(results) {
    searchButtons = [];
    controls.reconcileList($('room-person-results'), results, {
      key: person => (person.userId ? 'u:' + person.userId : 'p:' + person.provider + ':' + person.subject),
      create(entry) {
        const control = controls.button(document, {
          label: '',
          action: async () => {
            const person = entry.item;
            if (busy || person.assigned) return;
            if (!(await confirmHostAddition(person.name, details))) return;
            clearSearch();
            $('room-person-search').value = '';
            await edit(
              person.userId
                ? { action: 'host.add', userId: person.userId }
                : { action: 'host.pending.add', provider: person.provider, subject: person.subject },
            );
          },
        });
        control.setAttribute('role', 'option');
        control.setAttribute('aria-selected', 'false');
        control.tabIndex = -1;
        const nameEl = node('strong', control, '');
        const captionEl = node('small', control, '', 'hint');
        return { el: control, refs: { nameEl, captionEl } };
      },
      patch(entry) {
        const { el: control, item: person, index, refs } = entry;
        control.id = 'room-person-result-' + index;
        control.disabled = !!person.assigned;
        if (refs.nameEl.textContent !== person.name) refs.nameEl.textContent = person.name;
        const cap =
          person.caption + (person.assigned ? ' · Already assigned' : person.host ? ' · Host through All hosts' : '');
        if (refs.captionEl.textContent !== cap) refs.captionEl.textContent = cap;
        searchButtons.push(control);
      },
    });
  }
  const hostSearch = $('room-person-search');
  const hostPopup = $('room-person-popup');
  function placeHostResults() {
    const anchor = hostSearch.getBoundingClientRect();
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop || 0;
    const above = anchor.top - top - 14;
    const below = top + (viewport?.height || innerHeight) - anchor.bottom - 14;
    // Prefer the space above the field so Invite remains available below.
    const up = above >= 180 || above > below;
    hostPopup.style.setProperty('--x', anchor.left + 'px');
    hostPopup.style.setProperty('--y', (up ? anchor.top - 6 : anchor.bottom + 6) + 'px');
    hostPopup.style.setProperty('--field-width', anchor.width + 'px');
    hostPopup.style.setProperty('--available', Math.max(0, up ? above : below) + 'px');
    hostPopup.classList.toggle('above', up);
  }
  function dismissHostResults(event) {
    if (event.target !== hostSearch && !hostPopup.contains(event.target)) clearSearch();
  }
  let searchListeners;
  function showHostResults() {
    // Only the active suggestion list should handle Escape.
    uburoomPopover.dismiss();
    placeHostResults();
    hostPopup.showPopover();
    searchListeners = new AbortController();
    const { signal } = searchListeners;
    document.addEventListener('pointerdown', dismissHostResults, { capture: true, signal });
    document.addEventListener('focusin', dismissHostResults, { signal });
    $('room-settings-panels').addEventListener('scroll', clearSearch, { signal });
    window.addEventListener('resize', placeHostResults, { signal });
    window.visualViewport?.addEventListener('resize', placeHostResults, { signal });
    window.visualViewport?.addEventListener('scroll', placeHostResults, { signal });
  }
  function clearSearch() {
    searchListeners?.abort();
    if (hostPopup.matches(':popover-open')) hostPopup.hidePopover();
    clearTimeout(searchTimer);
    searchGeneration++;
    searchIndex = -1;
    renderSearchResults([]);
    $('room-person-search').setAttribute('aria-expanded', 'false');
    $('room-person-search').removeAttribute('aria-activedescendant');
    $('room-person-search-status').textContent = '';
  }
  function selectSearch(index) {
    searchIndex = index;
    searchButtons.forEach((button, i) => button.setAttribute('aria-selected', String(i === index)));
    if (index >= 0) {
      $('room-person-search').setAttribute('aria-activedescendant', searchButtons[index].id);
      searchButtons[index].scrollIntoView({ block: 'nearest' });
    } else $('room-person-search').removeAttribute('aria-activedescendant');
  }
  function searchHosts() {
    clearSearch();
    const query = $('room-person-search').value.trim(),
      target = details,
      ticket = searchGeneration;
    if (!query || !target?.capabilities.addHosts || target.draft) return;
    showHostResults();
    $('room-person-search-status').textContent = 'Searching…';
    searchTimer = setTimeout(async () => {
      try {
        const result = await request('room.people', { roomId: target.id, args: { q: query } });
        if (ticket !== searchGeneration || details?.id !== target.id || !dialog.open || !details.capabilities.addHosts)
          return;
        renderSearchResults(result.results);
        $('room-person-search').setAttribute('aria-expanded', String(searchButtons.length > 0));
        $('room-person-search-status').textContent = [
          result.results.length
            ? result.results.length +
              (result.results.length === 1 ? ' result.' : ' results.') +
              ' Choose a person to assign host.'
            : 'No matching people.',
          ...result.notices,
        ].join(' ');
      } catch (error) {
        if (ticket === searchGeneration) $('room-person-search-status').textContent = error.message;
      }
    }, 250);
  }
  hostSearch.addEventListener('input', searchHosts);
  hostSearch.addEventListener('click', () => {
    if (!hostPopup.matches(':popover-open')) searchHosts();
  });
  hostSearch.addEventListener('keydown', event => {
    if (event.key === 'Escape' && hostPopup.matches(':popover-open')) {
      event.preventDefault();
      event.stopPropagation();
      clearSearch();
    } else if (event.key === 'ArrowDown' && !hostPopup.matches(':popover-open') && hostSearch.value) {
      event.preventDefault();
      searchHosts();
    } else if (['ArrowDown', 'ArrowUp'].includes(event.key) && searchButtons.length) {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      selectSearch((searchIndex + step + searchButtons.length) % searchButtons.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (searchIndex >= 0) searchButtons[searchIndex].click();
    }
  });
  const permissionControls = new Map();
  const PERMISSION_GROUPS = Object.entries({
    Playback: ['playPause', 'seek', 'chooseMedia'],
    Queue: ['addQueue', 'suggestMedia', 'editQueue', 'autoplay'],
    'Room tools': ['announce', 'runPolls'],
    'Room management': ['roomSettings', 'closeRoom', 'deleteRoom', 'addHosts', 'kickParticipants', 'allHosts'],
    Continuity: ['continueWithoutHost'],
  });
  const PERMISSION_ROWS = [
    { kind: 'header', key: 'header' },
    ...PERMISSION_GROUPS.flatMap(([group, keys]) => [
      { kind: 'group', key: 'group:' + group, group },
      ...keys.map(cap => ({ kind: 'perm', key: 'perm:' + cap, cap })),
    ]),
  ];
  function ensurePermissionTable() {
    function permissionTitle(row, key, label) {
      const cell = node('th', row);
      cell.scope = 'row';
      const title = node('span', cell, label, 'permission-name');
      title.dataset.permissionTitle = key;
      if (!descriptions[key]) return;
      const caption = node('small', cell, descriptions[key], 'permission-caption');
      caption.id = 'permission-description-' + key;
      title.setAttribute('aria-describedby', caption.id);
    }
    function permissionButton(cell, { label, checked, disabled, reason, action }) {
      const handle = controls.permissionButton(document, { label, checked, disabled, reason, action });
      handle.element.classList.add('permission-button');
      cell.append(handle.element);
      return handle;
    }
    controls.reconcileList($('room-permissions'), PERMISSION_ROWS, {
      key: row => row.key,
      create(entry) {
        const spec = entry.item;
        const row = node('tr', null);
        if (spec.kind === 'header') {
          for (const [label, role] of [
            ['Permission', ''],
            ['Host', 'host'],
            ['Viewer', 'viewer'],
          ]) {
            const cell = node('th', row, label);
            cell.scope = 'col';
            if (role) cell.dataset.permissionRole = role;
          }
          return { el: row };
        }
        if (spec.kind === 'group') {
          const heading = node('th', row, spec.group, 'permission-group');
          heading.colSpan = 3;
          return { el: row };
        }
        const key = spec.cap;
        const label = key === 'allHosts' ? 'Everyone is host' : labels[key];
        row.dataset.permissionRow = key;
        permissionTitle(row, key, label);
        if (key === 'allHosts') {
          const cell = node('td', row);
          cell.colSpan = 2;
          const handle = permissionButton(cell, {
            label,
            checked: false,
            disabled: false,
            reason: '',
            action: () => details && void edit({ action: 'allHosts', enabled: !details.permissions.allHosts }),
          });
          handle.element.id = 'room-all-hosts';
          handle.element.setAttribute('aria-describedby', 'permission-description-allHosts');
          permissionControls.set('allHosts', handle);
          return { el: row };
        }
        for (const role of ['host', 'viewer']) {
          const cell = node('td', row);
          cell.dataset.permissionRole = role;
          const handle = permissionButton(cell, {
            label: (role === 'host' ? 'Host' : 'Viewer') + ': ' + label,
            checked: false,
            disabled: false,
            reason: '',
            action: () =>
              details &&
              void edit({ action: 'permissions', role, permissions: { [key]: !details.permissions[role][key] } }),
          });
          handle.element.dataset.role = role;
          handle.element.dataset.permission = key;
          if (descriptions[key]) handle.element.setAttribute('aria-describedby', 'permission-description-' + key);
          permissionControls.set(role + ':' + key, handle);
        }
        return { el: row };
      },
    });
  }
  function renderSettings() {
    const value = details;
    if (!value) return;
    $('room-settings-content').hidden = false;
    $('room-settings-panels').setAttribute('aria-busy', String(busy));
    $('room-role').textContent = getMe()?.adminMode ? 'Admin mode' : '';
    $('room-settings-name').textContent = value.name;
    $('room-settings-name').title = value.name;
    $('room-keep-empty').closest('.settings-row').hidden = !!value.defaultRoom;
    $('room-keep-empty').checked = !!value.keepEmpty;
    $('room-keep-empty').disabled = busy || !value.capabilities.roomSettings;
    // Only the people who curate the lineup can hide it; a draft room has no lineup yet.
    $('room-mystery-row').hidden = !!value.draft || !value.canMystery;
    $('room-mystery').checked = !!value.mystery;
    $('room-mystery').disabled = busy;
    $('room-member-limit').max = value.serverMaxMembers || getMe()?.roomLimits?.maxMembers || 20;
    if (document.activeElement !== $('room-member-limit'))
      $('room-member-limit').value = capacityDraft ?? value.maxMembers ?? $('room-member-limit').max;
    $('room-member-limit').disabled = $('room-member-limit-save').disabled = busy || !value.capabilities.roomSettings;
    $('room-lifetime-details').textContent = value.createdAt
      ? 'Created ' +
        new Date(value.createdAt).toLocaleString() +
        ' · Last active ' +
        new Date(value.lastAccessedAt).toLocaleString()
      : '';
    $('room-dates').hidden = !value.createdAt;
    $('room-capacity-details').textContent = 'Server maximum ' + $('room-member-limit').max;
    $('room-visibility-row').hidden = !!value.defaultRoom;
    const shownVisibility = visibilityDraft ?? value.visibility;
    $('room-visibility-details').textContent = visibilityHints[shownVisibility] || visibilityHints.public;
    updateFieldActions();
    if ($('room-rename').value !== renameDraft) $('room-rename').value = renameDraft;
    $('room-settings-visibility').value = shownVisibility;
    for (const id of ['room-rename', 'room-rename-save', 'room-settings-visibility'])
      $(id).disabled = busy || !value.capabilities.roomSettings;
    $('room-host-disclosure').hidden = !!value.draft || !value.capabilities.addHosts;
    $('room-person-search').disabled = busy;
    if (!value.capabilities.addHosts) clearSearch();
    $('room-host-inheritance').textContent = value.permissions.allHosts
      ? 'Everyone is host. Everyone uses the host permissions below.'
      : 'Hosts also receive viewer permissions.';
    $('room-permission-custom').classList.toggle('all-hosts', !!value.permissions.allHosts);
    renderSettingsPeople(value);
    renderInvite(value);
    const previousTransfer = $('room-transfer-target').value;
    const transferGroup = $('room-transfer-target-group');
    const transferSig = JSON.stringify(value.hosts.map(p => [p.id, p.name]));
    if ($('room-transfer-target').dataset.signature !== transferSig) {
      $('room-transfer-target').dataset.signature = transferSig;
      $('room-transfer-target').replaceChildren();
      if (transferGroup) transferGroup.replaceChildren();
      for (const person of value.hosts) {
        const option = node('option', $('room-transfer-target'), person.name);
        option.value = person.id;
        if (transferGroup) {
          const btn = node('button', transferGroup, person.name, 'group-button');
          btn.type = 'button';
          btn.dataset.value = person.id;
          btn.title = 'Transfer this room to ' + person.name;
          btn.addEventListener('click', () => {
            $('room-transfer-target').value = person.id;
            for (const b of transferGroup.querySelectorAll('button'))
              b.setAttribute('aria-pressed', String(b.dataset.value === person.id));
          });
        }
      }
    }
    if (value.hosts.some(h => h.id === previousTransfer)) $('room-transfer-target').value = previousTransfer;
    else if (value.hosts.length) $('room-transfer-target').value = value.hosts[0].id;
    if (transferGroup && value.hosts.length) {
      for (const b of transferGroup.querySelectorAll('button'))
        b.setAttribute('aria-pressed', String(b.dataset.value === $('room-transfer-target').value));
    }
    $('room-transfer-target').disabled = busy || !value.capabilities.transferCreator || !value.hosts.length;
    for (const control of transferGroup?.querySelectorAll('button') || [])
      control.disabled = $('room-transfer-target').disabled;
    if (transferGroup) controls.segmented(transferGroup);
    $('room-transfer').disabled = busy || !value.capabilities.transferCreator || !value.hosts.length;
    $('room-transfer-row').hidden = !!value.defaultRoom;
    $('room-transfer-add-host').hidden = !!value.hosts.length || $('room-host-disclosure').hidden;
    $('room-transfer-add-host').disabled = busy;
    $('room-permission-preset').disabled = busy || !value.capabilities.managePermissions;
    const preset = value.permissions.allHosts ? 'custom' : presetName(value.permissions);
    $('room-permission-preset').value = preset;
    for (const button of $('room-permission-preset-group').querySelectorAll('button')) {
      button.hidden = false;
      button.disabled = busy || !value.capabilities.managePermissions;
    }
    const guests = !!value.invite?.guestsEnabled && !!value.invite?.allowGuests;
    $('room-permission-hint').textContent = {
      queue: queuePresetHint(guests),
      'host-control': 'Only hosts control playback and the queue. Everyone else can watch.',
      'play-pause': 'Viewers can also suggest videos. Hosts control seeking and the queue.',
      custom: 'This room uses custom permissions. See Advanced.',
    }[preset];
    if (preset === 'custom' || value.permissions.allHosts) $('room-permission-custom').open = true;
    $('room-transfer-empty').hidden = !!value.defaultRoom || !!value.hosts.length;
    $('room-transfer').closest('.room-actions').hidden = !value.hosts.length;
    $('room-transfer-target').hidden = true;
    if (transferGroup) transferGroup.hidden = $('room-transfer').hidden = !value.hosts.length;
    $('room-playback-controls').hidden = false;
    $('room-buffering-setting').hidden = !!value.draft;
    const bufferingValue = value.pauseOnBuffering ? 'pause' : 'continue';
    const bufferingDisabled = busy || !value.capabilities.roomSettings;
    for (const button of $('room-buffering-policy').querySelectorAll('button')) {
      const pressed = String(button.dataset.value === bufferingValue);
      if (button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed);
      if (button.disabled !== bufferingDisabled) button.disabled = bufferingDisabled;
    }
    document.dispatchEvent(new CustomEvent('room-playback-settings'));
    if ($('room-settings-refresh')) $('room-settings-refresh').hidden = !!value.draft;
    const launch = $('room-settings-primary');
    launch.hidden = !(value.draft || !value.active || (openedFromSaved && getState()?.id !== value.id));
    if (!busy) launch.textContent = value.draft ? 'Create room' : 'Reopen room';
    controls.busy(launch, busy);
    ensurePermissionTable();
    permissionControls.get('allHosts')?.update({
      checked: !!value.permissions.allHosts,
      disabled: busy || !value.canSetAllHosts,
      reason: busy ? 'Saving…' : !value.canSetAllHosts ? 'Only the room’s creator can change this' : '',
    });
    for (const key of Object.keys(labels)) {
      for (const role of ['host', 'viewer']) {
        const restricted =
          role === 'viewer' &&
          ['roomSettings', 'closeRoom', 'deleteRoom', 'addHosts', 'kickParticipants'].includes(key);
        permissionControls.get(role + ':' + key)?.update({
          checked: !!value.permissions[role][key],
          disabled: busy || !value.capabilities.managePermissions || restricted,
          reason: busy
            ? 'Saving…'
            : restricted
              ? 'Room management is restricted to authorized hosts'
              : !value.capabilities.managePermissions
                ? 'Only the room’s creator or an active administrator can edit permissions'
                : '',
        });
      }
    }
    $('room-close-row').hidden = !value.hasLiveRoom || !!value.defaultRoom;
    $('room-delete-description').textContent = value.defaultRoom
      ? 'Clears playback, queue, and history and restores room defaults. The room and its creator remain.'
      : 'Permanently deletes this room and its saved history.';
    $('room-settings-close-live').disabled = busy || !value.capabilities.closeRoom;
    $('room-settings-delete').disabled = busy || !value.capabilities.deleteRoom;
    $('room-settings-delete').textContent = value.defaultRoom ? 'Reset room' : 'Delete room';
    $('room-clear-video').hidden = value.hasLiveRoom || !value.hasBookmark;
    $('room-clear-video').disabled = busy || !value.capabilities.chooseMedia;
  }
  let settingsStatusTimer;
  function setSettingsStatus(text, transient = false, error = false) {
    clearTimeout(settingsStatusTimer);
    $('room-settings-status').textContent = text;
    $('room-settings-status').classList.toggle('error', error);
    if (transient)
      settingsStatusTimer = setTimeout(() => {
        if ($('room-settings-status').textContent === text) $('room-settings-status').textContent = '';
      }, 2500);
  }
  async function edit(change) {
    if (!details || busy) return;
    if (details.draft) {
      if (change.action === 'rename') details.name = renameDraft = change.name.trim();
      else if (change.action === 'keepEmpty') details.keepEmpty = change.enabled;
      else if (change.action === 'maxMembers') {
        details.maxMembers = change.value;
        capacityDraft = undefined;
      } else if (change.action === 'visibility') details.visibility = change.visibility;
      else if (change.action === 'allHosts') details.permissions.allHosts = change.enabled;
      else if (change.action === 'permissions.preset')
        details.permissions = { ...presetPolicy(change.preset), allHosts: details.permissions.allHosts };
      else if (change.action === 'permissions') {
        Object.assign(details.permissions[change.role], change.permissions);
        for (const key of Object.keys(labels)) {
          if (change.role === 'host' && !details.permissions.host[key]) details.permissions.viewer[key] = false;
          if (change.role === 'viewer' && details.permissions.viewer[key]) details.permissions.host[key] = true;
        }
      }
      if (['permissions', 'permissions.preset', 'allHosts'].includes(change.action)) details.permissionsEdited = true;
      draftRecord = details;
      draftChanged?.(draftOptions());
      renderSettings();
      setSettingsStatus('Updated', true);
      return;
    }
    const id = details.id,
      revision = details.revision,
      ticket = generation;
    const focused = document.activeElement;
    const focusSelector = focused?.dataset.permission
      ? 'button[data-role="' + focused.dataset.role + '"][data-permission="' + focused.dataset.permission + '"]'
      : focused?.id
        ? '#' + CSS.escape(focused.id)
        : undefined;
    if (change.action === 'visibility') visibilityDraft = change.visibility;
    busy = true;
    renderSettings();
    setSettingsStatus('Saving…');
    try {
      const result = await request('room.settings.edit', { roomId: id, args: { revision, change } });
      busy = false;
      if (change.action === 'visibility') visibilityDraft = undefined;
      if (ticket === generation && dialog.open) {
        if (result.deleted) dialog.close();
        else {
          details = result;
          if (change.action === 'maxMembers') capacityDraft = undefined;
          if (change.action === 'rename') renameDraft = result.name;
          renderSettings();
        }
        setSettingsStatus('Saved', true);
      }
      await changed();
    } catch (error) {
      busy = false;
      if (change.action === 'visibility') visibilityDraft = undefined;
      if (ticket === generation && dialog.open) {
        renderSettings();
        setSettingsStatus(error.message, false, true);
      } else fail(error.message);
    } finally {
      if (busy) {
        busy = false;
        if (change.action === 'visibility') visibilityDraft = undefined;
        if (ticket === generation && dialog.open) renderSettings();
      }
      if (ticket === generation && dialog.open) {
        if (focusSelector && [document.body, dialog].includes(document.activeElement))
          (dialog.querySelector(focusSelector) || $('room-settings-dismiss')).focus();
      }
    }
  }
  // Host-only invites panel and (for private rooms) invited member list with Revoke.
  function renderInvite(value) {
    const box = $('room-invite'),
      invite = !value.draft && value.invite;
    $('room-invited-section').hidden = !invite || !invite.invited.length;
    $('room-settings-share').hidden = !invite;
    const showManage = Boolean(invite && invite.canManage);
    box.hidden = !showManage;
    if (!showManage) {
      box.dataset.signature = '';
      box.replaceChildren();
      if (!invite)
        controls.reconcileList($('room-invited'), [], { key: p => String(p.id), create: () => ({ el: null }) });
      return;
    }
    const inviteSig = JSON.stringify([
      invite.code,
      invite.url,
      !!invite.canManage,
      !!invite.guestsEnabled,
      !!invite.canAllowGuests,
      !!invite.allowGuests,
    ]);
    if (box.dataset.signature !== inviteSig) {
      box.dataset.signature = inviteSig;
      box.replaceChildren();
      node('h3', box, 'Invites');
      const row = node('div', box, undefined, 'room-invite-row');
      const dock = node('div', row, undefined, 'room-share-link-dock');
      const urlInput = node('input', dock, undefined, 'room-share-url-input');
      urlInput.id = 'room-invite-url-input';
      urlInput.type = 'text';
      urlInput.readOnly = true;
      urlInput.autocomplete = 'off';
      urlInput.spellcheck = false;
      urlInput.value = (invite.url || '').replace(/^https?:\/\//i, '');
      urlInput.setAttribute('aria-label', 'Invite link');
      urlInput.title = 'Click to copy invite link';
      const copyBtn = node('button', dock, undefined, 'icon-button room-share-dock-btn');
      copyBtn.id = 'room-invite-copy';
      copyBtn.type = 'button';
      copyBtn.setAttribute('aria-label', 'Copy invite link');
      copyBtn.title = 'Copy invite link';
      copyBtn.append(uburoomIcons.icon(document, 'copy'));
      const copyInviteUrl = async () => {
        try {
          await navigator.clipboard.writeText(invite.url);
          uburoomPopover.show(copyBtn, { text: 'Invite link copied', state: 'success' });
        } catch {
          uburoomPopover.show(copyBtn, { text: "Couldn't copy invite", state: 'error' });
        }
      };
      urlInput.addEventListener('click', () => {
        urlInput.select();
        void copyInviteUrl();
      });
      copyBtn.addEventListener('click', () => void copyInviteUrl());
      const roll = controls.button(document, {
        label: 'New invite code',
        icon: 'arrows-shuffle',
        disabled: busy,
        action: () => void edit({ action: 'invite.reroll' }),
      });
      roll.id = 'room-invite-reroll';
      row.append(roll);
      node(
        'p',
        box,
        'A new code retires the old link. People already in the room stay and can share the new link.',
        'hint',
      );
      const guestRow = invite.guestsEnabled ? node('div', box, undefined, 'room-invite-row') : null;
      if (invite.guestsEnabled && invite.canAllowGuests) {
        const toggle = node('label', guestRow, undefined, 'watch-switch-label'),
          input = node('input', toggle);
        input.type = 'checkbox';
        input.setAttribute('role', 'switch');
        input.className = 'watch-switch';
        input.id = 'room-allow-guests';
        input.checked = invite.allowGuests;
        input.disabled = busy;
        node('span', toggle, 'Allow guests');
        input.addEventListener('change', () => void edit({ action: 'guests.allow', enabled: input.checked }));
      } else if (invite.guestsEnabled)
        node('span', guestRow, invite.allowGuests ? 'Guests allowed' : 'Guests not allowed', 'hint');
      if (invite.guestsEnabled) {
        const remove = node('button', guestRow, 'Remove all guests', 'quiet');
        remove.type = 'button';
        remove.disabled = busy;
        remove.id = 'room-remove-guests';
        remove.addEventListener('click', async () => {
          if (
            await confirm(
              'Remove all guests? Everyone in this room as a guest is removed now, and the room gets a new invite code, so the old link stops working for everyone.',
              { title: 'Remove all guests?', confirmLabel: 'Remove guests', destructive: true },
            )
          )
            void edit({ action: 'guests.removeAll' });
        });
      }
    } else {
      if ($('room-invite-reroll')) $('room-invite-reroll').disabled = busy;
      if ($('room-allow-guests')) {
        $('room-allow-guests').checked = !!invite.allowGuests;
        $('room-allow-guests').disabled = busy;
      }
      if ($('room-remove-guests')) $('room-remove-guests').disabled = busy;
    }
    controls.reconcileList($('room-invited'), invite.invited || [], {
      key: person => String(person.id),
      create(entry) {
        const item = node('div', null, undefined, 'room-invited-item');
        const nameEl = node('strong', node('div', item), '');
        const revoke = node('button', node('div', item, undefined, 'room-actions'), 'Revoke', 'danger-button');
        revoke.type = 'button';
        revoke.addEventListener('click', async () => {
          const person = entry.item;
          if (
            await confirm(
              'Revoke ' +
                person.name +
                '’s invite? They’re removed from the room and can’t use the invite again until the code changes.',
              { title: 'Revoke invite?', confirmLabel: 'Revoke invite', destructive: true },
            )
          )
            void edit({ action: 'invite.revoke', userId: person.id });
        });
        return { el: item, refs: { nameEl, revoke } };
      },
      patch(entry) {
        const { el: item, item: person, refs } = entry;
        const personId = String(person.id);
        if (item.dataset.personId !== personId) item.dataset.personId = personId;
        if (refs.nameEl.textContent !== person.name) refs.nameEl.textContent = person.name;
        refs.revoke.disabled = busy;
        const ariaLabel = 'Revoke invite for ' + person.name;
        if (refs.revoke.getAttribute('aria-label') !== ariaLabel) refs.revoke.setAttribute('aria-label', ariaLabel);
      },
    });
  }
  function selectSection(value) {
    const changedSection = section !== value;
    section = value;
    if (value !== 'people' && activeTelemetryAnchor && dialog.contains(activeTelemetryAnchor)) closeTelemetryCard();
    $('room-settings-section').value = value;
    for (const panel of dialog.querySelectorAll('[data-room-section]'))
      panel.hidden = panel.dataset.roomSection !== value;
    for (const control of $('room-settings-nav').children)
      control.setAttribute('aria-current', String(control.dataset.section === value));
    if (changedSection) $('room-settings-panels').scrollTop = 0;
  }
  for (const [key, label] of [
    ['general', 'General'],
    ['people', 'Viewers'],
    ['permissions', 'Permissions'],
    ['playback', 'Playback & queue'],
    ['manage', 'Room actions'],
  ]) {
    const control = button($('room-settings-nav'), label, () => selectSection(key));
    control.dataset.section = key;
  }
  controls.tabs($('room-settings-nav'), {
    onSelect: control => selectSection(control.dataset.section),
  });
  controls.content($('room-settings-share'), { icon: 'share', label: 'Share invite' });
  $('room-settings-share').addEventListener('click', () => {
    if (details?.invite) void share?.({ code: details.invite.code, url: details.invite.url }, details.name, details.id);
  });
  $('room-transfer-add-host').addEventListener('click', () => {
    selectSection('people');
    $('room-host-disclosure').open = true;
    $('room-person-search').focus();
  });
  function updateFieldActions() {
    $('room-rename-save').hidden = !details || renameDraft === details.name;
    $('room-member-limit-save').hidden =
      !details ||
      capacityDraft === undefined ||
      Number(capacityDraft) === Number(details.maxMembers || $('room-member-limit').max);
  }
  $('room-member-limit').addEventListener('input', event => {
    capacityDraft = event.target.value;
    updateFieldActions();
  });
  $('room-settings-section').addEventListener('change', event => selectSection(event.target.value));
  $('room-keep-empty').addEventListener('change', async () => {
    const enabled = $('room-keep-empty').checked;
    if (
      !enabled &&
      !(await confirm(
        'When everyone leaves and there is no unfinished video or upcoming queue, this room and its hosts, permissions and history will be deleted. Allow this?',
        { title: 'Allow automatic deletion?', confirmLabel: 'Allow deletion', destructive: true },
      ))
    ) {
      $('room-keep-empty').checked = true;
      return;
    }
    void edit({ action: 'keepEmpty', enabled });
  });
  $('room-mystery').addEventListener(
    'change',
    () => void edit({ action: 'mystery', enabled: $('room-mystery').checked }),
  );
  $('room-member-limit-save').addEventListener(
    'click',
    () => void edit({ action: 'maxMembers', value: Number($('room-member-limit').value) }),
  );
  const bufferingPolicy = $('room-buffering-policy');
  controls.segmented(bufferingPolicy);
  bufferingPolicy.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (button && button.getAttribute('aria-pressed') !== 'true')
      void edit({ action: 'pauseOnBuffering', value: button.dataset.value === 'pause' });
  });
  $('room-rename').addEventListener('input', event => {
    renameDraft = event.target.value;
    updateFieldActions();
  });
  $('room-people-open').addEventListener('click', () => {
    if (getState()?.durable) void open(getState().id, 'people');
  });
  for (const [id, icon] of [
    ['lobby-create', 'plus'],
    ['lobby-reopen', 'reopen'],
    ['room-chooser-new', 'plus'],
    ['room-create-back', 'reopen'],
  ])
    if (!$(id).querySelector('svg')) $(id).prepend(uburoomIcons.icon(document, icon));
  for (const [id, icon, label] of [
    ['room-settings-open', 'settings', 'Room settings'],
    ['room-settings-refresh', 'refresh', 'Refresh settings'],
    ['room-settings-dismiss', 'close', 'Close settings'],
    ['room-chooser-refresh', 'refresh', 'Refresh rooms'],
  ])
    controls.content($(id), { icon, label, iconOnly: true });
  for (const control of document.querySelectorAll('.room-header-actions button'))
    control.classList.add('watch-header-control');
  $('room-settings-open').addEventListener('click', () => {
    if (getState()?.durable) void open(getState().id);
  });
  $('room-settings-dismiss').addEventListener('click', () => popups.close(dialog));
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    if (activeTelemetryAnchor && dialog.contains(activeTelemetryAnchor)) closeTelemetryCard();
    clearSearch();
    generation++;
    details = undefined;
    if (openedFromSaved) {
      openedFromSaved = false;
      void showChooser('saved');
    }
  });
  $('room-settings-refresh').addEventListener('click', () => {
    if (details && !busy) {
      if (details.draft) renderSettings();
      else void open(details.id, section);
    }
  });
  $('room-rename-save').addEventListener('click', () => void edit({ action: 'rename', name: $('room-rename').value }));
  $('room-settings-visibility').addEventListener(
    'change',
    () => void edit({ action: 'visibility', visibility: $('room-settings-visibility').value }),
  );

  $('room-transfer').addEventListener('click', async () => {
    const userId = $('room-transfer-target').value;
    const host = details?.hosts.find(person => person.id === userId);
    if (!host || busy) return;
    const roomId = details.id;
    const confirmed = await confirm('Transfer “' + details.name + '” to ' + host.name + '? You will remain a host.', {
      title: 'Transfer room?',
      confirmLabel: 'Transfer room',
    });
    if (confirmed && details?.id === roomId && details.hosts.some(person => person.id === userId))
      await edit({ action: 'creator.transfer', userId });
  });
  $('room-permission-preset').addEventListener('change', () => {
    const preset = $('room-permission-preset').value;
    if (preset !== 'custom') void edit({ action: 'permissions.preset', preset });
  });
  $('room-settings-primary').addEventListener('click', async () => {
    if (!details || busy) return;
    const target = details;
    busy = true;
    renderSettings();
    if (!target.draft) setSettingsStatus('Opening room…');
    try {
      if (target.draft) {
        await createDraft(draftOptions());
        draftRecord = undefined;
      } else {
        const opened = await request('room.reopen', { roomId: target.id }, { timeoutMs: 35000 });
        await join(opened.id);
      }
      openedFromSaved = false;
      dialog.close('opened');
    } catch (error) {
      setSettingsStatus(error.message, false, true);
    } finally {
      busy = false;
      if (dialog.open) {
        const notice = $('room-settings-status').textContent;
        renderSettings();
        $('room-settings-status').textContent = notice;
      }
    }
  });
  $('room-settings-delete').addEventListener('click', async () => {
    const single = !!details?.defaultRoom;
    if (
      await confirm(
        single
          ? 'Reset this room? Playback, queue and room history will be cleared and permissions reset to server defaults. Accounts and its creator are preserved.'
          : 'Permanently delete this room? This cannot be undone.',
        {
          title: single ? 'Reset room?' : 'Delete room?',
          confirmLabel: single ? 'Reset room' : 'Delete room',
          destructive: true,
        },
      )
    )
      await edit({ action: single ? 'reset' : 'delete' });
  });
  $('room-clear-video').addEventListener('click', async () => {
    if (
      await confirm('Clear this saved video and its position? The room and hosts will be kept.', {
        title: 'Clear saved video?',
        confirmLabel: 'Clear video',
        destructive: true,
      })
    )
      await edit({ action: 'bookmark.clear' });
  });
  $('room-settings-close-live').addEventListener('click', async () => {
    if (!details || busy) return;
    const activeNight = getState()?.night;
    const roomId = details.id;
    const outcome = await uburoomDialogs.confirmWithOption(
      'Closing “' + details.name + '” saves progress and returns everyone to the lobby.',
      {
        title: 'Close room?',
        confirmLabel: 'Close room',
        checkboxLabel: activeNight ? 'Mark tonight’s watch night complete' : '',
      },
    );
    if (!outcome.confirmed || details?.id !== roomId) return;
    const completeEvent = outcome.checked;
    const value = details;
    busy = true;
    renderSettings();
    try {
      const closeArgs = { epoch: value.epoch };
      if (completeEvent && activeNight?.key) {
        closeArgs.completeEvent = true;
        closeArgs.eventKey = activeNight.key;
        if (activeNight.eventVersion) closeArgs.eventVersion = activeNight.eventVersion;
      }
      await request('room.close', { roomId: value.id, args: closeArgs });
      dialog.close();
      await changed();
    } catch (error) {
      setSettingsStatus(error.message, false, true);
    } finally {
      busy = false;
      if (dialog.open) {
        const notice = $('room-settings-status').textContent;
        renderSettings();
        $('room-settings-status').textContent = notice;
      }
    }
  });
  for (const id of ['reopen', 'lobby-reopen']) $(id).addEventListener('click', () => void showChooser('saved'));
  $('room-saved-previous').addEventListener('click', () => void loadSaved(Math.max(0, offset - 50)));
  $('room-saved-next').addEventListener('click', () => void loadSaved(offset + 50));
  return {
    loadSaved,
    open,
    openDraft,
    draftOptions,
    closeTelemetryCard,
    syncToolsVisibility,
    clearDraft() {
      draftRecord = undefined;
    },
    updateDraftPreset(name) {
      if (draftRecord) {
        draftRecord.permissions = presetPolicy(name);
        draftRecord.permissionsEdited = false;
      }
    },
    playbackContext() {
      return dialog.open && details ? { ...details, durable: true } : getState();
    },
    savePlayback,
    render() {
      const reopenable = getMe()?.durableRooms && !getMe()?.guestRoomId && getMe()?.canCreateRooms !== false;
      $('reopen').hidden = !!getState() || !reopenable;
      lobbyReopen.hidden = !reopenable;
      renderLivePeople();
      $('room-create-details').hidden =
        $('room-create-policy').hidden =
        $('room-create-settings').hidden =
          !getMe()?.durableRooms;
      $('room-people-open').disabled = !getState()?.durable;
      $('room-settings-open').hidden = !getState()?.durable;
      renderSaveWarning(getState());
    },
  };
}
export { mount, newRoomPolicy, presetPolicy, presetName, sortPeople };
