// @ts-check
import * as uburoomPopover from '../watch-popover.js';

/**
 * What this person can do about an empty room: pick a video, suggest one, or wait.
 * Rooms without capabilities (older snapshots, offline playback) are treated as open.
 * @param {any} state
 * @returns {'choose' | 'suggest' | 'watch'}
 */
export function pickRole(state) {
  const can = state?.capabilities;
  if (!can || can.chooseMedia || can.addQueue) return 'choose';
  return can.suggestMedia ? 'suggest' : 'watch';
}

/**
 * Why this person cannot `verb`: hosts keep it to themselves, or the room has it off for everyone.
 * @param {any} state
 * @param {string} verb
 * @param {...string} capabilities - all of them are needed
 */
export function deniedReason(state, verb, ...capabilities) {
  return capabilities.every(capability => state?.hostPermissions?.[capability])
    ? `Only hosts can ${verb} in this room.`
    : `This room doesn’t let you ${verb}.`;
}

/**
 * Says why a disabled control cannot be used, as its tooltip. An empty reason restores `title`,
 * or leaves the control without one.
 * @param {any} control
 * @param {string} reason
 * @param {string} [title]
 */
export function explainDisabled(control, reason, title = '') {
  const text = control.disabled ? reason : '';
  if ((control.dataset.reason || '') === text) return;
  if (text) control.dataset.reason = text;
  else delete control.dataset.reason;
  if (text || title) control.title = text || title;
  else control.removeAttribute('title');
}

/**
 * Touch has no tooltips: tapping a disabled control shows its reason. Coarse pointers pass through
 * such controls (web/styles/controls.css), so the tap reaches the container.
 * @param {HTMLElement} container
 */
export function bindDisabledReasons(container) {
  container.addEventListener('pointerdown', event => {
    if (event.pointerType === 'mouse') return;
    for (const control of container.querySelectorAll('[data-reason]')) {
      const box = control.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right) continue;
      if (event.clientY < box.top || event.clientY > box.bottom) continue;
      uburoomPopover.show(control, { text: /** @type {HTMLElement} */ (control).dataset.reason, state: 'tooltip' });
      return;
    }
  });
}
