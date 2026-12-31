import * as uburoomControls from '../watch-controls.js';
import * as uburoomDialogs from '../watch-dialogs.js';
import * as uburoomUbumfa from '../ubumfa.js';
import * as accountSignIn from '../account-sign-in.js';
import { jellyfinEntry } from './jellyfin-entry.js';
import { entryWays, reveal } from './entry-ways.js';
import { WatchTransport as uburoomWatchTransport } from '../watch-transport.js';
import * as discordPresence from './discord-presence.js';
import { $ } from './page.js';
import { store } from './store.js';

const RETURN_TARGETS = [
  /^\/auth\/native#[a-f0-9]{64}$/,
  /^\/watch\?room=[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/,
  // An invite or room link can name one of the room's nights (?n=).
  /^\/room\/[a-z0-9-]+(?:\?n=[\w-]{8})?$/,
  /^\/(?:join\/[a-z]{6}-[a-z]{6}(?:\?n=[\w-]{8})?)?$/,
];
const safeReturn = target => (target && RETURN_TARGETS.some(pattern => pattern.test(target)) ? target : undefined);

// A guest is confined to one room. An Activity share names an invite to redeem
// on the server, while an ordinary voice-channel launch has no direct target.
export function directRoomTarget({ guestRoomId, activity, customId, initialRoom }) {
  if (guestRoomId) return { guestRoomId };
  if (!activity) return initialRoom ? { roomId: initialRoom } : undefined;
  if (typeof customId === 'string' && /^[a-z]{6}-[a-z]{6}$/.test(customId)) return { inviteCode: customId };
}

/* Starting the page: sign-in and entry, the room connection and its messages, browser hand-off from the Discord Activity, and leaving the page. */
export function mount(host, deps) {
  const presence = discordPresence.createPresenceController({
    getSdk: () => store.connection.sdk,
    isActivity: () => !!deps.activity,
    isEnabled: () => !!store.preferences.playerPreferences?.discordRichPresence,
    setEnabled: enabled => {
      if (store.preferences.playerPreferences) store.preferences.playerPreferences.discordRichPresence = !!enabled;
    },
    isServerAllowed: () => store.identity.config?.discordRichPresence !== false,
    getRoom: () => (store.room.selected ? store.room.state : undefined),
    getPosition: () => deps.time.target(store.room.state),
    ensureScope: () => deps.requestRichPresenceScope?.() ?? Promise.resolve(false),
    now: () => deps.time.wall(),
    setTimeoutFn: (fn, ms) => deps.time.setTimeout(fn, ms),
    clearTimeoutFn: id => deps.time.clearTimeout(id),
    onAuthDenied: () => {
      if (store.preferences.playerPreferences) store.preferences.playerPreferences.discordRichPresence = false;
    },
  });
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('Failed to load ' + src));
      document.head.append(script);
    });
  }
  function ensureHls() {
    if (typeof Hls !== 'undefined') return Promise.resolve();
    return (store.connection.hlsLoading ||= loadScript('/vendor/hls.js').catch(error => {
      store.connection.hlsLoading = undefined;
      throw error;
    }));
  }
  function ensureDiscordSdk() {
    if (typeof uburoomDiscord !== 'undefined') return Promise.resolve();
    return (store.connection.discordSdkLoading ||= loadScript('/vendor/discord-sdk.js').catch(error => {
      store.connection.discordSdkLoading = undefined;
      throw error;
    }));
  }
  let activityResolved = false;
  function clearActivityChooser() {
    const chooser = $('activity-chooser'),
      chooserList = $('activity-chooser-list');
    if (chooser) chooser.hidden = true;
    if (chooserList) chooserList.replaceChildren();
  }
  $('activity-chooser-dismiss')?.addEventListener('click', clearActivityChooser);
  function showActivityChooser(choices) {
    const chooser = $('activity-chooser'),
      chooserList = $('activity-chooser-list');
    if (!chooser || !chooserList) return;
    chooserList.replaceChildren(
      ...choices.map(choice => {
        const card = document.createElement('div');
        card.className = 'saved-room';
        const copy = document.createElement('div');
        const name = document.createElement('strong');
        name.textContent = choice.title || choice.roomName;
        const info = document.createElement('p');
        info.className = 'hint';
        info.textContent = [
          choice.roomName !== choice.title ? choice.roomName : '',
          choice.open ? 'Open now' : 'Closed room',
        ]
          .filter(Boolean)
          .join(' · ');
        copy.append(name, info);
        const actions = document.createElement('div');
        actions.className = 'room-actions';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = choice.open ? 'primary' : 'quiet';
        btn.textContent = choice.open ? 'Join' : 'Open lineup';
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          clearActivityChooser();
          try {
            if (choice.open) await deps.selectRoom(choice.roomId);
            else await deps.lounge.enter(choice.roomId, { eventKey: choice.eventKey });
          } catch (error) {
            deps.fail(error.message);
          } finally {
            if (btn.isConnected) btn.disabled = false;
          }
        });
        actions.append(btn);
        card.append(copy, actions);
        return card;
      }),
    );
    chooser.hidden = !choices.length;
  }
  async function resolveActivityEntry() {
    if (!deps.activity || activityResolved) return;
    activityResolved = true;
    try {
      const resolved = await deps.call('activity.resolve', {});
      if (store.room.selected || store.identity.directRoomEntry || store.identity.me?.guestRoomId) return;
      if (resolved?.action === 'join' && resolved.roomId) await deps.selectRoom(resolved.roomId);
      else if (resolved?.action === 'lounge' && resolved.roomId)
        await deps.lounge.enter(resolved.roomId, { eventKey: resolved.eventKey });
      else if (resolved?.action === 'choose' && Array.isArray(resolved.choices)) showActivityChooser(resolved.choices);
    } catch {
      /* Activity resolution falls back quietly to the ordinary lobby. */
    }
  }
  function renderAccount() {
    deps.loadSyncPreference();
    const identityName = store.identity.me.name + (store.identity.config.demo ? ' · local demo' : '');
    const nameEl = $('identity-name') || $('identity');
    if (nameEl.textContent !== identityName) nameEl.textContent = identityName;
    const adminEligible = !!(store.identity.me.adminEligible ?? store.identity.me.owner);
    const adminOn = adminEligible && !!store.identity.me.adminMode;
    $('identity').setAttribute(
      'aria-label',
      identityName + (adminOn ? ' (Admin mode) · Account settings' : ' · Account settings'),
    );
    const badge = $('identity-admin-badge');
    if (badge) badge.hidden = !adminOn;
    const serverTrigger = $('server-settings-open');
    if (serverTrigger)
      serverTrigger.hidden = deps.activity || !!store.identity.token || store.identity.me.serverOperator !== true;
    const adminSection = $('account-admin-mode');
    if (adminSection) adminSection.hidden = !adminEligible;
    const adminToggle = $('admin-mode');
    if (adminToggle) {
      adminToggle.checked = adminOn;
      adminToggle.setAttribute('aria-checked', String(adminOn));
    }
    $('open-browser').hidden = !deps.activity || store.identity.config.access?.publicWeb === false;
    if (typeof deps.updateAccountButton === 'function') deps.updateAccountButton();
    deps.library.refreshDownloads();
    deps.roomUI.render();
    deps.library.refreshShelves();
    deps.library.refreshAdmin();
  }
  function stopBrowserHandoff(cancel = false) {
    deps.time.clearTimeout(store.identity.browserHandoffTimer);
    const id = store.identity.browserHandoff;
    store.identity.browserHandoff = store.identity.browserVerification = undefined;
    $('open-browser').disabled = $('watch-website').disabled = false;
    if (cancel && id)
      void deps.api('/api/watch/handoff/action', { id, action: 'cancel' }, { keepalive: true }).catch(() => {});
  }
  async function pollBrowserHandoff() {
    const id = store.identity.browserHandoff;
    if (!id) return;
    try {
      const value = await deps.api('/api/watch/handoff/status', { id });
      if (store.identity.browserHandoff !== id) return;
      if (value.state === 'complete') {
        stopBrowserHandoff();
        $('handoff-dialog').close('complete');
        return;
      }
      store.identity.browserVerification = value.verification;
      $('handoff-code').textContent = value.verification || '';
      $('handoff-code').hidden = !value.verification;
      $('approve-browser').disabled = value.state !== 'claimed';
      $('handoff-status').textContent =
        value.state === 'waiting'
          ? 'Open uburoom in your browser, then check its code.'
          : value.state === 'approved'
            ? 'Approved. Waiting for your browser…'
            : 'Check the code in your browser.';
      store.identity.browserHandoffTimer = deps.time.setTimeout(pollBrowserHandoff, 1000);
    } catch (error) {
      if (store.identity.browserHandoff === id) {
        stopBrowserHandoff(true);
        $('handoff-dialog').close('expired');
        deps.fail(error.message);
      }
    }
  }
  async function openInBrowser(options) {
    if (!deps.activity || !store.identity.me || store.identity.browserHandoff || $('open-browser').disabled) return;
    const opts = options && typeof options === 'object' && !('target' in options) ? options : {};
    $('open-browser').disabled = $('watch-website').disabled = true;
    // Only the isolated localhost demo uses window.open; live Discord always uses its SDK.
    const demoWindow = store.identity.config.demo ? window.open('about:blank', '_blank') : undefined;
    if (demoWindow) demoWindow.opener = null;
    try {
      if (store.identity.config.demo && !demoWindow)
        throw new Error('Allow this localhost demo to open its browser tab, then retry.');
      const value = await deps.api('/api/watch/handoff', {
        ...(store.room.selected ? { roomId: store.room.selected } : {}),
        ...(opts.account ? { account: true } : {}),
        ...(opts.connectPlex ? { connectPlex: true } : {}),
      });
      store.identity.browserHandoff = value.id;
      if (demoWindow) demoWindow.location.replace(value.url);
      else {
        if (!store.connection.sdk) throw new Error('Discord browser opening is unavailable. Reopen the Activity.');
        const result = await store.connection.sdk.commands.openExternalLink({ url: value.url });
        if (result.opened === false) throw new Error('Browser opening was cancelled. Try Open in Browser again.');
      }
      $('handoff-code').hidden = true;
      $('approve-browser').disabled = true;
      $('handoff-status').textContent = 'Open uburoom in your browser, then check its code.';
      uburoomDialogs.open($('handoff-dialog'));
      void pollBrowserHandoff();
    } catch (error) {
      demoWindow?.close();
      stopBrowserHandoff(true);
      deps.fail(error.message);
    }
  }
  $('open-browser').addEventListener('click', openInBrowser);
  $('watch-website').addEventListener('click', openInBrowser);
  $('handoff-dialog').addEventListener('close', () => stopBrowserHandoff(true));
  $('approve-browser').addEventListener('click', async () => {
    const id = store.identity.browserHandoff;
    if (!id || !store.identity.browserVerification) return;
    const release = uburoomDialogs.hold($('handoff-dialog'));
    $('approve-browser').disabled = true;
    try {
      await deps.api('/api/watch/handoff/action', {
        id,
        action: 'approve',
        verification: store.identity.browserVerification,
      });
    } catch (error) {
      if (store.identity.browserHandoff === id) {
        stopBrowserHandoff(true);
        $('handoff-dialog').close('failed');
        deps.fail(error.message);
      }
    } finally {
      release();
    }
  });
  $('admin-mode').addEventListener('change', async () => {
    const toggle = $('admin-mode');
    const desired = toggle.checked;
    toggle.disabled = true;
    try {
      await deps.call('admin.mode', { args: { enabled: desired } });
      store.identity.me = await deps.call('me');
      renderAccount();
      await deps.refreshRooms();
      await deps.refreshState();
    } catch (error) {
      toggle.checked = !!store.identity.me?.adminMode;
      toggle.setAttribute('aria-checked', String(toggle.checked));
      deps.fail(error.message);
    } finally {
      toggle.disabled = false;
    }
  });
  window.addEventListener('pagehide', event => {
    if (!event.persisted && store.identity.viewerId) {
      try {
        sessionStorage.setItem(
          'uburoom.reconnectViewer',
          JSON.stringify({
            id: store.identity.viewerId,
            account: store.identity.me?.account?.id,
            at: deps.time.wall(),
          }),
        );
      } catch {}
    }
    stopBrowserHandoff(true);
    void presence.clear();
    store.connection.transport?.close();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted && store.connection.transport)
      void store.connection.transport.connect().catch(error => deps.fail(error.message));
  });
  // The name a password guest last used in this browser, offered again after the password.
  let passwordName = '';
  // The list of ways in, with their forms opening inline under their buttons.
  const afterSignIn = ({ reload = false } = {}) => {
    const returnTarget = !deps.activity ? safeReturn(deps.params.get('return')) : undefined;
    if (returnTarget) {
      location.replace(returnTarget);
      return;
    }
    if (reload) {
      location.reload();
      return;
    }
    store.identity.pageBootstrap = undefined;
    void start().catch(error => deps.fail(error.message));
  };
  const ways = entryWays();
  const showJellyfin = jellyfinEntry((...args) => deps.api(...args), ways, {
    onSignedIn: () => afterSignIn({ reload: true }),
  });
  ways.bind($('account-sign-in-open'), $('account-sign-in'), () => {
    if (!$('account-sign-in').firstChild)
      accountSignIn.mount($('account-sign-in'), {
        onSignedIn: () => afterSignIn(),
      });
    return {};
  });
  // The server password panel also holds the name step that follows it.
  ways.bind($('entry-password-open'), $('entry-form'), {
    onClose: () => {
      const join = $('guest-join');
      if ($('entry-ways').contains(join)) {
        join.hidden = true;
        $('entry-ways').before(join);
      }
    },
  });
  async function start() {
    // The service worker's offline shell: the server couldn't be reached.
    if (store.identity.pageBootstrap?.offlineShell) return deps.startOffline();
    store.identity.config = store.identity.pageBootstrap?.config || (await deps.api('/api/watch/config'));
    if (deps.activity) {
      for (const link of document.querySelectorAll('a[data-policy-link]')) {
        const status = link.parentElement.querySelector('[role="status"]');
        const url = new URL(link.getAttribute('href'), store.identity.config.watchUrl).href;
        link.href = url;
        link.addEventListener('click', async event => {
          const sdk = store.connection.sdk;
          if (!sdk) return;
          event.preventDefault();
          status.textContent = '';
          try {
            await sdk.commands.openExternalLink({ url });
          } catch {
            status.textContent = 'Couldn’t open the policy. Try again.';
          }
        });
      }
    }
    if (store.identity.config.keepDiagnostics)
      $('diagnostic-report-hint').textContent +=
        ` This server also keeps player diagnostics for ${store.identity.config.keepDiagnostics} ${store.identity.config.keepDiagnostics === 1 ? 'day' : 'days'}.`;
    if (store.identity.config.watchVersion !== 19)
      throw new Error('The player and server versions differ. Reload after the server update.');
    $('plex-login').hidden =
      !store.identity.config.unifiedAccounts ||
      !store.identity.config.plexSignIn ||
      store.identity.config.access?.plex === false;
    const discordButton = $('welcome').querySelector('.discord-button');
    discordButton.hidden = store.identity.config.access?.discord === false;
    const joinPath = !deps.activity && /^\/join\/([^/]+)$/.exec(location.pathname);
    if (joinPath) {
      await deps.inviteEntry(discordButton, deps.inviteCode(decodeURIComponent(joinPath[1])), showJellyfin);
      return;
    }
    const roomPathMatch = !deps.activity && /^\/room\/([a-z0-9-]+)$/i.exec(location.pathname);
    const initialRoom = store.identity.pageBootstrap?.lobby
      ? undefined
      : store.identity.pageBootstrap?.targetRoom?.id ||
        deps.params.get('room') ||
        (roomPathMatch ? roomPathMatch[1] : undefined);
    const returnTarget = !deps.activity ? safeReturn(deps.params.get('return')) : undefined;
    if (returnTarget) {
      const encoded = encodeURIComponent(returnTarget);
      if (discordButton) discordButton.href = '/auth/discord?return=' + encoded;
      if ($('plex-login')) $('plex-login').href = '/auth/plex?return=' + encoded;
    } else if (!deps.activity && initialRoom) {
      const returnSlug =
        store.identity.pageBootstrap?.targetRoom?.slug || (roomPathMatch ? roomPathMatch[1] : undefined);
      const roomReturn = encodeURIComponent('/room/' + (returnSlug || initialRoom) + deps.lounge.nightQuery());
      if (discordButton) discordButton.href = '/auth/discord?return=' + roomReturn;
      if ($('plex-login')) $('plex-login').href = '/auth/plex?return=' + roomReturn;
    }
    if (store.identity.config.demo && ['host', 'guest', 'guest2'].includes(deps.params.get('demo'))) {
      if (store.identity.config.accountDemo && !deps.activity)
        await deps.api('/api/account/demo-login', { persona: deps.params.get('demo') });
      else
        deps.acceptIdentity(
          await deps.api('/api/watch/demo-login', { persona: deps.params.get('demo'), activity: deps.activity }),
        );
    } else if (deps.params.has('frame_id') && !store.identity.token) {
      if (!store.identity.config.clientId) throw new Error('Configure Discord OAuth on the server first');
      await ensureDiscordSdk();
      store.connection.sdk = new uburoomDiscord.DiscordSDK(store.identity.config.clientId);
      await store.connection.sdk.ready();
      deps.acceptIdentity(await deps.activityIdentity());
      await store.connection.sdk.subscribe('ACTIVITY_LAYOUT_MODE_UPDATE', deps.updateActivityLayout);
    }
    if (store.identity.config.access) {
      let admission = store.identity.pageBootstrap?.admission || (await deps.api('/api/watch/admission'));
      if (deps.activity && store.identity.token && !admission.identity) {
        store.identity.identityRenewAt = 0;
        store.identity.identityRetryAt = 0;
        await deps.renewIdentity();
        admission = await deps.api('/api/watch/admission');
      }
      if (!admission.admitted) {
        // Not admitted (signed out, or admission revoked): nothing of an earlier sign-in stays on this device.
        void deps.offlineCatalog.forget();
        void deps.downloads?.forget?.();
        $('auth-loading').hidden = true;
        $('welcome').hidden = false;
        document.body.classList.remove('auth-pending');
        // Only the ways in this server's entry rules offer are shown (docs/ui-behavior.md).
        const access = store.identity.config.access || {},
          jellyfin = !deps.activity && !admission.activityOnly ? access.jellyfin || [] : [],
          signIns =
            access.discord !== false || !!store.identity.config.plexSignIn || !!access.accounts || jellyfin.length;
        ways.close();
        showJellyfin(jellyfin);
        // Local accounts and the server password are buttons in the list; their forms open on demand.
        $('account-sign-in-open').hidden = !access.accounts || admission.activityOnly;
        $('entry-password-open').hidden = !access.password || admission.activityOnly;
        $('empty-title').textContent = admission.activityOnly
          ? 'Discord Activity only'
          : admission.identity
            ? 'This account can’t join'
            : access.password && !signIns
              ? 'Enter uburoom'
              : 'Sign in to join';
        $('guest-join').hidden = true;
        $('entry-status').textContent = admission.activityOnly
          ? 'Open uburoom through Discord Activity. Browser playback is disabled.'
          : admission.identity
            ? 'Your account does not meet this server’s entry requirements.' +
              (access.discord !== false || store.identity.config.plexSignIn
                ? ' Check your Discord membership or Plex server access.'
                : '') +
              (access.password ? ' You can also enter with the server password.' : '')
            : access.password && !signIns
              ? 'Enter this server’s password to continue.'
              : access.password
                ? 'Sign in, or enter with the server password.'
                : 'Sign in to join this server.';
        discordButton.hidden = access.discord === false || admission.activityOnly;
        $('plex-login').hidden = !store.identity.config.plexSignIn || (admission.activityOnly && !admission.identity);
        passwordName =
          admission.identity && admission.pendingIdentity?.account?.guest ? admission.pendingIdentity.name : '';
        if (admission.identity) {
          store.identity.me = { ...admission.pendingIdentity, adminEligible: false };
          renderAccount();
        }
        $('entry-plex-activity').hidden = !deps.activity || !admission.identity || !store.identity.config.plexSignIn;
        $('entry-recheck').hidden = !admission.identity;
        if (!deps.activity && !admission.activityOnly) deps.showInviteCodeBox();
        // When a form is the only way in, open it.
        // (Only a form: a provider button would leave the page or contact the provider unasked.)
        const shown = [...$('entry-ways').querySelectorAll(':scope > .provider-button')].filter(item => !item.hidden);
        if (
          shown.length === 1 &&
          ['account-sign-in-open', 'entry-password-open'].includes(shown[0].id) &&
          shown[0].getAttribute('aria-expanded') === 'false'
        )
          shown[0].click();
        if (
          admission.identity &&
          !deps.activity &&
          deps.params.get('account') === '1' &&
          typeof deps.showAccount === 'function'
        )
          await deps.showAccount();
        return;
      }
      ways.close();
    }
    try {
      if (store.identity.pageBootstrap?.me) {
        if (store.identity.pageBootstrap.me.status !== 200)
          throw Object.assign(new Error(store.identity.pageBootstrap.me.value.error), {
            status: store.identity.pageBootstrap.me.status,
          });
        store.identity.me = store.identity.pageBootstrap.me.value;
      } else store.identity.me = await deps.call('me');
    } catch (error) {
      if (deps.activity || error.status !== 401) throw error;
      void deps.offlineCatalog.forget();
      void deps.downloads?.forget?.();
      $('auth-loading').hidden = true;
      $('welcome').hidden = false;
      document.body.classList.remove('auth-pending');
      deps.renderVisibility();
      return;
    }
    if (returnTarget) {
      location.replace(returnTarget);
      return;
    }
    // A viewer belongs to one account: someone else signing in to this tab can't pick up its place.
    if (store.identity.viewerAccount && store.identity.viewerAccount !== store.identity.me?.account?.id)
      store.identity.viewerId = crypto.randomUUID();
    store.identity.viewerAccount = undefined;
    renderAccount();
    $('welcome').hidden = true;
    if (store.identity.pageBootstrap?.events?.status === 200)
      deps.lobbyEvents.hydrate(store.identity.pageBootstrap.events.value);
    let initialRooms =
      store.identity.pageBootstrap?.rooms?.status === 200 ? store.identity.pageBootstrap.rooms.value.rooms : undefined;
    let initialEvents = store.identity.pageBootstrap?.events?.status === 200;
    const target = directRoomTarget({
      guestRoomId: store.identity.me?.guestRoomId,
      activity: deps.activity,
      customId: store.connection.sdk?.customId,
      initialRoom,
    });
    store.identity.directRoomEntry = !!target;
    if (target?.inviteCode) activityResolved = true;
    if (store.identity.directRoomEntry) {
      deps.startup.expectRoom();
      void ensureHls().catch(() => {});
    }
    if (initialRooms) {
      if (store.identity.directRoomEntry) {
        store.lobby.knownRooms = initialRooms;
      } else {
        deps.applyRooms(initialRooms);
        $('auth-overlay').hidden = true;
        document.body.classList.remove('auth-pending');
        deps.placeRoomBar();
      }
    }
    $('diagnostic-actions').hidden = !deps.controlProbe && !deps.soakMode;
    let bootstrap;
    async function enterDirectRoom() {
      const finishDirectEntry = () => {
        deps.startup.cancelEntry();
        store.identity.directRoomEntry = false;
        store.identity.pageBootstrap = undefined;
      };
      try {
        if (target.guestRoomId) {
          try {
            await deps.selectRoom(target.guestRoomId);
          } catch {
            finishDirectEntry();
            deps.guestRoomClosed();
            await deps.lounge.enter(target.guestRoomId);
          }
          return;
        }
        if (target.inviteCode) {
          try {
            const invite = await deps.api('/api/watch/invite', { action: 'join', code: target.inviteCode });
            await deps.selectRoom(invite.room.id);
          } catch (error) {
            finishDirectEntry();
            if (initialRooms) deps.applyRooms(initialRooms);
            return error.message;
          }
          return;
        }
        const requestedRoom = target.roomId;
        if (requestedRoom) {
          let targetId = requestedRoom;
          if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(targetId)) {
            const found = store.lobby.knownRooms.find(r => r.slug === targetId || r.id === targetId);
            if (found) targetId = found.id;
          }
          try {
            await deps.selectRoom(targetId);
            void deps.lounge.showLinked(targetId);
          } catch (error) {
            finishDirectEntry();
            if (deps.roomOutside('unopened', targetId, error)) return;
            deps.syncRoomUrl(null);
            if (!(await deps.lounge.enter(requestedRoom)) && initialRooms) deps.applyRooms(initialRooms);
          }
          return;
        }
      } finally {
        finishDirectEntry();
      }
    }
    store.connection.transport?.close();
    const contactStale = stale => {
      if (store.connection.contactStale === stale) return;
      store.connection.contactStale = stale;
      if (!store.room.state || store.room.state.offlineLocal) return;
      if (stale) deps.roomUI.closeTelemetryCard?.();
      deps.renderHumanCheckPrompt?.();
      deps.queueUI.render(store.room.state.queueSummary);
      deps.roomUI.render();
      deps.renderTransport();
    };
    store.connection.contactStale = false;
    store.connection.transport = new uburoomWatchTransport({
      url: location.origin.replace(/^http/, 'ws') + '/watch-socket',
      identity: () => ({ token: store.identity.token, csrf: store.identity.me?.csrf }),
      onReady: () =>
        (bootstrap = (async () => {
          // The server is reachable again: the library leaves the saved catalog and refreshes its rows.
          if (deps.offlineCatalog.state.offline) {
            deps.offlineCatalog.reachable();
            deps.library.refreshShelves();
          }
          deps.diagnostics.record('control-connected', {
            connectionId: store.connection.transport?.connectionId,
            connectionAttempt: store.connection.transport?.connectionAttempt,
            visibility: document.visibilityState,
          });
          // A new connection starts unwatched: a lounge open before it asks again for its room's changes.
          const waiting = !!store.lobby.lounge;
          if (store.room.selected) {
            await deps.rejoinRoom();
          } else if (store.identity.directRoomEntry) {
            const inviteError = await enterDirectRoom();
            if (!store.room.selected && !store.identity.me?.guestRoomId && !initialRooms) await deps.refreshRooms();
            if (inviteError) $('lobby-error').textContent = inviteError;
            initialRooms = undefined;
          } else {
            store.identity.pageBootstrap = undefined;
            if (initialRooms) {
              deps.applyRooms(initialRooms);
              initialRooms = undefined;
            } else await deps.refreshRooms();
            if (deps.activity && !store.identity.me?.guestRoomId) await resolveActivityEntry();
            if (!store.identity.me?.guestRoomId) await deps.arrive();
          }
          store.lobby.arrived = true;
          if (store.identity.me?.durableRooms) {
            if (initialEvents) initialEvents = false;
            else void deps.lobbyEvents.refresh();
          }
          if (waiting) deps.lounge.rewatch();
          if (!store.room.selected) {
            if (store.connection.reconnecting)
              deps.diagnostics.record('control-reconnected', {
                connectionId: store.connection.transport?.connectionId,
                connectionAttempt: store.connection.transport?.connectionAttempt,
              });
            deps.time.clearTimeout(store.connection.disconnectGraceTimer);
            store.connection.disconnectGraceTimer = undefined;
            store.connection.disconnectExtended = false;
            deps.hideDisconnectToast();
            store.connection.reconnecting = false;
            deps.fail('');
          }
          if (!store.identity.directRoomEntry || store.room.selected) {
            $('auth-loading').hidden = $('auth-overlay').hidden = true;
            document.body.classList.remove('auth-pending');
            deps.renderBrowsing();
            deps.renderVisibility();
            deps.placeRoomBar();
          }
        })()),
      onClose: details => {
        store.connection.contactStale = false;
        deps.direct?.lost();
        // A revoked browser sign-in cannot recover by reconnecting the same
        // cookie. Keep Activity token renewal and ordinary network loss separate.
        if (
          !store.identity.token &&
          !store.lobby.guestEnded &&
          details.code === 4003 &&
          details.reason === 'Sign in again' &&
          details.wasReady
        ) {
          store.connection.transport.close();
          store.identity.identityTimer?.();
          store.room.selected = store.connection.roomLanes = undefined;
          store.identity.me = undefined;
          deps.unavailable('Your sign-in ended. Sign in again to continue.', 'logout');
          void deps.offlineCatalog.forget();
          void deps.downloads?.forget?.();
          location.replace('/');
          return;
        }
        deps.connectionLost(details);
        if (details.code === 4029) deps.fail('Server full; try again when someone leaves');
        if (store.identity.token && details.code === 4003 && store.identity.identityRenewAt !== Infinity) {
          // The identity timer owns renewal errors and keeps the retry delay.
          store.identity.identityRenewAt = 0;
        }
      },
      beginClock: () => ({ exchange: deps.time.clock.begin(), sent: deps.time.mono() }),
      onSilence: () => contactStale(true),
      onClock: (message, sample) => {
        deps.direct?.heartbeat();
        const hadClock = deps.time.clock.read().valid;
        deps.time.clock.add(sample.exchange, message.timing);
        if (deps.time.clock.read().valid) contactStale(false);
        if (store.room.state && !store.connection.reconnecting) {
          const revision = deps.time.observation.update(
            store.room.state.observationEpoch,
            message.serverNow,
            sample.sent,
            deps.time.mono(),
          );
          if (revision !== store.player.observationClockRevision) {
            store.player.observationBreak++;
            store.player.observationClockRevision = revision;
          }
          if (!hadClock && deps.time.clock.read().valid) deps.clockRecovered();
        }
      },
      onMessage: message => {
        if (message.type === 'file.signal' || message.type === 'file.revoked') return deps.direct?.receive(message);
        if (message.type === 'error' && message.code === 'removed' && message.roomId === store.room.selected) {
          deps.direct?.leave();
          store.room.selected = store.connection.roomLanes = undefined;
          store.identity.viewerId = crypto.randomUUID();
          void presence.clear();
          deps.toasts.show('room-removed', {
            type: 'error',
            title: 'You were removed from the room',
            symbol: 'alert-triangle',
            persistent: true,
          });
          // A removed guest has nowhere else to go; their sign-in ends with the room.
          if (store.identity.me?.guestRoomId) {
            store.lobby.guestEnded = true;
            deps.unavailable('', 'kicked');
            deps.placeRoomBar();
            deps.guestRoomClosed();
            $('empty-title').textContent = 'You were removed from the room';
            $('empty-hint').textContent = '';
            store.connection.transport?.close();
            store.identity.identityTimer?.();
          } else {
            deps.roomOutside('removed', message.roomId);
            deps.unavailable('', 'kicked');
          }
        } else if (message.type === 'lobby') {
          store.identity.me = message.identity;
          deps.renderBrowsing();
          renderAccount();
          if (JSON.stringify(message.rooms) !== JSON.stringify(store.lobby.knownRooms)) deps.applyRooms(message.rooms);
          if (message.events) deps.lobbyEvents.hydrate(message.events);
        } else if (message.type === 'staged') {
          deps.lounge.receive(message);
        } else if (message.type === 'room' || message.type === 'viewer') {
          const next = message.roomId === store.room.selected ? deps.receiveLane(message) : undefined;
          if (next) {
            deps.applyState(next);
            void presence.sync();
            deps.refreshPlaybackError();
            void deps.reportReadiness();
          }
        } else if (message.type === 'journal') {
          const { gap } = deps.receiveJournal(message);
          if (gap) void store.connection.transport?.resync?.().catch(() => {});
        } else if (
          message.type === 'error' &&
          message.code === 'room' &&
          message.roomId === store.room.selected &&
          (!message.viewerId || message.viewerId === store.identity.viewerId)
        ) {
          deps.roomUnavailable(message.message, message.status, message.rejoin);
        } else if (message.type === 'error' && message.code === 'protocol') {
          // The server was updated under this page; only a reload brings the matching client.
          deps.unavailable('uburoom was updated. Reload this page to continue.', 'protocol');
        } else if (message.type === 'error' && message.code === 'auth') {
          store.identity.me = undefined;
          void deps.offlineCatalog.forget();
          void deps.downloads?.forget?.();
          deps.unavailable(message.message || 'Sign in again', 'identity-poll');
        } else if (message.type === 'error' && message.code === 'unavailable') deps.snapshotUnavailable(message);
      },
    });
    $('create').hidden = store.identity.directRoomEntry || store.identity.me?.canCreateRooms === false;
    deps.renderBrowsing();
    deps.renderVisibility();
    deps.renderTransport();
    store.identity.identityTimer?.();
    store.identity.identityTimer = deps.every(1000, async () => {
      try {
        await deps.renewIdentity();
      } catch (error) {
        store.identity.me = undefined;
        // The server said no (rather than not answering): the sign-in ended or admission was revoked.
        if (error.status === 401 || error.status === 403) {
          void deps.offlineCatalog.forget();
          void deps.downloads?.forget?.();
        }
        if (store.identity.identityRenewAt === Infinity) store.connection.transport?.close();
        deps.unavailable('Disconnected. ' + error.message, 'identity-poll');
      }
    });
    await store.connection.transport.connect();
    await bootstrap;
    if (deps.params.get('account') === '1' && !deps.activity) {
      history.replaceState(history.state, '', '/');
      if (typeof deps.showAccount === 'function') await deps.showAccount();
    }
    const idlePreload =
      typeof requestIdleCallback === 'function' ? requestIdleCallback : fn => deps.time.setTimeout(fn, 250);
    idlePreload(() => {
      void ensureHls().catch(() => {});
    });
  }
  // The server password, then a name: the one typed, the browser's own guest name from an earlier
  // visit, or an offered random one. The server checks the password when the name is sent.
  $('entry-form').addEventListener('submit', event => {
    event.preventDefault();
    const password = $('entry-password').value;
    if (!password) return;
    $('entry-form').hidden = true;
    $('entry-status').textContent = 'Pick a name to show in rooms. You enter as a guest.';
    const join = $('guest-join');
    $('entry-form').after(join);
    const name = $('guest-name'),
      roll = $('guest-name-roll');
    if (!roll.firstChild)
      uburoomControls.content(roll, { label: 'New random name', icon: 'arrows-shuffle', iconOnly: true });
    const rollName = () => {
      name.value = uburoomUbumfa.ubunym().fullName;
    };
    name.value = passwordName;
    if (!name.value) rollName();
    roll.onclick = rollName;
    join.hidden = false;
    name.focus({ preventScroll: true });
    reveal(join);
    join.onsubmit = async submit => {
      submit.preventDefault();
      const button = $('guest-join-submit');
      button.disabled = true;
      try {
        await deps.api('/api/watch/entry', { password, name: name.value });
        $('entry-password').value = '';
        join.hidden = true;
        store.identity.pageBootstrap = undefined;
        await start();
      } catch (error) {
        // A wrong password goes back to the password; a name the server refuses stays to be fixed.
        $('entry-status').textContent = error.message;
        if (/password/i.test(error.message)) {
          join.hidden = true;
          $('entry-form').hidden = false;
          $('entry-password').select();
          reveal($('entry-form'));
        }
      } finally {
        button.disabled = false;
      }
    };
  });
  $('entry-recheck').addEventListener('click', () => {
    store.identity.pageBootstrap = undefined;
    void start().catch(error => deps.fail(error.message));
  });
  $('entry-plex-activity').addEventListener('click', () => void openInBrowser({ connectPlex: true }));
  $('room-recovery-start').addEventListener(
    'click',
    () => void deps.execute({ action: 'media.play' }).catch(error => deps.fail(error.message)),
  );
  $('auth-retry').addEventListener('click', () => location.reload());
  return {
    clearRichPresence: () => presence.clear(),
    ensureHls,
    openInBrowser,
    renderAccount,
    setRichPresenceEnabled: enabled => presence.setEnabled(enabled),
    start,
    stopBrowserHandoff,
    syncRichPresence: () => presence.sync(),
  };
}
