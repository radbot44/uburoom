import { $ } from './page.js';
import { store } from './store.js';
import { panelFor } from '../watch-menu.js';

/* The installable app and offline use (docs/ui-behavior.md, Installable app and offline): the service worker,
 * the header's Install app button, the library's offline line, and the offline shell's start when the server
 * can't be reached. */
export function mount(doc, deps) {
  const catalog = deps.offlineCatalog;
  const standalone = () =>
    globalThis.matchMedia?.('(display-mode: standalone)').matches ||
    globalThis.matchMedia?.('(display-mode: window-controls-overlay)').matches;

  // The service worker needs a secure context the browser trusts; elsewhere (and in Discord) there is none.
  if (!deps.activity && globalThis.isSecureContext && 'serviceWorker' in navigator)
    navigator.serviceWorker.register('/service-worker.js', { updateViaCache: 'none' }).catch(() => {});

  // Install app shows only when the browser offers installing, and goes once it is installed.
  const install = $('install-app');
  let offer;
  globalThis.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    if (deps.activity || standalone()) return;
    offer = event;
    install.hidden = false;
  });
  globalThis.addEventListener('appinstalled', () => {
    offer = undefined;
    install.hidden = true;
  });
  install.addEventListener('click', async () => {
    const pending = offer;
    if (!pending) return;
    offer = undefined;
    install.hidden = true;
    // Declined, the browser may offer it again later, and the button returns with that offer.
    await pending.prompt().catch(() => {});
  });

  // The library's offline line, and its actions that need a connection.
  const line = $('library-offline'),
    text = $('library-offline-text'),
    info = $('library-offline-info'),
    panel = panelFor(info, 'Saved catalog');
  panel.classList.add('library-offline-panel');
  // Reuse the search slot during a transient outage. A cold offline start keeps
  // its own permanent line so Reconnect is available even on a details page.
  $('search').parentElement.append(line);
  const time = at => {
    const date = new Date(at),
      today = new Date().toDateString() === date.toDateString();
    return today
      ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : date.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  };
  catalog.subscribe(state => {
    line.hidden = !state.offline;
    const message = 'Offline · saved catalog' + (state.savedAt ? ' from ' + time(state.savedAt) : '');
    text.textContent = state.offline ? message : '';
    panel.textContent = message + '. Search needs a connection.';
    if (!state.offline && panel.matches(':popover-open')) panel.hidePopover();
    deps.library.setOffline(state.offline);
    if (state.offline && !line.getClientRects().length && !document.body.classList.contains('offline-shell')) {
      deps.toasts.show('saved-catalog', { title: message, symbol: 'wifi-off' });
    } else deps.toasts.dismiss('saved-catalog');
  });

  /** A reload replaces the local player. Let the viewer decide when to leave it. */
  function watchForServer() {
    const reconnect = $('offline-reconnect');
    reconnect.addEventListener('click', () => location.reload());
    let checking = false;
    const check = async () => {
      if (checking) return;
      checking = true;
      try {
        const response = await fetch('/api/watch/config', { cache: 'no-store' });
        if (response.ok && !store.room.state?.offlineLocal) location.reload();
        else reconnect.hidden = !response.ok;
      } catch {
        reconnect.hidden = true;
      } finally {
        checking = false;
      }
    };
    globalThis.addEventListener('online', check);
    deps.every(15000, check);
  }

  /** The offline shell: the saved catalog of the last account, read-only, with rooms needing a connection. */
  async function startOffline() {
    watchForServer();
    const owner = await catalog.owner();
    if (!owner) {
      // Use the signed-out card without offering sign-in or room controls while offline.
      document.body.classList.remove('auth-pending');
      $('auth-loading').classList.add('welcome');
      $('auth-loading').setAttribute('aria-labelledby', 'empty-title');
      $('empty-title').textContent = 'uburoom needs a connection';
      $('empty-hint').hidden = true;
      $('auth-status').textContent =
        'Nothing is saved on this device yet. Connect and open uburoom to keep its catalog.';
      $('auth-retry').textContent = 'Retry';
      $('auth-retry').hidden = false;
      return;
    }
    document.body.classList.add('offline-shell');
    $('library-content').before(line);
    catalog.goOffline();
    $('auth-loading').hidden = true;
    $('auth-overlay').hidden = true;
    document.body.classList.remove('auth-pending');
    $('identity-name').textContent = owner.name;
    $('create').hidden = true;
    $('empty-title').textContent = 'Rooms need a connection';
    $('empty-hint').textContent = '';
    // A cold start has no live room. Reconnection reloads the app and restores the online queue.
    const empty = $('queue-empty-screen');
    empty.querySelector('.queue-empty-title').textContent = 'Queue needs a connection';
    empty.querySelector('.queue-empty-text').textContent = 'Browse the saved catalog or play downloads on this device.';
    const browse = doc.createElement('button');
    browse.type = 'button';
    browse.id = 'queue-saved-media';
    browse.className = 'quiet';
    browse.textContent = 'Browse saved media';
    browse.addEventListener('click', () => {
      deps.browseMedia();
      $('library-offline-info').focus({ preventScroll: true });
    });
    empty.querySelector('.queue-empty-actions').replaceChildren(browse);
    $('queue-panel').inert = false;
    $('library-panel').inert = false;
    $('library-panel').hidden = false;
    await deps.downloads?.init?.();
    await deps.library.setCatalog(owner.account);
    deps.library.setOffline(true);
    deps.library.refreshDownloads?.();
  }

  return { startOffline };
}
