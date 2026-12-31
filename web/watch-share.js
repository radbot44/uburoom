/* Room sharing and explicit server publication; no playback ownership. */
import * as uburoomControls from './watch-controls.js';
import * as uburoomDialogs from './watch-dialogs.js';
import * as uburoomPopover from './watch-popover.js';

function mount({ request, share, openLink, canNativeShare = false }) {
  const $ = id => document.getElementById(id),
    dialog = $('room-share-dialog'),
    dialogs = uburoomDialogs;
  let generation = 0,
    target,
    value,
    busy = false,
    refreshTimer;

  const audience = $('room-share-audience');
  const titleEl = $('room-share-title');
  const dismissBtn = $('room-share-dismiss');
  const urlInput = $('room-share-url-input');
  const copyBtn = $('room-share-copy');
  const personalBtn = $('room-share-personal');
  const qr = $('room-share-qr');
  const qrImage = qr.querySelector('img');
  const hintEl = $('room-share-hint');
  if (personalBtn) personalBtn.hidden = !canNativeShare;

  const pubSection = $('room-share-publication');
  const destinationEl = $('room-share-destination');
  const channelBadge = $('room-share-channel-badge');
  const channelSelect = $('room-share-channel-select');
  const previewName = $('room-share-preview-name');
  const previewTitle = $('room-share-preview-title');
  const previewDot = $('room-share-preview-dot');
  const previewStatus = $('room-share-preview-status');
  const pubStatus = $('room-share-publication-status');
  const publishedActions = $('room-share-published-actions');
  const viewPostBtn = $('room-share-view');
  const removePostBtn = $('room-share-remove');
  const publishBtn = $('room-share-publish');
  let selectedTargetKey;

  const errorEl = $('room-share-error');

  if (channelSelect) {
    channelSelect.addEventListener('change', () => {
      selectedTargetKey = channelSelect.value || undefined;
      render();
    });
  }

  dialogs.register(dialog, { busy: () => busy });
  dialog.addEventListener('keydown', event => {
    if (event.key === 'Escape' && busy) {
      event.preventDefault();
      event.stopPropagation();
    }
  });

  function render() {
    const room = value?.preview?.name;
    const name = room ? 'Share ' + room : 'Share room';
    if (titleEl.textContent !== name) titleEl.textContent = name;
    const reach =
      value?.invite?.visibility === 'private'
        ? 'Private room · Invite only'
        : (value?.invite?.defaultRoom ? 'Default room' : 'Public room') + ' · All server members can join';
    if (audience.textContent !== reach) audience.textContent = reach;
    audience.hidden = !value?.invite?.visibility;

    const rawUrl = value?.invite?.url || '';
    qr.hidden = !value?.inviteQr;
    if (value?.inviteQr && qrImage.getAttribute('src') !== value.inviteQr) qrImage.src = value.inviteQr;
    const displayUrl = rawUrl.replace(/^https?:\/\//i, '');
    if (urlInput.value !== displayUrl) urlInput.value = displayUrl;
    copyBtn.disabled = personalBtn.disabled = busy || !value;
    personalBtn.hidden = !canNativeShare || !value?.invite || value.computerOnly;
    if (hintEl) {
      const access = !value?.invite
        ? ''
        : value.invite.guestsAllowed
          ? value.invite.signInRequired
            ? 'Guests must sign in before joining this room.'
            : 'Anyone with this link can join, including guests.'
          : 'Only server members can use this link.';
      const control = value?.invite?.viewersControl ? ' Everyone here can control playback.' : '';
      hintEl.textContent = value?.computerOnly
        ? access +
          control +
          ' This link opens on this computer only. To invite other devices, the server’s owner can change the address in Server settings → Network.'
        : access + control;
    }

    if (hintEl && value?.networkHint) hintEl.textContent += ' ' + value.networkHint;
    errorEl.textContent = value?.error || '';

    const publishing = !!value?.configured && !!value?.canManage;
    pubSection.hidden = !publishing;
    if (!publishing) return;

    const preview = value.preview;
    destinationEl.textContent = 'Publish to';
    const targets = Array.isArray(value.targets) ? value.targets : [];
    const currentKey = value.guildId && value.channelId ? `${value.guildId}:${value.channelId}` : '';
    if (channelSelect && targets.length > 1) {
      const options = targets.map(t => {
        const key = `${t.guildId}:${t.channelId}`;
        return {
          key,
          label: `${t.guildName} · #${t.channelName}` + (t.outside ? ' (you’re not in this server)' : ''),
          isDefault: !!t.isDefault,
        };
      });
      if (currentKey && !options.some(o => o.key === currentKey)) {
        options.unshift({
          key: currentKey,
          label: '#' + (value.channelName || 'current'),
          isDefault: false,
        });
      }
      if (!selectedTargetKey || !options.some(o => o.key === selectedTargetKey)) {
        selectedTargetKey = currentKey || options.find(o => o.isDefault)?.key || options[0]?.key || '';
      }
      const sameOptions =
        channelSelect.options.length === options.length &&
        options.every(
          (o, idx) => channelSelect.options[idx].value === o.key && channelSelect.options[idx].textContent === o.label,
        );
      if (!sameOptions) {
        channelSelect.replaceChildren(
          ...options.map(o => {
            const opt = document.createElement('option');
            opt.value = o.key;
            opt.textContent = o.label;
            return opt;
          }),
        );
      }
      if (channelSelect.value !== selectedTargetKey) channelSelect.value = selectedTargetKey;
      channelSelect.disabled = busy;
      channelSelect.hidden = false;
      channelBadge.hidden = true;
    } else {
      if (channelSelect) channelSelect.hidden = true;
      selectedTargetKey =
        targets.length === 1 ? `${targets[0].guildId}:${targets[0].channelId}` : currentKey || undefined;
      if (value.channelName) {
        channelBadge.textContent = '#' + value.channelName;
        channelBadge.hidden = false;
      } else {
        channelBadge.hidden = true;
      }
    }

    previewName.textContent = preview.night ? preview.night.title : preview.name;
    // A room open for a night posts that night's Discord event (server/discord-publications.js).
    previewTitle.textContent = preview.night
      ? 'Its Discord event, with ' +
        (preview.night.activityUrl ? 'Watch in Discord and Watch in browser' : 'Watch in browser')
      : [preview.title, preview.subtitle].filter(Boolean).join(' · ');
    previewStatus.textContent =
      preview.status + ' · ' + preview.viewers + ' viewer' + (preview.viewers === 1 ? '' : 's');

    previewDot.className = 'room-share-status-dot';
    if (preview.status === 'Playing') previewDot.classList.add('playing');
    else if (preview.status === 'Paused') previewDot.classList.add('paused');

    const isPublished = !!value.published;
    const isMovingTarget = isPublished && !!selectedTargetKey && !!currentKey && selectedTargetKey !== currentKey;
    publishedActions.hidden = !isPublished;
    publishBtn.hidden = (isPublished && !isMovingTarget) || !!value.removing;
    publishBtn.textContent = isMovingTarget ? 'Move post' : 'Publish now';
    publishBtn.disabled =
      busy ||
      (!isMovingTarget && !value.available) ||
      !value.canPublish ||
      preview.status === 'Closed' ||
      value.uncertain;
    viewPostBtn.hidden = !value.messageUrl;
    viewPostBtn.disabled = busy;
    removePostBtn.hidden = !value.hasPost && !value.published && !value.uncertain && !value.removing;
    removePostBtn.disabled = busy;

    pubStatus.textContent = value.removing
      ? 'Removing post…'
      : value.uncertain
        ? 'The post could not be confirmed. Check Discord before retrying.'
        : value.movePending
          ? value.dualExists
            ? 'Move pending — duplicate post cleanup queued.'
            : 'Move pending…'
          : isPublished
            ? 'Published'
            : preview.status === 'Closed'
              ? 'Open this room to publish it.'
              : '';
  }

  async function load(ticket) {
    const next = await request('room.share', { roomId: target });
    if (ticket !== generation || !dialog.open) return;
    value = next;
    render();
    scheduleRefresh(ticket);
  }

  function scheduleRefresh(ticket = generation) {
    clearTimeout(refreshTimer);
    if (!dialog.open || busy || !(value?.removing || (value?.canManage && value?.configured && !value?.available)))
      return;
    refreshTimer = setTimeout(async () => {
      if (ticket !== generation || !dialog.open || busy) return;
      try {
        await load(ticket);
      } catch {
        scheduleRefresh(ticket);
      }
    }, 5000);
  }

  // A guest can keep this dialog open while a host rotates the link. Use
  // the room push for the address immediately. Never show the previous QR
  // while the server produces its replacement.
  function syncInvite(state) {
    if (!dialog.open || !value || busy || state.id !== target) return;
    if (!state.invite) {
      if (state.serverLink) dialogs.close(dialog);
      return;
    }
    if (state.invite.code === value.invite.code) return;
    const ticket = ++generation;
    value = { ...value, invite: { ...value.invite, ...state.invite }, inviteQr: undefined };
    qrImage.removeAttribute('src');
    render();
    uburoomPopover.show(copyBtn, { text: 'Invite changed · Copy the new link', state: 'success' });
    void load(ticket).catch(() => {
      if (ticket === generation) scheduleRefresh(ticket);
    });
  }

  async function open(id) {
    if (busy) return;
    const ticket = ++generation;
    if (target !== id) selectedTargetKey = undefined;
    target = id;
    value = undefined;
    titleEl.textContent = 'Share room';
    audience.hidden = true;
    errorEl.textContent = '';
    if (hintEl) hintEl.textContent = '';
    pubSection.hidden = true;
    if (channelSelect) channelSelect.hidden = true;
    personalBtn.hidden = true;
    qr.open = false;
    qr.hidden = true;
    qrImage.removeAttribute('src');
    urlInput.value = 'Loading…';
    copyBtn.disabled = personalBtn.disabled = true;
    dialogs.open(dialog);
    try {
      await load(ticket);
    } catch (error) {
      if (ticket === generation && dialog.open) errorEl.textContent = error.message;
    }
  }

  async function change(action) {
    if (busy || !value) return;
    busy = true;
    const busyBtn = action === 'room.publish' ? publishBtn : removePostBtn;
    uburoomControls.busy(busyBtn, true);
    const ticket = generation;
    render();
    errorEl.textContent = '';
    const cmdArgs = { action };
    if (action === 'room.publish' && selectedTargetKey) {
      const [guildId, channelId] = selectedTargetKey.split(':');
      if (guildId && channelId) {
        cmdArgs.guildId = guildId;
        cmdArgs.channelId = channelId;
      }
    }
    try {
      const response = await request('room.share.command', { roomId: target, args: cmdArgs });
      if (response.status !== 'applied') throw new Error(response.message || 'Discord could not update the post.');
      await load(ticket);
    } catch (error) {
      if (ticket === generation && dialog.open) {
        try {
          await load(ticket);
        } catch {}
        value.error = error.message;
      }
    } finally {
      busy = false;
      uburoomControls.busy(busyBtn, false);
      if (ticket === generation && dialog.open) {
        render();
        scheduleRefresh(ticket);
      }
    }
  }

  function copyInvite() {
    if (value) {
      const code = value.invite.code;
      void share(value.invite, value.preview.name, { copy: true, current: () => value?.invite?.code === code });
    }
  }

  dismissBtn.addEventListener('click', () => dialogs.close(dialog));

  copyBtn.addEventListener('click', copyInvite);
  urlInput.addEventListener('click', copyInvite);
  personalBtn.addEventListener('click', () => {
    if (value) void share(value.invite, value.preview.name);
  });

  publishBtn.addEventListener('click', () => void change('room.publish'));
  removePostBtn.addEventListener('click', () => void change('room.unpublish'));
  viewPostBtn.addEventListener('click', () => {
    if (value?.messageUrl)
      void openLink(value.messageUrl).catch(error => {
        errorEl.textContent = error.message;
      });
  });

  dialog.addEventListener('close', () => {
    generation++;
    clearTimeout(refreshTimer);
    value = undefined;
  });

  return { open, syncInvite };
}
export { mount };
