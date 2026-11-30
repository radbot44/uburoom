import { $ } from './page.js';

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
    text = $('library-offline-text');
  const time = at => {
    const date = new Date(at),
      today = new Date().toDateString() === date.toDateString();
    return today
      ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : date.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  };
  catalog.subscribe(state => {
    line.hidden = !state.offline;
    text.textContent = 'Offline · saved catalog' + (state.savedAt ? ' from ' + time(state.savedAt) : '');
    deps.library.setOffline(state.offline);
  });

  /** Reloads once the server answers again: the page it then sends is the real one. */
  function watchForServer() {
    let checking = false;
    const check = async () => {
      if (checking) return;
      checking = true;
      try {
        const response = await fetch('/api/watch/config', { cache: 'no-store' });
        if (response.ok) location.reload();
      } catch {
        /* Still unreachable. */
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
    $('auth-loading').hidden = true;
    if (!owner) {
      $('auth-title').hidden = false;
      $('auth-title').textContent = 'uburoom needs a connection';
      $('auth-status').textContent =
        'Nothing is saved on this device yet. Connect and open uburoom to keep its catalog.';
      $('auth-retry').hidden = false;
      return;
    }
    catalog.goOffline();
    document.body.classList.add('offline-shell');
    $('auth-overlay').hidden = true;
    document.body.classList.remove('auth-pending');
    $('identity-name').textContent = owner.name;
    $('create').hidden = true;
    $('choose-room').hidden = true;
    $('empty-title').textContent = 'Rooms need a connection';
    $('empty-hint').textContent = '';
    $('library-panel').hidden = false;
    await deps.downloads?.init?.();
    await deps.library.setCatalog(owner.account);
    deps.library.setOffline(true);
    deps.library.refreshDownloads?.();
    deps.downloadsUI?.renderTrigger?.();
  }

  return { startOffline };
}
