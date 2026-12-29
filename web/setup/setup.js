/* First-run setup wizard (docs/first-run-setup.md), served by setup mode (server/setup/). Every choice
 * is checked and kept by the server; this page shows the steps and never sees a token, key or password
 * once it has sent it. Step 3 drives each source type's own setup steps, as Server settings → Sources does. */
import { icon } from '/icons.js';
import { spriteMarkup } from '/shared/icons-data.mjs';
import { createGrip, attachDragReorder, moveItem, rememberSourceGrip } from '/drag-reorder.js';
import { mountFolderBrowser } from '/folder-browser.js';
import { mountUploadsSourceFields } from '/uploads-source-fields.js';
import { mountSharingPreview } from '/sharing-preview.js';
import { createNetworkRouteDrafts } from '/setup/network-drafts.js';
import { createSourceFlow, SourceFlowClosed } from '/setup/source-flow.js';

const POLL_MS = 2000;
const TYPE_LABEL = { plex: 'Plex', jellyfin: 'Jellyfin', folders: 'Folder', youtube: 'YouTube', uploads: 'Uploads' };
const TYPE_PICTURE = {
  plex: '/assets/plex-icon.png',
  jellyfin: '/assets/jellyfin-icon.svg',
  youtube: '/assets/youtube-icon.svg',
};
const MEMBER_RULE = {
  plex: name => ['People with access to ', name, ' (Plex)'],
  jellyfin: name => ['People with an account on ', name, ' (Jellyfin)'],
};
const MEMBER_HINT = { plex: 'They sign in with Plex.', jellyfin: 'They sign in with Jellyfin.' };

const parsed = new DOMParser().parseFromString(spriteMarkup(), 'text/html');
document.getElementById('icon-sprite').replaceWith(document.importNode(parsed.body.firstElementChild, true));
for (const slot of document.querySelectorAll('[data-icon]')) {
  const svg = icon(document, slot.dataset.icon);
  if (slot.dataset.class) svg.setAttribute('class', slot.dataset.class);
  slot.replaceWith(svg);
}

const $ = id => document.getElementById(id);
/** An element with properties and children (strings become text). */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node && typeof value !== 'string') node[key] = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat().filter(child => child !== undefined && child !== null && child !== false));
  return node;
}
const picture = (type, size) =>
  TYPE_PICTURE[type]
    ? el('img', { src: TYPE_PICTURE[type], alt: '', width: String(size), height: String(size) })
    : icon(document, type === 'uploads' ? 'upload' : 'folder');

// ----- Screens, errors and requests -----

let current = 'code',
  resume = 'account',
  sessionReady = false;
const card = name => document.querySelector(`[data-screen="${name}"]`);
function show(name, { focus = true } = {}) {
  if (current === 'sources' && name !== 'sources') closePanel();
  current = name;
  for (const section of document.querySelectorAll('[data-screen]')) section.hidden = section.dataset.screen !== name;
  setError(name, '');
  if (focus) card(name).querySelector('h1').focus({ preventScroll: true });
  window.scrollTo({ top: 0 });
}
/** Shows the parts of a card whose `data-part` lists `part`. */
function parts(name, part) {
  for (const node of card(name).querySelectorAll('[data-part]'))
    node.hidden = !node.dataset.part.split(' ').includes(part);
}
function setError(name, message) {
  const line = card(name).querySelector('.setup-error');
  if (!line) return;
  line.lastElementChild.textContent = message || '';
  line.hidden = !message;
}

class SessionEnded extends Error {}
/** A setup API call: JSON in and out. An ended setup session goes back to the code, then returns here. */
async function api(path, data, { recoverSession = true, isCurrent = () => true } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: data === undefined ? {} : { 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new Error('uburoom didn’t answer. Check that the uburoom window is still open.');
  }
  const value = await response.json().catch(() => ({}));
  if (recoverSession && response.status === 401 && value.code === 'session' && isCurrent()) {
    sessionReady = false;
    if (current !== 'code') resume = current;
    stopPolls();
    show('code');
    setError('code', value.error);
    throw new SessionEnded(value.error);
  }
  if (!response.ok)
    throw Object.assign(new Error(value.error || 'Request failed; try again'), {
      status: response.status,
      body: value,
    });
  return value;
}
/** Runs an action with its button disabled, showing any error on the card. */
async function run(name, button, action) {
  if (button) button.disabled = true;
  setError(name, '');
  try {
    return await action();
  } catch (error) {
    if (!(error instanceof SessionEnded || error instanceof SourceFlowClosed)) setError(name, error.message);
  } finally {
    if (button) button.disabled = false;
  }
}
const polls = new Set();
function poll(action) {
  const timer = setTimeout(() => {
    polls.delete(timer);
    void action();
  }, POLL_MS);
  polls.add(timer);
}
function stopPolls() {
  for (const timer of polls) clearTimeout(timer);
  polls.clear();
}
function popup() {
  return window.open('', 'uburoom-sign-in', 'popup,width=600,height=720');
}

// ----- 1. Setup code -----

function followSetupLink() {
  const fromLink = new URLSearchParams(location.hash.slice(1)).get('code');
  if (!fromLink) return false;
  // The fragment stays out of HTTP requests. Remove it from the address bar before exchanging the code.
  history.replaceState(null, '', location.pathname);
  if (current !== 'code' || sessionReady) return false;
  $('setup-code').value = fromLink;
  $('setup-code').setAttribute('aria-invalid', 'false');
  $('code-filled').hidden = false;
  $('code-where').hidden = true;
  $('code-form').requestSubmit();
  return true;
}
async function verifySetupCode() {
  const input = $('setup-code');
  try {
    await api('/setup/api/code', { code: input.value });
  } catch (error) {
    input.setAttribute('aria-invalid', 'true');
    if (error.body?.code === 'locked') input.value = '';
    $('code-filled').hidden = true;
    $('code-where').hidden = false;
    throw error;
  }
  input.setAttribute('aria-invalid', 'false');
  sessionReady = true;
}
$('code-form').addEventListener('submit', event => {
  event.preventDefault();
  void run('code', $('code-next'), async () => {
    if (!sessionReady) await verifySetupCode();
    const state = await api('/setup/api/state');
    renderAccount(state.account);
    renderSources(state.sources);
    await open(resume === 'restore' ? 'restore' : resume);
  });
});
$('code-restore-open').addEventListener('click', () => {
  void run('code', $('code-restore-open'), async () => {
    if (!sessionReady) {
      if (!$('setup-code').value.trim()) {
        $('setup-code').setAttribute('aria-invalid', 'true');
        $('setup-code').focus();
        throw new Error('Enter the setup code shown in the uburoom window first.');
      }
      await verifySetupCode();
    }
    resume = 'restore';
    show('restore');
  });
});
$('setup-code').addEventListener('input', () => $('setup-code').setAttribute('aria-invalid', 'false'));

// ----- 1b. Restore from a backup -----

$('restore-file').addEventListener('change', () => {
  const file = $('restore-file').files?.[0];
  $('restore-submit').disabled = !file;
  setError('restore', '');
});
$('restore-back').addEventListener('click', () => {
  resume = 'account';
  show('code');
});
$('restore-form').addEventListener('submit', event => {
  event.preventDefault();
  const file = $('restore-file').files?.[0];
  if (!file) return;
  const button = $('restore-submit');
  const back = $('restore-back');
  const status = $('restore-status');
  back.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.textContent = 'Restoring…';
  status.textContent = 'Validating and restoring backup…';
  status.hidden = false;
  void run('restore', button, async () => {
    try {
      let response;
      try {
        response = await fetch('/setup/api/restore', {
          method: 'POST',
          headers: { 'Content-Type': 'application/zip' },
          body: file,
          signal: AbortSignal.timeout(60000),
        });
      } catch {
        throw new Error('uburoom didn’t answer. Check that the uburoom window is still open.');
      }
      const value = await response.json().catch(() => ({}));
      if (response.status === 401 && value.code === 'session') {
        sessionReady = false;
        resume = 'restore';
        stopPolls();
        show('code');
        setError('code', value.error);
        throw new SessionEnded(value.error);
      }
      if (!response.ok) throw new Error(value.error || 'Backup restore failed; check the archive and try again');
      lastReadyResult = value;
      $('h-ready').textContent = 'Backup restored';
      $('ready-subtitle').textContent =
        'Your settings, accounts, and rooms are restored. Open uburoom and sign in with your existing account.';
      $('ready-open').href = value.url;
      $('ready-open').textContent = 'Open uburoom';
      $('ready-local').hidden = !value.localUrl;
      if (value.localUrl) $('ready-local').href = value.localUrl;
      $('ready-wan-note').hidden = true;
      $('ready-proxy-box').hidden = value.listen !== 'http-proxy';
      $('ready-cert-note').hidden = value.listen === 'http-proxy';
      show('ready');
      if (value.listen === 'http-proxy') void probeReadyProxy();
    } finally {
      back.disabled = false;
      button.setAttribute('aria-busy', 'false');
      button.textContent = 'Restore and start';
      status.hidden = true;
    }
  });
});

// ----- 2. Your account -----

let account,
  plexUrl = '';
