/* Pointer and keyboard vertical drag-reorder helper using the grip-vertical handle.
 * Works cleanly inside native <dialog> top-layer containers across Chrome, Firefox and touch. */
import * as uburoomIcons from './icons.js';

// Match the DOM move without replacing the array held by existing row actions.
export function moveItem(items, from, to) {
  const [moved] = items.splice(from, 1);
  items.splice(to, 0, moved);
}

// Both source editors replace their list after a write. Follow a keyboard
// move by source ID, unless the user has since moved focus elsewhere.
export function rememberSourceGrip(row, root) {
  const doc = row.ownerDocument;
  const grip = row.querySelector('.drag-grip');
  if (!grip || doc.activeElement !== grip) return;
  const id = row.dataset.source;
  return () => {
    if (doc.activeElement === doc.body && !grip.isConnected)
      root.querySelector('[data-source="' + CSS.escape(id) + '"] .drag-grip')?.focus({ preventScroll: true });
  };
}

/**
 * Creates a vertical grip handle button for reordering a list item.
 * @param {Document} doc
 * @param {string} label - Accessible label, e.g. "Reorder Plex"
 * @returns {HTMLButtonElement}
 */
export function createGrip(doc, label) {
  const handle = doc.createElement('button');
  handle.type = 'button';
  handle.className = 'drag-grip';
  handle.setAttribute('aria-label', label);
  handle.title = 'Drag or use Up/Down arrows to reorder';
  handle.append(uburoomIcons.icon(doc, 'grip-vertical'));
  return handle;
}

/**
 * Enables vertical drag-and-drop and keyboard ArrowUp/ArrowDown reordering on `container`.
 * @param {HTMLElement} container
 * @param {{
 *   itemSelector: string,
 *   handleSelector?: string,
 *   disabled?: () => boolean,
 *   onReorder: (fromIndex: number, toIndex: number, items: HTMLElement[]) => void,
 * }} options
 */
export function attachDragReorder(container, { itemSelector, handleSelector = '.drag-grip', disabled, onReorder }) {
  const getItems = () => [...container.children].filter(child => child.matches(itemSelector));
  const isDisabled = () => Boolean(disabled?.());

  container.addEventListener('keydown', event => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    if (isDisabled()) return;
    const handle = event.target instanceof Element ? event.target.closest(handleSelector) : null;
    if (!handle || !container.contains(handle)) return;
    const item = handle.closest(itemSelector);
    if (!item || item.parentElement !== container) return;
    const items = getItems();
    if (items.length < 2) return;
    const from = items.indexOf(item);
    const to = event.key === 'ArrowUp' ? from - 1 : from + 1;
    if (to < 0 || to >= items.length) return;
    event.preventDefault();
    if (to < from) container.insertBefore(item, items[to]);
    else container.insertBefore(item, items[to].nextSibling);
    handle.focus?.({ preventScroll: true });
    onReorder(from, to, getItems());
  });

  container.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || container.dataset.reordering || isDisabled()) return;
    const handle = event.target instanceof Element ? event.target.closest(handleSelector) : null;
    if (!handle || !container.contains(handle)) return;
    const item = handle.closest(itemSelector);
    if (!item || item.parentElement !== container) return;
    const initialItems = getItems();
    if (initialItems.length < 2) return;

    event.preventDefault();
    const pointerId = event.pointerId;
    const startIndex = initialItems.indexOf(item);
    const originalOrder = [...initialItems];
    let active = true;

    const origin = item.getBoundingClientRect();
    const grabOffset = event.clientY - origin.top;
    container.setPointerCapture?.(pointerId);
    container.dataset.reordering = 'true';
    item.dataset.dragging = 'true';

    const onMove = moveEvent => {
      if (!active || moveEvent.pointerId !== pointerId) return;
      const items = getItems();
      const y = moveEvent.clientY;
      const siblings = items.filter(other => other !== item);
      const before = siblings.find(other => {
        const rect = other.getBoundingClientRect();
        return y < rect.top + rect.height / 2;
      });
      const target = before ? siblings.indexOf(before) : siblings.length;
      if (items.indexOf(item) !== target) {
        container.insertBefore(item, before || siblings.at(-1).nextSibling);
      }
      item.style.translate = '';
      const base = item.getBoundingClientRect();
      item.style.translate = moveEvent.clientX - event.clientX + 'px ' + (y - grabOffset - base.top) + 'px';
    };

    const finish = commit => {
      if (!active) return;
      active = false;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onEscape, true);
      container.removeEventListener('lostpointercapture', onCancel);
      item.style.translate = '';
      try {
        container.releasePointerCapture?.(pointerId);
      } catch {}
      delete container.dataset.reordering;
      delete item.dataset.dragging;
      if (!commit) {
        for (const el of originalOrder) container.append(el);
        return;
      }
      const nextItems = getItems();
      const endIndex = nextItems.indexOf(item);
      if (endIndex !== startIndex && endIndex >= 0) {
        onReorder(startIndex, endIndex, nextItems);
      }
    };

    const onUp = upEvent => {
      if (upEvent.pointerId === pointerId) finish(true);
    };
    const onCancel = cancelEvent => {
      if (cancelEvent.pointerId === pointerId) finish(false);
    };
    const onEscape = keyEvent => {
      if (keyEvent.key === 'Escape') {
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        finish(false);
      }
    };

    container.addEventListener('lostpointercapture', onCancel);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onEscape, true);
  });
}
