/* Shared direct file controls. Each app owns room identity, copy selection and server actions. */
import { formatBytes, formatSpeed, formatUploadLimit, UPLOAD_LIMIT_PRESETS } from '../shared/direct-room.mjs';
import { icon } from './icons.js';
import { content } from './watch-controls.js';
import { attach } from './watch-menu.js';

function node(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text) el.textContent = text;
  return el;
}

function text(el, value) {
  if (el.textContent !== value) el.textContent = value;
}

let menuId = 0;
function panelFor(trigger, label, menu = false) {
  const panel = node('div', 'room-tools-menu direct-menu');
  panel.id = 'direct-menu-' + ++menuId;
  panel.popover = 'auto';
  panel.setAttribute('role', menu ? 'menu' : 'dialog');
  panel.setAttribute('aria-label', label);
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', menu ? 'menu' : 'dialog');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', panel.id);
  trigger.setAttribute('popovertarget', panel.id);
  trigger.after(panel);
  attach(trigger, panel, { menu, align: menu ? 'end' : 'start' });
  return panel;
}

export function mountUploads(direct, button, stop, onHelp) {
  button.classList.add('quiet', 'room-tools-btn');
  content(button, { label: 'Uploads', icon: 'upload' });
  const arrow = icon(document, 'chevron-down');
  arrow.classList.add('room-tools-chevron');
  button.append(arrow);
  const panel = panelFor(button, 'Upload settings');
  panel.classList.add('direct-settings');
  const control = (label, input) => {
    const row = node('label', 'direct-setting');
    row.append(node('span', '', label), input);
    panel.append(row);
    return input;
  };
  const toggle = (label, change) => {
    const input = control(label, node('input', 'watch-switch watch-switch-small'));
    input.type = 'checkbox';
    input.setAttribute('role', 'switch');
    input.onchange = () => {
      change(input.checked);
      sync();
    };
    return input;
  };
  const receive = toggle('Receive shared files', enabled => direct.setReceiveConsent(enabled));
  const privacy = node('p', 'hint', 'Direct connections can reveal your IP address to other viewers.');
  privacy.id = panel.id + '-privacy';
  receive.setAttribute('aria-describedby', privacy.id);
  panel.append(privacy);
  const help = toggle('Help share with this room', enabled => {
    direct.setContributeConsent(enabled);
    onHelp?.(enabled);
  });
  const preload = toggle('Preload upcoming files', enabled => direct.setPreloadEnabled(enabled));
  const limit = control('Upload limit', node('select', ''));
  for (const { label, bps } of UPLOAD_LIMIT_PRESETS) limit.add(new Option(label, String(bps)));
  limit.onchange = () => direct.setUploadLimitBps(Number(limit.value));
  function sync() {
    receive.checked = direct.hasReceiveConsent();
    help.checked = direct.getContributeConsent();
    help.disabled = !receive.checked;
    preload.checked = direct.getPreloadEnabled();
    preload.disabled = !receive.checked;
    const cap = direct.getUploadLimitBps();
    if (![...limit.options].some(o => o.value === String(cap)))
      limit.add(new Option(formatUploadLimit(cap), String(cap)));
    if (limit.value !== String(cap)) limit.value = String(cap);
  }
  panel.addEventListener('beforetoggle', e => {
    if (e.newState === 'open') sync();
  });
  panel.addEventListener('toggle', e => {
    if (e.newState === 'open') receive.focus({ preventScroll: true });
  });
  return (visible, fileId) => {
    button.hidden = !visible;
    if (!visible && panel.matches(':popover-open')) panel.hidePopover();
    if (panel.matches(':popover-open')) sync();
    stop.hidden = !visible || !fileId || direct.getFileTransferInfo(fileId)?.role !== 'sender';
    stop.onclick = () => direct.stopSharingFile(fileId);
  };
}