function renderAccount(value) {
  account = value;
  $('account-next').disabled = !account;
  if (!account) return parts('account', 'choose');
  parts('account', 'done');
  $('account-name').textContent = account.name;
  $('account-kind').textContent = account.provider === 'plex' ? 'Signed in with Plex' : 'Local account';
  $('account-picture').replaceChildren(
    account.provider === 'plex'
      ? el('img', { src: TYPE_PICTURE.plex, alt: '', width: '32', height: '32' })
      : icon(document, 'user'),
  );
}
function pollAccount() {
  poll(async () => {
    try {
      const answer = await api('/setup/api/account/plex', { poll: true });
      if (answer.waiting) return pollAccount();
      renderAccount(answer.account);
      $('account-next').focus();
    } catch (error) {
      if (error instanceof SessionEnded) return;
      setError('account', error.message);
      parts('account', 'choose');
    }
  });
}
$('account-plex').addEventListener('click', () => {
  const window = popup();
  void run('account', $('account-plex'), async () => {
    try {
      ({ url: plexUrl } = await api('/setup/api/account/plex', {}));
    } catch (error) {
      window?.close();
      throw error;
    }
    if (window) window.location.href = plexUrl;
    parts('account', 'plex-waiting');
    pollAccount();
  });
});
$('account-plex-again').addEventListener('click', () => {
  const window = popup();
  if (window) window.location.href = plexUrl;
});
$('account-plex-cancel').addEventListener('click', () => {
  stopPolls();
  parts('account', 'choose');
});
$('account-create-open').addEventListener('click', () => {
  parts('account', 'create');
  $('acct-user').focus();
});
$('account-create-back').addEventListener('click', () => parts('account', 'choose'));
$('account-create').addEventListener('submit', event => {
  event.preventDefault();
  void run('account', $('account-create-submit'), async () => {
    const answer = await api('/setup/api/account/create', {
      username: $('acct-user').value,
      password: $('acct-pass').value,
    });
    $('acct-pass').value = '';
    renderAccount(answer.account);
    $('account-next').focus();
  });
});
$('account-change').addEventListener('click', () =>
  run('account', $('account-change'), async () => {
    await api('/setup/api/account/clear', {});
    renderAccount(undefined);
  }),
);

// ----- 3. Media sources -----

const sourceFlow = createSourceFlow(api);
const { start, step } = sourceFlow;
let sources = [],
  plexPicker,
  addFolderBrowser = null,
  editFolderBrowser = null,
  reorderingSources = false;
const totals = new Map();
const sharingDetails = new Map();
const renderSharing = mountSharingPreview($('setup-sharing-preview'), () => {
  $('sources-return-to-check').hidden = false;
  return run('check', undefined, async () => {
    await open('sources');
    $('source-list').querySelector('button')?.focus();
  });
});
let sharingRequest = 0;
async function loadSharing() {
  const request = ++sharingRequest;
  const [catalog, access] = await Promise.all([api('/setup/api/sources'), api('/setup/api/access')]);
  if (request !== sharingRequest || current !== 'check') return;
  sharingDetails.clear();
  const update = () =>
    renderSharing({
      sources: catalog.sources,
      details: sharingDetails,
      access,
      discordServers: access.discordSetup?.servers
        .filter(server => !access.excludedGuildIds.includes(server.id))
        .map(server => server.name),
    });
  update();
  // Names can arrive after Finish becomes available or after setup has already ended.
  for (const source of catalog.sources.filter(source => source.selectLibraries)) {
    void api('/setup/api/sources/details?id=' + encodeURIComponent(source.id), undefined, { recoverSession: false })
      .catch(() => ({}))
      .then(result => {
        if (request !== sharingRequest || current !== 'check') return;
        sharingDetails.set(source.id, result);
        update();
      });
  }
}
const libraries = count => count + (count === 1 ? ' library' : ' libraries');
function librariesHint(source) {
  if (!source.selectLibraries) return source.address;
  const total = totals.get(source.id);
  if (source.offered === null) return total === undefined ? 'All libraries' : `${total} of ${libraries(total)}`;
  return total === undefined ? libraries(source.offered.length) : `${source.offered.length} of ${libraries(total)}`;
}
attachDragReorder($('source-list'), {
  itemSelector: '.setup-source',
  disabled: () => reorderingSources,
  onReorder: (_from, to, items) => {
    const restoreGrip = rememberSourceGrip(items[to], $('source-list'));
    const ids = items.map(item => item.dataset.source);
    const previous = [...sources];
    const byId = new Map(sources.map(entry => [entry.id, entry]));
    sources = ids.map(id => byId.get(id)).filter(Boolean);
    reorderingSources = true;
    void run('sources', undefined, async () => {
      try {
        const answer = await api('/setup/api/sources', { action: 'reorder', ids });
        renderSources(answer.sources);
      } catch (error) {
        renderSources(previous);
        throw error;
      } finally {
        reorderingSources = false;
        restoreGrip?.();
      }
    });
  },
});
function renderSources(list) {
  sources = list;
  $('source-list').replaceChildren(
    ...list.map(source =>
      el(
        'li',
        { class: 'setup-source', 'data-source': source.id },
        list.length > 1 ? createGrip(document, 'Reorder ' + (source.name || source.id)) : undefined,
        picture(source.type, 28),
        el(
          'div',
          {},
          el('strong', {}, source.name || source.id),
          el(
            'span',
            { class: 'hint', 'data-hint': source.id },
            TYPE_LABEL[source.type] + ' · ' + librariesHint(source),
          ),
        ),
        el(
          'div',
          { class: 'setup-source-actions' },
          el('button', { class: 'quiet', type: 'button', onclick: () => editSource(source) }, 'Edit'),
          el(
            'button',
            {
              class: 'icon-button',
              type: 'button',
              'aria-label': 'Remove ' + (source.name || source.id),
              title: 'Remove',
              onclick: event => removeSource(source, event.currentTarget),
            },
            icon(document, 'trash'),
          ),
        ),
      ),
    ),
  );
  closePanel();
  updateAddButtons(list);
  // How many libraries each server has, for "3 of 4 libraries".
  for (const source of list)
    if (source.selectLibraries && !totals.has(source.id))
      api('/setup/api/sources/details?id=' + encodeURIComponent(source.id)).then(
        details => {
          if (!details.libraries) return;
          totals.set(source.id, details.libraries.length);
          const hint = document.querySelector(`[data-hint="${CSS.escape(source.id)}"]`);
          if (hint) hint.textContent = TYPE_LABEL[source.type] + ' · ' + librariesHint(source);
        },
        () => {},
      );
}
function closePanel() {
  stopPolls();
  plexPicker = undefined;
  jellyfinPicker = undefined;
  addFolderBrowser?.destroy();
  addFolderBrowser = null;
  editFolderBrowser?.destroy();
  editFolderBrowser = null;
  sourceFlow.close();
  ytDraft = undefined;
  parts('sources', sources.length ? 'list' : 'empty');
  $('sources-next').disabled = !sources.length;
}
async function add(data, flow = sourceFlow.id, stillOpen = () => true) {
  const answer = await sourceFlow.request('/setup/api/sources', { action: 'add', flow, ...data });
  if (!stillOpen()) return;
  renderSources(answer.sources);
  card('sources').querySelector('[data-add]').focus();
}
function updateAddButtons(list) {
  const ytButton = card('sources').querySelector('[data-add="youtube"]');
  if (ytButton) ytButton.disabled = list.some(source => source.type === 'youtube');
  card('sources').querySelector('[data-add="uploads"]').disabled = list.some(source => source.type === 'uploads');
}
for (const panel of card('sources').querySelectorAll('[data-cancel]')) panel.addEventListener('click', closePanel);

/** Library checkboxes, all on for a new source; drag to reorder how they appear in Media. */
function libraryChoices(fieldset, libraries, offered = () => true, all = false) {
  fieldset.hidden = false;
  const list = el(
    'div',
    { class: 'server-source-library-list' },
    ...libraries.map(library =>
      el(
        'div',
        { class: 'server-source-library-row' },
        libraries.length > 1 ? createGrip(document, 'Reorder ' + library.name) : undefined,
        el(
          'label',
          { class: 'form-checkbox' },
          el('input', { type: 'checkbox', value: library.id, checked: offered(library) }),
          el('span', {}, library.name),
          library.count === undefined ? undefined : el('span', { class: 'hint' }, library.count.toLocaleString()),
        ),
      ),
    ),
  );
  if (libraries.length > 1) {
    attachDragReorder(list, {
      itemSelector: '.server-source-library-row',
      onReorder: () => {},
    });
  }
  const every = el('input', { type: 'checkbox', checked: all, 'data-all-libraries': true });
  const update = () => {
    list.inert = every.checked;
    list.hidden = every.checked;
  };
  every.addEventListener('change', update);
  fieldset.replaceChildren(
    el('legend', {}, 'Libraries to offer'),
    el('label', { class: 'form-checkbox' }, every, el('span', {}, 'All current and future libraries')),
    list,
  );
  update();
}
const chosenLibraries = fieldset =>
  fieldset.querySelector('[data-all-libraries]').checked
    ? null
    : [...fieldset.querySelectorAll('.server-source-library-list input:checked')].map(input => input.value);
function serverChoice(name, server, { value = server.id, disabled = false, detail, onchoose }) {
  return el(
    'label',
    { class: 'setup-server', 'aria-disabled': disabled ? 'true' : undefined },
    el('input', { type: 'radio', name, value, disabled, onchange: onchoose }),
    el('div', {}, el('strong', {}, server.name), el('span', { class: 'hint' }, detail)),
  );
}

// Add Plex: a plex.tv sign-in (or the one from step 2), the account's servers, then libraries.
function plexWaiting(waiting) {
  $('plex-waiting').hidden = !waiting;
  $('plex-again').hidden = !waiting;
}
const plexStep = (picker, step, data = {}) =>
  sourceFlow.request('/setup/api/sources/setup/step', { flow: picker.flow, step, ...data });

function plexServerChoice(picker, server) {
  return serverChoice('plex-server', server, {
    disabled: !server.reachable,
    detail: server.reachable ? 'Reachable at ' + server.address : server.reason,
    onchoose: () => choosePlex(picker, server.id),
  });
}

function plexControls(picker) {
  for (const input of $('plex-servers').querySelectorAll('input'))
    input.disabled = picker.busy || input.closest('label').getAttribute('aria-disabled') === 'true';
  $('setup-plex-url').disabled = $('plex-test').disabled = picker.busy;
  $('plex-libraries').disabled = picker.busy;
  $('plex-add').disabled = picker.busy || !picker.ready;
  $('plex-retry').hidden = !picker.retryServer;
  $('plex-retry').disabled = picker.busy;
}

