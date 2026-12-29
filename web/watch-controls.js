// @ts-check
/* Opt-in watch controls. Panel modules retain state, permissions and actions. */
import * as uburoomIcons from './icons.js';

const groups = new WeakMap();
const tablists = new WeakMap();
const busyStates = new WeakMap();
const reconciledLists = new WeakMap();

/**
 * Size a changing hint to its tallest alternative at the current wrap width.
 * The live span remains the only accessible description of the control.
 * @param {HTMLElement} hint
 * @param {Record<string, string>} choices
 */
export function reserveHint(hint, choices) {
  for (const text of Object.values(choices)) {
    const measure = hint.ownerDocument.createElement('span');
    measure.setAttribute('aria-hidden', 'true');
    measure.textContent = text;
    hint.after(measure);
  }
}

/**
 * Keep the self marker outside the part of the name that can be truncated.
 * @param {HTMLElement} username
 * @param {string} name
 * @param {{guest?: boolean, self: boolean}} options
 */
export function setRosterName(username, name, { guest, self }) {
  if (username.textContent !== name) username.textContent = name;
  username.classList.toggle('guest-name', !!guest);
  const marker = username.nextElementSibling;
  if (marker?.classList.contains('room-roster-you')) {
    if (!self) marker.remove();
  } else if (self) {
    const you = username.ownerDocument.createElement('span');
    you.className = 'room-roster-you';
    you.textContent = '(you)';
    username.after(you);
  }
}

/**
 * @param {HTMLElement} control
 * @param {{ label: string, icon?: string, iconOnly?: boolean, responsive?: boolean }} options
 */
function content(control, { label, icon, iconOnly = false, responsive }) {
  const doc = typeof control.ownerDocument?.createElementNS === 'function' ? control.ownerDocument : document;
  const isResponsive = responsive !== undefined ? responsive : !!icon && !iconOnly;
  const prevIcon = control.dataset.watchControlIcon || '';
  const prevIconOnly = control.dataset.watchControlIconOnly === 'true';
  if (
    prevIcon === (icon || '') &&
    prevIconOnly === !!iconOnly &&
    control.classList.contains('watch-control') &&
    (!icon || control.querySelector('svg'))
  ) {
    let text = control.querySelector('.watch-control-label');
    if (!iconOnly) {
      if (!text) {
        text = doc.createElement('span');
        text.className = 'watch-control-label';
        control.append(text);
      }
      if (text.textContent !== label) text.textContent = label;
    } else if (text) {
      text.remove();
    }
  } else {
    control.replaceChildren();
    if (icon) control.append(uburoomIcons.icon(doc, icon));
    const text = doc.createElement('span');
    text.className = 'watch-control-label';
    text.textContent = label;
    if (!iconOnly) control.append(text);
    control.dataset.watchControlIcon = icon || '';
    control.dataset.watchControlIconOnly = String(!!iconOnly);
  }
  control.classList.add('watch-control');
  control.classList.toggle('watch-control-icon', iconOnly);
  control.classList.toggle('watch-control-responsive', !!isResponsive);
  if (control.getAttribute('aria-label') !== label) control.setAttribute('aria-label', label);
  if (control.title !== label) control.title = label;
  return control;
}
/**
 * @param {Document} doc
 * @param {{
 *   label: string,
 *   icon?: string,
 *   iconOnly?: boolean,
 *   responsive?: boolean,
 *   action?: EventListener,
 *   disabled?: boolean,
 * }} options
 */