export function receiverHint(info, failure = '') {
  if (info.complete) return failure || 'Opening video…';
  const sender = info.senderName || 'sender';
  const cached = info.cachedBytes ? ' (' + formatBytes(info.cachedBytes) + ' cached)' : '';
  if (info.status === 'failed') return info.error || failure || 'Couldn’t connect to ' + sender + '.';
  if (info.status === 'reconnecting') {
    const attempt = info.retryAttempt && info.maxRetries ? ' (' + info.retryAttempt + '/' + info.maxRetries + ')' : '';
    return 'Reconnecting to ' + sender + attempt + '…';
  }
  if (info.status === 'waiting-missing' || (cached && !info.originOnline && !info.connectedSourceCount))
    return 'Waiting for missing pieces…' + cached;
  if (
    ['waiting-source', 'sender-unavailable'].includes(info.status) ||
    (!info.originOnline && !info.connectedSourceCount)
  )
    return (info.originOnline ? 'Waiting for ' + sender + '…' : 'Waiting for a source…') + cached;
  if (failure) return failure;
  const sources = info.activeSourceCount || info.connectedSourceCount || 0;
  const from = sources >= 2 ? sources + ' viewers' : !info.originOnline && sources ? '1 viewer' : sender;
  if (!info.cachedBytes) return 'Connecting to ' + from + '…';
  const speed = formatSpeed(info.downloadBps);
  return (
    'Loading from ' + from + '… ' + Math.min(99, Math.floor(info.percent || 0)) + '%' + (speed ? ' · ' + speed : '')
  );
}

export function codecMessage(message) {
  const codec = message?.match(/cannot decode ([\w.-]+)/i)?.[1]?.replace(/\.$/, '');
  const name = /^(hev1|hvc1|hevc)/i.test(codec) ? 'HEVC' : /^(avc1|avc3)/i.test(codec) ? 'H.264' : codec;
  return (
    (name ? 'This browser can’t decode ' + name + '. ' : '') +
    'Try enabling hardware acceleration or using another browser.'
  );
}

export function showCodecError(message) {
  const stage = document.getElementById('stage');
  stage.classList.toggle('direct-unsupported', Boolean(message));
  if (!message) return;
  const title = document.getElementById('empty-title');
  if (!stage.querySelector('.direct-warning')) {
    const warning = icon(document, 'alert-triangle');
    warning.classList.add('direct-warning');
    title.before(warning);
  }
  text(title, 'This browser can’t play this video');
  text(document.getElementById('empty-hint'), message);
}

function statusFor(info, copy, current, preload) {
  if (info?.role === 'sender') return ['Sharing', 'arrow-up'];
  if (copy) return ['Local copy'];
  if (info?.role !== 'receiver') return [''];
  if (info.complete) return [current ? 'Available locally' : 'Ready', 'check'];
  if (info.status === 'failed') return [''];
  if (info.status === 'reconnecting') return ['Reconnecting…'];
  if (info.status === 'waiting-missing') return ['Waiting for pieces'];
  if (['waiting-source', 'sender-unavailable'].includes(info.status)) return ['Waiting for source'];
  if (info.cachedBytes) {
    const percent = Math.min(99, Math.floor(info.percent || 0));
    return [(percent || '<1') + '%', 'arrow-down'];
  }
  return [current ? 'Connecting…' : preload ? 'Queued' : 'Shared'];
}

function fileOptions(panel, { direct, fileId, copy, choose, canShare, extraActions }) {
  const info = direct.getFileTransferInfo(fileId);
  panel.replaceChildren();
  function add(label, symbol, run) {
    const button = node('button', 'room-tools-item');
    button.type = 'button';
    button.role = 'menuitem';
    content(button, { label, icon: symbol, responsive: false });
    button.onclick = run;
    panel.append(button);
  }
  if (info?.role === 'sender') add('Stop sharing', 'x', () => direct.stopSharingFile(fileId));
  else if (copy && canShare && !info?.shareAvailable) add('Share file', 'share', () => direct.shareFile(fileId, copy));
  if (info?.role === 'offered' && !copy) add('Watch directly', 'download', () => direct.watchFromSender(fileId));
  if (info?.role === 'receiver') {
    if (
      ['failed', 'reconnecting'].includes(info.status) ||
      (info.status === 'sender-unavailable' && info.shareAvailable)
    )
      add('Retry connection', 'refresh', () => direct.retryFile(fileId));
    if (info.complete) add('Clear cached copy', 'trash', () => direct.clearFileCache(fileId));
    else if (info.status !== 'revoked') add('Disconnect', 'wifi-off', () => direct.disconnectFile(fileId));
  }
  add(copy ? 'Change local copy' : 'Use my own copy', 'folder', choose);
  extraActions?.(add);
}