function plexServers(picker, answer) {
  plexWaiting(false);
  $('plex-chooser').hidden = false;
  $('plex-account').textContent = `Signed in as ${answer.account}. Choose a server.`;
  $('plex-servers').replaceChildren(...answer.servers.map(server => plexServerChoice(picker, server)));
  const reachable = answer.servers.filter(server => server.reachable);
  if (reachable.length === 1) {
    $('plex-servers').querySelector('input:not(:disabled)').checked = true;
    void choosePlex(picker, reachable[0].id);
  }
}
function pollPlex(picker) {
  poll(async () => {
    try {
      const answer = await plexStep(picker, 'servers');
      if (plexPicker !== picker) return;
      if (answer.waiting) return pollPlex(picker);
      plexServers(picker, answer);
    } catch (error) {
      if (plexPicker === picker && !(error instanceof SessionEnded)) setError('sources', error.message);
    }
  });
}

// The selected server, its libraries, and Add all belong to the same open picker.
async function runPlexCheck(picker, findServer, retryServer) {
  if (plexPicker !== picker || picker.busy) return;
  const focus = document.activeElement;
  picker.busy = true;
  picker.ready = false;
  picker.retryServer = undefined;
  $('plex-libraries').hidden = true;
  $('plex-checking').hidden = false;
  plexControls(picker);
  setError('sources', '');
  try {
    const server = await findServer();
    if (plexPicker !== picker) return;
    const ready = await plexStep(picker, 'choose', { server });
    if (plexPicker !== picker) return;
    libraryChoices($('plex-libraries'), ready.libraries);
    picker.ready = true;
  } catch (error) {
    if (plexPicker === picker && !(error instanceof SessionEnded)) {
      picker.retryServer = retryServer;
      setError('sources', error.message);
    }
  } finally {
    if (plexPicker === picker) {
      picker.busy = false;
      $('plex-checking').hidden = true;
      plexControls(picker);
      if (current === 'sources' && document.activeElement === document.body) {
        const target =
          focus === $('plex-retry') && !picker.retryServer ? $('plex-servers').querySelector('input:checked') : focus;
        target?.focus({ preventScroll: true });
      }
    }
  }
}

function choosePlex(picker, id) {
  return runPlexCheck(picker, () => id, id);
}

async function addPlex() {
  const picker = (plexPicker = { busy: false, ready: false });
  parts('sources', 'add-plex');
  $('plex-chooser').hidden = true;
  $('plex-libraries').hidden = true;
  $('plex-checking').hidden = true;
  plexControls(picker);
  $('setup-plex-url').value = '';
  plexWaiting(false);
  // A sign-in window must open on the click; the Plex account from step 2 needs none.
  const window = account?.provider === 'plex' ? null : popup();
  try {
    picker.flow = await start('plex');
    if (plexPicker !== picker) return window?.close();
    const started = await plexStep(picker, 'start');
    if (plexPicker !== picker) return window?.close();
    if (started.url) {
      picker.signIn = started.url;
      if (window) window.location.href = started.url;
      plexWaiting(true);
      pollPlex(picker);
    } else {
      window?.close();
      const answer = await plexStep(picker, 'servers');
      if (plexPicker === picker) plexServers(picker, answer);
    }
  } catch (error) {
    window?.close();
    if (plexPicker === picker) throw error;
  }
}
$('plex-again').addEventListener('click', () => {
  const window = popup();
  if (window && plexPicker?.signIn) window.location.href = plexPicker.signIn;
});
$('plex-retry').addEventListener('click', () => {
  if (plexPicker?.retryServer) void choosePlex(plexPicker, plexPicker.retryServer);
});
$('plex-test').addEventListener('click', () => {
  const picker = plexPicker;
  if (!picker) return;
  void runPlexCheck(picker, async () => {
    const { server } = await plexStep(picker, 'address', { url: $('setup-plex-url').value });
    if (plexPicker !== picker) return;
    const existing = $('plex-servers').querySelector(`input[value="${CSS.escape(server.id)}"]`);
    if (existing) existing.closest('label').remove();
    const choice = plexServerChoice(picker, server);
    $('plex-servers').append(choice);
    choice.querySelector('input').checked = true;
    plexControls(picker);
    return server.id;
  });
});
$('plex-add').addEventListener('click', () => {
  const picker = plexPicker;
  if (!picker?.ready || picker.busy) return;
  const cancel = $('plex-add').parentElement.querySelector('[data-cancel]');
  picker.busy = cancel.disabled = true;
  plexControls(picker);
  void run('sources', undefined, async () => {
    try {
      await add({ libraries: chosenLibraries($('plex-libraries')) }, picker.flow, () => plexPicker === picker);
    } finally {
      cancel.disabled = false;
      if (plexPicker === picker) {
        picker.busy = false;
        plexControls(picker);
      }
    }
  });
});

// Add Jellyfin: a server found or typed, an administrator's sign-in, then the user whose libraries are offered.
let jellyfinServer, jellyfinPicker;
async function addJellyfin() {
  parts('sources', 'add-jellyfin');
  $('jf-next').disabled = true;
  $('jf-servers').replaceChildren();
  $('jf-none').hidden = true;
  $('setup-jf-url').value = '';
  await start('jellyfin');
  const { servers } = await step('discover');
  $('jf-servers').replaceChildren(
    ...servers.map(server =>
      serverChoice('jf-server', server, {
        value: server.address,
        detail: 'Found at ' + new URL(server.address).host,
        onchoose: () => ($('jf-next').disabled = false),
      }),
    ),
  );
  $('jf-none').hidden = servers.length > 0;
  $('jf-manual').open = !servers.length;
  if (servers.length === 1) {
    $('jf-servers').querySelector('input').checked = true;
    $('jf-next').disabled = false;
  }
}
async function jellyfinChosen(url) {
  jellyfinServer = await step('server', { url });
  $('jf-sign-in-title').textContent = 'Sign in to ' + jellyfinServer.name;
  $('jf-pass').value = '';
  $('jf-qc').hidden = true;
  parts('sources', 'add-jellyfin-sign-in');
  $('jf-user').focus();
  if (jellyfinServer.quickConnect) {
    const started = await step('quickConnect');
    if ($('jf-sign-in').hidden) return;
    $('jf-qc-code').textContent = String(started.code).replace(/^(\d{3})(\d{3})$/, '$1 $2');
    $('jf-qc').hidden = false;
    pollQuickConnect();
  }
}
function pollQuickConnect() {
  poll(() =>
    run('sources', undefined, async () => {
      const answer = await step('quickConnectPoll');
      if ($('jf-sign-in').hidden) return;
      if (answer.waiting) return pollQuickConnect();
      jellyfinUsers(answer.users);
    }),
  );
}
$('jf-next').addEventListener('click', () =>
  run('sources', $('jf-next'), () => jellyfinChosen($('jf-servers').querySelector('input:checked')?.value || '')),
);
$('jf-test').addEventListener('click', () =>
  run('sources', $('jf-test'), () => jellyfinChosen($('setup-jf-url').value)),
);
$('jf-sign-in-back').addEventListener('click', () => {
  stopPolls();
  parts('sources', 'add-jellyfin');
});
$('jf-sign-in').addEventListener('submit', event => {
  event.preventDefault();
  void run('sources', event.submitter, async () => {
    const { users } = await step('password', { username: $('jf-user').value, password: $('jf-pass').value });
    if ($('jf-sign-in').hidden) return;
    $('jf-pass').value = '';
    jellyfinUsers(users);
  });
});
function jellyfinUsers(users) {
  stopPolls();
  const picker = (jellyfinPicker = { flow: sourceFlow.id, busy: false, ready: false });
  parts('sources', 'add-jellyfin-user');
  $('jf-user-title').textContent = jellyfinServer.name;
  $('jf-lib-user').replaceChildren(
    ...users.map(user => el('option', { value: user.id, disabled: user.disabled }, user.name)),
  );
  $('jf-add').disabled = true;
  $('jf-libraries').hidden = true;
  $('jf-retry').hidden = true;
  $('jf-checking').hidden = true;
  $('jf-lib-user').disabled = false;
  const first = users.find(user => !user.disabled);
  if (first) {
    $('jf-lib-user').value = first.id;
    void jellyfinUser(picker, first.id);
  }
}
async function jellyfinUser(picker, id) {
  if (!picker || picker.busy) return;
  const select = $('jf-lib-user');
  const retry = $('jf-retry');
  const focus = document.activeElement;
  picker.ready = false;
  picker.busy = select.disabled = retry.disabled = true;
  $('jf-add').disabled = true;
  $('jf-libraries').hidden = true;
  $('jf-checking').hidden = false;
  setError('sources', '');
  try {
    const ready = await sourceFlow.request('/setup/api/sources/setup/step', {
      flow: picker.flow,
      step: 'user',
      user: id,
    });
    if (jellyfinPicker !== picker) return;
    libraryChoices($('jf-libraries'), ready.libraries);
    picker.ready = true;
    retry.hidden = true;
  } catch (error) {
    if (jellyfinPicker === picker && !(error instanceof SessionEnded)) {
      retry.hidden = false;
      setError('sources', error.message);
    }
  } finally {
    if (jellyfinPicker === picker) {
      picker.busy = select.disabled = retry.disabled = false;
      $('jf-add').disabled = !picker.ready;
      $('jf-checking').hidden = true;
      if (current === 'sources' && document.activeElement === document.body && (focus === select || focus === retry))
        (retry.hidden ? select : retry).focus({ preventScroll: true });
    }
  }
}
const checkJellyfinUser = () => jellyfinUser(jellyfinPicker, $('jf-lib-user').value);
$('jf-lib-user').addEventListener('change', checkJellyfinUser);
$('jf-retry').addEventListener('click', checkJellyfinUser);
$('jf-add').addEventListener('click', () => {
  const picker = jellyfinPicker;
  if (!picker?.ready || picker.busy) return;
  const select = $('jf-lib-user');
  const libraries = $('jf-libraries');
  const cancel = $('jf-add').parentElement.querySelector('[data-cancel]');
  picker.busy = select.disabled = libraries.disabled = cancel.disabled = true;
  void run('sources', $('jf-add'), async () => {
    try {
      await add({ libraries: chosenLibraries(libraries) }, picker.flow, () => jellyfinPicker === picker);
    } finally {
      select.disabled = libraries.disabled = cancel.disabled = false;
      picker.busy = false;
    }
  });
});