function button(doc, { label, icon, iconOnly = false, responsive, action, disabled = false }) {
  const control = doc.createElement('button');
  control.type = 'button';
  control.className = iconOnly ? 'icon-button' : 'quiet';
  control.disabled = disabled;
  content(control, { label, icon, iconOnly, responsive });
  if (action) control.addEventListener('click', action);
  return control;
}
// A label with a small switch (or an Allowed/Denied thumb) on a button-grey surface. `accent: 'secondary'`
// colours the switch with the secondary accent; `reason` replaces the tooltip while disabled.
function switchPill(
  doc,
  {
    label,
    checked = false,
    editable = true,
    disabled = false,
    reason = '',
    onChange,
    action,
    variant = 'switch',
    accent = 'primary',
  },
) {
  const element = doc.createElement('div');
  element.className = 'watch-switch-pill';
  const permission = variant === 'permission';
  element.classList.toggle('watch-permission-pill', permission);
  const controlLabel = doc.createElement('label'),
    badge = doc.createElement('span');
  controlLabel.className = badge.className = 'watch-switch-pill-body';
  const text = doc.createElement('span');
  text.className = 'watch-switch-pill-label';
  label.split('/').forEach((part, index) => {
    if (index) text.append(doc.createTextNode('/'), doc.createElement('wbr'));
    text.append(doc.createTextNode(part));
  });
  const state = doc.createElement('span');
  state.className = 'watch-switch-pill-state';
  const input = doc.createElement('input');
  input.type = 'checkbox';
  input.className = permission
    ? 'watch-permission-input'
    : 'watch-switch watch-switch-small' + (accent === 'secondary' ? ' watch-switch-secondary' : '');
  if (!permission) input.setAttribute('role', 'switch');
  const indicator = permission ? doc.createElement('span') : undefined;
  if (indicator) {
    indicator.className = 'watch-permission-indicator';
    indicator.setAttribute('aria-hidden', 'true');
  }
  let currentEditable = editable;
  const actionButton = action
    ? button(doc, { label: action.label, icon: action.icon || 'settings', iconOnly: true, action: action.onClick })
    : undefined;
  actionButton?.classList.add('watch-switch-pill-action');
  let currentReason = reason,
    currentDisabled = disabled;
  function update({
    checked = input.checked,
    editable = currentEditable,
    disabled = currentDisabled,
    reason = currentReason,
  } = {}) {
    currentEditable = editable;
    currentReason = reason;
    currentDisabled = disabled;
    input.checked = checked;
    // Read-only switches still show their state: a switch that cannot be changed, at full strength.
    input.disabled = disabled || !editable;
    element.classList.toggle('is-on', checked);
    element.classList.toggle('is-readonly', !editable);
    element.classList.toggle('is-disabled', disabled);
    element.classList.toggle('watch-switch-pill-split', !!actionButton && editable);
    const stateText = permission ? (checked ? ': Allowed' : ': Denied') : checked ? ': On' : ': Off';
    element.title = disabled && reason ? reason : label + stateText;
    if (indicator) {
      const slug = checked ? 'thumb-up' : 'thumb-down';
      indicator.replaceChildren(uburoomIcons.icon(doc, slug));
    }
    const body = editable ? controlLabel : badge;
    if (element.firstChild !== body) {
      if (editable) controlLabel.replaceChildren(text, input);
      else badge.replaceChildren(text, permission ? state : input);
      if (indicator) body.append(indicator);
      element.replaceChildren(body);
      if (editable && actionButton) element.append(actionButton);
    }
    state.textContent = stateText;
    if (actionButton) actionButton.disabled = disabled;
  }
  update({ checked, editable, disabled, reason });
  input.addEventListener('change', event => {
    update({ checked: input.checked });
    onChange?.(event);
  });
  return { element, input, update };
}
function permissionButton(doc, { label, checked = false, disabled = false, reason = '', action }) {
  const control = button(doc, { label, icon: checked ? 'thumb-up' : 'thumb-down', iconOnly: true, disabled, action });
  control.classList.add('watch-permission-button');
  control.dataset.icon = checked ? 'thumb-up' : 'thumb-down';
  function update({ checked, disabled, reason = '' }) {
    const icon = checked ? 'thumb-up' : 'thumb-down';
    if (control.dataset.icon !== icon) {
      control.dataset.icon = icon;
      content(control, { label, icon, iconOnly: true });
    }
    control.disabled = disabled;
    control.setAttribute('aria-pressed', String(checked));
    control.title = label + (checked ? ': Allowed' : ': Denied') + (reason ? '. ' + reason : '');
  }
  update({ checked, disabled, reason });
  return { element: control, update };
}
function segmented(group) {
  if (groups.has(group)) {
    groups.get(group)();
    return;
  }
  group.classList.add('watch-segmented');
  const buttons = () => [...group.querySelectorAll('button')].filter(control => !control.disabled && !control.hidden);
  function refresh() {
    const choices = buttons();
    const entry = choices.includes(group.ownerDocument.activeElement)
      ? group.ownerDocument.activeElement
      : choices.find(control => control.getAttribute('aria-pressed') === 'true') || choices[0];
    for (const control of group.querySelectorAll('button')) control.tabIndex = control === entry ? 0 : -1;
  }
  group.addEventListener('focusin', refresh);
  group.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const choices = buttons(),
      index = choices.indexOf(event.target);
    if (index < 0 || !choices.length) return;
    event.preventDefault();
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? choices.length - 1
          : (index + (['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : -1) + choices.length) % choices.length;
    choices[next].focus(); // Native Enter/Space activates; arrows never select.
  });
  new MutationObserver(refresh).observe(group, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['disabled', 'hidden', 'aria-pressed'],
  });
  groups.set(group, refresh);
  refresh();
}
function bindSelect(select, group) {
  function refresh() {
    for (const control of group.querySelectorAll('button')) {
      control.setAttribute('aria-pressed', String(control.dataset.value === select.value));
      control.disabled = select.disabled;
    }
    segmented(group);
  }
  group.addEventListener('click', event => {
    const control = event.target.closest('button');
    if (
      !control ||
      control.disabled ||
      control.dataset.value === 'custom' ||
      select.disabled ||
      select.value === control.dataset.value
    )
      return;
    select.value = control.dataset.value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    refresh();
  });
  const prop = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  Object.defineProperty(select, 'value', {
    get() {
      return prop.get.call(this);
    },
    set(value) {
      prop.set.call(this, value);
      refresh();
    },
    configurable: true,
  });
  new MutationObserver(refresh).observe(select, { attributes: true, attributeFilter: ['disabled'] });
  select.addEventListener('change', refresh);
  refresh();
}
/**
 * @param {any} control
 * @param {boolean} active
 * @param {{ label?: string }} [options]
 */
