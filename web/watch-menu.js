import { content } from './watch-controls.js';

let menuId = 0;
export function panelFor(trigger, label, menu = false, align = menu ? 'end' : 'start') {
  const panel = trigger.ownerDocument.createElement('div');
  panel.className = 'room-tools-menu';
  panel.id = 'watch-menu-' + ++menuId;
  panel.popover = 'auto';
  panel.setAttribute('role', menu ? 'menu' : 'dialog');
  panel.setAttribute('aria-label', label);
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', menu ? 'menu' : 'dialog');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', panel.id);
  trigger.setAttribute('popovertarget', panel.id);
  trigger.after(panel);
  attach(trigger, panel, { menu, align });
  return panel;
}

export function appendAction(panel, label, symbol, run) {
  const button = panel.ownerDocument.createElement('button');
  button.className = 'room-tools-item';
  button.type = 'button';
  button.role = 'menuitem';
  content(button, { label, icon: symbol, responsive: false });
  button.onclick = run;
  panel.append(button);
  return button;
}

/* Native popovers placed beside the button that opens them: action menus and the header's Watch nights list. */

/**
 * Keeps `popover` beside `button`, inside the viewport, while it is open.
 * @param {HTMLElement} button its popovertarget is the popover
 * @param {HTMLElement} popover
 * @param {{menu?: boolean, align?: 'start'|'end'}} [options] `menu` adds arrow keys between its buttons,
 *   focuses the first on opening and closes it once one is used
 */
export function attach(button, popover, { menu = false, align = 'start' } = {}) {
  const isOpen = () => popover.matches(':popover-open');
  const items = () => [
    ...popover.querySelectorAll('button:not([hidden],:disabled), input[role=menuitemcheckbox]:enabled'),
  ];
  function place() {
    const view = popover.ownerDocument.defaultView,
      anchor = button.getBoundingClientRect(),
      width = popover.offsetWidth || parseFloat(view.getComputedStyle(popover).width) || 220,
      height = popover.offsetHeight || 220;
    const left = align === 'end' ? anchor.right - width : anchor.left;
    const below = view.innerHeight - anchor.bottom - 8,
      above = anchor.top - 8;
    const top =
      below >= height || below >= above
        ? Math.min(view.innerHeight - height - 8, anchor.bottom + 6)
        : anchor.top - height - 6;
    popover.style.setProperty('--x', Math.max(8, Math.min(view.innerWidth - width - 8, left)) + 'px');
    popover.style.setProperty('--y', Math.max(8, top) + 'px');
  }
  // Only an open one follows the page, so a list of rows does not leave listeners behind.
  let following;
  function follow(open) {
    following?.abort();
    following = open ? new AbortController() : undefined;
    if (!following) return;
    const { signal } = following;
    const view = popover.ownerDocument.defaultView;
    // One removed with its row closes without saying so.
    view.document.addEventListener('scroll', () => (isOpen() ? place() : follow(false)), {
      capture: true,
      passive: true,
      signal,
    });
    view.addEventListener('resize', () => (isOpen() ? popover.hidePopover() : follow(false)), { signal });
  }
  const close = () => isOpen() && popover.hidePopover();
  popover.addEventListener('beforetoggle', event => {
    if (event.newState === 'open') place();
  });
  popover.addEventListener('toggle', event => {
    const open = event.newState === 'open';
    button.setAttribute('aria-expanded', String(open));
    follow(open);
    if (!open) return;
    place();
    if (menu) items()[0]?.focus();
  });
  if (!menu) return;
  popover.addEventListener('keydown', event => {
    const list = items();
    if (!list.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = list.indexOf(popover.ownerDocument.activeElement);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? list.length - 1
          : event.key === 'ArrowDown'
            ? (index + 1) % list.length
            : index <= 0
              ? list.length - 1
              : index - 1;
    list[next].focus();
  });
  popover.addEventListener('click', event => event.target.closest('button') && close(), true);
}