// Add a folder: browse this computer's folders or type a path, then name and Movies/Shows.
let folderKind = 'movies',
  folderNamed = false;
const folderNameFromPath = at => at.split(/[\\/]/).filter(Boolean).pop() || at;
function segmented(group, value) {
  for (const button of group.querySelectorAll('.group-button'))
    button.setAttribute('aria-pressed', String(button.dataset.kind === value));
}
async function addFolder() {
  parts('sources', 'add-folder');
  addFolderBrowser?.destroy();
  addFolderBrowser = null;
  folderNamed = false;
  folderKind = 'movies';
  segmented($('folder-kind-group'), folderKind);
  $('folder-name').value = '';
  $('folder-add').disabled = true;
  $('folder-browser-host').replaceChildren();
  await start('folders');
  const initial = await step('browse', { path: '' });
  addFolderBrowser = mountFolderBrowser($('folder-browser-host'), {
    browse: path => step('browse', { path }),
    initialPath: initial.path || '',
    initialListing: initial,
    inputId: 'folder-path-input',
    listClass: 'setup-folders',
    rowClass: '',
    inputClass: 'setup-text-input',
    onSelect: ({ path, typed }) => {
      const target = path || typed;
      if (!folderNamed) $('folder-name').value = target ? folderNameFromPath(target) : '';
      $('folder-add').disabled = !target;
    },
    onError: msg => setError('sources', msg),
  });
  if (initial.path) {
    $('folder-name').value = folderNameFromPath(initial.path);
    $('folder-add').disabled = false;
  }
}
$('folder-name').addEventListener('input', () => (folderNamed = Boolean($('folder-name').value.trim())));
$('folder-kind-group').addEventListener('click', event => {
  const button = event.target.closest('[data-kind]');
  if (!button) return;
  folderKind = button.dataset.kind;
  segmented($('folder-kind-group'), folderKind);
});
$('folder-form').addEventListener('submit', event => {
  event.preventDefault();
  void run('sources', $('folder-add'), async () => {
    const targetPath = addFolderBrowser?.getPath() || '';
    if (!targetPath) throw new Error('Choose a folder');
    await step('choose', {
      path: targetPath,
      type: folderKind,
    });
    await add({ name: $('folder-name').value || folderNameFromPath(targetPath) });
  });
});

// Add YouTube & shared YouTube fields (also used by Edit).
function renderYouTubeFields(container, draft, { editing = false, source = null, onModeChange } = {}) {
  const mode = draft.delivery || 'auto';
  const deliveryFieldset = el(
    'fieldset',
    { class: 'setup-servers setup-gap' },
    el('legend', {}, 'Delivery mode'),
    ...[
      [
        'auto',
        'Auto — yt-dlp cache with IFrame fallback (recommended)',
        'Uses built-in yt-dlp cache when available, and falls back to YouTube’s IFrame player otherwise.',
      ],
      [
        'ytdlp',
        'Built-in yt-dlp cache only',
        'Always downloads to disk on this server. Keeps YouTube scripts and iframes blocked by CSP.',
      ],
      [
        'embed',
        'IFrame embed only',
        'Streams directly from YouTube in each viewer’s browser with zero server downloads or disk cache.',
      ],
    ].map(([value, title, hint]) =>
      el(
        'label',
        { class: 'setup-server' },
        el('input', {
          type: 'radio',
          name: editing ? 'edit-yt-delivery' : 'add-yt-delivery',
          value,
          checked: mode === value,
          onchange: () => {
            draft.delivery = value;
            // Keep the focused radio and its group in place during keyboard navigation.
            while (deliveryFieldset.nextElementSibling) deliveryFieldset.nextElementSibling.remove();
            deliveryFieldset.after(...youTubeOptions(draft, value, { editing, source }));
            onModeChange?.();
          },
        }),
        el('div', {}, el('strong', {}, title), el('span', { class: 'hint' }, hint)),
      ),
    ),
  );
  container.replaceChildren(deliveryFieldset, ...youTubeOptions(draft, mode, { editing, source }));
}

function youTubeOptions(draft, mode, { editing, source }) {
  const field = (label, type, id, value, placeholder, onInput, extraHint, autocomplete = 'off') =>
    el(
      'div',
      { class: 'setup-field' },
      el('label', { for: id }, label),
      el('input', {
        id,
        class: 'setup-text-input',
        type,
        autocomplete,
        value: value ?? '',
        placeholder,
        oninput: event => onInput(event.target.value),
      }),
      extraHint ? el('span', { class: 'hint' }, extraHint) : undefined,
    );
  const usesCache = mode === 'auto' || mode === 'ytdlp';
  const nodes = [];
  if (usesCache) {
    const cacheLimit = field(
      'Cache limit (GB)',
      'number',
      editing ? 'edit-yt-max-cache-gb' : 'yt-max-cache-gb',
      draft.maxCacheGb ?? '20',
      '20',
      v => (draft.maxCacheGb = v),
      'Oldest downloaded videos are evicted automatically above this disk limit.',
    );
    const input = cacheLimit.querySelector('input');
    input.min = '0.1';
    input.max = '2000';
    // The server accepts any finite fractional size within these bounds.
    input.step = 'any';
    nodes.push(cacheLimit);
  }
  nodes.push(
    field(
      'YouTube Data API v3 key (optional)',
      'password',
      editing ? 'edit-yt-api-key' : 'yt-api-key',
      draft.apiKey || '',
      editing && source?.hasApiKey ? 'Saved — leave blank to keep existing' : 'AIza...',
      v => (draft.apiKey = v),
      mode === 'embed'
        ? 'Optional: enables playlists and upfront duration/embeddable checks. Without a key, single videos use oEmbed.'
        : 'Optional: fast metadata & playlist lookup without spawning yt-dlp.',
      'new-password',
    ),
  );
  if (editing && source?.hasApiKey) {
    nodes.push(
      el(
        'label',
        { class: 'form-checkbox setup-gap' },
        el('input', {
          type: 'checkbox',
          checked: !!draft.clearApiKey,
          onchange: event => (draft.clearApiKey = event.target.checked),
        }),
        el('span', {}, 'Remove saved API key'),
      ),
    );
  }
  if (usesCache) {
    const advanced = el(
      'details',
      {
        class: 'setup-manual',
        open: !!draft.advancedOpen,
        ontoggle: event => (draft.advancedOpen = event.target.open),
      },
      el('summary', {}, 'Advanced options'),
      field(
        'yt-dlp executable (optional)',
        'text',
        editing ? 'edit-yt-ytdlp' : 'yt-ytdlp',
        draft.ytDlp || '',
        'Searches PATH when blank',
        v => (draft.ytDlp = v),
      ),
      field(
        'Cache directory (optional)',
        'text',
        editing ? 'edit-yt-cache-dir' : 'yt-cache-dir',
        draft.cacheDirectory || '',
        'Defaults to data/youtube-cache',
        v => (draft.cacheDirectory = v),
      ),
      field(
        'Cookies file (optional)',
        'text',
        editing ? 'edit-yt-cookies-file' : 'yt-cookies-file',
        draft.cookiesFile || '',
        'Path to Netscape cookies.txt',
        v => (draft.cookiesFile = v),
      ),
      field(
        'PO token provider URL (optional)',
        'url',
        editing ? 'edit-yt-po-token-url' : 'yt-po-token-url',
        draft.poTokenUrl || '',
        'http://127.0.0.1:4416',
        v => (draft.poTokenUrl = v),
      ),
    );
    nodes.push(advanced);
  }
  return nodes;
}

let ytDraft;

function renderYouTubeProbe(draft) {
  const probe = draft.probe;
  const status = $('yt-probe-status');
  if (!probe) {
    status.hidden = true;
    return;
  }
  status.textContent =
    draft.delivery === 'embed'
      ? 'IFrame embed mode does not use yt-dlp.'
      : probe.ok
        ? `Detected yt-dlp ${probe.ytdlp}` +
          (probe.ffmpeg ? ' · FFmpeg ready.' : ' · FFmpeg not found (single-stream fallback).')
        : draft.delivery === 'ytdlp'
          ? 'yt-dlp was not found on PATH. Cache-only playback needs yt-dlp. Install it or set its path under Advanced options.'
          : 'yt-dlp was not found on PATH. Auto mode uses IFrame playback when yt-dlp is unavailable.';
  status.hidden = false;
}
async function addYouTube() {
  parts('sources', 'add-youtube');
  const draft = {
    delivery: 'auto',
    maxCacheGb: '20',
    ytDlp: '',
    cacheDirectory: '',
    cookiesFile: '',
    poTokenUrl: '',
    apiKey: '',
    advancedOpen: false,
    probe: null,
  };
  ytDraft = draft;
  $('yt-name').value = 'YouTube';
  const updateProbe = () => renderYouTubeProbe(draft);
  updateProbe();
  renderYouTubeFields($('yt-fields'), draft, { onModeChange: updateProbe });
  await start('youtube');
  const probe = await step('probe').catch(() => null);
  if (ytDraft !== draft) return;
  draft.probe = probe;
  updateProbe();
}
$('yt-form').addEventListener('submit', event => {
  event.preventDefault();
  void run('sources', $('yt-add'), async () => {
    await step('configure', {
      delivery: ytDraft.delivery || 'auto',
      maxCacheGb: ytDraft.maxCacheGb === '' ? 20 : Number(ytDraft.maxCacheGb),
      ytDlp: ytDraft.ytDlp || '',
      cacheDirectory: ytDraft.cacheDirectory || '',
      cookiesFile: ytDraft.cookiesFile || '',
      poTokenUrl: ytDraft.poTokenUrl || '',
      apiKey: ytDraft.apiKey || '',
    });
    await add({ name: $('yt-name').value.trim() || 'YouTube' });
  });
});