function busy(control, active, { label } = {}) {
  if (!control) return control;
  const isBusy = Boolean(active);
  const doc = typeof control.ownerDocument?.createElementNS === 'function' ? control.ownerDocument : document;
  if (isBusy) {
    if (!busyStates.has(control)) {
      busyStates.set(control, {
        disabled: Boolean(control.disabled),
        ariaLabel: control.getAttribute?.('aria-label') ?? null,
        title: control.title || '',
      });
    }
    if (!control.classList?.contains?.('is-busy') && typeof doc.createElement === 'function') {
      const nodes = Array.isArray(control.childNodes)
        ? [...control.childNodes]
        : typeof control.childNodes?.[Symbol.iterator] === 'function'
          ? [...control.childNodes]
          : Array.isArray(control.children)
            ? [...control.children]
            : [];
      if (nodes.length && typeof control.replaceChildren === 'function') {
        const wrap = doc.createElement('span');
        wrap.className = 'watch-busy-content';
        wrap.append(...nodes);
        const spin = doc.createElement('span');
        spin.className = 'watch-busy-spinner';
        spin.setAttribute('aria-hidden', 'true');
        spin.append(uburoomIcons.icon(doc, 'loader-4'));
        control.replaceChildren(wrap, spin);
      }
    }
    control.disabled = true;
    control.classList?.add?.('is-busy');
    control.setAttribute?.('aria-busy', 'true');
    if (label) {
      control.setAttribute?.('aria-label', label);
      control.title = label;
    }
  } else {
    const saved = busyStates.get(control);
    busyStates.delete(control);
    const wrap =
      typeof control.querySelector === 'function' ? control.querySelector(':scope > .watch-busy-content') : null;
    if (wrap && typeof wrap.childNodes?.[Symbol.iterator] === 'function') {
      control.replaceChildren(...wrap.childNodes);
    } else if (typeof control.querySelector === 'function') {
      control.querySelector(':scope > .watch-busy-spinner')?.remove?.();
    }
    control.classList?.remove?.('is-busy');
    control.removeAttribute?.('aria-busy');
    if (saved) {
      control.disabled = saved.disabled;
      if (saved.ariaLabel !== null) control.setAttribute?.('aria-label', saved.ariaLabel);
      else control.removeAttribute?.('aria-label');
      control.title = saved.title;
    }
  }
  return control;
}
/**
 * @param {any} tablist
 * @param {{ onSelect?: (target: HTMLElement) => void, selector?: string }} [options]
 */
