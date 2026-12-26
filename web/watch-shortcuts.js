import { icon } from './icons.js';
import * as dialogs from './watch-dialogs.js';

// Both hosts share the transport keys. Each supplies its own extra bindings.
export function shortcutHelp(
  event,
  { search = true, playback = true, alternatePlayback = false, pip = false, subtitleTiming = false } = {},
) {
  if (
    event.key !== '?' ||
    event.defaultPrevented ||
    event.repeat ||
    event.isComposing ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    event.target.isContentEditable ||
    event.target.closest?.('input, textarea, select, [role="textbox"], [role="menu"]')
  )
    return false;
  const doc = event.target.ownerDocument || document;
  if (doc.querySelector('dialog[open], :popover-open')) return false;
  event.preventDefault();
  const make = (tag, parent, text) => {
    const el = doc.createElement(tag);
    if (text) el.textContent = text;
    parent.append(el);
    return el;
  };
  const dialog = make('dialog', doc.body);
  dialog.className = 'watch-dialog dialog-small shortcut-help';
  dialog.setAttribute('aria-labelledby', 'shortcut-heading');
  const header = make('header', dialog);
  make('h2', header, 'Keyboard shortcuts').id = 'shortcut-heading';
  const close = make('button', header);
  close.type = 'button';
  close.className = 'icon-button';
  close.setAttribute('aria-label', 'Close');
  close.append(icon(doc, 'close'));
  close.onclick = () => dialogs.close(dialog);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  const list = make('dl', dialog);
  function row(label, ...keys) {
    make('dt', list, label);
    const values = make('dd', list);
    for (const key of keys) make('kbd', values, key);
  }
  if (search && doc === document) row('Search Media', '/');
  if (playback) {
    row('Play or pause', 'Space', ...(alternatePlayback ? ['K'] : []));
    row('Back or forward 15 seconds', '←', '→');
    if (alternatePlayback) row('Back or forward 10 seconds', 'J', 'L');
  }
  row('Mute or unmute', 'M');
  row('Toggle captions', 'C');
  if (subtitleTiming) {
    row('Adjust subtitles by 0.5s', 'G', 'H');
    row('Adjust by 0.1s', 'Shift + G', 'Shift + H');
    row('Reset subtitle timing', '\\');
  }
  if (doc === document && doc.getElementById('stage')) {
    if (doc.body.dataset.layout !== 'phone' && !doc.getElementById('theater')?.hidden) row('Theater mode', 'T');
    if (!doc.getElementById('fullscreen')?.hidden) row('Fullscreen', 'F');
  }
  const pipControl =
    doc.getElementById('pip') || window.documentPictureInPicture?.window?.document.getElementById('pip');
  if (pip && pipControl && !pipControl.hidden && !pipControl.disabled) row('Picture in picture', 'P');
  if (doc === document && doc.getElementById('queue-content'))
    row('Undo last queue edit', /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ + Z' : 'Ctrl + Z');
  row('Keyboard shortcuts', '?');
  row('Close dialog', 'Esc');
  dialogs.open(dialog);
  return true;
}