let readUploads;
async function addUploads() {
  await start('uploads');
  const host = $('uploads-fields');
  host.replaceChildren();
  $('uploads-name').value = '';
  readUploads = mountUploadsSourceFields(host, {}, 'setup-field', 'setup-text-input');
  parts('sources', 'add-uploads');
  $('uploads-name').focus();
}
$('uploads-form').addEventListener('submit', event => {
  event.preventDefault();
  void run('sources', $('uploads-add'), async () => {
    await step('configure', readUploads());
    await add({ name: $('uploads-name').value.trim() || 'Uploads' });
  });
});

for (const button of card('sources').querySelectorAll('[data-add]'))
  button.addEventListener('click', () => {
    const type = button.dataset.add;
    void run('sources', button, () =>
      (type === 'plex'
        ? addPlex()
        : type === 'jellyfin'
          ? addJellyfin()
          : type === 'folders'
            ? addFolder()
            : type === 'youtube'
              ? addYouTube()
              : type === 'uploads'
                ? addUploads()
                : Promise.reject(new Error('Unsupported source type'))
      ).catch(error => {
        if (error instanceof SourceFlowClosed) return;
        closePanel();
        throw error;
      }),
    );
  });

// Edit: rename, switch/reorder libraries, or edit folder libraries and paths.
let editing, editFoldersState, editYoutubeDraft, readEditedUploads;

function renderEditFoldersSetup() {
  const host = $('edit-folders');
  editFolderBrowser?.destroy();
  editFolderBrowser = null;
  host.replaceChildren();
  if (!editFoldersState) {
    host.hidden = true;
    $('edit-actions').hidden = false;
    return;
  }
  host.hidden = false;
  const libraries = editFoldersState.libraries;
  if (editFoldersState.picking !== undefined) {
    $('edit-actions').hidden = true;
    const forNew = editFoldersState.picking === 'new';
    const heading = el(
      'h3',
      { class: 'setup-subhead' },
      forNew ? 'Add a library: choose its first folder' : 'Add a folder to ' + libraries[editFoldersState.picking].name,
    );
    const browserHost = el('div', {});
    const back = el(
      'button',
      {
        class: 'quiet',
        type: 'button',
        onclick: () => {
          editFoldersState.picking = undefined;
          renderEditFoldersSetup();
        },
      },
      'Back',
    );
    const use = el(
      'button',
      {
        class: 'primary',
        type: 'button',
        disabled: true,
        onclick: () => {
          const targetPath = editFolderBrowser?.getPath() || '';
          if (!targetPath) return;
          const finishPick = at => {
            if (forNew)
              libraries.push({
                name: folderNameFromPath(at),
                type: 'movies',
                paths: [at],
                hadUpload: false,
              });
            else if (!libraries[editFoldersState.picking].paths.includes(at))
              libraries[editFoldersState.picking].paths.push(at);
            editFoldersState.picking = undefined;
            renderEditFoldersSetup();
          };
          if (editFolderBrowser.isValid()) return finishPick(targetPath);
          void run('sources', use, async () => {
            const checked = await step('browse', { path: targetPath });
            editFoldersState.listing = checked;
            finishPick(checked.path);
          });
        },
      },
      'Use this folder',
    );
    host.append(heading, browserHost, el('div', { class: 'setup-inline-actions' }, back, use));
    if (!editFoldersState.listing) {
      browserHost.append(el('p', { class: 'hint' }, 'Reading folders…'));
    } else {
      editFolderBrowser = mountFolderBrowser(browserHost, {
        browse: path => step('browse', { path }),
        initialPath: editFoldersState.listing.path || '',
        initialListing: editFoldersState.listing,
        inputId: 'edit-folder-path-input',
        listClass: 'setup-folders',
        rowClass: '',
        inputClass: 'setup-text-input',
        onSelect: ({ listing, path, typed }) => {
          if (listing) editFoldersState.listing = listing;
          use.disabled = !(path || typed);
        },
        onError: msg => setError('sources', msg),
      });
      use.disabled = !editFolderBrowser.getPath();
    }
    return;
  }

  $('edit-actions').hidden = false;
  const pickEditFolder = index => {
    editFoldersState.picking = index;
    renderEditFoldersSetup();
    // A cached directory already has an editable picker. Refresh its list
    // through the same cancellable lookup as typing, without replacing it.
    if (editFolderBrowser) {
      void editFolderBrowser.navigate(editFoldersState.listing.path || '');
      return;
    }
    void run('sources', undefined, async () => {
      if (!sourceFlow.id) await start('folders');
      editFoldersState.listing = await step('browse', { path: editFoldersState.listing?.path || '' });
      if (editFoldersState?.picking === index) renderEditFoldersSetup();
    });
  };

  const wrap = el('div', { class: 'server-source-libraries-wrap setup-gap' });
  libraries.forEach((library, index) => {
    const box = el('fieldset', {
      class: 'server-source-libraries server-source-library',
    });
    box.append(el('legend', {}, library.id ? 'Library' : 'New library'));
    const head = el('div', { class: 'server-source-library-head' });
    if (libraries.length > 1) {
      const grip = createGrip(document, 'Reorder library ' + (library.name || index + 1));
      grip.classList.add('server-source-library-grip');
      head.append(grip);
    }
    const nameInput = el('input', {
      class: 'setup-text-input',
      type: 'text',
      maxLength: 100,
      autocomplete: 'off',
      value: library.name,
      oninput: event => (library.name = event.target.value),
    });
    head.append(el('label', { class: 'server-settings-field' }, el('span', {}, 'Name'), nameInput));
    const kindGroup = el(
      'div',
      {
        class: 'button-group watch-segmented',
        role: 'group',
        'aria-label': 'What ' + (library.name || 'this library') + ' contains',
      },
      ...['movies', 'shows'].map(kind =>
        el(
          'button',
          {
            class: 'group-button',
            type: 'button',
            'data-kind': kind,
            'aria-pressed': String(library.type === kind),
            onclick: () => {
              library.type = kind;
              segmented(kindGroup, kind);
            },
          },
          kind === 'movies' ? 'Movies' : 'Shows',
        ),
      ),
    );
    head.append(kindGroup);
    const removeLib = el(
      'button',
      {
        class: 'icon-button',
        type: 'button',
        'aria-label': 'Remove library ' + library.name,
        title: libraries.length === 1 ? 'A source keeps at least one library' : 'Remove library',
        disabled: libraries.length === 1,
        onclick: () => {
          libraries.splice(libraries.indexOf(library), 1);
          renderEditFoldersSetup();
        },
      },
      icon(document, 'trash'),
    );
    head.append(removeLib);
    box.append(head);

    const pathList = el('ul', {
      class: 'server-source-paths',
      'aria-label': 'Folders in ' + (library.name || 'this library'),
    });
    library.paths.forEach(at => {
      const item = el('li', { 'data-path': at });
      if (library.paths.length > 1) {
        const pathGrip = createGrip(document, 'Reorder folder ' + at);
        pathGrip.classList.add('server-source-path-grip');
        item.append(pathGrip);
      }
      item.append(icon(document, 'folder'), el('span', { class: 'server-source-path-text' }, at));
      item.append(
        el(
          'button',
          {
            class: 'icon-button',
            type: 'button',
            'aria-label': 'Remove folder ' + at,
            title: library.paths.length === 1 ? 'A library keeps at least one folder' : 'Remove folder',
            disabled: library.paths.length === 1,
            onclick: () => {
              library.paths.splice(library.paths.indexOf(at), 1);
              renderEditFoldersSetup();
            },
          },
          icon(document, 'x'),
        ),
      );
      pathList.append(item);
    });
    if (library.paths.length > 1) {
      attachDragReorder(pathList, {
        itemSelector: 'li',
        handleSelector: '.server-source-path-grip',
        onReorder: (from, to) => moveItem(library.paths, from, to),
      });
    }
    box.append(
      pathList,
      el(
        'button',
        {
          class: 'quiet server-source-add-path',
          type: 'button',
          onclick: () => pickEditFolder(libraries.indexOf(library)),
        },
        'Add a folder',
      ),
    );
    wrap.append(box);
  });
  if (libraries.length > 1) {
    attachDragReorder(wrap, {
      itemSelector: '.server-source-library',
      handleSelector: '.server-source-library-grip',
      onReorder: (from, to) => moveItem(libraries, from, to),
    });
  }
  host.append(
    wrap,
    el(
      'button',
      { class: 'quiet server-source-add-library', type: 'button', onclick: () => pickEditFolder('new') },
      'Add a library',
    ),
  );
}