function tabs(tablist, { onSelect, selector = 'button' } = {}) {
  if (!tablist) return;
  if (tablists.has(tablist)) {
    tablists.get(tablist)();
    return;
  }
  tablist.classList?.add?.('watch-tabs');
  const doc = typeof tablist.ownerDocument?.createElement === 'function' ? tablist.ownerDocument : document;
  const items = () =>
    [...(tablist.querySelectorAll?.(selector) || [])].filter(control => !control.disabled && !control.hidden);
  const isSelected = control =>
    control.getAttribute?.('aria-selected') === 'true' ||
    control.getAttribute?.('aria-current') === 'true' ||
    control.getAttribute?.('aria-current') === 'page';
  function refresh() {
    const choices = items();
    const entry = choices.includes(doc.activeElement) ? doc.activeElement : choices.find(isSelected) || choices[0];
    for (const control of tablist.querySelectorAll?.(selector) || []) {
      control.tabIndex = control === entry ? 0 : -1;
    }
  }
  tablist.addEventListener?.('focusin', refresh);
  tablist.addEventListener?.('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const choices = items(),
      index = choices.indexOf(event.target);
    if (index < 0 || !choices.length) return;
    event.preventDefault();
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? choices.length - 1
          : (index + (['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : -1) + choices.length) % choices.length;
    const target = choices[next];
    target.focus();
    if (onSelect) onSelect(target);
    else target.click();
  });
  if (typeof MutationObserver === 'function') {
    new MutationObserver(refresh).observe(tablist, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'hidden', 'aria-selected', 'aria-current'],
    });
  }
  tablists.set(tablist, refresh);
  refresh();
}
/**
 * Keyed DOM list reconciler. Creates each row once per unique key, patches leaf
 * properties in place on subsequent updates, and moves nodes minimally while
 * preserving DOM identity and keyboard focus.
 *
 * @template T
 * @template {Record<string, any>} [R=Record<string, any>]
 * @typedef {{ key: string | number, item: T, index: number, el: any, refs: R }} ReconcileEntry
 */

/**
 * @template T
 * @template {Record<string, any>} [R=Record<string, any>]
 * @param {any} parent
 * @param {readonly T[]} items
 * @param {{
 *   key: (item: T, index: number) => string | number,
 *   create: (entry: ReconcileEntry<T, R>) => { el: any, refs?: R },
 *   patch?: (entry: ReconcileEntry<T, R>) => void,
 *   remove?: (entry: ReconcileEntry<T, R>) => void,
 *   empty?: () => any,
 * }} options
 */
