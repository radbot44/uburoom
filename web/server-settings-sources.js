/* Server settings → Sources: the media sources this server offers. Owned by web/server-settings.js,
 * which gives it a panel. Like Accounts it saves at once rather than through the dialog's Save, but
 * what it saves is config.yaml, so changes apply after restarting uburoom. Adding a source walks its
 * type's setup steps on the server (/api/operator/sources/setup/step); tokens and keys never reach
 * this page. */
import * as uburoomControls from './watch-controls.js';
import * as uburoomIcons from './icons.js';
import * as uburoomPopover from './watch-popover.js';
import { createGrip, attachDragReorder } from './drag-reorder.js';
import { mountFolderBrowser } from './folder-browser.js';
import { mountUploadsSourceFields } from './uploads-source-fields.js';

const TYPE_LABEL = { plex: 'Plex', jellyfin: 'Jellyfin', folders: 'Folder', youtube: 'YouTube', uploads: 'Uploads' };
const TYPE_PICTURE = {
  plex: '/assets/plex-icon.png',
  jellyfin: '/assets/jellyfin-icon.svg',
  youtube: '/assets/youtube-icon.svg',
};
const ADD_LABEL = {
  plex: 'Add Plex',
  jellyfin: 'Add Jellyfin',
  folders: 'Add a folder',
  youtube: 'Enable YouTube',
  uploads: 'Enable Uploads & web links',
};
const SINGLETON_TYPES = new Set(['youtube', 'uploads']);
const POLL_MS = 2000,
  POLL_LIMIT = 150;
const STEP_TIMEOUT = 25000;

// Opening an editor alone is safe to dismiss. A folder picker and unfinished
// sign-in steps also carry work that closing the dialog would abandon.
export function hasSourceChanges(view) {
  if (view.name === 'add' && (view.ready || view.server || view.account || view.phase === 'waiting')) return true;
  if (view.name === 'edit' && view.source.folders) {
    return (
      view.picking !== undefined ||
      view.sourceName !== view.source.name ||
      JSON.stringify(view.libraries) !== JSON.stringify(view.source.folders)
    );
  }
  return view.modified?.() ?? false;
}

/**
 * @param {HTMLElement} panel
 * @param {{request: (path: string, data?: any, options?: any) => Promise<any>,
 *   onSaved?: (revision: string, pending: boolean) => void, onWriting?: (writing: boolean) => void,
 *   onPendingChange?: (pending: boolean) => void, canWrite?: () => boolean,
 *   onViewChange: (list: boolean) => void, onPreview: (value: any) => void}} services
 */