function editSource(source) {
  sourceFlow.close();
  editing = source;
  parts('sources', 'edit');
  setError('sources', '');
  $('edit-title').textContent = 'Edit ' + (source.name || source.id);
  $('edit-name').value = source.name;
  $('edit-name').placeholder = source.id;
  $('edit-where').textContent = source.folders ? '' : TYPE_LABEL[source.type] + ' · ' + source.address;
  $('edit-where').hidden = Boolean(source.folders);
  if (source.folders) {
    editFoldersState = {
      libraries: source.folders.map(library => ({
        ...library,
        paths: [...library.paths],
      })),
      picking: undefined,
      listing: undefined,
    };
  } else {
    editFoldersState = undefined;
  }
  renderEditFoldersSetup();
  const isYoutube = source.type === 'youtube';
  $('edit-youtube').hidden = !isYoutube;
  if (isYoutube) {
    editYoutubeDraft = {
      delivery: source.delivery || 'auto',
      maxCacheGb: String(source.maxCacheGb ?? 20),
      ytDlp: source.ytDlp || '',
      cacheDirectory: source.cacheDirectory || '',
      cookiesFile: source.cookiesFile || '',
      poTokenUrl: source.poTokenUrl || '',
      apiKey: '',
      clearApiKey: false,
      advancedOpen: false,
    };
    renderYouTubeFields($('edit-youtube'), editYoutubeDraft, { editing: true, source });
  } else {
    editYoutubeDraft = undefined;
    $('edit-youtube').replaceChildren();
  }
  $('edit-libraries').hidden = true;
  const uploadsHost = $('edit-uploads');
  uploadsHost.replaceChildren();
  uploadsHost.hidden = source.type !== 'uploads';
  readEditedUploads = uploadsHost.hidden
    ? undefined
    : mountUploadsSourceFields(uploadsHost, source.settings, 'setup-field', 'setup-text-input');
  $('edit-loading').hidden = !source.selectLibraries;
  $('edit-name').focus();
  if (!source.selectLibraries) return;
  void run('sources', undefined, async () => {
    const details = await sourceFlow.request('/setup/api/sources/details?id=' + encodeURIComponent(source.id));
    if (editing !== source) return;
    $('edit-loading').hidden = true;
    if (!details.libraries) throw new Error(details.librariesError);
    totals.set(source.id, details.libraries.length);
    libraryChoices($('edit-libraries'), details.libraries, library => library.offered, source.offered === null);
  });
}
$('edit-form').addEventListener('submit', event => {
  event.preventDefault();
  const source = editing;
  void run('sources', event.submitter, async () => {
    const data = { action: 'update', id: source.id, name: $('edit-name').value };
    if (source.selectLibraries && !$('edit-libraries').hidden) data.libraries = chosenLibraries($('edit-libraries'));
    if (source.folders && editFoldersState) {
      data.settings = {
        libraries: editFoldersState.libraries.map(library => {
          return {
            ...(library.id ? { id: library.id } : {}),
            name: library.name,
            type: library.type,
            paths: library.paths,
          };
        }),
      };
    }
    if (source.type === 'youtube' && editYoutubeDraft)
      data.settings = {
        delivery: editYoutubeDraft.delivery || 'auto',
        maxCacheGb: editYoutubeDraft.maxCacheGb === '' ? 20 : Number(editYoutubeDraft.maxCacheGb),
        ytDlp: editYoutubeDraft.ytDlp || '',
        cacheDirectory: editYoutubeDraft.cacheDirectory || '',
        cookiesFile: editYoutubeDraft.cookiesFile || '',
        poTokenUrl: editYoutubeDraft.poTokenUrl || '',
        ...(editYoutubeDraft.apiKey ? { apiKey: editYoutubeDraft.apiKey } : {}),
        ...(editYoutubeDraft.clearApiKey ? { clearApiKey: true } : {}),
      };
    if (source.type === 'uploads' && readEditedUploads) data.settings = readEditedUploads();
    const answer = await sourceFlow.request('/setup/api/sources', data);
    renderSources(answer.sources);
  });
});
async function removeSource(source, button) {
  await run('sources', button, async () => {
    const answer = await api('/setup/api/sources', { action: 'remove', id: source.id });
    totals.delete(source.id);
    renderSources(answer.sources);
  });
}

// ----- 4. Who can get in -----

let accessView;
function ruleRow(source, view) {
  const locked =
    !view.operator.accounts && view.operator.sources.length === 1 && view.operator.sources[0] === source.id;
  const label = (MEMBER_RULE[source.type] || (name => ['Members of ', name]))(el('strong', {}, source.name));
  return el(
    'div',
    { class: 'setup-rule' },
    el(
      'label',
      { class: 'form-checkbox' },
      el('input', {
        type: 'checkbox',
        value: source.id,
        'data-source': true,
        checked: locked || view.sourceMembers.includes(source.id),
        disabled: locked,
      }),
      el('span', {}, ...label),
    ),
    el('p', { class: 'hint' }, locked ? 'Your account gets in this way.' : MEMBER_HINT[source.type] || ''),
  );
}
let excludedDiscord = new Set();
function renderDiscord(setup) {
  $('discord-servers-field').hidden = !setup;
  if (!setup) return;
  $('discord-invite').href = setup.inviteUrl;
  const list = $('discord-servers');
  const byId = new Map([...list.children].map(row => [row.dataset.guild, row]));
  const ids = new Set(setup.servers.map(server => server.id));
  for (const [id, row] of byId) if (!ids.has(id) && (id || ids.size)) row.remove();
  if (!ids.size && !list.firstElementChild)
    list.append(el('li', { class: 'hint' }, 'The bot hasn’t joined a server yet.'));
  setup.servers.forEach(({ id, name, memberCount }, index) => {
    let row = byId.get(id);
    if (!row) {
      const input = el('input', { type: 'checkbox' });
      input.addEventListener('change', () => {
        if (input.checked) excludedDiscord.delete(id);
        else excludedDiscord.add(id);
      });
      row = el(
        'li',
        { 'data-guild': id },
        el('label', { class: 'form-checkbox' }, input, el('span')),
        el('p', { class: 'hint' }),
      );
    }
    row.querySelector('input').checked = !excludedDiscord.has(id);
    const title = row.querySelector('span'),
      warning = row.querySelector('p');
    if (title.textContent !== name) title.textContent = name;
    warning.hidden = !(memberCount > 500);
    if (!warning.hidden) {
      const detail = `About ${memberCount.toLocaleString()} members. Leave checked only if you want them to have access.`;
      if (warning.textContent !== detail) warning.textContent = detail;
    }
    if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
  });
}
function toggles() {
  const password = $('rule-password').checked,
    discord = $('rule-discord').checked;
  $('rule-password-field').hidden = !password;
  $('rule-password-hint').hidden = password;
  $('rule-discord-setup').hidden = !discord;
  $('rule-discord-hint').hidden = discord;
}
async function loadAccess() {
  accessView = await api('/setup/api/access');
  $('access-sources').replaceChildren(...accessView.sources.map(source => ruleRow(source, accessView)));
  $('rule-password').checked = accessView.password || (!$('rule-password-field').hidden && !!$('server-pass').value);
  $('server-pass').placeholder = accessView.password ? 'Saved; type to change' : 'Server password';
  $('rule-accounts').checked = accessView.accounts || accessView.operator.accounts;
  $('rule-accounts').disabled = accessView.operator.accounts;
  $('rule-accounts-hint').textContent = accessView.operator.accounts
    ? 'Your account gets in this way.'
    : 'Create them in Server settings.';
  $('rule-guests').checked = accessView.guests;
  $('direct-sharing').checked = accessView.directSharing;
  $('rule-discord').checked = accessView.discord || !$('rule-discord-setup').hidden;
  $('discord-redirect').textContent = accessView.redirectUrl;
  excludedDiscord = new Set(accessView.excludedGuildIds);
  renderDiscord(accessView.discordSetup);
  toggles();
}
for (const id of ['rule-password', 'rule-discord']) $(id).addEventListener('change', toggles);
let discordCheck = 0;
async function verifyDiscord() {
  const values = { clientId: $('dc-app').value, clientSecret: $('dc-secret').value, botToken: $('dc-bot').value };
  if (!values.clientId.trim() || !values.clientSecret.trim() || !values.botToken.trim()) return;
  const mine = ++discordCheck;
  $('discord-checking').hidden = false;
  try {
    await run('access', undefined, async () => {
      const answer = await api('/setup/api/access/discord', values);
      if (mine === discordCheck) renderDiscord(answer.discordSetup);
    });
  } finally {
    if (mine === discordCheck) $('discord-checking').hidden = true;
  }
}
for (const id of ['dc-app', 'dc-secret', 'dc-bot']) $(id).addEventListener('change', () => void verifyDiscord());
// After adding the bot to a server in another tab, coming back shows it.
window.addEventListener('focus', () => {
  if (current === 'access' && $('rule-discord').checked) void verifyDiscord();
});
$('access-next').addEventListener('click', () =>
  run('access', $('access-next'), async () => {
    const enabled = $('rule-password').checked;
    const password = $('server-pass').value;
    if (enabled && !password && !accessView.password) {
      $('server-pass').focus();
      throw new Error('Enter a server password of at least 8 characters');
    }
    await api('/setup/api/access', {
      sourceMembers: [...$('access-sources').querySelectorAll('input[data-source]:checked')].map(input => input.value),
      password: enabled && password ? password : null,
      keepPassword: enabled && !password,
      accounts: $('rule-accounts').checked,
      guests: $('rule-guests').checked,
      directSharing: $('direct-sharing').checked,
      discord: $('rule-discord').checked,
      excludedGuildIds: [...excludedDiscord],
    });
    $('server-pass').value = '';
    await open('network');
  }),
);

// ----- 5. Where people watch -----

let networkView,
  where = 'computer',
  remoteRoute = 'tailscale',
  tailscaleStatus = null,
  tailscaleProbeSeq = 0,
  tailscaleFunnelResult = null,
  tailscaleEnabling = false;