export function renderFileStatus(row, options) {
  const actions = row?.querySelector('.queue-entry-actions');
  if (!actions) return;
  const { direct, fileId, copy, current, choose } = options;
  let strip = actions.querySelector('.direct-transfer');
  if (strip && strip.dataset.file !== fileId) {
    strip.remove();
    strip = null;
  }
  if (!strip) {
    strip = node('div', 'direct-transfer');
    strip.dataset.file = fileId;
    const status = node('span', 'direct-status');
    const action = node('button', 'direct-action');
    action.type = 'button';
    const more = node('button', 'icon-button direct-more');
    more.title = more.ariaLabel = 'File options';
    more.append(icon(document, 'dots'));
    strip.append(status, action, more);
    actions.prepend(strip);
    panelFor(more, 'File options', true);
  }
  const [status, action, , panel] = strip.children;
  panel.onbeforetoggle = e => {
    if (e.newState === 'open') fileOptions(panel, options);
  };
  const info = direct.getFileTransferInfo(fileId);
  const [label, symbol] = statusFor(info, copy, current, direct.getPreloadEnabled());
  strip.dataset.state = info?.status || 'local';
  status.title = info?.totalBytes ? formatBytes(info.cachedBytes) + ' / ' + formatBytes(info.totalBytes) : '';
  if (status.dataset.symbol !== (symbol || '')) {
    status.dataset.symbol = symbol || '';
    status.replaceChildren(...(symbol ? [icon(document, symbol)] : []), node('span', ''));
  }
  text(status.lastElementChild, label);
  status.hidden = !label;
  action.hidden = !!label;
  if (!label) {
    const retry = info?.role === 'receiver';
    const offered = info?.role === 'offered' && direct.capable;
    text(action, retry ? 'Retry' : offered ? (current ? 'Watch' : 'Receive') : 'Choose copy');
    action.onclick = retry ? () => direct.retryFile(fileId) : offered ? () => direct.watchFromSender(fileId) : choose;
  }
}

const samples = new WeakMap();
export function renderTransferSpeeds(direct, state, roster, personKey) {
  const active = Boolean(state?.media?.fileId || state?.directShares?.length);
  roster.classList.toggle('direct-roster', active);
  const groups = new Map();
  for (const viewer of state?.viewers || []) {
    const key = viewer[personKey];
    const badge = direct.getViewerTransferBadge(viewer, state);
    if (!key || !badge) continue;
    const totals = groups.get(key) || { up: 0, down: 0 };
    for (const dir of ['up', 'down']) totals[dir] += badge.dir === dir ? badge.bps : badge[dir + 'Bps'] || 0;
    totals.complete ||= badge.dir === 'complete';
    groups.set(key, totals);
  }
  for (const row of roster.querySelectorAll('.room-person')) {
    const totals = groups.get(row.dataset.personId || row.dataset.viewer) || { up: 0, down: 0 };
    let cell = row.querySelector('.direct-rates');
    if (!active) {
      cell?.remove();
      continue;
    }
    if (!cell) {
      cell = node('span', 'direct-rates');
      for (const dir of ['down', 'up', 'check']) {
        const item = node('span', 'direct-' + dir);
        item.append(icon(document, dir === 'check' ? dir : 'arrow-' + dir), node('span', ''));
        cell.append(item);
      }
      cell.lastElementChild.title = 'Available locally';
      cell.lastElementChild.setAttribute('aria-label', 'Available locally');
      row.querySelector('.room-roster-name-cell').append(cell);
      samples.set(cell, { at: 0 });
    }
    const sample = samples.get(cell);
    const now = performance.now();
    const complete = Boolean(!totals.up && !totals.down && totals.complete);
    cell.lastElementChild.hidden = !complete;
    if (now - sample.at < 500 && sample.complete === complete) continue;
    sample.at = now;
    sample.complete = complete;
    for (const dir of ['down', 'up']) {
      const item = cell.querySelector('.direct-' + dir);
      const rate = totals[dir];
      sample[dir] = rate && sample[dir] ? (rate + sample[dir]) / 2 : rate;
      item.hidden = !rate;
      const value = formatSpeed(sample[dir]);
      text(item.lastElementChild, value);
      item.title = (dir === 'up' ? 'Upload' : 'Download') + ' ' + value;
    }
  }
}