export function mount(panel, { request, onSaved, onWriting, onPendingChange, canWrite, onPreview, onViewChange }) {
  const doc = panel.ownerDocument;
  const node = (tag, parent, text, style) => {
    const value = doc.createElement(tag);
    if (text) value.textContent = text;
    if (style) value.className = style;
    parent?.append(value);
    return value;
  };
  const button = (parent, label, style, action) => {
    const value = node('button', parent, label, style);
    value.type = 'button';
    if (action) value.addEventListener('click', action);
    return value;
  };
  const typeIcon = (parent, type) => {
    const holder = node('span', parent, null, 'server-source-icon');
    if (TYPE_PICTURE[type]) {
      const image = node('img', holder);
      Object.assign(image, {
        src: TYPE_PICTURE[type],
        alt: '',
        width: 28,
        height: 28,
      });
    } else holder.append(uburoomIcons.icon(doc, type === 'uploads' ? 'upload' : 'folder'));
    return holder;
  };
  const status = node('p', panel, null, 'hint server-settings-status');
  status.id = 'server-sources-status';
  status.setAttribute('role', 'status');
  const error = node('p', panel, null, 'server-settings-error');
  error.id = 'server-sources-error';
  error.setAttribute('role', 'alert');
  const body = node('div', panel, null, 'server-sources');
  body.id = 'server-sources-body';

  let generation = 0,
    busy = false,
    writeGeneration,
    revision,
    sources = [],
    removed = [],
    types = [],
    memberSources = [],
    activeBrowser = null,
    previewDraft,
    view = { name: 'list' };
  /** @type {Map<string, any>} Each source's status and libraries, as the server last told them. */
  const details = new Map();
  function updatePreview() {
    const change = previewDraft?.();
    const currentDetails = new Map(details);
    let catalog = revision ? sources : undefined;
    if (change) {
      catalog = change.existing
        ? sources.flatMap(source => (source.id !== change.id ? [source] : change.source ? [change.source] : []))
        : [...sources, change.source];
      if (change.libraries) currentDetails.set(change.id, { libraries: change.libraries });
    }
    onPreview?.({
      sources: catalog,
      details: currentDetails,
      change,
      memberSources,
    });
  }
  function previewEdit(source, fields) {
    previewDraft = () => ({ id: source.id, existing: true, source: { ...source, ...fields() } });
  }
  body.addEventListener('input', updatePreview);
  body.addEventListener('change', updatePreview);

  function setBusy(value) {
    busy = value;
    for (const control of body.querySelectorAll('input,button,select')) {
      control.disabled =
        (busy && (control.dataset.keep !== 'true' || writeGeneration !== undefined)) ||
        control.dataset.blocked === 'true';
    }
    panel.setAttribute('aria-busy', String(busy));
  }
  /** Runs one request for the current view; a newer view or a closed dialog discards its answer. */
  async function act(work, { keepError = false } = {}) {
    if (busy) return;
    const id = generation;
    setBusy(true);
    if (!keepError) error.textContent = '';
    try {
      await work(() => id === generation);
    } catch (failure) {
      if (id === generation) error.textContent = failure.message || 'Media source request failed';
    } finally {
      if (id === writeGeneration) {
        writeGeneration = undefined;
        onWriting?.(false);
      }
      if (id === generation) setBusy(false);
    }
  }
  function writeSources(data) {
    if (canWrite && !canWrite()) throw new Error('Wait for Server settings to finish saving, then try again.');
    writeGeneration = generation;
    setBusy(true);
    onWriting?.(true);
    return request('/api/operator/sources', data);
  }
  const step = (flow, name, data = {}) =>
    request('/api/operator/sources/setup/step', { flow, step: name, ...data }, { timeoutMs: STEP_TIMEOUT });
  function accept(result, saved = false) {
    revision = result.revision;
    sources = result.sources;
    memberSources = result.memberSources || [];
    removed = result.removed || [];
    types = result.types || types;
    const pending = Boolean(result.restartPending);
    onPendingChange?.(pending);
    if (saved) onSaved?.(result.revision, pending);
  }
  function destroyBrowser() {
    activeBrowser?.destroy();
    activeBrowser = null;
  }
  function show(next) {
    destroyBrowser();
    generation++;
    busy = false;
    view = next;
    error.textContent = '';
    render();
  }
  // Keep the original values on the editor, not on its short-lived controls.
  // Changing delivery mode or picking a folder rebuilds those controls.
  function trackDraft(read) {
    view.initial ??= JSON.stringify(read());
    view.modified = () => JSON.stringify(read()) !== view.initial;
  }
  const sourceLabel = source => source.name || source.id;

  // ----- List -----
  function libraryCount(source) {
    const known = details.get(source.id);
    if (!known) return 'Checking…';
    if (source.type === 'folders' || source.type === 'youtube' || source.type === 'uploads') return source.address;
    if (!known.libraries) return 'Libraries unknown';
    const total = known.libraries.length,
      on = known.libraries.filter(library => library.offered).length;
    return `${on} of ${total} ${total === 1 ? 'library' : 'libraries'}`;
  }
  function sourceSummary(source) {
    if (source.type === 'folders') {
      const hasUploads = Array.isArray(source.folders) && source.folders.some(f => f.upload?.enabled);
      return `${TYPE_LABEL.folders} · ${source.address}${hasUploads ? ' · uploads on' : ''}`;
    }
    if (source.type === 'uploads') {
      const s = source.settings || {};
      const caps = [];
      if (s.files?.enabled) caps.push('Files');
      if (s.room?.enabled) caps.push('room uploads');
      if (s.web_links?.enabled) caps.push('web links');
      return `${TYPE_LABEL.uploads} · ${caps.length ? caps.join(', ') : 'Saved videos only'}`;
    }
    if (source.type === 'youtube') {
      return `${TYPE_LABEL.youtube} · ${source.address}`;
    }
    return TYPE_LABEL[source.type] + ' · ' + libraryCount(source);
  }
  function updateWarning(button, source) {
    const status = details.get(source.id)?.status;
    // Visibility retains the same action row width while checks finish out of order.
    if (status && status.status !== 'pass' && status.message) {
      button.setAttribute('aria-label', sourceLabel(source) + ' warning: ' + status.message);
    } else button.removeAttribute('aria-label');
  }
  function renderList() {
    if (!sources.length)
      node('p', body, 'No media sources yet. Add at least one so people have something to watch.', 'hint');
    const list = node('ul', body, null, 'server-sources-list');
    list.id = 'server-sources-list';
    for (const source of sources) {
      const row = node('li', list, null, 'server-source-row');
      row.dataset.source = source.id;
      if (sources.length > 1) {
        row.append(createGrip(doc, 'Reorder ' + sourceLabel(source)));
      }
      typeIcon(row, source.type);
      const who = node('div', row, null, 'server-account-who');
      const titleRow = node('div', who, null, 'server-source-title-row');
      node('strong', titleRow, sourceLabel(source), 'server-source-name');
      if (source.pending) node('span', titleRow, 'Pending', 'server-source-pending');
      const line = node('span', who, null, 'hint server-source-summary');
      // Size the checking state for the eventual count, including its failure variant.
      if (source.type === 'plex' || source.type === 'jellyfin') {
        const reserve = node('span', line, TYPE_LABEL[source.type] + ' · Libraries unknown');
        reserve.setAttribute('aria-hidden', 'true');
      }
      node('span', line, sourceSummary(source));
      const actions = node('div', row, null, 'server-account-actions');
      let tooltip;
      const warning = button(actions, null, 'icon-button server-source-warning', () => {
        const message = details.get(source.id)?.status.message;
        if (message) tooltip = uburoomPopover.show(warning, { text: message, state: 'tooltip', duration: 0 });
      });
      warning.addEventListener('blur', () => tooltip?.dismiss());
      warning.append(uburoomIcons.icon(doc, 'alert-triangle'));
      updateWarning(warning, source);
      const edit = button(actions, 'Edit', 'quiet', () => editSource(source));
      edit.setAttribute('aria-label', 'Edit ' + sourceLabel(source));
      const remove = uburoomControls.button(doc, {
        label: 'Remove ' + sourceLabel(source),
        icon: 'trash',
        iconOnly: true,
        action: () => show({ name: 'remove', source }),
      });
      actions.append(remove);
    }
    if (sources.length > 1) {
      attachDragReorder(list, {
        itemSelector: '.server-source-row',
        disabled: () => busy,
        onReorder: (_from, _to, items) => {
          const ids = items.map(item => item.dataset.source);
          const previous = [...sources];
          const byId = new Map(sources.map(entry => [entry.id, entry]));
          sources = ids.map(id => byId.get(id)).filter(Boolean);
          void act(async current => {
            try {
              const result = await writeSources({ revision, action: 'reorder', ids });
              if (!current()) return;
              accept(result, true);
              status.textContent = '';
              render();
              checkAll();
            } catch (failure) {
              if (current()) {
                sources = previous;
                render();
              }
              throw failure;
            }
          });
        },
      });
    }
    if (removed.length)
      node(
        'p',
        body,
        'Removed (until restart): ' + removed.map(source => source.name || source.id).join(', '),
        'hint server-sources-removed',
      );
    const repeatable = types.filter(type => !SINGLETON_TYPES.has(type));
    const singletons = types.filter(type => SINGLETON_TYPES.has(type) && !sources.some(source => source.type === type));
    if (repeatable.length) {
      const add = node('div', body, null, 'server-sources-add');
      add.setAttribute('role', 'group');
      add.setAttribute('aria-label', 'Add a media library');
      for (const type of repeatable) {
        const control = button(add, null, 'quiet server-source-type', () => startAdd(type));
        control.id = 'server-source-add-' + type;
        typeIcon(control, type);
        node('span', control, ADD_LABEL[type]);
      }
    }
    if (singletons.length) {
      const capWrap = node('div', body, null, 'server-sources-capabilities');
      node('span', capWrap, 'Built-in features', 'hint');
      const capAdd = node('div', capWrap, null, 'server-sources-add');
      capAdd.setAttribute('role', 'group');
      capAdd.setAttribute('aria-label', 'Enable built-in media features');
      for (const type of singletons) {
        const control = button(capAdd, null, 'quiet server-source-type', () => startAdd(type));
        control.id = 'server-source-add-' + type;
        typeIcon(control, type);
        node('span', control, ADD_LABEL[type]);
      }
    }
  }
  /** Reads every source's status and libraries, updating rows in place as answers arrive. */
  function checkAll() {
    const checkedSources = sources;
    for (const source of sources)
      request('/api/operator/sources/details?id=' + encodeURIComponent(source.id), undefined, {
        timeoutMs: STEP_TIMEOUT,
      })
        .then(
          result => result,
          failure => ({ status: { status: 'warn', message: failure.message || 'Could not check this source' } }),
        )
        .then(result => {
          if (sources !== checkedSources) return;
          details.set(source.id, result);
          updatePreview();
          if (view.name === 'edit' && view.source.id === source.id) view.updateLibraries?.(result);
          const row = body.querySelector(`[data-source="${CSS.escape(source.id)}"]`);
          if (!row || view.name !== 'list') return;
          const summary = row.querySelector('.server-source-summary').lastElementChild;
          const text = sourceSummary(source);
          if (summary.textContent !== text) summary.textContent = text;
          updateWarning(row.querySelector('.server-source-warning'), source);
        });
  }

  // ----- Libraries fieldset (edit and add) -----
  function librariesField(parent, libraries, offered, all = false) {
    const set = node('fieldset', parent, null, 'server-source-libraries');
    node('legend', set, 'Libraries to offer');
    const label = node('label', set, null, 'form-checkbox');
    const every = node('input', label);
    every.type = 'checkbox';
    every.checked = all;
    node('span', label, 'All current and future libraries');
    const list = node('div', set, null, 'server-source-library-list');
    const update = () => {
      list.hidden = every.checked;
      list.inert = every.checked;
    };
    every.addEventListener('change', update);
    update();
    for (const library of libraries) {
      const item = node('div', list, null, 'server-source-library-row');
      if (libraries.length > 1) item.append(createGrip(doc, 'Reorder ' + library.name));
      const row = node('label', item, null, 'form-checkbox');
      const input = node('input', row);
      input.type = 'checkbox';
      input.value = library.id;
      input.checked = offered(library);
      node('span', row, library.name);
      if (library.count !== undefined) node('span', row, library.count.toLocaleString(), 'hint');
    }
    if (libraries.length > 1) {
      attachDragReorder(list, {
        itemSelector: '.server-source-library-row',
        disabled: () => busy,
        onReorder: updatePreview,
      });
    }
    if (!libraries.length) node('p', set, 'This server has no movie or show libraries.', 'hint');
    return () => (every.checked ? null : [...list.querySelectorAll('input:checked')].map(box => box.value));
  }
  function nameField(parent, value, placeholder) {
    const wrapper = node('label', parent, null, 'server-settings-field');
    node('span', wrapper, 'Name');
    const input = node('input', wrapper);
    Object.assign(input, { type: 'text', id: 'server-source-name', maxLength: 60, autocomplete: 'off', value });
    if (placeholder) input.placeholder = placeholder;
    return input;
  }
  /** Cancel, back to the list, and the view's own action when it has one. */
  function inlineActions(parent, primary, onPrimary, style = 'primary') {
    const row = node('div', parent, null, 'server-source-actions');
    const cancel = button(row, 'Cancel', 'quiet', () => {
      if (writeGeneration !== undefined) return;
      void closeFlow();
      show({ name: 'list' });
      checkAll();
    });
    cancel.id = 'server-source-cancel';
    // Cancel stays usable while a sign-in waits; leaving the view ends that wait.
    cancel.dataset.keep = 'true';
    if (!primary) return undefined;
    const go = button(row, primary, style, onPrimary);
    go.id = 'server-source-confirm';
    return go;
  }

  // ----- Edit -----
  function editSource(source) {
    show({ name: 'edit', source });
  }
  function youtubeFormFields(parent, draft, { editing = false, source = null } = {}) {
    trackDraft(() => [
      draft.sourceName,
      draft.delivery,
      draft.maxCacheGb,
      draft.ytDlp,
      draft.cacheDirectory,
      draft.cookiesFile,
      draft.poTokenUrl,
      Boolean(draft.apiKey),
      draft.clearApiKey,
    ]);
    const name = nameField(parent, draft.sourceName ?? '', 'YouTube');
    name.addEventListener('input', () => (draft.sourceName = name.value));

    const mode = draft.delivery || 'auto';
    if (draft.probe && mode !== 'embed') {
      node(
        'p',
        parent,
        draft.probe.ok
          ? `Detected yt-dlp ${draft.probe.ytdlp}` +
              (draft.probe.ffmpeg
                ? ' · FFmpeg ready for high-bitrate downloads.'
                : ' · FFmpeg not found (will use single-stream MP4 fallback).')
          : mode === 'auto'
            ? 'yt-dlp was not found on PATH — Auto mode will use IFrame embed playback until yt-dlp is installed.'
            : draft.probe.error || 'yt-dlp was not found on PATH.',
        draft.probe.ok || mode === 'auto' ? 'hint' : 'server-source-problem',
      );
    }

    const deliverySet = node('fieldset', parent, null, 'server-source-servers');
    node('legend', deliverySet, 'Delivery mode');
    for (const [value, title, hint] of [
      [
        'auto',
        'Auto — yt-dlp cache with IFrame fallback (recommended)',
        'Uses built-in yt-dlp cache for full sync and Web Audio, and falls back to YouTube’s IFrame player if yt-dlp fails or isn’t installed.',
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
    ]) {
      const row = node('label', deliverySet, null, 'server-source-server');
      const radio = node('input', row);
      Object.assign(radio, {
        type: 'radio',
        name: 'youtube-delivery',
        value,
        checked: mode === value,
      });
      radio.addEventListener('change', () => {
        draft.delivery = value;
        render();
      });
      const text = node('span', row, null, 'server-account-who');
      node('strong', text, title);
      node('span', text, hint, 'hint');
    }

    const field = (target, label, type, id, value, placeholder, onInput, extraHint, autocomplete = 'off') => {
      const wrapper = node('label', target, null, 'server-settings-field');
      node('span', wrapper, label);
      const input = node('input', wrapper);
      Object.assign(input, { type, id, autocomplete, value: value ?? '' });
      if (placeholder) input.placeholder = placeholder;
      input.addEventListener('input', () => onInput(input.value));
      if (extraHint) node('span', wrapper, extraHint, 'hint');
      return input;
    };

    const usesCache = mode === 'auto' || mode === 'ytdlp';
    if (usesCache) {
      const limitInput = field(
        parent,
        'Cache limit (GB)',
        'number',
        'server-youtube-max-cache-gb',
        draft.maxCacheGb ?? '20',
        '20',
        v => (draft.maxCacheGb = v),
        'Oldest downloaded videos are evicted automatically above this disk limit.',
      );
      limitInput.min = '0.1';
      limitInput.max = '2000';
      limitInput.step = '0.5';
    }

    field(
      parent,
      'YouTube Data API v3 key (optional)',
      'password',
      'server-youtube-api-key',
      draft.apiKey,
      editing && source?.hasApiKey ? 'Saved — leave blank to keep existing' : 'AIza...',
      v => (draft.apiKey = v),
      mode === 'embed'
        ? 'Optional: enables playlists and upfront duration/embeddable checks. Without a key, single videos use YouTube oEmbed.'
        : 'Optional: fast metadata & playlist lookup without spawning yt-dlp.',
      'new-password',
    );
    if (editing && source?.hasApiKey) {
      const clearKeyRow = node('label', parent, null, 'form-checkbox');
      const box = node('input', clearKeyRow);
      box.type = 'checkbox';
      box.checked = !!draft.clearApiKey;
      box.addEventListener('change', () => (draft.clearApiKey = box.checked));
      node('span', clearKeyRow, 'Remove saved API key');
    }

    if (usesCache) {
      const advanced = node('details', parent, null, 'server-source-advanced');
      advanced.open = !!draft.advancedOpen;
      advanced.addEventListener('toggle', () => (draft.advancedOpen = advanced.open));
      node('summary', advanced, 'Advanced options');
      const inner = node('div', advanced, null, 'server-source-advanced-body');
      field(
        inner,
        'yt-dlp executable (optional)',
        'text',
        'server-youtube-ytdlp',
        draft.ytDlp,
        'Searches PATH when blank',
        v => (draft.ytDlp = v),
      );
      field(
        inner,
        'Cache directory (optional)',
        'text',
        'server-youtube-cache-dir',
        draft.cacheDirectory,
        'Defaults to data/youtube-cache',
        v => (draft.cacheDirectory = v),
      );
      field(
        inner,
        'Cookies file (optional)',
        'text',
        'server-youtube-cookies-file',
        draft.cookiesFile,
        'Path to Netscape cookies.txt',
        v => (draft.cookiesFile = v),
      );
      field(
        inner,
        'PO token provider URL (optional)',
        'url',
        'server-youtube-po-token-url',
        draft.poTokenUrl,
        'http://127.0.0.1:4416',
        v => (draft.poTokenUrl = v),
      );
    }
  }
  function renderEditYouTube(state) {
    const { source } = state;
    state.sourceName ??= source.name;
    state.delivery ??= source.delivery || 'auto';
    state.maxCacheGb ??= String(source.maxCacheGb ?? 20);
    state.ytDlp ??= source.ytDlp || '';
    state.cacheDirectory ??= source.cacheDirectory || '';
    state.cookiesFile ??= source.cookiesFile || '';
    state.poTokenUrl ??= source.poTokenUrl || '';
    state.apiKey ??= '';
    state.clearApiKey ??= false;
    node('h3', body, 'Edit ' + sourceLabel(source));
    youtubeFormFields(body, state, { editing: true, source });
    previewEdit(source, () => ({ name: state.sourceName?.trim() || source.id }));
    inlineActions(body, 'Save source', () =>
      act(async current => {
        const result = await writeSources({
          revision,
          action: 'update',
          id: source.id,
          name: state.sourceName,
          settings: {
            delivery: state.delivery,
            maxCacheGb: state.maxCacheGb === '' ? 20 : Number(state.maxCacheGb),
            ytDlp: state.ytDlp,
            cacheDirectory: state.cacheDirectory,
            cookiesFile: state.cookiesFile,
            poTokenUrl: state.poTokenUrl,
            ...(state.apiKey ? { apiKey: state.apiKey } : {}),
            ...(state.clearApiKey ? { clearApiKey: true } : {}),
          },
        });
        if (!current()) return;
        accept(result, true);
        details.clear();
        status.textContent = '';
        show({ name: 'list' });
        checkAll();
      }),
    );
  }
  function renderEdit({ source }) {
    if (source.folders) return renderEditFolders(view);
    if (source.type === 'youtube') return renderEditYouTube(view);
    if (source.type === 'uploads') return renderUploads(source);
    node('h3', body, 'Edit ' + sourceLabel(source));
    const name = nameField(body, source.name, source.id);
    node('p', body, TYPE_LABEL[source.type] + ' at ' + source.address, 'hint');
    let chosen, initialLibraries;
    view.modified = () => name.value !== source.name || (!!chosen && JSON.stringify(chosen()) !== initialLibraries);
    const fields = node('div', body);
    let listed;
    previewDraft = () => {
      const offered = chosen ? chosen() : source.offered;
      return {
        id: source.id,
        existing: true,
        source: { ...source, name: name.value.trim() || source.id, offered },
        libraries: listed?.map(library => ({ ...library, offered: offered === null || offered.includes(library.id) })),
      };
    };
    inlineActions(body, 'Save source', () =>
      act(async current => {
        const result = await writeSources({
          revision,
          action: 'update',
          id: source.id,
          name: name.value,
          ...(chosen ? { libraries: chosen() } : {}),
        });
        if (!current()) return;
        accept(result, true);
        details.clear();
        status.textContent = '';
        show({ name: 'list' });
        checkAll();
      }),
    );
    if (source.selectLibraries) {
      view.updateLibraries = known => {
        if (chosen) return;
        fields.replaceChildren();
        listed = known?.libraries;
        if (listed) {
          chosen = librariesField(fields, listed, library => library.offered, source.offered === null);
          initialLibraries = JSON.stringify(chosen());
        } else node('p', fields, known ? 'Library names unavailable.' : 'Reading libraries…', 'hint');
        updatePreview();
      };
      view.updateLibraries(details.get(source.id));
    }
  }

  // ----- Edit a folders source: its libraries, each with a name, Movies or Shows and its folders -----
  /** Opens the folder browser to pick a folder for library `index`, or for a new library ('new'). */
  function pickFolder(index) {
    destroyBrowser();
    view.picking = index;
    void act(async current => {
      if (!view.flow) view.flow = (await request('/api/operator/sources/setup', { type: 'folders' })).flow;
      if (!current()) return;
      view.listing = await step(view.flow, 'browse', { path: view.listing?.path || '' });
      if (current()) render();
    });
    render();
  }
  function renderPicker(libraries) {
    const forNew = view.picking === 'new';
    node(
      'h3',
      body,
      forNew ? 'Add a library: choose its first folder' : 'Add a folder to ' + libraries[view.picking].name,
    );
    const host = node('div', body);
    const row = node('div', body, null, 'server-source-actions');
    const back = button(row, 'Back', 'quiet', () => {
      destroyBrowser();
      view.picking = undefined;
      render();
    });
    back.id = 'server-source-back';
    back.dataset.keep = 'true';
    let use;
    const syncUse = () => {
      if (!use) return;
      const canUse = Boolean(activeBrowser?.getPath());
      use.dataset.blocked = canUse ? '' : 'true';
      use.disabled = busy || !canUse;
    };
    use = button(row, 'Use this folder', 'primary', () => {
      const targetPath = activeBrowser?.getPath();
      if (!targetPath) return;
      if (activeBrowser.isValid()) {
        const at = targetPath;
        if (forNew) libraries.push({ name: folderName(at), type: 'movies', paths: [at] });
        else if (!libraries[view.picking].paths.includes(at)) libraries[view.picking].paths.push(at);
        destroyBrowser();
        view.picking = undefined;
        render();
        return;
      }
      void act(async current => {
        const checked = await step(view.flow, 'browse', { path: targetPath });
        if (!current()) return;
        const at = checked.path;
        view.listing = checked;
        if (forNew) libraries.push({ name: folderName(at), type: 'movies', paths: [at] });
        else if (!libraries[view.picking].paths.includes(at)) libraries[view.picking].paths.push(at);
        destroyBrowser();
        view.picking = undefined;
        render();
      });
    });
    use.id = 'server-source-use-folder';
    if (!view.listing) {
      node('p', host, 'Reading folders…', 'hint');
      use.dataset.blocked = 'true';
    } else {
      activeBrowser = mountFolderBrowser(host, {
        browse: path => step(view.flow, 'browse', { path }),
        initialPath: view.listing.path || '',
        initialListing: view.listing,
        inputId: 'server-source-path',
        onSelect: ({ listing }) => {
          if (listing) view.listing = listing;
          syncUse();
        },
        onError: msg => {
          error.textContent = msg;
        },
      });
      syncUse();
    }
  }
  function renderEditFolders(state) {
    const { source } = state;
    state.libraries ||= source.folders.map(library => ({
      ...library,
      paths: [...library.paths],
    }));
    const libraries = state.libraries;
    previewEdit(source, () => ({ name: state.sourceName?.trim() || source.id, folders: state.libraries }));
    if (state.picking !== undefined) return renderPicker(libraries);
    node('h3', body, 'Edit ' + sourceLabel(source));
    state.sourceName ??= source.name;
    const name = nameField(body, state.sourceName, source.id);
    name.addEventListener('input', () => (state.sourceName = name.value));
    const librariesWrap = node('div', body, null, 'server-source-libraries-wrap');
    libraries.forEach((library, index) => {
      const box = node('fieldset', librariesWrap, null, 'server-source-libraries server-source-library');
      box.dataset.library = library.id || 'new-' + index;
      box.dataset.libraryIndex = String(index);
      node('legend', box, library.id ? 'Library' : 'New library');
      const head = node('div', box, null, 'server-source-library-head');
      if (libraries.length > 1) {
        const libGrip = createGrip(doc, 'Reorder library ' + (library.name || index + 1));
        libGrip.classList.add('server-source-library-grip');
        head.append(libGrip);
      }
      const field = node('label', head, null, 'server-settings-field');
      node('span', field, 'Name');
      const input = node('input', field);
      Object.assign(input, { type: 'text', maxLength: 100, autocomplete: 'off', value: library.name });
      input.addEventListener('input', () => (library.name = input.value));
      kindPicker(head, null, library.type, value => {
        library.type = value;
      }).setAttribute('aria-label', 'What ' + (library.name || 'this library') + ' contains');
      const remove = uburoomControls.button(doc, {
        label: 'Remove library ' + library.name,
        icon: 'trash',
        iconOnly: true,
        action: () => {
          libraries.splice(index, 1);
          render();
        },
      });
      head.append(remove);
      if (libraries.length === 1) {
        remove.dataset.blocked = 'true';
        remove.title = 'A source keeps at least one library; remove the whole source instead';
      }
      const list = node('ul', box, null, 'server-source-paths');
      list.setAttribute('aria-label', 'Folders in ' + (library.name || 'this library'));
      library.paths.forEach((at, at_index) => {
        const item = node('li', list);
        item.dataset.path = at;
        if (library.paths.length > 1) {
          const pathGrip = createGrip(doc, 'Reorder folder ' + at);
          pathGrip.classList.add('server-source-path-grip');
          item.append(pathGrip);
        }
        item.append(uburoomIcons.icon(doc, 'folder'));
        node('span', item, at, 'server-source-path-text');
        const drop = uburoomControls.button(doc, {
          label: 'Remove folder ' + at,
          icon: 'x',
          iconOnly: true,
          action: () => {
            library.paths.splice(at_index, 1);
            render();
          },
        });
        if (library.paths.length === 1) {
          drop.dataset.blocked = 'true';
          drop.title = 'A library keeps at least one folder';
        }
        item.append(drop);
      });
      if (library.paths.length > 1) {
        attachDragReorder(list, {
          itemSelector: 'li',
          handleSelector: '.server-source-path-grip',
          disabled: () => busy,
          onReorder: (_from, _to, items) => {
            library.paths = items.map(el => el.dataset.path);
          },
        });
      }
      button(box, 'Add a folder', 'quiet', () => pickFolder(index)).classList.add('server-source-add-path');
    });
    if (libraries.length > 1) {
      attachDragReorder(librariesWrap, {
        itemSelector: '.server-source-library',
        handleSelector: '.server-source-library-grip',
        disabled: () => busy,
        onReorder: (_from, _to, items) => {
          const ordered = items.map(el => libraries[Number(el.dataset.libraryIndex)]);
          state.libraries = ordered;
          items.forEach((el, idx) => (el.dataset.libraryIndex = String(idx)));
          updatePreview();
        },
      });
    }
    const addLibrary = button(body, 'Add a library', 'quiet server-source-add-library', () => pickFolder('new'));
    addLibrary.id = 'server-source-add-library';
    inlineActions(body, 'Save source', () =>
      act(async current => {
        const result = await writeSources({
          revision,
          action: 'update',
          id: source.id,
          name: state.sourceName,
          settings: {
            libraries: state.libraries.map(library => {
              return {
                ...(library.id ? { id: library.id } : {}),
                name: library.name,
                type: library.type,
                paths: library.paths,
              };
            }),
          },
        });
        if (!current()) return;
        accept(result, true);
        details.clear();
        status.textContent = '';
        show({ name: 'list' });
        checkAll();
      }),
    );
  }

  // ----- Remove -----
  function renderRemove({ source }) {
    const box = node('div', body, null, 'server-source-confirm');
    node('h3', box, 'Remove ' + sourceLabel(source) + '?');
    if (source.operatorSignInRisk)
      node(
        'p',
        box,
        'This may remove a server owner’s last sign-in after restart. Before removing it, sign in another way in a private window and confirm Server settings opens. If you lose access, restore the saved configuration backup on the host and restart.',
      );
    node(
      'p',
      box,
      'After a restart its libraries are no longer offered. Queue history and resume positions from it are kept, and come back if you add ' +
        (source.type === 'folders' ? 'this folder again with the same name.' : 'this server again.'),
    );
    inlineActions(
      box,
      'Remove',
      () =>
        act(async current => {
          const result = await writeSources({ revision, action: 'remove', id: source.id });
          if (!current()) return;
          accept(result, true);
          status.textContent = result.recoveryBackup
            ? 'Removed. Before restarting, verify another operator sign-in. To recover, restore the configuration from ' +
              result.recoveryBackup +
              '.'
            : '';
          show({ name: 'list' });
          checkAll();
        }),
      'danger-button',
    );
  }

  // ----- Add -----
  async function closeFlow() {
    if (view.popup && !view.popup.closed) view.popup.close();
  }
  function startAdd(type) {
    show({ name: 'add', type, phase: 'start' });
    void act(async current => {
      const { flow } = await request('/api/operator/sources/setup', { type });
      if (!current()) return;
      view.flow = flow;
      if (type === 'jellyfin') {
        view.phase = 'finding';
        render();
        setBusy(true);
        const found = await step(flow, 'discover');
        if (!current()) return;
        view.servers = found.servers;
        view.phase = 'server';
      } else if (type === 'folders') {
        view.listing = await step(flow, 'browse', { path: '' });
        if (!current()) return;
      } else if (type === 'youtube') {
        view.delivery = 'auto';
        view.maxCacheGb = '20';
        view.ytDlp = '';
        view.cacheDirectory = '';
        view.cookiesFile = '';
        view.poTokenUrl = '';
        view.apiKey = '';
        view.sourceName = 'YouTube';
        view.probe = await step(flow, 'probe').catch(() => null);
        if (!current()) return;
        view.phase = 'configure';
      }
      render();
    });
  }
  /** The libraries step every add flow ends with (folders skip it). */
  function renderReady(parent, label) {
    const name = nameField(parent, '', view.ready.name);
    node('p', parent, view.ready.address, 'hint');
    const chosen = librariesField(parent, view.ready.libraries, () => true);
    let allowMembers;
    if (view.type === 'plex' || view.type === 'jellyfin') {
      const row = node('label', parent, null, 'form-checkbox');
      allowMembers = node('input', row);
      allowMembers.type = 'checkbox';
      allowMembers.id = 'server-source-allow-members';
      node(
        'span',
        row,
        view.type === 'plex'
          ? 'Allow people with access to this Plex server to sign in'
          : 'Allow users of this Jellyfin server to sign in',
      );
    }
    previewDraft = () => {
      const offered = chosen();
      const id = '@new';
      return {
        id,
        source: { id, name: name.value.trim() || name.placeholder, selectLibraries: true, offered },
        allowMembers: allowMembers?.checked,
        libraries: view.ready.libraries.map(library => ({
          ...library,
          offered: offered === null || offered.includes(library.id),
        })),
      };
    };
    inlineActions(parent, label, () =>
      act(current => add(current, name.value, chosen(), allowMembers ? allowMembers.checked : false)),
    );
  }
  /** Saves the ready flow as a new source, then shows the list. */
  async function add(current, name, libraries, allowMembers = false) {
    const result = await writeSources({
      revision,
      action: 'add',
      flow: view.flow,
      name,
      libraries,
      ...(allowMembers ? { allowMembers: true } : {}),
    });
    if (!current()) return;
    accept(result, true);
    details.clear();
    status.textContent = '';
    void closeFlow();
    show({ name: 'list' });
    checkAll();
  }
  function radioList(parent, legend, items, chosen, onChoose) {
    const set = node('fieldset', parent, null, 'server-source-servers');
    set.setAttribute('aria-label', legend);
    for (const item of items) {
      const row = node('label', set, null, 'server-source-server');
      const input = node('input', row);
      Object.assign(input, {
        type: 'radio',
        name: 'server-source-server',
        value: item.id,
        checked: item.id === chosen,
      });
      if (item.reachable === false) {
        input.disabled = true;
        input.dataset.blocked = 'true';
        row.setAttribute('aria-disabled', 'true');
      }
      input.addEventListener('change', () => onChoose(item));
      const text = node('span', row, null, 'server-account-who');
      node('strong', text, item.name);
      node('span', text, item.reachable === false ? item.reason : item.address, 'hint');
    }
    return set;
  }
  function manualAddress(parent, label, placeholder, onTest) {
    const details = node('details', parent, null, 'server-source-manual');
    node('summary', details, 'Enter an address instead');
    const row = node('div', details, null, 'server-account-link-row');
    const input = node('input', row);
    Object.assign(input, {
      type: 'text',
      placeholder,
      id: 'server-source-address',
      autocomplete: 'off',
      spellcheck: false,
    });
    input.setAttribute('aria-label', label);
    button(row, 'Test', 'quiet', () => onTest(input.value));
    return details;
  }

  // Plex: PIN sign-in in its own window, then servers, then libraries.
  function signInPlex() {
    // Opened in the click so the browser allows it; pointed at plex.tv once the server has a PIN.
    const popup = window.open('', 'uburoom-plex-source', 'popup,width=600,height=720');
    view.popup = popup;
    void act(async current => {
      const started = await step(view.flow, 'start');
      if (!current()) return;
      if (popup && !popup.closed) popup.location.href = started.url;
      view.signInUrl = started.url;
      view.phase = 'waiting';
      render();
      setBusy(true);
      for (let tries = 0; tries < POLL_LIMIT; tries++) {
        const answer = await step(view.flow, 'servers');
        if (!current()) return;
        if (!answer.waiting) {
          void closeFlow();
          view.account = answer.account;
          view.servers = answer.servers;
          view.phase = 'servers';
          render();
          return;
        }
        await new Promise(resolve => setTimeout(resolve, POLL_MS));
        if (!current()) return;
      }
      throw new Error('Plex sign-in timed out; start again');
    });
  }
  async function checkPlex({ server, url }) {
    if (busy) return;
    const picker = view;
    const focus = doc.activeElement;
    picker.manualOpen = body.querySelector('.server-source-manual').open;
    picker.manualUrl = body.querySelector('#server-source-address').value;
    await act(async current => {
      picker.ready = undefined;
      picker.retryServer = undefined;
      try {
        if (url !== undefined) {
          ({ server } = await step(picker.flow, 'address', { url }));
          if (!current()) return;
          picker.servers = [...picker.servers.filter(item => item.id !== server.id), server];
        }
        picker.server = server.id;
        const ready = await step(picker.flow, 'choose', { server: server.id });
        if (current()) picker.ready = ready;
      } catch (error) {
        if (current() && url === undefined) picker.retryServer = server;
        throw error;
      } finally {
        if (current()) render();
      }
    });
    if (view !== picker || !focus || focus.isConnected || doc.activeElement !== doc.body) return;
    const target =
      url !== undefined
        ? body.querySelector('.server-source-manual button')
        : body.querySelector('[data-plex-retry]') || body.querySelector('input[name="server-source-server"]:checked');
    target?.focus({ preventScroll: true });
  }
  function renderAddPlex() {
    node('h3', body, 'Add Plex');
    if (view.phase === 'start') {
      node('p', body, 'Sign in with the Plex account that can reach the server. It doesn’t have to own it.', 'hint');
      const signIn = button(body, null, 'quiet server-source-type', signInPlex);
      signIn.id = 'server-source-plex-sign-in';
      typeIcon(signIn, 'plex');
      node('span', signIn, 'Sign in with Plex');
      inlineActions(body);
      return;
    }
    if (view.phase === 'waiting') {
      const line = node('p', body, 'Waiting for you to approve uburoom in the Plex window… ', 'hint');
      const link = node('a', line, 'Open it again');
      Object.assign(link, { href: view.signInUrl, target: 'uburoom-plex-source', rel: 'noopener' });
      inlineActions(body);
      return;
    }
    node('p', body, `Signed in as ${view.account}. Choose a server.`, 'hint');
    if (!view.servers.length) node('p', body, 'This Plex account has no servers.', 'hint');
    radioList(body, 'Plex server', view.servers, view.server, server => checkPlex({ server }));
    const manual = manualAddress(body, 'Plex server address', 'http://192.168.1.20:32400', url => checkPlex({ url }));
    manual.open = !!view.manualOpen;
    manual.querySelector('input').value = view.manualUrl || '';
    if (view.retryServer) {
      const server = view.retryServer;
      button(body, 'Retry library check', 'quiet', () => checkPlex({ server })).dataset.plexRetry = 'true';
    }
    if (view.ready) renderReady(body, 'Add server');
    else inlineActions(body);
  }

  // Jellyfin: a server, an administrator's sign-in, then whose libraries.
  function chooseJellyfin(url) {
    void act(async current => {
      const server = await step(view.flow, 'server', { url });
      if (!current()) return;
      view.server = server;
      view.phase = 'sign-in';
      render();
    });
  }
  function signedInJellyfin(answer) {
    view.users = answer.users;
    view.phase = 'user';
    render();
  }
  function quickConnect() {
    void act(async current => {
      const started = await step(view.flow, 'quickConnect');
      if (!current()) return;
      view.code = started.code;
      render();
      setBusy(true);
      for (let tries = 0; tries < POLL_LIMIT; tries++) {
        await new Promise(resolve => setTimeout(resolve, POLL_MS));
        if (!current()) return;
        const answer = await step(view.flow, 'quickConnectPoll');
        if (!current()) return;
        if (!answer.waiting) return signedInJellyfin(answer);
      }
      throw new Error('Quick Connect timed out; start again');
    });
  }
  async function checkJellyfinUser(user) {
    if (busy) return;
    const picker = view;
    const focus = doc.activeElement;
    picker.user = user;
    picker.ready = undefined;
    picker.retryUser = false;
    if (!user) return render();
    await act(async current => {
      try {
        const ready = await step(picker.flow, 'user', { user });
        if (current()) picker.ready = ready;
      } catch (error) {
        if (current()) picker.retryUser = true;
        throw error;
      } finally {
        if (current()) render();
      }
    });
    if (view === picker && focus && !focus.isConnected && doc.activeElement === doc.body) {
      const target = body.querySelector('[data-jellyfin-retry]') || body.querySelector('#server-source-jf-users');
      target?.focus({ preventScroll: true });
    }
  }
  function renderAddJellyfin() {
    if (view.phase === 'start' || view.phase === 'finding') {
      node('h3', body, 'Add Jellyfin');
      node('p', body, 'Looking for Jellyfin servers on your network…', 'hint');
      return;
    }
    if (view.phase === 'server') {
      node('h3', body, 'Add Jellyfin');
      if (!view.servers.length) node('p', body, 'No Jellyfin servers answered on your network.', 'hint');
      let chosen = view.servers[0]?.address;
      radioList(
        body,
        'Jellyfin server',
        view.servers.map(server => ({ ...server, id: server.address })),
        chosen,
        server => (chosen = server.address),
      );
      const manual = manualAddress(body, 'Jellyfin server address', 'http://192.168.1.30:8096', chooseJellyfin);
      trackDraft(() => [chosen, manual.querySelector('input').value]);
      if (!view.servers.length) manual.open = true;
      const next = inlineActions(body, 'Next', () => chosen && chooseJellyfin(chosen));
      if (!view.servers.length && next) next.dataset.blocked = 'true';
      return;
    }
    if (view.phase === 'sign-in') {
      node('h3', body, 'Sign in to ' + view.server.name);
      node(
        'p',
        body,
        'Use a Jellyfin administrator. uburoom creates its own API key and doesn’t keep the password.',
        'hint',
      );
      const form = node('form', body, null, 'server-source-form');
      const grid = node('div', form, null, 'server-settings-grid');
      const field = (label, id, type) => {
        const wrapper = node('label', grid, null, 'server-settings-field');
        node('span', wrapper, label);
        const input = node('input', wrapper);
        Object.assign(input, { id, type, autocomplete: 'off', required: true });
        return input;
      };
      const username = field('Username', 'server-source-jf-user', 'text');
      const password = field('Password', 'server-source-jf-password', 'password');
      password.required = false;
      if (view.server.quickConnect) {
        if (view.code) {
          node('p', form, 'Or open Jellyfin → Quick Connect and enter this code:', 'hint');
          node('p', form, view.code.replace(/^(\d{3})(\d+)$/, '$1 $2'), 'server-source-code').setAttribute(
            'aria-label',
            'Quick Connect code',
          );
        } else
          button(node('p', form), 'Use Quick Connect instead', 'quiet', quickConnect).id =
            'server-source-quick-connect';
      }
      form.addEventListener('submit', event => {
        event.preventDefault();
        void act(async current => {
          const answer = await step(view.flow, 'password', { username: username.value, password: password.value });
          password.value = '';
          if (current()) signedInJellyfin(answer);
        });
      });
      inlineActions(body, 'Sign in', () => form.requestSubmit());
      return;
    }
    node('h3', body, view.server.name);
    const wrapper = node('label', body, null, 'server-settings-field');
    node('span', wrapper, 'Offer the libraries of');
    const select = node('select', wrapper);
    select.id = 'server-source-jf-users';
    const none = node('option', select, 'Choose a user');
    none.value = '';
    for (const user of view.users) {
      const option = node('option', select, user.name + (user.disabled ? ' (disabled)' : ''));
      option.value = user.id;
      option.disabled = user.disabled;
    }
    select.value = view.user || '';
    select.addEventListener('change', () => void checkJellyfinUser(select.value));
    if (view.retryUser)
      button(body, 'Retry library check', 'quiet', () => checkJellyfinUser(select.value)).dataset.jellyfinRetry =
        'true';
    if (view.ready) renderReady(body, 'Add server');
    else inlineActions(body);
  }

  // Folders: browse this machine or type a path, then name and Movies/Shows.
  const folderName = at => at.split(/[\\/]/).filter(Boolean).pop() || at;
  /** Movies or Shows, as a segmented selector. */
  function kindPicker(parent, labelledBy, value, onChange) {
    const group = node('div', parent, null, 'button-group watch-segmented');
    group.setAttribute('role', 'group');
    if (labelledBy) group.setAttribute('aria-labelledby', labelledBy);
    for (const [kind, text] of [
      ['movies', 'Movies'],
      ['shows', 'Shows'],
    ]) {
      const option = button(group, text, 'group-button', () => {
        onChange(kind);
        for (const other of group.children) other.setAttribute('aria-pressed', String(other === option));
      });
      option.setAttribute('aria-pressed', String(kind === value));
    }
    return group;
  }
  function renderAddFolder() {
    node('h3', body, 'Add a folder');
    if (!view.listing) {
      node('p', body, 'Reading folders…', 'hint');
      return;
    }
    view.kind ||= 'movies';

    const browserHost = node('div', body);
    const detailsWrap = node('div', body, null, 'server-source-folder-options');
    const name = nameField(detailsWrap, view.sourceName || '', folderName(view.listing.path || ''));
    previewDraft = () => {
      const label = name.value.trim() || name.placeholder;
      if (label) return { id: '@new', source: { id: '@new', name: label, folders: [{ name: label }] } };
    };
    name.addEventListener('input', () => {
      view.sourceName = name.value;
      view.nameEdited = Boolean(name.value.trim());
    });
    const kind = node('div', detailsWrap, null, 'server-settings-field');
    const label = node('span', kind, 'Contains');
    label.id = 'server-source-kind';
    kindPicker(kind, label.id, view.kind, value => {
      view.kind = value;
    });

    let addBtn;
    const syncFolderState = ({ path, typed, listing }) => {
      if (listing) view.listing = listing;
      const target = path || typed;
      if (!view.nameEdited) name.placeholder = target ? folderName(target) : '';
      if (addBtn) {
        const canAdd = Boolean(target);
        addBtn.dataset.blocked = canAdd ? '' : 'true';
        addBtn.disabled = busy || !canAdd;
      }
      updatePreview();
    };

    activeBrowser = mountFolderBrowser(browserHost, {
      browse: path => step(view.flow, 'browse', { path }),
      initialPath: view.listing.path || '',
      initialListing: view.listing,
      inputId: 'server-source-path',
      onSelect: syncFolderState,
      onError: msg => {
        error.textContent = msg;
      },
    });

    addBtn = inlineActions(body, 'Add folder', () =>
      act(async current => {
        const targetPath = activeBrowser?.getPath() || '';
        if (!targetPath) throw new Error('Choose a folder');
        await step(view.flow, 'choose', {
          path: targetPath,
          type: view.kind,
        });
        if (current()) await add(current, name.value || name.placeholder || folderName(targetPath));
      }),
    );
    syncFolderState({ path: view.listing.path || '', typed: activeBrowser.input.value.trim(), listing: view.listing });
    trackDraft(() => [name.value, view.kind, activeBrowser?.input.value]);
  }

  function renderAddYouTube() {
    node('h3', body, 'Add YouTube');
    if (!view.flow) return node('p', body, 'Starting…', 'hint');
    node(
      'p',
      body,
      'Play pasted YouTube links with synced room playback and Web Audio using uburoom’s built-in yt-dlp cache.',
      'hint',
    );
    youtubeFormFields(body, view);
    previewDraft = () => ({ id: '@new', source: { id: '@new', type: 'youtube', name: view.sourceName || 'YouTube' } });
    inlineActions(body, 'Add YouTube', () =>
      act(async current => {
        await step(view.flow, 'configure', {
          delivery: view.delivery || 'auto',
          maxCacheGb: view.maxCacheGb === '' ? 20 : Number(view.maxCacheGb),
          ytDlp: view.ytDlp || '',
          cacheDirectory: view.cacheDirectory || '',
          cookiesFile: view.cookiesFile || '',
          poTokenUrl: view.poTokenUrl || '',
          apiKey: view.apiKey || '',
        });
        if (current()) await add(current, (view.sourceName || 'YouTube').trim() || 'YouTube', []);
      }),
    );
  }

  function renderUploads(source) {
    node('h3', body, source ? 'Edit ' + sourceLabel(source) : 'Add Uploads');
    if (!source && !view.flow) return node('p', body, 'Starting…', 'hint');
    const name = nameField(body, source?.name || '', 'Uploads');
    const read = mountUploadsSourceFields(body, source?.settings);
    trackDraft(() => [name.value, read()]);
    if (source) previewEdit(source, () => ({ name: name.value.trim() || 'Uploads' }));
    inlineActions(body, source ? 'Save source' : 'Add Uploads', () =>
      act(async current => {
        if (!source) {
          await step(view.flow, 'configure', read());
          if (current()) await add(current, name.value.trim() || 'Uploads');
          return;
        }
        const result = await writeSources({
          revision,
          action: 'update',
          id: source.id,
          name: name.value,
          settings: read(),
        });
        if (!current()) return;
        accept(result, true);
        details.clear();
        status.textContent = '';
        show({ name: 'list' });
        checkAll();
      }),
    );
  }

  function render() {
    destroyBrowser();
    previewDraft = undefined;
    body.replaceChildren();
    body.dataset.view = view.name === 'add' ? 'add-' + view.type : view.name;
    if (view.name === 'list') renderList();
    else if (view.name === 'edit') renderEdit(view);
    else if (view.name === 'remove') renderRemove(view);
    else if (view.type === 'plex') renderAddPlex();
    else if (view.type === 'jellyfin') renderAddJellyfin();
    else if (view.type === 'youtube') renderAddYouTube();
    else if (view.type === 'uploads') renderUploads();
    else renderAddFolder();
    if (view.name === 'remove') previewDraft = () => ({ id: view.source.id, existing: true });
    onViewChange(view.name === 'list');
    updatePreview();
    setBusy(busy);
    if (view.name !== 'list') body.querySelector('h3')?.scrollIntoView?.({ block: 'nearest' });
  }

  return {
    hasDraft: () => view.name !== 'list',
    hasUnsavedChanges: () => hasSourceChanges(view),
    setRevision(next) {
      if (next) revision = next;
    },
    focusLibraries() {
      const target =
        view.name === 'list'
          ? body.querySelector('.server-account-actions button:not(.server-source-warning), .server-sources-add button')
          : body.querySelector('.server-source-libraries input:not([disabled])') ||
            body.querySelector('.server-settings-field input, button');
      target?.focus();
    },
    async load(focus = false) {
      // Switching tabs must not discard an open editor or an in-flight operation.
      if (busy || view.name !== 'list') {
        if (focus) this.focusLibraries();
        return;
      }
      await act(async current => {
        const result = await request('/api/operator/sources');
        if (!current()) return;
        const changed = revision !== result.revision || !body.firstChild;
        accept(result);
        if (changed) {
          details.clear();
          render();
        }
        checkAll();
      });
      if (focus) this.focusLibraries();
    },
    /** Forgets everything shown when the dialog closes, and closes a Plex sign-in window. */
    reset() {
      destroyBrowser();
      void closeFlow();
      generation++;
      setBusy(false);
      view = { name: 'list' };
      onViewChange(true);
      revision = undefined;
      sources = [];
      previewDraft = undefined;
      details.clear();
      body.replaceChildren();
      updatePreview();
      error.textContent = status.textContent = '';
    },
  };
}
