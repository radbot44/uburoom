/* Shared Watch toast presentation and lifetime. Callers own operation state. */
import * as uburoomIcons from './icons.js';
import { stageWidth } from './media-surface.js';

function create(host, { stage, icons = uburoomIcons, schedule = setTimeout, cancel = clearTimeout } = {}) {
  const entries = new Map(),
    controls = stage?.querySelector('.transport');
  let doc = host.ownerDocument,
    view = doc.defaultView;
  const reducedMotion = view.matchMedia('(prefers-reduced-motion: reduce)');
  let layoutFrame,
    animateLayout = false,
    movement,
    positioned = false,
    enabled = true;
  function place() {
    layoutFrame = undefined;
    const animate = animateLayout;
    animateLayout = false;
    if (!entries.size || !stage) return;
    // Outside the player clipping/containment in page layouts, inside the
    // fullscreen top layer when the player enters fullscreen.
    const parent = doc.fullscreenElement || doc.body;
    const reparented = host.parentElement !== parent;
    const previous = positioned && !reparented ? host.getBoundingClientRect() : undefined;
    movement?.cancel();
    if (reparented) parent.append(host);
    const viewport = view.visualViewport;
    const top = viewport?.offsetTop || 0,
      left = viewport?.offsetLeft || 0;
    const height = viewport?.height || view.innerHeight,
      width = viewport?.width || view.innerWidth;
    const rect = stage.getBoundingClientRect();
    const inset = parseFloat(view.getComputedStyle(host).getPropertyValue('--toast-inset'));
    host.style.setProperty?.('--max-width', Math.max(0, Math.min(stageWidth(stage), width) - inset * 2) + 'px');
    const stack = host.getBoundingClientRect();
    let bottom = rect.bottom - inset;
    const subtitles = stage.querySelector('.subtitle-text-lines:not(.top):not(:empty)');
    if (subtitles?.getClientRects().length) bottom = Math.min(bottom, subtitles.getBoundingClientRect().top - inset);
    // A timed Undo still needs to be usable while a poll or readiness card is up.
    if (host.querySelector('.with-action')) {
      for (const prompt of stage.querySelectorAll(':scope > .readiness-choice:not([hidden])')) {
        const box = prompt.getBoundingClientRect();
        if (box.height) bottom = Math.min(bottom, box.top - inset);
      }
    }
    const status = stage.querySelector('#ready-status:not(:empty):not(.connection-warning)');
    if (status?.getClientRects().length) bottom = Math.min(bottom, status.getBoundingClientRect().top - inset);
    if (controls && view.getComputedStyle(controls).pointerEvents !== 'none') {
      for (const element of controls.querySelectorAll('[data-media-controls]')) {
        const controlRect = element.getBoundingClientRect();
        if (controlRect.height && view.getComputedStyle(element).visibility !== 'hidden')
          bottom = Math.min(bottom, controlRect.top - inset);
      }
    }
    // Clamp after control avoidance: staying visible always wins.
    const y = Math.max(top, Math.min(bottom - stack.height, top + height - stack.height));
    const x = Math.max(left, Math.min(rect.left + inset, left + width - stack.width));
    // A fullscreen player can establish a containing block for fixed children.
    const origin = doc.fullscreenElement?.getBoundingClientRect();
    host.style.setProperty?.('--y', y - (origin?.top || 0) + 'px');
    host.style.setProperty?.('--x', x - (origin?.left || 0) + 'px');
    if (animate && previous && !reducedMotion.matches && previous.top >= top && previous.bottom <= top + height) {
      movement = host.animate(
        [{ transform: `translate(${previous.left - x}px, ${previous.top - y}px)` }, { transform: 'translate(0, 0)' }],
        { duration: 180, easing: 'ease-out' },
      );
    }
    positioned = true;
  }
  function requestLayout(animate = true) {
    // Scrolling/resizing must not acquire a delayed animation from another
    // observer firing in the same frame.
    animateLayout = layoutFrame === undefined ? animate : animateLayout && animate;
    if (stage && layoutFrame === undefined) layoutFrame = view.requestAnimationFrame(place);
  }
  if (stage) {
    doc.body.append(host);
    const anchor = () => requestLayout(false),
      move = () => requestLayout();
    let listeners;
    function followStage() {
      if (listeners && stage.ownerDocument === doc) return;
      listeners?.abort();
      if (layoutFrame !== undefined) view.cancelAnimationFrame(layoutFrame);
      layoutFrame = undefined;
      positioned = false;
      doc = stage.ownerDocument;
      view = doc.defaultView;
      listeners = new AbortController();
      const { signal } = listeners;
      view.addEventListener('scroll', anchor, { capture: true, passive: true, signal });
      view.addEventListener('resize', anchor, { signal });
      view.visualViewport?.addEventListener('resize', anchor, { signal });
      view.visualViewport?.addEventListener('scroll', anchor, { signal });
      doc.addEventListener('fullscreenchange', anchor, { signal });
      if (host.ownerDocument !== doc) doc.body.append(host);
      anchor();
    }
    followStage();
    // The stage leaves and returns to this same section for Document PiP.
    new view.MutationObserver(followStage).observe(stage.parentElement, { childList: true });
    for (const event of ['pointerenter', 'pointerleave', 'focusin', 'focusout']) stage.addEventListener(event, move);
    const sizes = new view.ResizeObserver(move);
    for (const element of [
      host,
      stage,
      controls,
      stage.querySelector('.subtitle-text-lines:not(.top)'),
      stage.querySelector('#ready-status'),
      ...stage.querySelectorAll('.readiness-choice'),
    ])
      if (element) sizes.observe(element);
    const attributes = new view.MutationObserver(move);
    for (const element of [stage, doc.body, controls])
      if (element) attributes.observe(element, { attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
  }
  function dismiss(id, deliberate = false) {
    const entry = entries.get(id);
    if (!entry || entry.exiting) return;
    cancel(entry.timer);
    entry.exiting = true;
    // Optional lifetime bookkeeping; deliberate-dismiss semantics for all
    // existing callers remain unchanged.
    try {
      entry.onClose?.();
    } catch {}
    if (deliberate && entry.onDismiss) {
      try {
        entry.onDismiss(true);
      } catch {}
    }
    const remove = () => {
      entry.root.remove();
      entries.delete(id);
      if (!entries.size) {
        positioned = false;
        host.style.removeProperty?.('--max-width');
        host.style.removeProperty?.('--y');
        host.style.removeProperty?.('--x');
      }
      requestLayout();
    };
    const current = view.getComputedStyle(entry.root);
    const from = { opacity: current.opacity, transform: current.transform };
    entry.motion?.cancel();
    if (reducedMotion.matches) remove();
    else {
      const motion = entry.root.animate([from, { opacity: 0, transform: 'translateY(6px)' }], {
        duration: 180,
        easing: 'ease-in',
        fill: 'forwards',
      });
      entry.motion = motion;
      motion.onfinish = () => {
        if (entry.motion === motion) remove();
      };
    }
  }
  function show(
    id,
    {
      type = 'normal',
      title,
      hint = '',
      symbol,
      seekSeconds,
      loading = false,
      duration = 0,
      countdownMs = 0,
      onHold,
      persistent = false,
      action,
      onDismiss,
      onClose,
    } = {},
  ) {
    if (!enabled && type !== 'error') return;
    // A stable ID updates an existing notification rather than duplicating it.
    let entry = entries.get(id);
    if (entry && !!entry.actionButton !== !!action) {
      entry.root.remove();
      entries.delete(id);
      entry = undefined;
    }
    if (!entry) {
      const hasAction = !!action;
      const root = doc.createElement(hasAction ? 'div' : 'button');
      if (!hasAction) {
        root.type = 'button';
        root.title = 'Dismiss notification';
        root.addEventListener('click', event => {
          event.stopPropagation();
          dismiss(id, true);
        });
      } else {
        root.setAttribute('role', 'status');
        const hold = () => {
          if (!entry.onHold || entry.exiting) return;
          const active = root.matches(':hover, :focus-within');
          if (active) entry.barMotion?.pause();
          else entry.barMotion?.play();
          entry.onHold(active);
        };
        for (const event of ['focusin', 'focusout', 'pointerenter', 'pointerleave']) root.addEventListener(event, hold);
      }
      root.className = 'watch-toast' + (hasAction ? ' with-action' : '');
      root.dataset.toast = id;
      const artwork = doc.createElement('span');
      artwork.className = 'watch-toast-symbol';
      artwork.setAttribute('aria-hidden', 'true');
      const message = doc.createElement('span');
      message.className = 'watch-toast-message';
      const heading = doc.createElement('strong');
      heading.className = 'watch-toast-title';
      const detail = doc.createElement('span');
      detail.className = 'watch-toast-hint';
      message.append(heading, detail);

      let actionButton, dismissButton;
      if (hasAction) {
        const actionRow = doc.createElement('span');
        actionRow.className = 'watch-toast-actions';
        actionButton = doc.createElement('button');
        actionButton.type = 'button';
        actionButton.className = 'watch-toast-action primary';
        actionButton.addEventListener('click', event => {
          event.stopPropagation();
          if (entry.actionCallback?.() !== false) dismiss(id, false);
        });
        dismissButton = doc.createElement('button');
        dismissButton.type = 'button';
        dismissButton.className = 'watch-toast-dismiss quiet';
        dismissButton.textContent = 'Dismiss';
        dismissButton.addEventListener('click', event => {
          event.stopPropagation();
          dismiss(id, true);
        });
        actionRow.append(actionButton, dismissButton);
        message.append(actionRow);
      }

      root.append(artwork, message);
      entry = {
        root,
        artwork,
        heading,
        detail,
        actionButton,
        dismissButton,
        actionCallback: action?.run,
        onDismiss,
        timer: undefined,
        motion: undefined,
        exiting: false,
      };
      entries.set(id, entry);
      host.append(root);
      if (!reducedMotion.matches)
        entry.motion = root.animate(
          [
            { opacity: 0, transform: 'translateY(6px)' },
            { opacity: 1, transform: 'translateY(0)' },
          ],
          { duration: 180, easing: 'ease-out' },
        );
    } else if (entry.exiting) {
      const current = view.getComputedStyle(entry.root);
      const from = { opacity: current.opacity, transform: current.transform };
      entry.motion?.cancel();
      entry.motion = reducedMotion.matches
        ? undefined
        : entry.root.animate([from, { opacity: 1, transform: 'translateY(0)' }], {
            duration: 180,
            easing: 'ease-out',
          });
      entry.exiting = false;
    }
    cancel(entry.timer);
    entry.type = type;
    entry.actionCallback = action?.run;
    entry.onDismiss = onDismiss;
    entry.onClose = onClose;
    entry.onHold = onHold;
    entry.root.classList.toggle('normal', type !== 'error');
    entry.root.classList.toggle('error', type === 'error');
    entry.root.classList.toggle('persistent', persistent);
    entry.root.dataset.loading = String(loading);
    entry.artwork.replaceChildren(...(symbol ? [icons.icon(doc, symbol, seekSeconds)] : []));
    entry.artwork.hidden = !symbol;
    entry.heading.textContent = title;
    entry.detail.textContent = hint;
    entry.detail.hidden = !hint;
    if (entry.actionButton && action) {
      entry.actionButton.textContent = action.label;
      entry.dismissButton.setAttribute('aria-label', 'Dismiss notification: ' + title);
    } else {
      entry.root.setAttribute('aria-label', 'Dismiss notification: ' + title + (hint ? ' ' + hint : ''));
    }
    const lifetime = persistent ? 0 : type === 'error' ? 10000 : duration;
    // Replace the bar on repeat edits even when the same toast is still on screen.
    entry.countdown?.remove();
    if (countdownMs > 0 && !reducedMotion.matches) {
      const bar = doc.createElement('span');
      bar.className = 'watch-toast-countdown';
      bar.setAttribute('aria-hidden', 'true');
      entry.root.append(bar);
      entry.countdown = bar;
      entry.barMotion = bar.animate([{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }], {
        duration: countdownMs,
        fill: 'forwards',
      });
    }
    entry.timer = lifetime > 0 ? schedule(() => dismiss(id, false), lifetime) : undefined;
    requestLayout();
  }
  function clear() {
    for (const id of entries.keys()) dismiss(id);
  }
  function setEnabled(value) {
    enabled = !!value;
    if (!enabled) for (const [id, entry] of entries) if (entry.type !== 'error') dismiss(id);
  }
  return {
    show,
    dismiss,
    clear,
    setEnabled,
    get enabled() {
      return enabled;
    },
  };
}
export { create };