const routeDrafts = createNetworkRouteDrafts();
const ROUTE_HINTS = {
  tailscale:
    'Free, no domain or router changes needed. Friends open your room link in any browser—no Tailscale needed on their device.',
  cloudflare: 'Uses http-proxy mode with cf-connecting-ip. Point your Cloudflare Tunnel at HTTP on this port.',
  caddy: 'Uses http-proxy mode with x-forwarded-for. Point Caddy or nginx at HTTP on this port.',
  https: 'uburoom serves HTTPS itself with its own certificate and can also accept direct LAN connections.',
};
function sameTailscaleStatus(a, b) {
  return (
    Boolean(a && typeof a === 'object' && b && typeof b === 'object') &&
    a.installed === b.installed &&
    a.loggedIn === b.loggedIn &&
    a.dnsName === b.dnsName &&
    a.funnelEnabled === b.funnelEnabled &&
    a.funnelActive === b.funnelActive &&
    a.funnelPort === b.funnelPort
  );
}
function currentNetworkPort() {
  const raw = $('setup-port').value.trim();
  return /^\d{1,5}$/.test(raw) ? raw : String(networkView?.port ?? 5756);
}
function detectedTailscaleDnsName() {
  return tailscaleStatus && tailscaleStatus !== 'loading' && tailscaleStatus.loggedIn && tailscaleStatus.dnsName
    ? tailscaleStatus.dnsName
    : '';
}
function applyTailscaleAutofill() {
  if (where !== 'internet' || remoteRoute !== 'tailscale') return;
  const dnsName = detectedTailscaleDnsName();
  if (!dnsName) return;
  const input = $('setup-public-url');
  const filled = routeDrafts.autofillTailscale(dnsName, input.value);
  if (filled !== null) input.value = filled;
}
function renderTailscalePanel(port) {
  const panel = $('network-tailscale-panel');
  const visible = where === 'internet' && remoteRoute === 'tailscale';
  panel.hidden = !visible;
  if (!visible) return;
  const statusEl = $('tailscale-status');
  const detailEl = $('tailscale-detail');
  const downloadRow = $('tailscale-download-row');
  const dnsLinkRow = $('tailscale-dns-link-row');
  const linkRow = $('tailscale-enable-link-row');
  const linkEl = $('tailscale-enable-link');
  const cmdRow = $('tailscale-command-row');
  const cmdEl = $('tailscale-command');
  const enableButton = $('tailscale-enable-funnel');
  const refreshButton = $('tailscale-refresh');
  const numericPort = Number(port);
  const command = tailscaleFunnelResult?.command || `tailscale funnel --bg ${port}`;
  cmdEl.textContent = command;
  downloadRow.hidden = true;
  dnsLinkRow.hidden = true;
  linkRow.hidden = true;
  if (tailscaleStatus === 'loading' || tailscaleStatus === null) {
    statusEl.textContent = 'Checking Tailscale on this computer…';
    detailEl.hidden = true;
    cmdRow.hidden = true;
    enableButton.hidden = true;
    refreshButton.disabled = true;
    return;
  }
  refreshButton.disabled = false;
  const ts = tailscaleStatus;
  if (tailscaleFunnelResult && !tailscaleFunnelResult.ok) {
    if (tailscaleFunnelResult.needsApproval && tailscaleFunnelResult.enableUrl) {
      statusEl.textContent = 'Allow Tailscale Funnel for your tailnet.';
      detailEl.hidden = true;
      linkEl.href = tailscaleFunnelResult.enableUrl;
      linkRow.hidden = false;
      cmdRow.hidden = Boolean(!networkView?.published);
      enableButton.hidden = !(ts.installed && ts.loggedIn && ts.dnsName && !networkView?.published);
      return;
    }
    statusEl.textContent = 'Could not enable Tailscale Funnel automatically.';
    detailEl.textContent = tailscaleFunnelResult.error || 'Run the command below in a terminal instead.';
    detailEl.hidden = false;
    if (tailscaleFunnelResult.enableUrl) {
      linkEl.href = tailscaleFunnelResult.enableUrl;
      linkRow.hidden = false;
    }
    cmdRow.hidden = false;
    enableButton.hidden = !(ts.installed && ts.loggedIn && ts.dnsName && !networkView?.published);
    return;
  }
  if (!ts.installed) {
    statusEl.textContent = networkView?.published
      ? 'Install Tailscale on the Docker host to share over HTTPS without a custom domain.'
      : 'Tailscale was not detected on this computer.';
    detailEl.textContent = networkView?.published
      ? 'Run Tailscale on the Docker host and enter your https://*.ts.net address below.'
      : 'Install Tailscale and sign in to fill in your https://*.ts.net address automatically.';
    detailEl.hidden = false;
    downloadRow.hidden = Boolean(networkView?.published);
    cmdRow.hidden = !networkView?.published;
    enableButton.hidden = true;
    return;
  }
  if (!ts.loggedIn) {
    statusEl.textContent = 'Tailscale is installed, but not signed in.';
    detailEl.textContent = 'Open Tailscale on this computer and sign in, then return here or click Recheck.';
    detailEl.hidden = false;
    cmdRow.hidden = true;
    enableButton.hidden = true;
    return;
  }
  if (!ts.dnsName) {
    statusEl.textContent = 'Tailscale is running, but MagicDNS and HTTPS are not enabled yet.';
    detailEl.hidden = true;
    dnsLinkRow.hidden = false;
    cmdRow.hidden = true;
    enableButton.hidden = true;
    return;
  }
  if (ts.funnelActive && (ts.funnelPort === null || ts.funnelPort === numericPort)) {
    statusEl.textContent = `Tailscale Funnel is active at ${ts.dnsName} (port ${port}).`;
    detailEl.textContent = 'Friends can open this HTTPS address in any browser—no Tailscale needed on their device.';
    detailEl.hidden = false;
    cmdRow.hidden = true;
    enableButton.hidden = true;
    return;
  }
  if (ts.funnelActive && ts.funnelPort && ts.funnelPort !== numericPort) {
    statusEl.textContent = `Tailscale detected (${ts.dnsName}). Funnel currently points to port ${ts.funnelPort}.`;
    detailEl.textContent = `Enable Funnel on port ${port} below, or run the command in a terminal.`;
    detailEl.hidden = false;
    cmdRow.hidden = Boolean(networkView?.published);
    enableButton.hidden = !!networkView?.published;
    return;
  }
  if (tailscaleFunnelResult?.ok && tailscaleFunnelResult.verified === false) {
    statusEl.textContent = `Tailscale Funnel configured for port ${port}, not yet verified.`;
    detailEl.textContent =
      'Tailscale accepted the command, but the follow-up status check did not confirm an active Funnel yet. Click Recheck or run tailscale funnel status.';
    detailEl.hidden = false;
    cmdRow.hidden = false;
    enableButton.hidden = !!networkView?.published;
    return;
  }
  statusEl.textContent = `Tailscale ready: ${ts.dnsName}`;
  detailEl.textContent = networkView?.published
    ? 'Publish this port on the Docker host with Tailscale Funnel (or Tailscale Serve for your tailnet only).'
    : ts.funnelEnabled
      ? 'Click below to turn on Tailscale Funnel for friends over the internet (or run tailscale serve for your tailnet only).'
      : 'Click below to enable Tailscale Funnel for friends over the internet.';
  detailEl.hidden = false;
  cmdRow.hidden = !networkView?.published;
  enableButton.hidden = !!networkView?.published;
}
async function refreshTailscale({ quiet = false } = {}) {
  const mine = ++tailscaleProbeSeq;
  const previousStatus = tailscaleStatus;
  if (!quiet) {
    tailscaleStatus = 'loading';
    tailscaleFunnelResult = null;
    if (networkView) renderWhere();
  }
  let nextStatus;
  try {
    const result = await api('/setup/api/network/tailscale');
    if (mine !== tailscaleProbeSeq) return;
    nextStatus = result;
  } catch (error) {
    if (error instanceof SessionEnded || mine !== tailscaleProbeSeq) return;
    nextStatus = {
      installed: false,
      loggedIn: false,
      dnsName: '',
      funnelEnabled: false,
      funnelActive: false,
      funnelPort: null,
    };
  }
  if (quiet && sameTailscaleStatus(previousStatus, nextStatus)) return;
  tailscaleStatus = nextStatus;
  if (quiet && tailscaleFunnelResult?.needsApproval && (nextStatus.funnelEnabled || nextStatus.funnelActive)) {
    tailscaleFunnelResult = null;
  }
  applyTailscaleAutofill();
  if (networkView) renderWhere();
}
function renderWhere() {
  for (const button of $('network-where').querySelectorAll('[data-where]'))
    button.setAttribute('aria-pressed', String(button.dataset.where === where));
  for (const button of $('setup-route').querySelectorAll('[data-route]'))
    button.setAttribute('aria-pressed', String(button.dataset.route === remoteRoute));
  const port = currentNetworkPort();
  const address = host => 'https://' + (host.includes(':') ? `[${host}]` : host) + ':' + port;
  const isInternet = where === 'internet';
  const hideTailscaleProxies = remoteRoute === 'tailscale' && !networkView.published;
  $('network-internet').hidden = !isInternet;
  $('network-local-panel').hidden = isInternet;
  $('setup-public-url').placeholder =
    remoteRoute === 'tailscale' ? 'https://media.tail1234.ts.net' : 'https://watch.example.com';
  $('network-proxies-field').hidden = !isInternet || remoteRoute === 'https' || hideTailscaleProxies;
  $('network-lan-field').hidden = !isInternet || remoteRoute !== 'https' || networkView.published;
  $('network-route-hint').textContent = ROUTE_HINTS[remoteRoute] || '';
  $('network-proxy-lan-note').hidden = remoteRoute === 'https' || hideTailscaleProxies;
  renderTailscalePanel(port);
  $('network-computer').hidden = where !== 'computer';
  $('network-computer-hint').hidden = where !== 'computer';
  $('network-home').hidden = where !== 'home' || !networkView.homeAddress;
  $('network-home-hint').hidden = $('network-home').hidden;
  $('network-home-missing').hidden = where !== 'home' || !!networkView.homeAddress;
  $('network-home-missing').textContent = networkView.published
    ? 'Open setup using the Docker host’s LAN address and published port to set up home network access.'
    : 'uburoom couldn’t find a LAN address. Choose This computer.';
  $('network-computer').querySelector('strong').textContent = networkView.published
    ? networkView.computer
    : address(networkView.computerAddress);
  $('network-home').querySelector('strong').textContent = networkView.homeAddress
    ? networkView.published
      ? networkView.home
      : address(networkView.homeAddress)
    : '';
}
async function loadNetwork() {
  networkView = await api('/setup/api/network');
  where = networkView.where;
  const draft = routeDrafts.loadFromServer(networkView);
  remoteRoute = draft.route;
  tailscaleFunnelResult = null;
  $('setup-port').value = String(networkView.port);
  $('setup-port').readOnly = networkView.published;
  $('setup-public-url').value = draft.publicUrl;
  $('setup-trusted-proxies').value = draft.trustedProxies;
  $('setup-allow-lan').checked = draft.allowLan;
  $('network-port-hint').textContent = networkView.published
    ? 'Docker’s container port. The address below uses the published port.'
    : 'Use the setup port unless something else needs it.';
  if (where === 'internet' && tailscaleStatus === null) void refreshTailscale();
  else applyTailscaleAutofill();
  renderWhere();
}
$('network-where').addEventListener('click', event => {
  const button = event.target.closest('[data-where]');
  if (!button) return;
  where = button.dataset.where;
  if (where === 'internet' && tailscaleStatus === null) void refreshTailscale();
  else applyTailscaleAutofill();
  renderWhere();
});
$('setup-route').addEventListener('click', event => {
  const button = event.target.closest('[data-route]');
  if (!button || button.dataset.route === remoteRoute) return;
  const next = routeDrafts.switchRoute(button.dataset.route, {
    publicUrl: $('setup-public-url').value,
    trustedProxies: $('setup-trusted-proxies').value,
    allowLan: $('setup-allow-lan').checked,
    detectedDnsName: detectedTailscaleDnsName(),
  });
  remoteRoute = next.route;
  $('setup-public-url').value = next.publicUrl;
  $('setup-trusted-proxies').value = next.trustedProxies;
  $('setup-allow-lan').checked = next.allowLan;
  if (remoteRoute === 'tailscale' && tailscaleStatus === null) void refreshTailscale();
  renderWhere();
});
$('setup-public-url').addEventListener('input', () => {
  routeDrafts.setPublicUrl($('setup-public-url').value);
});
$('setup-trusted-proxies').addEventListener('input', () => {
  routeDrafts.setTrustedProxies($('setup-trusted-proxies').value);
});
$('setup-allow-lan').addEventListener('change', () => {
  routeDrafts.setAllowLan($('setup-allow-lan').checked);
});
$('setup-port').addEventListener('input', () => {
  tailscaleFunnelResult = null;
  renderWhere();
});
$('tailscale-refresh').addEventListener('click', () => void refreshTailscale());
// After installing, signing in, or approving Funnel in another window, coming back updates Tailscale silently.
window.addEventListener('focus', () => {
  if (
    current === 'network' &&
    where === 'internet' &&
    remoteRoute === 'tailscale' &&
    tailscaleStatus !== 'loading' &&
    !tailscaleEnabling
  ) {
    void refreshTailscale({ quiet: true });
  }
});
$('tailscale-enable-funnel').addEventListener('click', () => {
  const button = $('tailscale-enable-funnel');
  const label = button.textContent;
  button.textContent = 'Enabling Funnel…';
  tailscaleEnabling = true;
  void run('network', button, async () => {
    try {
      const result = await api('/setup/api/network/tailscale/funnel', { port: $('setup-port').value.trim() });
      tailscaleFunnelResult = result;
      if (result.ok && result.status) {
        tailscaleStatus = result.status;
        applyTailscaleAutofill();
      }
      renderWhere();
    } finally {
      tailscaleEnabling = false;
      button.textContent = label;
    }
  });
});
$('network-next').addEventListener('click', () =>
  run('network', $('network-next'), async () => {
    const payload = routeDrafts.buildPayload({
      where,
      port: $('setup-port').value.trim(),
      publicUrl: $('setup-public-url').value,
      trustedProxies: $('setup-trusted-proxies').value,
      allowLan: $('setup-allow-lan').checked,
    });
    await api('/setup/api/network', payload);
    await open('check');
  }),
);