function reconcileList(parent, items, { key, create, patch, remove, empty }) {
  if (!parent) return;
  let state = reconciledLists.get(parent);
  if (!state) {
    state = { entries: new Map(), emptyNode: null };
    reconciledLists.set(parent, state);
  }
  const list = Array.isArray(items) ? items : [];
  if (!list.length) {
    if (state.entries.size) {
      for (const entry of state.entries.values()) {
        remove?.(entry);
        entry.el?.remove?.();
      }
      state.entries.clear();
    }
    if (typeof empty === 'function') {
      const mounted =
        state.emptyNode &&
        state.emptyNode.parentNode === parent &&
        parent.firstChild === state.emptyNode &&
        !state.emptyNode.nextSibling;
      if (!mounted) {
        const placeholder = empty();
        if (placeholder) {
          state.emptyNode = placeholder;
          if (typeof parent.replaceChildren === 'function') parent.replaceChildren(placeholder);
          else {
            while (parent.firstChild) parent.firstChild.remove?.();
            parent.append?.(placeholder);
          }
        } else {
          state.emptyNode = null;
          if (parent.firstChild) {
            if (typeof parent.replaceChildren === 'function') parent.replaceChildren();
            else while (parent.firstChild) parent.firstChild.remove?.();
          }
        }
      }
    } else {
      state.emptyNode = null;
      if (parent.firstChild) {
        if (typeof parent.replaceChildren === 'function') parent.replaceChildren();
        else while (parent.firstChild) parent.firstChild.remove?.();
      }
    }
    return;
  }
  if (state.emptyNode) {
    state.emptyNode.remove?.();
    state.emptyNode = null;
  }
  const seen = new Set();
  const ordered = [];
  for (let index = 0; index < list.length; index++) {
    const item = list[index];
    const id = key(item, index);
    if (seen.has(id)) continue;
    seen.add(id);
    ordered.push({ id, item, index });
  }
  for (const [id, entry] of [...state.entries.entries()]) {
    if (!seen.has(id)) {
      remove?.(entry);
      entry.el?.remove?.();
      state.entries.delete(id);
    }
  }
  const doc = parent.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const canMoveBefore =
    typeof Element !== 'undefined' && parent instanceof Element && typeof parent.moveBefore === 'function';
  let cursor = parent.firstChild;
  for (const { id, item, index } of ordered) {
    let entry = state.entries.get(id);
    if (!entry) {
      entry = { key: id, item, index, el: null, refs: undefined };
      const created = create(entry);
      entry.el = created.el;
      entry.refs = created.refs;
      state.entries.set(id, entry);
    }
    entry.item = item;
    entry.index = index;
    patch?.(entry);
    const el = entry.el;
    if (!el) continue;
    if (el === cursor) {
      cursor = cursor.nextSibling;
    } else if (canMoveBefore && el.parentNode === parent) {
      parent.moveBefore(el, cursor);
    } else {
      const active = doc?.activeElement;
      const hadFocus = Boolean(active && (active === el || el.contains?.(active)));
      parent.insertBefore(el, cursor);
      if (hadFocus && doc?.activeElement !== active) {
        active.focus?.({ preventScroll: true });
      }
    }
  }
  while (cursor) {
    const next = cursor.nextSibling;
    if (typeof cursor.remove === 'function') cursor.remove();
    else parent.removeChild?.(cursor);
    cursor = next;
  }
}
// The first edit can reveal a footer, and rotating a phone can shorten either
// settings panel. Only scroll for a resize, never for a routine data refresh.
export function keepFocusVisible(panel) {
  let height = 0;
  new ResizeObserver(([entry]) => {
    const next = entry.contentRect.height;
    const focused = panel.ownerDocument.activeElement;
    if (next && next < height && panel.contains(focused)) {
      const field = focused.getBoundingClientRect();
      const bounds = panel.getBoundingClientRect();
      if (field.bottom > bounds.bottom || field.top < bounds.top) focused.scrollIntoView({ block: 'nearest' });
    }
    height = next;
  }).observe(panel);
}
// The first item in an empty, live room becomes current. Staging in
// a closed room never starts a player.
export function queueAddLabel(player) {
  if (player?.staging) return 'Add to lineup';
  if (
    !player?.durable ||
    player.mediaId ||
    player.hasNext ||
    player.autoplay?.countdown ||
    player.queueSummary?.current ||
    player.queueSummary?.pendingCount ||
    player.queueSummary?.mystery
  )
    return 'Add to queue';
  return player.autoplay?.enabled ? 'Add and play' : 'Add paused';
}

export { button, content, switchPill, permissionButton, segmented, bindSelect, busy, tabs, reconcileList };
