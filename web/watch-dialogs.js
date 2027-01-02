/* Native dialog lifecycle shared by watch surfaces; no playback ownership. */
const policies = new WeakMap(),
  triggers = new WeakMap(),
  holds = new WeakMap();
const tabbableSelector =
  'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])';
function tabbables(dialog) {
  return [...dialog.querySelectorAll(tabbableSelector)].filter(element => {
    if (element.closest('[hidden], [inert]') || element.hasAttribute('hidden')) return false;
    const closedDetails = element.closest('details:not([open])');
    if (closedDetails && !(element.parentElement === closedDetails && element.tagName === 'SUMMARY')) return false;
    const style = element.ownerDocument.defaultView?.getComputedStyle(element);
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
    return element.getClientRects().length > 0;
  });
}
function register(dialog, policy = {}) {
  if (policies.has(dialog)) {
    policies.get(dialog).push(policy);
    return;
  }
  policies.set(dialog, [policy]);
  let pressedOutside = false;
  const outside = event => {
    const box = dialog.getBoundingClientRect();
    return (
      event.target === dialog &&
      (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom)
    );
  };
  dialog.addEventListener('pointerdown', event => {
    pressedOutside = outside(event);
  });
  dialog.addEventListener('click', event => {
    if (pressedOutside && outside(event) && !blocked(dialog, true) && dialog.dataset.destructive !== 'true')
      close(dialog, 'cancel');
    pressedOutside = false;
  });
  dialog.addEventListener('cancel', event => {
    if (blocked(dialog, true)) event.preventDefault();
  });
  dialog.addEventListener('submit', event => {
    if (blocked(dialog)) event.preventDefault();
  });
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Tab' || !dialog.open || event.defaultPrevented) return;
    const list = tabbables(dialog);
    if (!list.length) {
      event.preventDefault();
      return;
    }
    const active = dialog.ownerDocument.activeElement;
    const first = list[0],
      last = list[list.length - 1];
    if (!dialog.contains(active) || active === dialog) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    pressedOutside = false;
    const trigger = triggers.get(dialog);
    triggers.delete(dialog);
    queueMicrotask(() => {
      if (dialog.open || !trigger?.isConnected || !trigger.getClientRects().length || trigger.disabled) return;
      const modal = dialog.ownerDocument.querySelector('dialog:modal');
      if (!modal || modal.contains(trigger)) trigger.focus({ preventScroll: true });
    });
  });
}
function blocked(dialog, drafts = false) {
  return (
    !!holds.get(dialog) ||
    dialog.getAttribute('aria-busy') === 'true' ||
    (policies.get(dialog) || []).some(policy => policy.busy?.() || (drafts && policy.dirty?.()))
  );
}
function open(dialog, trigger = dialog.ownerDocument.activeElement) {
  if (dialog.open) return;
  if (!policies.has(dialog)) register(dialog);
  const doc = dialog.ownerDocument,
    parent = doc.fullscreenElement || doc.body;
  if (dialog.parentElement !== parent) parent.append(dialog);
  triggers.set(dialog, trigger);
  dialog.returnValue = '';
  dialog.showModal();
}
function close(dialog, value = 'cancel') {
  if (!blocked(dialog)) dialog.close(value);
}
function hold(dialog) {
  holds.set(dialog, (holds.get(dialog) || 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds.set(dialog, holds.get(dialog) - 1);
  };
}
let pendingConfirmation;
async function confirmWithOption(
  message,
  {
    title = 'Confirm room change',
    destructive = false,
    checkboxLabel = '',
    defaultChecked = false,
    confirmLabel = 'Continue',
    cancelLabel = 'Cancel',
  } = {},
) {
  const dialog = document.getElementById('room-confirm-dialog');
  // A form submission clears open immediately, but the close event that reads
  // returnValue arrives later. Let that decision finish before reusing the form.
  if (!dialog.open && pendingConfirmation) await pendingConfirmation;
  if (dialog.open) return { confirmed: false, checked: false };
  document.getElementById('room-confirm-title').textContent = title;
  document.getElementById('room-confirm-message').textContent = message;
  dialog.setAttribute('aria-describedby', 'room-confirm-message');
  document.getElementById('room-confirm-cancel').textContent = cancelLabel;
  const optionRow = document.getElementById('room-confirm-option');
  const checkbox = document.getElementById('room-confirm-checkbox');
  const label = document.getElementById('room-confirm-checkbox-label');
  if (optionRow && checkbox && label) {
    if (checkboxLabel) {
      label.textContent = checkboxLabel;
      checkbox.checked = !!defaultChecked;
      optionRow.hidden = false;
    } else {
      checkbox.checked = false;
      optionRow.hidden = true;
    }
  }
  const yes = document.getElementById('room-confirm-yes');
  yes.className = destructive ? 'danger-button' : 'primary';
  yes.textContent = confirmLabel;
  dialog.dataset.destructive = String(destructive);
  const result = new Promise(resolve =>
    dialog.addEventListener(
      'close',
      () => {
        const confirmed = dialog.returnValue === 'yes';
        const checked = Boolean(checkboxLabel && checkbox?.checked);
        if (optionRow) optionRow.hidden = true;
        resolve({ confirmed, checked });
      },
      { once: true },
    ),
  );
  pendingConfirmation = result;
  try {
    open(dialog);
    return await result;
  } finally {
    pendingConfirmation = undefined;
  }
}
function confirm(message, { title, destructive = false, confirmLabel, cancelLabel } = {}) {
  return confirmWithOption(message, { title, destructive, confirmLabel, cancelLabel }).then(result => result.confirmed);
}
export { register, open, close, hold, confirm, confirmWithOption };
// Every dialog in the page is registered on load; Node imports this module without a document.
if (typeof document !== 'undefined') for (const dialog of document.querySelectorAll('dialog')) register(dialog);