// ----- 6. Check and finish -----

function renderChecks(checks) {
  $('check-running').hidden = true;
  $('check-list').hidden = false;
  $('check-list').replaceChildren(
    ...checks.map(check =>
      el(
        'li',
        { class: 'setup-check', 'data-status': check.status },
        icon(document, check.status === 'pass' ? 'check' : 'x'),
        el(
          'div',
          {},
          el('strong', {}, check.title),
          el('span', { class: check.id === 'storage' ? 'hint setup-path' : 'hint' }, check.detail),
        ),
      ),
    ),
  );
  const passing = checks.every(check => check.status === 'pass');
  $('check-again').hidden = passing;
  $('check-finish').disabled = !passing;
}
async function runChecks() {
  $('check-running').hidden = false;
  $('check-list').hidden = true;
  $('check-finish').disabled = true;
  $('check-again').hidden = true;
  $('check-conversion').hidden = true;
  $('check-discord').hidden = true;
  $('check-proxy-note').hidden = true;
  await run('check', $('check-again'), async () => {
    try {
      const [{ checks, conversion, discordRedirect, httpProxy }] = await Promise.all([
        api('/setup/api/check', {}),
        loadSharing(),
      ]);
      renderChecks(checks);
      $('check-conversion').textContent = conversion || '';
      $('check-conversion').hidden = !conversion;
      if (discordRedirect) {
        $('check-discord').querySelector('strong').textContent = discordRedirect;
        $('check-discord').hidden = false;
      }
      if (httpProxy) {
        $('check-proxy-note').textContent =
          httpProxy.route === 'tailscale'
            ? `uburoom will switch to proxy-only HTTP on ${httpProxy.host}:${httpProxy.port} after Finish. ` +
              `Make sure Tailscale Funnel (tailscale funnel --bg ${httpProxy.port}) or Tailscale Serve forwards HTTPS traffic ` +
              `to port ${httpProxy.port} before ${httpProxy.publicUrl} opens.`
            : `uburoom will switch to proxy-only HTTP on ${httpProxy.host}:${httpProxy.port} after Finish. ` +
              `Your Cloudflare Tunnel, Tailscale, or Caddy proxy must forward HTTPS traffic (with X-Forwarded-Proto: https) ` +
              `to port ${httpProxy.port} before ${httpProxy.publicUrl} opens.`;
        $('check-proxy-note').hidden = false;
      }
    } catch (error) {
      $('check-running').hidden = true;
      $('check-again').hidden = false;
      throw error;
    }
  });
}
let lastReadyResult;
async function probeReadyProxy() {
  const info = lastReadyResult;
  if (!info || info.listen !== 'http-proxy') return;
  const button = $('ready-retry');
  button.disabled = true;
  $('ready-proxy-status').textContent = `Checking whether your browser can reach ${info.publicUrl}…`;
  try {
    const res = await fetch(info.publicUrl + '/setup-readiness', {
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const readiness = await res.json();
    if (readiness?.ok !== true || readiness.service !== 'uburoom') {
      throw new Error('Expected a running uburoom');
    }
    $('ready-proxy-status').textContent = `Your browser reached uburoom through the proxy at ${info.publicUrl}.`;
    $('ready-proxy-guide').hidden = true;
    $('ready-open').textContent = 'Open uburoom';
  } catch {
    $('ready-proxy-status').textContent = `This browser could not verify uburoom at ${info.publicUrl} yet.`;
    $('ready-proxy-guide').textContent =
      info.route === 'tailscale'
        ? `Check that Tailscale Funnel is running on this computer (tailscale funnel --bg ${info.port}), ` +
          `then click Retry connection—or open ${info.publicUrl} and sign in normally once Funnel is live.`
        : `Check that your proxy forwards to port ${info.port} and sends X-Forwarded-Proto: https. ` +
          'Then click Retry connection.';
    $('ready-proxy-guide').hidden = false;
    $('ready-open').textContent = 'Open ' + info.publicUrl;
  } finally {
    button.disabled = false;
  }
}
$('ready-retry').addEventListener('click', () => void probeReadyProxy());
$('check-again').addEventListener('click', () => void runChecks());
$('check-finish').addEventListener('click', () => {
  const button = $('check-finish');
  button.setAttribute('aria-busy', 'true');
  button.textContent = 'Finishing…';
  void run('check', button, async () => {
    try {
      const result = await api('/setup/api/finish', {});
      lastReadyResult = result;
      $('ready-subtitle').textContent = result.defaultRoom
        ? 'Open uburoom to finish signing in and watch in the default room.'
        : 'Open uburoom to finish signing in and create a room.';
      $('ready-computer').hidden = result.where !== 'computer';
      $('ready-open').href = result.url;
      $('ready-open').textContent = 'Open uburoom';
      $('ready-local').hidden = !result.localUrl;
      if (result.localUrl) $('ready-local').href = result.localUrl;
      $('ready-wan-note').hidden = result.where !== 'internet';
      $('ready-proxy-box').hidden = result.listen !== 'http-proxy';
      $('ready-cert-note').hidden = result.listen === 'http-proxy';
      show('ready');
      if (result.listen === 'http-proxy') void probeReadyProxy();
    } catch (error) {
      if (error.body?.checks) renderChecks(error.body.checks);
      throw error;
    } finally {
      button.setAttribute('aria-busy', 'false');
      button.textContent = 'Finish setup';
    }
  });
});

// ----- Moving between steps -----

/** Shows a step with what the server holds for it. */
async function open(name) {
  stopPolls();
  if (name === 'sources') renderSources((await api('/setup/api/sources')).sources);
  if (name === 'access') await loadAccess();
  if (name === 'network') await loadNetwork();
  show(name);
  if (name === 'check') await runChecks();
}
for (const button of document.querySelectorAll('[data-go]'))
  button.addEventListener('click', () =>
    run(current, button.classList.contains('primary') ? button : undefined, () => open(button.dataset.go)),
  );

show('code', { focus: false });
window.addEventListener('hashchange', followSetupLink);
if (!followSetupLink()) $('setup-code').focus();
