/* Browser-only server settings; existing sessions, APIs and dialog lifecycle. */
import * as uburoomControls from './watch-controls.js';
import * as uburoomDialogs from './watch-dialogs.js';
import * as uburoomIcons from './icons.js';
import * as uburoomServerAccounts from './server-settings-accounts.js';
import * as uburoomServerSources from './server-settings-sources.js';
import { mountNetworkSettings, networkAddress } from './server-settings-network.js';
import { mountSharingPreview } from './sharing-preview.js';
import { CAPABILITIES, VIEWER_BLOCKED } from '../shared/sync/policy.mjs';

function mount({ request, trigger, getCsrf }) {
  const popups = uburoomDialogs,
    controls = uburoomControls;
  const node = (tag, parent, text, style) => {
    const value = document.createElement(tag);
    if (text) value.textContent = text;
    if (style) value.className = style;
    parent?.append(value);
    return value;
  };
  const dialog = node('dialog', document.body, null, 'watch-dialog server-settings-dialog');
  dialog.id = 'server-settings-dialog';
  dialog.setAttribute('aria-labelledby', 'server-settings-title');
  const header = node('header', dialog),
    title = node('h2', header, 'Server settings');
  title.id = 'server-settings-title';
  const close = controls.button(document, {
    label: 'Close server settings',
    icon: 'close',
    iconOnly: true,
    action: async () => {
      if (hasUnsavedChanges()) {
        const discard = await popups.confirm(
          !sourcesPanel.hasUnsavedChanges()
            ? 'Your unsaved settings will be lost.'
            : dirty()
              ? 'The source and your other unsaved settings will be lost.'
              : 'Your unsaved source changes will be lost.',
          { title: 'Discard changes?', destructive: true, confirmLabel: 'Discard changes' },
        );
        if (!discard) return;
      }
      popups.close(dialog);
    },
  });
  close.id = 'server-settings-close';
  close.autofocus = true;
  header.append(close);
  const workspace = node('div', dialog, null, 'server-settings-workspace');
  const nav = node('nav', workspace, null, 'server-settings-tabs');
  nav.setAttribute('role', 'tablist');
  nav.setAttribute('aria-label', 'Server settings sections');
  const phone = matchMedia('(max-width: 700px) and (min-height: 501px), (max-width: 560px)');
  const orientTabs = () => nav.setAttribute('aria-orientation', phone.matches ? 'horizontal' : 'vertical');
  orientTabs();
  phone.addEventListener('change', orientTabs);
  const content = node('div', workspace, null, 'server-settings-content'),
    panels = {},
    tabs = {};
  content.id = 'server-settings-content';
  // Firefox can reveal only the caret in a numeric field inside the short
  // landscape panel. Keep the whole input and its focus ring above the footer.
  content.addEventListener('focusin', event => {
    if (event.target instanceof HTMLInputElement) event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  controls.keepFocusVisible(content);
  const message = node('p', dialog, null, 'hint');
  message.id = 'server-settings-status';
  message.classList.add('server-settings-status');
  message.setAttribute('role', 'status');
  const error = node('p', dialog, null, 'server-settings-error');
  error.id = 'server-settings-error';
  error.setAttribute('role', 'alert');
  const review = node('button', dialog, 'Review latest settings', 'quiet');
  review.type = 'button';
  review.id = 'server-settings-review';
  review.hidden = true;
  const resolutions = node('div', dialog);
  resolutions.id = 'server-settings-conflicts';
  resolutions.classList.add('server-settings-conflicts');
  const footer = node('footer', dialog, null, 'dialog-footer with-divider server-settings-footer');
  const restartNote = node('span', footer, 'Restart to apply saved changes', 'hint server-settings-restart-note');
  restartNote.id = 'server-settings-restart-note';
  restartNote.hidden = true;
  const restartButton = node('button', footer, 'Restart uburoom', 'primary');
  restartButton.type = 'button';
  restartButton.id = 'server-settings-restart';
  restartButton.hidden = true;
  const draftNote = node('span', footer, null, 'hint server-settings-draft-note');
  const cancel = node('button', footer, 'Discard', 'quiet');
  cancel.type = 'button';
  cancel.id = 'server-settings-cancel';
  cancel.addEventListener('click', () => {
    draft = structuredClone(base);
    serverPasswordDraft = serverPasswordInput.value = '';
    conflicts.clear();
    showConflicts();
    if (review.hidden) message.textContent = error.textContent = '';
    render();
    tabs[section].focus();
  });
  const save = node('button', footer, null, 'primary');
  save.type = 'button';
  save.id = 'server-settings-save';
  save.classList.add('server-settings-save');
  node('span', save, 'Save');
  const spinner = uburoomIcons.icon(document, 'refresh');
  spinner.classList.add('server-settings-spinner');
  save.append(spinner);
  const saveAndRestart = node('button', footer, null, 'primary');
  saveAndRestart.type = 'button';
  saveAndRestart.id = 'server-settings-save-restart';
  saveAndRestart.classList.add('server-settings-save');
  saveAndRestart.hidden = true;
  node('span', saveAndRestart, 'Save & restart');
  const saveRestartSpinner = uburoomIcons.icon(document, 'refresh');
  saveRestartSpinner.classList.add('server-settings-spinner');
  saveAndRestart.append(saveRestartSpinner);
  let base,
    draft,
    revision,
    accessMeta,
    networkMeta,
    serverPasswordDraft = '',
    sourcesDirty = false,
    restartPending = false,
    sourcesPending = false,
    canRestart = false,
    restarting = false,
    generation = 0,
    busy = false,
    saving = false,
    savingRestart = false,
    sourcesWriting = false,
    downloadingBackup = false,
    section = 'rooms',
    conflicts = new Set();
  const labels = {},
    writers = new Map(),
    permissionControls = [];
  const normGuildDefaults = value => {
    const out = {};
    for (const guildId of Object.keys(value || {}).sort()) {
      const entry = value[guildId] || {};
      out[guildId] = {
        externalEvents: !!entry.externalEvents,
        textChannels: [...(entry.textChannels || [])].sort(),
        voiceChannels: [...(entry.voiceChannels || [])].sort(),
        defaultTextChannel: entry.defaultTextChannel || '',
        defaultVoiceChannel: entry.defaultVoiceChannel || '',
      };
    }
    return out;
  };
  const same = (key, a, b) =>
    key === 'discord.guild_defaults'
      ? JSON.stringify(normGuildDefaults(a)) === JSON.stringify(normGuildDefaults(b))
      : JSON.stringify(
          key.endsWith('_permissions') || key === 'access.source_members' || key === 'discord.excluded_guild_ids'
            ? [...a].sort()
            : a,
        ) ===
        JSON.stringify(
          key.endsWith('_permissions') || key === 'access.source_members' || key === 'discord.excluded_guild_ids'
            ? [...b].sort()
            : b,
        );
  const changes = () => {
    if (!base) return {};
    const patch = Object.fromEntries(
      Object.keys(base)
        .filter(key => !same(key, base[key], draft[key]))
        .map(key => [key, structuredClone(draft[key])]),
    );
    if (draft?.['access.password'] && serverPasswordDraft.length > 0)
      patch['secrets.server_password'] = serverPasswordDraft;
    return patch;
  };
  const dirty = () => !!base && Object.keys(changes()).length > 0;
  const savedControl = control =>
    !panels.accounts.contains(control) &&
    !panels.sources.contains(control) &&
    (!panels.backup.contains(control) || control === serverName);
  const hasUnsavedChanges = () => dirty() || sourcesPanel.hasUnsavedChanges();
  popups.register(dialog, {
    dirty: hasUnsavedChanges,
    busy: () => saving || sourcesWriting || restarting || downloadingBackup,
  });
  // A repeated Escape can cause a non-cancelable native dialog close.
  // Protect the draft before the browser dispatches that cancel event.
  dialog.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && hasUnsavedChanges())
      event.preventDefault();
  });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    generation++;
    base = draft = undefined;
    revision = undefined;
    accessMeta = undefined;
    downloadSources = undefined;
    serverPasswordDraft = '';
    sourcesDirty = false;
    restartPending = false;
    sourcesPending = false;
    canRestart = false;
    restarting = false;
    downloadingBackup = false;
    conflicts.clear();
    busy = saving = savingRestart = false;
    accountsPanel.reset();
    sourcesPanel.reset();
    resetBackupPanel();
  });
  function state() {
    updateAccessUi();
    updateSharingPreview();
    updateDownloadsUi();
    encoderOptions.inert = draft?.['transcoding.policy'] === 'disabled';
    const modifiedSections = new Set(
      Object.keys(changes()).map(key => {
        const [group] = key.split('.');
        if (key === 'server.network') return 'network';
        if (group === 'server') return 'backup';
        if (['rooms', 'uploads'].includes(group)) return 'rooms';
        return group === 'downloads' || group === 'transcoding' ? group : 'access';
      }),
    );
    const isDirty = modifiedSections.size > 0;
    draftNote.hidden = !isDirty;
    const modifiedNames = Object.keys(tabs)
      .filter(key => modifiedSections.has(key))
      .map(key => tabs[key].textContent);
    draftNote.textContent = isDirty ? 'Unsaved changes in ' + modifiedNames.join(', ') : '';
    const needsRestart = restartPending || sourcesPending;

    const saveBlocked =
      busy ||
      sourcesWriting ||
      sourcesDirty ||
      !revision ||
      !isDirty ||
      conflicts.size > 0 ||
      restarting ||
      downloadingBackup;

    cancel.hidden = save.hidden = !isDirty;
    saveAndRestart.hidden = !canRestart || !isDirty;
    save.classList.toggle('primary', !canRestart);
    save.classList.toggle('quiet', canRestart);
    save.disabled = saveBlocked;
    saveAndRestart.disabled = saveBlocked;
    save.setAttribute('aria-busy', String(saving && !savingRestart));
    saveAndRestart.setAttribute('aria-busy', String(saving && savingRestart));

    restartNote.hidden = !needsRestart || isDirty || restarting;
    restartButton.hidden = restartNote.hidden || !canRestart;
    restartButton.disabled = busy || saving || sourcesWriting || restarting || downloadingBackup;
    manualRestart.hidden = !canRestart || needsRestart;
    manualRestart.disabled = restartButton.disabled || isDirty;
    cancel.disabled = busy || sourcesWriting || restarting || downloadingBackup;
    close.disabled = saving || sourcesWriting || restarting || downloadingBackup;
    footer.hidden = !isDirty && restartNote.hidden;
    // Accounts, Sources and Backup act at once and keep their own busy state; only saved-settings fields wait for a draft.
    nav.inert = content.inert = restarting;
    for (const control of content.querySelectorAll('input,select,button'))
      if (savedControl(control)) control.disabled = busy || !draft || control.dataset.fixed === 'true';
    backupDownloadButton.disabled = downloadingBackup || restarting;
    backupConfirmButton.disabled = downloadingBackup || restarting;
    backupCancelButton.disabled = downloadingBackup || restarting;
    for (const item of permissionControls) {
      const own = draft?.[item.key]?.includes(item.cap),
        inherited = item.role === 'host' && draft?.['rooms.viewer_permissions']?.includes(item.cap);
      item.control.update({
        checked: !!(own || inherited),
        disabled: busy || !draft || item.blocked || inherited,
        reason: inherited ? 'Inherited from viewers' : item.blocked ? 'Room management is unavailable to viewers' : '',
      });
    }
    for (const button of resolutions.querySelectorAll('button')) button.disabled = busy;
    const pairs = draft?.['transcoding.qualities'] || [];
    duplicateQuality.hidden = new Set(pairs.map(pair => pair.join(':'))).size === pairs.length;
    add.disabled = busy || !draft || draft['transcoding.qualities'].length >= 32;
    review.disabled = restarting || busy;
  }
  function set(key, value) {
    draft[key] = value;
    state();
  }
  function refreshAfterSourceSave() {
    if (
      !sourcesDirty ||
      busy ||
      sourcesWriting ||
      !dialog.open ||
      (!dirty() && ['accounts', 'sources'].includes(section))
    )
      return;
    sourcesDirty = false;
    void load(dirty());
  }
  function selectSection(key, { focusLibraries = false } = {}) {
    if (section !== key) content.scrollTop = 0;
    if (key === 'accounts' && section !== key && dialog.open) void accountsPanel.load();
    if (section === 'backup' && key !== 'backup') resetBackupPanel();
    section = key;
    // Accounts, Sources and Backup do not depend on the saved settings, so they show even before (or without) them.
    if (key === 'accounts' || key === 'sources' || key === 'backup') content.hidden = false;
    else if (!draft) content.hidden = true;
    for (const name of Object.keys(panels)) {
      panels[name].hidden = name !== key;
      tabs[name].setAttribute('aria-selected', String(name === key));
      tabs[name].tabIndex = name === key ? 0 : -1;
    }
    if ((key === 'sources' || key === 'access') && dialog.open) void sourcesPanel.load(focusLibraries);
    if (key === 'sources' && dialog.open) void loadYtDlpStatus();
    if (key === 'backup' && dialog.open) void loadStorage();
    if (key === 'network' && dialog.open) networkPanel.opened();
    state();
    refreshAfterSourceSave();
  }
  for (const [key, label, icon] of [
    ['rooms', 'Rooms', 'armchair-2'],
    ['access', 'Access & Discord', 'shield-check'],
    ['network', 'Network', 'wifi'],
    ['transcoding', 'Transcoding', 'video'],
    ['downloads', 'Downloads', 'download'],
    ['sources', 'Sources', 'photo-video'],
    ['accounts', 'Accounts', 'users'],
    ['backup', 'System & backup', 'tools'],
  ]) {
    const button = node('button', nav, label, 'quiet');
    button.type = 'button';
    button.prepend(uburoomIcons.icon(document, icon));
    button.id = 'server-settings-tab-' + key;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-controls', 'server-settings-' + key);
    button.addEventListener('click', () => selectSection(key));
    tabs[key] = button;
    const panel = node('section', content);
    panel.id = 'server-settings-' + key;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', button.id);
    panels[key] = panel;
  }
  nav.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const keys = Object.keys(tabs),
      index = keys.indexOf(section);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? keys.length - 1
          : (index + (['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : -1) + keys.length) % keys.length;
    selectSection(keys[next]);
    tabs[keys[next]].focus();
  });
  function settingsPanel(parent, heading) {
    const panel = node('div', parent, null, 'settings-panel');
    if (heading) node('h3', panel, heading);
    return panel;
  }
  function field(parent, key, label, type, options) {
    labels[key] = label;
    const wrapper = node('label', parent, null, 'server-settings-field');
    node('span', wrapper, label);
    const input = node(type === 'select' ? 'select' : 'input', wrapper);
    input.id = 'server-' + key.replaceAll('.', '-');
    if (type === 'select')
      for (const [value, text] of options) {
        const option = node('option', input, text);
        option.value = value;
      }
    else {
      input.type = type;
      if (type === 'number') {
        input.min = '1';
        input.max = key === 'transcoding.max_jobs' ? '32' : '1000000';
        input.step = '1';
        input.required = true;
      }
    }
    input.addEventListener(type === 'select' ? 'change' : 'input', () =>
      set(key, type === 'number' ? input.valueAsNumber : input.value),
    );
    writers.set(key, value => {
      input.value = value;
    });
    return input;
  }
  function checkbox(parent, key, label) {
    labels[key] = label;
    const row = node('label', parent, null, 'form-checkbox'),
      input = node('input', row);
    input.type = 'checkbox';
    input.id = 'server-' + key.replaceAll('.', '-');
    node('span', row, label);
    input.addEventListener('change', () => set(key, input.checked));
    writers.set(key, value => {
      input.checked = value;
    });
    return input;
  }
  function switchRow(parent, key, label) {
    const input = checkbox(parent, key, label);
    input.setAttribute('role', 'switch');
    input.className = 'watch-switch';
    const row = input.parentElement;
    row.className = 'settings-row';
    row.append(input);
  }
  const accounts = settingsPanel(panels.accounts, 'Local accounts');
  node('p', accounts, 'Changes apply immediately.', 'hint');
  const accountsPanel = uburoomServerAccounts.mount(accounts, {
    request,
    onOpenAccess: () => selectSection('access'),
  });
  const mediaPanel = settingsPanel(panels.sources, 'Media sources');
  node('p', mediaPanel, 'Source changes save here and apply after restart.', 'hint');
  const sourcesPanel = uburoomServerSources.mount(mediaPanel, {
    request,
    onViewChange: list => {
      ytdlpBox.hidden = !list;
    },
    canWrite: () => !saving && !restarting,
    onWriting: writing => {
      sourcesWriting = writing;
      state();
      refreshAfterSourceSave();
    },
    onSaved: (_rev, pending) => {
      sourcesDirty = true;
      if (typeof pending === 'boolean') sourcesPending = pending;
      state();
    },
    onPreview: value => {
      sharingCatalog = value;
      updateSharingPreview();
    },
    onPendingChange: pending => {
      sourcesPending = Boolean(pending);
      state();
    },
  });
  let sharingCatalog;
  const accessSharing = mountSharingPreview(node('details', panels.access), () =>
    selectSection('sources', { focusLibraries: true }),
  );
  const ytdlpBox = node('section', panels.sources, null, 'server-settings-ytdlp settings-panel');
  ytdlpBox.id = 'server-settings-ytdlp';
  node('h3', ytdlpBox, 'yt-dlp');
  const ytdlpSummary = node('p', ytdlpBox, 'Checking yt-dlp…', 'hint');
  ytdlpSummary.id = 'server-ytdlp-summary';
  const pathDetails = node('details', ytdlpBox);
  node('summary', pathDetails, 'Show path');
  const pathText = node('p', pathDetails, '', 'hint');
  pathDetails.hidden = true;
  const ytdlpNote = node('p', ytdlpBox, '', 'hint');
  ytdlpNote.id = 'server-ytdlp-note';
  const ytdlpError = node('p', ytdlpBox, '', 'server-settings-error');
  ytdlpError.id = 'server-ytdlp-error';
  ytdlpError.setAttribute('role', 'alert');
  const ytdlpActions = node('div', ytdlpBox, null, 'server-settings-ytdlp-actions');
  const ytdlpUpdateBtn = node('button', ytdlpActions, 'Install / Update yt-dlp', 'quiet');
  ytdlpUpdateBtn.id = 'server-ytdlp-update';
  ytdlpUpdateBtn.type = 'button';
  const ytdlpRollbackBtn = node('button', ytdlpActions, 'Roll back', 'quiet');
  ytdlpRollbackBtn.id = 'server-ytdlp-rollback';
  ytdlpRollbackBtn.type = 'button';
  ytdlpRollbackBtn.hidden = true;
  let ytdlpBusy = false;
  function renderYtDlpStatus(info) {
    if (!info) return;
    const sourceText =
      info.source === 'override'
        ? 'Explicit override (tools.yt_dlp)'
        : info.source === 'managed'
          ? 'uburoom-managed'
          : info.source === 'path'
            ? 'System PATH'
            : 'Not installed';
    const verText = info.version ? ' · ' + info.version : '';
    const jobsText = info.activeJobs > 0 ? ` · ${info.activeJobs} active` : '';
    ytdlpSummary.textContent = `${sourceText}${verText}${jobsText}`;
    pathDetails.hidden = !info.path;
    pathText.textContent = info.path || '';
    if (info.overrideConfigured) {
      ytdlpNote.textContent =
        'Configured explicitly via tools.yt_dlp. Managed updates never overwrite an explicit override or system binary.';
    } else if (!info.platformSupported) {
      ytdlpNote.textContent = 'Managed downloads are not available on this platform/architecture.';
    } else if (!info.managedWritable) {
      ytdlpNote.textContent = info.writableReason
        ? `Managed storage is read-only (${info.writableReason}).`
        : 'Managed storage is not writable.';
    } else if (info.source === 'path') {
      ytdlpNote.textContent =
        'Using system PATH. Installing managed yt-dlp keeps a separate verified copy under data/tools.';
    } else {
      ytdlpNote.textContent = info.path ? '' : 'File uploads alone do not require yt-dlp.';
    }
    ytdlpNote.hidden = !ytdlpNote.textContent;
    ytdlpUpdateBtn.textContent = info.current ? 'Update managed yt-dlp' : 'Install managed yt-dlp';
    ytdlpUpdateBtn.disabled = ytdlpBusy || info.overrideConfigured || !info.platformSupported || !info.managedWritable;
    ytdlpRollbackBtn.hidden = !info.rollbackAvailable || info.overrideConfigured;
    ytdlpRollbackBtn.disabled = ytdlpBusy || !info.rollbackAvailable || info.overrideConfigured;
    if (info.error && !info.ok) ytdlpError.textContent = info.error;
  }
  async function loadYtDlpStatus() {
    const id = generation;
    ytdlpError.textContent = '';
    try {
      const info = await request('/api/operator/tools/ytdlp');
      if (id === generation && dialog.open) renderYtDlpStatus(info);
    } catch (failure) {
      if (id === generation && dialog.open) ytdlpError.textContent = failure.message || 'Could not inspect yt-dlp.';
    }
  }
  async function runYtDlpAction(endpoint, workingLabel) {
    if (ytdlpBusy) return;
    const id = generation;
    ytdlpBusy = true;
    ytdlpError.textContent = '';
    ytdlpUpdateBtn.disabled = true;
    ytdlpRollbackBtn.disabled = true;
    ytdlpSummary.textContent = workingLabel;
    try {
      const res = await request(endpoint, {});
      if (id === generation && dialog.open && res?.status) renderYtDlpStatus(res.status);
    } catch (failure) {
      if (id === generation && dialog.open) {
        ytdlpError.textContent = failure.message || 'yt-dlp update failed.';
        void loadYtDlpStatus();
      }
    } finally {
      if (id === generation) ytdlpBusy = false;
    }
  }
  ytdlpUpdateBtn.addEventListener(
    'click',
    () => void runYtDlpAction('/api/operator/tools/ytdlp/update', 'Verifying and installing managed yt-dlp…'),
  );
  ytdlpRollbackBtn.addEventListener(
    'click',
    () => void runYtDlpAction('/api/operator/tools/ytdlp/rollback', 'Rolling back managed yt-dlp…'),
  );
  function updateSharingPreview() {
    const { sources, details, change, memberSources } = sharingCatalog || {};
    const access = draft && {
      sourceMembers:
        sourcesDirty && memberSources && same(sourceMembersKey, draft[sourceMembersKey], base[sourceMembersKey])
          ? memberSources
          : draft[sourceMembersKey],
      accounts: draft['access.accounts'],
      password: accessMeta?.publicWeb !== false && draft['access.password'],
      discord: draft['access.discord_server'],
      guests: accessMeta?.publicWeb !== false && draft['guests.enabled'],
    };
    const discordServers = joinedGuilds
      ?.filter(server => !draft?.[excludedGuilds]?.includes(server.id))
      .map(server => server.name);
    const timing =
      restartPending || sourcesPending ? 'Saved changes take effect after restart.' : 'Current server settings.';
    accessSharing({
      sources,
      details,
      discordServers,
      access:
        access && change
          ? {
              ...access,
              sourceMembers: [
                ...access.sourceMembers.filter(id => id !== change.id || change.source),
                ...(change.allowMembers ? [change.id] : []),
              ],
            }
          : access,
      timing: change || dirty() ? 'Preview of your choices. Changes take effect after saving and restarting.' : timing,
    });
  }
  const backupPanel = settingsPanel(panels.backup, 'Move or upgrade this server');
  const updateActions = node('div', backupPanel, null, 'server-backup-actions');
  const checkUpdate = node('button', updateActions, 'Check for updates', 'quiet');
  checkUpdate.type = 'button';
  const releaseNotes = node('a', updateActions, 'Release notes');
  releaseNotes.hidden = true;
  releaseNotes.target = '_blank';
  releaseNotes.rel = 'noopener noreferrer';
  const applyUpdate = node('button', updateActions, 'Install update', 'primary');
  applyUpdate.type = 'button';
  applyUpdate.hidden = true;
  const updateStatus = node('p', backupPanel, null, 'hint server-settings-status');
  updateStatus.setAttribute('role', 'status');
  const updateDetails = node('div', backupPanel);
  let updateOffer;
  checkUpdate.addEventListener('click', async () => {
    checkUpdate.disabled = true;
    applyUpdate.hidden = releaseNotes.hidden = true;
    updateDetails.replaceChildren();
    updateStatus.textContent = 'Checking for updates…';
    try {
      const result = await request('/api/operator/updates');
      if (result.error) throw new Error(result.error);
      updateOffer = result;
      releaseNotes.href = result.notes;
      releaseNotes.hidden = false;
      updateStatus.textContent = result.available
        ? `Installed ${result.installed}. Version ${result.target} is available.`
        : `Installed ${result.installed}. Latest stable release ${result.target}.`;
      if (!result.available) return;
      applyUpdate.hidden = !result.canInstall;
      if (result.canInstall) return;
      if (!result.managed) {
        node('p', updateDetails, 'Open the release notes to check the upgrade path for this version.', 'hint');
        return;
      }
      if (result.kind === 'compose' || result.kind === 'git') {
        const command =
          result.kind === 'compose'
            ? `node uburoom-update.js compose ${result.target}`
            : `node scripts/update-host.js git ${result.target}`;
        node(
          'p',
          updateDetails,
          result.kind === 'compose'
            ? 'Download uburoom-update.js from the release. Run this in your existing Compose project on the host with Node.js 22.13 or newer. The server will restart.'
            : 'Stop uburoom. Run this in a clean checkout on the host. Add --config path/to/config.yaml if you use a custom config.',
          'hint',
        );
        node('code', updateDetails, command);
        const copy = node('button', updateDetails, 'Copy update command', 'quiet');
        copy.type = 'button';
        copy.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(command);
            copy.textContent = 'Copied';
          } catch {
            copy.textContent = 'Select and copy the command';
          }
        });
        if (result.kind === 'git') {
          node('p', updateDetails, 'Restart uburoom as usual. After it starts, run this to finish the update.', 'hint');
          node('code', updateDetails, 'node scripts/update-host.js git-finish');
        }
      } else node('p', updateDetails, 'Open the release notes to continue on the server PC.', 'hint');
    } catch (error) {
      updateStatus.textContent = error.message || 'Could not check for updates.';
    } finally {
      checkUpdate.disabled = false;
    }
  });
  applyUpdate.addEventListener('click', async () => {
    const offer = updateOffer;
    if (hasUnsavedChanges()) {
      updateStatus.textContent = 'Save or discard your settings edits before updating.';
      return;
    }
    const viewers = offer.activeViewers ? ` Viewers in rooms when checked: ${offer.activeViewers}.` : '';
    if (!window.confirm(`Install uburoom ${offer.target}? The server will restart and interrupt viewing.${viewers}`))
      return;
    checkUpdate.disabled = applyUpdate.disabled = true;
    updateStatus.textContent = 'Preparing update…';
    try {
      await request('/api/operator/updates/install', { version: offer.target, confirm: true });
      for (let check = 0; check < 150 && dialog.open; check++) {
        await new Promise(resolve => setTimeout(resolve, 4000));
        const status = await request('/api/operator/updates/status').catch(() => null);
        if (!status || status.inProgress) continue;
        if (status.version === offer.target) {
          updateStatus.textContent = `Installed uburoom ${offer.target}. Reload this page to use the updated server.`;
          applyUpdate.hidden = true;
          return;
        }
        updateStatus.textContent =
          status.bootId !== offer.bootId
            ? `The server returned on version ${status.version}. Check update.log on the server PC.`
            : 'The update could not start. Check update.log on the server PC.';
        return;
      }
      updateStatus.textContent = 'Update status is unavailable. Check the tray on the server PC.';
    } catch (error) {
      updateStatus.textContent = error.message || 'Could not start the update.';
    } finally {
      checkUpdate.disabled = applyUpdate.disabled = false;
    }
  });
  node(
    'p',
    backupPanel,
    'The ZIP includes settings, accounts, saved rooms, the original encryption key, and certificates stored in data/certs. Store it privately because it contains server credentials.',
    'hint',
  );
  node(
    'p',
    backupPanel,
    'Copy your media, uploaded files and certificates at custom paths separately. On a clean, compatible installation, enter the first-run setup code and choose Restore from a backup.',
    'hint',
  );
  const backupActions = node('div', backupPanel, null, 'server-backup-actions');
  const backupDownloadButton = node('button', backupActions, 'Back up this server', 'primary');
  backupDownloadButton.type = 'button';
  backupDownloadButton.id = 'server-settings-backup-download';
  const backupConfirmBox = node('div', backupPanel, null, 'server-source-confirm server-backup-confirm');
  backupConfirmBox.id = 'server-settings-backup-confirm-box';
  backupConfirmBox.hidden = true;
  node('h3', backupConfirmBox, 'Confirm backup download');
  node(
    'p',
    backupConfirmBox,
    'This archive contains your private encryption key and server tokens — store it privately',
    'server-source-problem',
  );
  const backupConfirmActions = node('div', backupConfirmBox, null, 'server-source-actions');
  const backupCancelButton = node('button', backupConfirmActions, 'Cancel', 'quiet');
  backupCancelButton.type = 'button';
  backupCancelButton.id = 'server-settings-backup-cancel';
  const backupConfirmButton = node('button', backupConfirmActions, 'Download backup archive', 'primary');
  backupConfirmButton.type = 'button';
  backupConfirmButton.id = 'server-settings-backup-confirm';
  const backupStatus = node('p', backupPanel, null, 'hint server-settings-status');
  backupStatus.id = 'server-settings-backup-status';
  backupStatus.setAttribute('role', 'status');
  const backupError = node('p', backupPanel, null, 'server-settings-error');
  backupError.id = 'server-settings-backup-error';
  backupError.setAttribute('role', 'alert');
  // The installed web app's name (docs/ui-behavior.md, Installable app and offline).
  const storagePanel = settingsPanel(panels.backup, 'Media storage');
  const storageRows = node('div', storagePanel);
  storageRows.id = 'storage-rows';
  const storageStatus = node('p', storagePanel, null, 'hint server-settings-status');
  storageStatus.setAttribute('role', 'status');
  const storageActions = node('div', storagePanel, null, 'server-source-actions');
  const storageReview = node('button', storageActions, 'Review cleanup', 'quiet');
  const refresh = node('button', storageActions, 'Refresh', 'quiet');
  storageReview.type = refresh.type = 'button';
  storageReview.id = 'review-storage';
  refresh.id = 'refresh-storage';
  const preview = node('div', storagePanel, null, 'storage-preview');
  preview.hidden = true;
  preview.id = 'storage-preview';
  storageReview.setAttribute('aria-controls', preview.id);
  storageReview.setAttribute('aria-expanded', 'false');
  storageReview.hidden = true;
  const backupHelp = node('details', storagePanel);
  node('summary', backupHelp, 'Back up saved uploads');
  node(
    'p',
    backupHelp,
    'The browser ZIP excludes videos and subtitles. Stop the server and run this command from the installation folder with a new private destination.',
    'hint',
  );
  node('code', backupHelp, 'node scripts/backup-saved.js create BACKUP_FOLDER --config config.yaml');
  node(
    'p',
    backupHelp,
    'Keep the entire folder together. Use verify to check the copy or restore with a new config path on a clean installation.',
    'hint',
  );
  backupHelp.hidden = true;
  const formatSize = value => {
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit++;
    }
    return value.toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' ' + units[unit];
  };
  let storageGeneration = 0;
  const renderedStores = new Map();
  function togglePreview(open) {
    preview.hidden = !open;
    storageReview.setAttribute('aria-expanded', String(open));
    storageReview.textContent = open ? 'Hide cleanup' : 'Review cleanup';
  }
  storageReview.addEventListener('click', () => togglePreview(preview.hidden));
  refresh.addEventListener('click', () => void loadStorage());
  async function loadStorage() {
    const token = ++storageGeneration;
    refresh.setAttribute('aria-busy', 'true');
    if (!renderedStores.size) storageStatus.textContent = 'Checking storage…';
    try {
      const result = await request('/api/operator/storage');
      if (token !== storageGeneration) return;
      if (!result.rows) throw new Error();
      const rows = result.rows;
      for (const [name, element] of renderedStores)
        if (!rows.some(row => row.name === name)) {
          element.remove();
          renderedStores.delete(name);
        }
      for (const row of rows) {
        let line = renderedStores.get(row.name);
        if (!line) {
          line = node('div', storageRows, null, 'storage-row');
          node('strong', line, row.name);
          node('span', line);
          node('div', line, null, 'hint');
          renderedStores.set(row.name, line);
        }
        const detail = [row.count + (row.name === 'Temporary jobs' ? ' jobs' : row.count === 1 ? ' item' : ' items')];
        if (row.active) detail.push(row.active + ' active');
        if (row.readers) detail.push(row.readers + ' reading');
        if (row.nextExpiry) detail.push('Next expiry ' + new Date(row.nextExpiry).toLocaleString());
        if (row.reclaimable) detail.push(formatSize(row.reclaimable) + ' reclaimable');
        if (row.unknown) detail.push(row.unknown + ' unrecognized entries left alone');
        if (row.name === 'Saved uploads') detail.push('Excluded from browser ZIP');
        if (row.unavailable) detail.push(row.unavailable + ' unavailable');
        const size = formatSize(row.bytes);
        if (line.children[1].textContent !== size) line.children[1].textContent = size;
        if (line.lastChild.textContent !== detail.join(' · ')) line.lastChild.textContent = detail.join(' · ');
      }
      backupHelp.hidden = !rows.some(row => row.name === 'Saved uploads');
      storageReview.hidden = !rows.length;
      storageStatus.textContent = rows.length ? '' : 'No media stores enabled.';
      const lines = rows.flatMap(row =>
        row.items.map(item => row.name + ' · ' + item.name + ' · ' + formatSize(item.bytes) + ' · ' + item.reason),
      );
      const message = lines.length
        ? 'Eligible for automatic cleanup as items expire or space is needed. This preview deletes nothing.'
        : 'Nothing is eligible for cleanup.';
      if (preview.textContent !== message + lines.join('')) {
        preview.replaceChildren();
        node('p', preview, message, 'hint');
        if (lines.length) {
          const list = node('ul', preview);
          for (const line of lines) node('li', list, line, 'hint');
        }
      }
    } catch {
      if (token === storageGeneration)
        storageStatus.textContent = 'Storage could not be refreshed. Previous figures may be out of date.';
    } finally {
      if (token === storageGeneration) refresh.removeAttribute('aria-busy');
    }
  }
  labels['server.network'] = 'Network';
  const networkPanel = mountNetworkSettings(settingsPanel(panels.network, 'Where people watch'), {
    node,
    onChange: value => set('server.network', value),
    request,
  });
  writers.set('server.network', value => networkPanel.write(value, base['server.network']));
  const identity = settingsPanel(panels.backup);
  const serverName = field(identity, 'server.name', 'Server name', 'text');
  serverName.maxLength = 60;
  serverName.placeholder = location.host;
  node('p', identity, 'Used in the installed app title. Blank uses the server address.', 'hint');
  const manualRestart = node('button', panels.backup, 'Restart uburoom', 'quiet');
  manualRestart.type = 'button';
  manualRestart.addEventListener('click', () => void triggerRestart(false));
  function resetBackupPanel() {
    storageGeneration++;
    refresh.removeAttribute('aria-busy');
    togglePreview(false);
    backupHelp.open = false;
    storageRows.replaceChildren();
    renderedStores.clear();
    preview.replaceChildren();
    backupHelp.hidden = storageReview.hidden = true;
    storageStatus.textContent = '';
    backupConfirmBox.hidden = true;
    backupDownloadButton.hidden = false;
    backupStatus.textContent = '';
    backupError.textContent = '';
  }
  backupDownloadButton.addEventListener('click', () => {
    if (downloadingBackup || restarting) return;
    backupError.textContent = '';
    backupStatus.textContent = '';
    backupDownloadButton.hidden = true;
    backupConfirmBox.hidden = false;
    backupConfirmButton.focus();
  });
  backupCancelButton.addEventListener('click', () => {
    if (downloadingBackup) return;
    backupConfirmBox.hidden = true;
    backupDownloadButton.hidden = false;
    backupDownloadButton.focus();
  });
  backupConfirmButton.addEventListener('click', async () => {
    if (downloadingBackup || restarting) return;
    const id = generation;
    downloadingBackup = true;
    backupError.textContent = '';
    backupStatus.textContent = 'Preparing backup archive…';
    state();
    try {
      const headers = { 'Content-Type': 'application/json' };
      const csrf = getCsrf?.();
      if (csrf) headers['X-CSRF-Token'] = csrf;
      const response = await fetch('/api/operator/backup', {
        method: 'POST',
        headers,
        body: JSON.stringify({ confirm: true }),
        cache: 'no-store',
        signal: AbortSignal.timeout(60000),
      });
      if (!response.ok) {
        const failed = await response.json().catch(() => ({}));
        throw new Error(failed.error || 'Backup download failed');
      }
      const disposition = response.headers.get('content-disposition') || '';
      const matched = /filename="([^"]+)"/i.exec(disposition);
      const filename = matched ? matched[1] : 'uburoom-backup.zip';
      const blob = await response.blob();
      if (id !== generation || !dialog.open) return;
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      backupConfirmBox.hidden = true;
      backupDownloadButton.hidden = false;
      backupStatus.textContent = 'Backup downloaded. Store it privately.';
    } catch (failure) {
      if (id === generation && dialog.open) {
        backupStatus.textContent = '';
        backupError.textContent = failure?.message || 'Backup download failed';
      }
    } finally {
      if (id === generation && dialog.open) {
        downloadingBackup = false;
        state();
      }
    }
  });
  const accessPanel = settingsPanel(panels.access, 'Who can sign in');
  const sourceMembersKey = 'access.source_members';
  labels[sourceMembersKey] = 'Media server members';
  const sourceMemberRows = node('div', accessPanel);
  sourceMemberRows.id = 'server-access-sources';
  writers.set(sourceMembersKey, selected => {
    sourceMemberRows.replaceChildren();
    const sources = accessMeta?.sources || [];
    if (!sources.length) {
      node(
        'p',
        sourceMemberRows,
        'No Plex or Jellyfin servers configured yet. Add one in Sources to let its members sign in.',
        'hint',
      );
      return;
    }
    for (const source of sources) {
      const label = node('label', sourceMemberRows, null, 'form-checkbox');
      const input = node('input', label);
      input.type = 'checkbox';
      input.value = source.id;
      input.id = 'server-access-source-' + source.id;
      input.checked = selected.includes(source.id);
      const text =
        source.type === 'plex'
          ? `People with access to ${source.name} (Plex)`
          : source.type === 'jellyfin'
            ? `People with an account on ${source.name} (Jellyfin)`
            : `Members of ${source.name}`;
      node('span', label, text);
      input.addEventListener('change', () => {
        const next = new Set(draft[sourceMembersKey]);
        if (input.checked) next.add(source.id);
        else next.delete(source.id);
        set(sourceMembersKey, [...next]);
      });
    }
  });
  checkbox(accessPanel, 'access.accounts', 'People with a local account');
  checkbox(accessPanel, 'access.password', 'Anyone with the server password');
  const serverPasswordGroup = node('div', accessPanel, null, 'server-access-subgroup');
  serverPasswordGroup.hidden = true;
  const serverPasswordWrapper = node('label', serverPasswordGroup, null, 'server-settings-field');
  node('span', serverPasswordWrapper, 'Server password');
  const serverPasswordInput = node('input', serverPasswordWrapper);
  serverPasswordInput.type = 'password';
  serverPasswordInput.id = 'server-secrets-server_password';
  serverPasswordInput.autocomplete = 'new-password';
  serverPasswordInput.minLength = 8;
  serverPasswordInput.maxLength = 1024;
  serverPasswordInput.addEventListener('input', () => {
    serverPasswordDraft = serverPasswordInput.value;
    state();
  });
  const serverPasswordHint = node('p', serverPasswordGroup, '', 'hint');
  checkbox(accessPanel, 'access.discord_server', 'Members of Discord servers the bot has joined');
  const discordConfigHint = node(
    'p',
    accessPanel,
    'Discord bot and OAuth credentials are not configured in config.yaml.',
    'hint',
  );
  discordConfigHint.hidden = true;
  const discordServersGroup = node('div', accessPanel, null, 'server-access-subgroup');
  const excludedGuilds = 'discord.excluded_guild_ids';
  labels[excludedGuilds] = 'Discord server exclusions';
  node('h3', discordServersGroup, 'Discord servers');
  const guildRows = node('div', discordServersGroup);
  let joinedGuilds;
  writers.set(excludedGuilds, excluded => {
    guildRows.replaceChildren();
    if (!joinedGuilds?.length)
      node(
        'p',
        guildRows,
        joinedGuilds ? 'The bot hasn’t joined a Discord server.' : 'Discord server list unavailable.',
        'hint',
      );
    const servers = new Map((joinedGuilds || []).map(server => [server.id, server]));
    for (const id of excluded)
      if (!servers.has(id)) servers.set(id, { id, name: `Previously excluded server (${id})` });
    for (const { id, name, memberCount } of servers.values()) {
      const label = node('label', guildRows, null, 'form-checkbox');
      const input = node('input', label);
      input.type = 'checkbox';
      input.checked = !excluded.includes(id);
      node('span', label, name);
      if (Number.isFinite(memberCount))
        node('span', label, `${memberCount.toLocaleString()} ${memberCount === 1 ? 'member' : 'members'}`, 'hint');
      input.addEventListener('change', () => {
        const next = new Set(draft[excludedGuilds]);
        if (input.checked) next.delete(id);
        else next.add(id);
        set(excludedGuilds, [...next].sort());
        renderDiscordDestinations(draft[discordPublishKey]);
        state();
      });
      if (memberCount > 500)
        node(
          'p',
          guildRows,
          `About ${memberCount.toLocaleString()} members. Leave checked only if you want them to have access.`,
          'hint',
        );
    }
  });
  checkbox(accessPanel, 'directory.expose_discord_members', 'Show Discord members in host search');
  node('p', accessPanel, 'Directory search does not grant access.', 'hint');
  const invitePanel = settingsPanel(panels.access, 'Room invites');
  const guestsEnabledInput = checkbox(
    invitePanel,
    'guests.enabled',
    'Allow room hosts to let guests in with an invite link',
  );
  const guestsHint = node('p', invitePanel, 'Guests only see the room they were invited to.', 'hint');
  const TIER_OPTIONS = [
    ['operator', 'Owner only'],
    ['admins', 'Admins and owner'],
    ['members', 'Any admitted member'],
  ];
  const guestIssuersGrid = node('div', invitePanel, null, 'server-access-subgroup');
  field(guestIssuersGrid, 'guests.issuers', 'Who may allow guests in rooms they host', 'select', TIER_OPTIONS);
  const nights = settingsPanel(panels.access, 'Watch nights');
  field(nights, 'events.schedulers', 'Who may schedule watch nights', 'select', TIER_OPTIONS);
  const discordPublishKey = 'discord.guild_defaults';
  labels[discordPublishKey] = 'Discord publishing destinations';
  const discordPublishGroup = node('div', nights, null, 'server-access-subgroup');
  node('h3', discordPublishGroup, 'Discord publishing destinations');
  const discordPublishRows = node('div', discordPublishGroup, null, 'server-discord-destinations');
  const renderDiscordDestinations = defaults => {
    const expanded = new Set(
      [...discordPublishRows.querySelectorAll('details[open]')].map(card => card.dataset.guildId),
    );
    discordPublishRows.replaceChildren();
    const servers = new Map((joinedGuilds || []).map(server => [server.id, server]));
    for (const id of Object.keys(defaults || {})) {
      if (!servers.has(id))
        servers.set(id, { id, name: `Saved server (${id})`, textChannels: [], voiceChannels: [], offline: true });
    }
    if (!servers.size) {
      node(
        'p',
        discordPublishRows,
        joinedGuilds ? 'The bot hasn’t joined a Discord server.' : 'Discord server list unavailable.',
        'hint',
      );
      return;
    }
    const excludedSet = new Set(draft?.['discord.excluded_guild_ids'] || []);
    const updateGuild = (guildId, mutate) => {
      const nextAll = structuredClone(draft?.[discordPublishKey] || {});
      const current = nextAll[guildId] || {
        externalEvents: false,
        textChannels: [],
        voiceChannels: [],
        defaultTextChannel: '',
        defaultVoiceChannel: '',
      };
      mutate(current);
      if (current.defaultTextChannel && !current.textChannels.includes(current.defaultTextChannel))
        current.defaultTextChannel = '';
      if (current.defaultVoiceChannel && !current.voiceChannels.includes(current.defaultVoiceChannel))
        current.defaultVoiceChannel = '';
      nextAll[guildId] = current;
      set(discordPublishKey, nextAll);
      return current;
    };
    for (const guild of servers.values()) {
      const id = guild.id;
      const saved = (defaults || {})[id] || {
        externalEvents: false,
        textChannels: [],
        voiceChannels: [],
        defaultTextChannel: '',
        defaultVoiceChannel: '',
      };
      const isExcluded = excludedSet.has(id);
      const card = node('details', discordPublishRows, null, 'server-discord-guild');
      card.dataset.guildId = id;
      card.open = expanded.has(id);
      const head = node('summary', card, null, 'server-discord-guild-head');
      node('strong', head, guild.name || id);
      if (isExcluded) node('span', head, 'Excluded', 'hint');
      else if (guild.offline) node('span', head, 'Offline', 'hint');

      const extLabel = node('label', card, null, 'form-checkbox');
      const extInput = node('input', extLabel);
      extInput.type = 'checkbox';
      extInput.checked = !!saved.externalEvents;
      extInput.dataset.fixed = String(isExcluded);
      node('span', extLabel, 'Allow events without a voice channel');
      if (guild.canCreateEvents === false) node('span', extLabel, '(bot lacks Create Events)', 'hint');

      for (const kind of ['text', 'voice']) {
        const text = kind === 'text';
        const allowed = text ? 'textChannels' : 'voiceChannels';
        const primary = text ? 'defaultTextChannel' : 'defaultVoiceChannel';
        const channels = new Map((guild[allowed] || []).map(ch => [ch.id, ch]));
        for (const cid of saved[allowed]) {
          if (!channels.has(cid)) channels.set(cid, { id: cid, missing: true });
        }
        const group = node('div', card, null, 'server-discord-channel-group');
        node('strong', group, text ? 'Text channels for room cards' : 'Voice channels for events');
        if (!channels.size) {
          node('p', group, 'No channels found.', 'hint');
          continue;
        }
        const toolbar = node('div', group, null, 'channel-tools');
        const filter = node('input', toolbar);
        filter.type = 'search';
        filter.placeholder = 'Find a ' + kind + ' channel';
        filter.setAttribute('aria-label', filter.placeholder);
        filter.hidden = channels.size <= 6;
        const enable = node('button', toolbar, 'Enable all', 'quiet');
        const clear = node('button', toolbar, 'Clear all', 'quiet');
        enable.type = clear.type = 'button';
        const status = node('p', group, null, 'hint');
        const list = node('div', group, null, 'channel-options');
        const rows = [];
        const empty = node('p', group, 'No matching channels.', 'hint');
        const update = mutate => sync(updateGuild(id, mutate));
        const fixed = (control, disabled) => {
          control.disabled = disabled;
          control.dataset.fixed = String(disabled);
        };
        for (const ch of channels.values()) {
          const name =
            !ch.name || (/^_*hidden_*$/i.test(ch.name) && ch.name.includes('_'))
              ? (ch.missing ? 'Missing channel' : 'Hidden channel') + ' · ' + ch.id.slice(-6)
              : (text ? '#' : '') + ch.name;
          const available = !ch.missing && ch[text ? 'canPublish' : 'canCreateEvents'] !== false;
          const row = node('div', list, null, 'channel-option');
          const label = node('label', row, null, 'form-checkbox');
          const check = node('input', label);
          check.type = 'checkbox';
          node('span', label, name);
          if (!available && !ch.missing) node('small', label, 'Missing permissions', 'hint');
          const button = node('button', row, 'Set default', 'quiet');
          button.type = 'button';
          check.addEventListener('change', () =>
            update(g => {
              g[allowed] = check.checked ? [...g[allowed], ch.id] : g[allowed].filter(cid => cid !== ch.id);
            }),
          );
          button.addEventListener('click', () =>
            update(g => {
              if (!g[allowed].includes(ch.id)) g[allowed].push(ch.id);
              g[primary] = g[primary] === ch.id ? '' : ch.id;
            }),
          );
          rows.push({ cid: ch.id, name, available, row, check, button });
        }
        function sync(entry) {
          const selected = new Set(entry[allowed]);
          const query = filter.value.trim().toLowerCase().replace(/^#/, '');
          let matches = 0,
            canAdd = false,
            canClear = false,
            defaultName = '';
          for (const { cid, name, available, row, check, button } of rows) {
            const isDefault = entry[primary] === cid;
            if (isDefault) defaultName = name;
            row.hidden = !name.toLowerCase().includes(query);
            check.checked = selected.has(cid);
            fixed(check, isExcluded || (!available && !check.checked));
            fixed(button, isExcluded || (!available && !isDefault));
            button.textContent = isDefault ? 'Default' : 'Set default';
            button.setAttribute('aria-label', 'Default ' + kind + ' channel ' + name);
            button.setAttribute('aria-pressed', String(isDefault));
            if (!row.hidden) {
              matches++;
              canAdd ||= available && !check.checked;
              canClear ||= check.checked;
            }
          }
          enable.textContent = query ? 'Enable matches' : 'Enable all';
          clear.textContent = query ? 'Clear matches' : 'Clear all';
          fixed(enable, isExcluded || !canAdd);
          fixed(clear, isExcluded || !canClear);
          empty.hidden = matches > 0;
          status.textContent = selected.size + ' enabled' + (defaultName ? ' · Default: ' + defaultName : '');
        }
        enable.addEventListener('click', () =>
          update(g => {
            g[allowed] = [
              ...new Set([...g[allowed], ...rows.filter(r => !r.row.hidden && r.available).map(r => r.cid)]),
            ];
          }),
        );
        clear.addEventListener('click', () =>
          update(g => {
            const keep = new Set(rows.filter(r => r.row.hidden).map(r => r.cid));
            g[allowed] = g[allowed].filter(cid => keep.has(cid));
          }),
        );
        filter.addEventListener('input', () => sync(draft[discordPublishKey]?.[id] || saved));
        sync(saved);
      }

      extInput.addEventListener('change', () => {
        updateGuild(id, g => {
          g.externalEvents = extInput.checked;
        });
      });
    }
  };
  writers.set(discordPublishKey, defaults => renderDiscordDestinations(defaults));
  const accessEmptyWarning = node('p', panels.access, 'Turn on at least one sign-in method.', 'server-settings-error');
  accessEmptyWarning.id = 'server-access-empty-warning';
  accessEmptyWarning.hidden = true;
  const operatorLockoutWarning = node(
    'p',
    panels.access,
    'Warning: none of the selected sign-in methods match your server owner account. After restart, you could lose access to Server settings unless another operator identity can sign in.',
    'server-source-problem server-access-warning',
  );
  operatorLockoutWarning.id = 'server-access-lockout-warning';
  accessPanel.prepend(accessEmptyWarning, operatorLockoutWarning);
  operatorLockoutWarning.hidden = true;
  function hasEntryRule() {
    return !!(
      draft?.['access.discord_server'] ||
      draft?.['access.source_members']?.length ||
      draft?.['access.accounts'] ||
      draft?.['access.password']
    );
  }
  function isOperatorLockedOut() {
    const op = accessMeta?.operatorSignIn;
    if (!op || !draft) return false;
    const hasKnownMethod = op.discord || op.plex || op.accounts || op.jellyfinSourceIds?.length > 0;
    if (!hasKnownMethod) return false;
    const selectedSources = draft['access.source_members'] || [];
    const plexIds = new Set((accessMeta?.sources || []).filter(s => s.type === 'plex').map(s => s.id));
    if (op.discord && draft['access.discord_server']) return false;
    if (op.accounts && draft['access.accounts']) return false;
    if (op.plex && selectedSources.some(id => plexIds.has(id))) return false;
    if (op.jellyfinSourceIds?.some(id => selectedSources.includes(id))) return false;
    return true;
  }
  function updateAccessUi() {
    const passwordOn = !!draft?.['access.password'];
    serverPasswordGroup.hidden = !passwordOn;
    serverPasswordInput.placeholder = base?.['access.password'] ? 'Saved; type to change' : 'Enter a server password';
    serverPasswordHint.textContent = base?.['access.password']
      ? 'Leave blank to keep the current password. Changing it signs out current password guests.'
      : 'Required to enable server password entry.';
    discordConfigHint.hidden = accessMeta?.discordConfigured !== false;
    discordServersGroup.hidden = !draft?.['access.discord_server'];
    discordPublishGroup.hidden =
      accessMeta?.discordConfigured === false &&
      !Object.keys(draft?.['discord.guild_defaults'] || {}).length &&
      !(joinedGuilds || []).length;
    const publicWebOff = accessMeta?.publicWeb === false;
    guestsEnabledInput.dataset.fixed = publicWebOff ? 'true' : '';
    guestIssuersGrid.hidden = !draft?.['guests.enabled'];
    guestsHint.textContent = publicWebOff
      ? 'Requires the public web app (server.public_web_app: true).'
      : 'Guests only see the room they were invited to.';
    const anyRule = hasEntryRule();
    accessEmptyWarning.hidden = !draft || anyRule;
    operatorLockoutWarning.hidden = !draft || !anyRule || !isOperatorLockedOut();
    accountsPanel.updateAccess(
      accessMeta ? { running: accessMeta.runningAccounts, saved: base?.['access.accounts'] } : {},
    );
    const managed = !!accessMeta?.managedRoomUploads;
    uploads.hidden = managed;
    managedUploads.hidden = !managed;
    roomUploadsGrid.hidden = !draft?.['uploads.enabled'] || managed;
    // No default room and nobody able to make one would leave no room at all.
    defaultRoomBox.disabled = draft?.['rooms.creators'] === 'nobody';
    roomCreators.querySelector('[value=nobody]').disabled = !draft?.['rooms.default_room'];
  }
  const defaultRoomPanel = settingsPanel(panels.rooms, 'Default room');
  const defaultRoomBox = checkbox(defaultRoomPanel, 'rooms.default_room', 'Keep a default room everyone lands in');
  const roomCreators = field(defaultRoomPanel, 'rooms.creators', 'Who can create rooms', 'select', [
    ...TIER_OPTIONS,
    ['nobody', 'Nobody'],
  ]);
  const capacity = node('div', settingsPanel(panels.rooms, 'Room limits'), null, 'server-settings-grid');
  for (const [name, label] of [
    ['max_saved', 'Saved rooms'],
    ['max_open', 'Open rooms'],
    ['max_members', 'Viewers per room'],
    ['max_people', 'People on the server'],
    ['recovery_seconds', 'Reconnect window (seconds)'],
    ['max_queue', 'Upcoming videos per room'],
  ]) {
    const input = field(capacity, 'rooms.' + name, label, 'number');
    if (name === 'recovery_seconds') {
      const hint = node('small', input.parentElement, 'How long to hold viewer places after a restart.', 'hint');
      hint.id = 'server-recovery-hint';
      input.setAttribute('aria-describedby', hint.id);
    }
  }
  const sharing = settingsPanel(panels.rooms, 'Direct file sharing');
  switchRow(sharing, 'rooms.direct_sharing', 'Allow direct file sharing');
  node('p', sharing, 'Viewers can share files directly between browsers. Requires UbuPlayer.', 'hint');
  const managedUploads = settingsPanel(panels.rooms, 'Temporary room uploads');
  managedUploads.hidden = true;
  node('p', managedUploads, 'The Uploads source controls room uploads and storage limits.', 'hint');
  const editUploads = node('button', managedUploads, 'Open Sources', 'quiet');
  editUploads.type = 'button';
  editUploads.addEventListener('click', () => selectSection('sources'));
  const uploads = settingsPanel(panels.rooms, 'Temporary room uploads');
  switchRow(uploads, 'uploads.enabled', 'Allow room uploads');
  node('p', uploads, 'Private to each room; deleted automatically on expiry or close.', 'hint');
  const roomUploadsGrid = node('div', uploads, null, 'server-settings-grid');
  const maxFileInput = field(roomUploadsGrid, 'uploads.max_file_mb', 'Max file size (MB)', 'number');
  maxFileInput.max = '65536';
  const maxTotalInput = field(roomUploadsGrid, 'uploads.max_total_mb', 'Total storage limit (MB)', 'number');
  maxTotalInput.max = '1048576';
  const expireHoursInput = field(roomUploadsGrid, 'uploads.expire_hours', 'Expire after (hours)', 'number');
  expireHoursInput.max = '720';
  const permissions = settingsPanel(panels.rooms, 'New room permissions');
  node(
    'p',
    permissions,
    'For rooms created from now on. Hosts also receive viewer permissions. To change Main room or another existing room, open it and use its room settings.',
    'hint',
  );
  const table = node('table', permissions, null, 'room-permission-table');
  table.setAttribute('aria-label', 'New room permissions');
  const head = node('tr', node('thead', table));
  for (const text of ['Permission', 'Host', 'Viewer']) {
    const cell = node('th', head, text);
    cell.scope = 'col';
    if (text !== 'Permission') cell.dataset.permissionRole = text === 'Host' ? 'host' : 'viewer';
  }
  const PERMISSION_LABELS = {
    playPause: 'Play / pause',
    seek: 'Seek',
    chooseMedia: 'Skip / replay',
    addQueue: 'Add to queue',
    suggestMedia: 'Suggest media',
    editQueue: 'Edit queue',
    autoplay: 'Manage auto-play',
    roomSettings: 'Room settings',
    closeRoom: 'Close room',
    deleteRoom: 'Delete room',
    continueWithoutHost: 'Continue without hosts',
    addHosts: 'Add hosts',
    kickParticipants: 'Kick viewers',
    announce: 'Send announcements',
    runPolls: 'Run polls',
  };
  const body = node('tbody', table),
    blocked = VIEWER_BLOCKED;
  for (const cap of CAPABILITIES) {
    const label = PERMISSION_LABELS[cap] || cap;
    const row = node('tr', body),
      heading = node('th', row, label);
    heading.scope = 'row';
    for (const role of ['host', 'viewer']) {
      const key = 'rooms.' + (role === 'host' ? 'host' : 'viewer') + '_permissions';
      labels[key] = (role === 'host' ? 'Host' : 'Viewer') + ' permissions';
      const control = controls.permissionButton(document, {
        label: (role === 'host' ? 'Host' : 'Viewer') + ': ' + label,
        action: () => {
          const value = draft[key];
          set(key, value.includes(cap) ? value.filter(name => name !== cap) : [...value, cap]);
        },
      });
      node('td', row).append(control.element);
      permissionControls.push({ key, role, cap, control, blocked: role === 'viewer' && blocked.includes(cap) });
    }
  }
  const playback = settingsPanel(panels.transcoding, 'Client playback');
  switchRow(playback, 'transcoding.ubuplayer', 'Allow UbuPlayer client playback');
  node(
    'p',
    playback,
    'Lets viewers play more files on their own device, reducing the need for server conversion.',
    'hint',
  );
  const conversion = settingsPanel(panels.transcoding, 'Server conversion');
  const transcoding = node('div', conversion, null, 'server-settings-grid');
  const policy = field(transcoding, 'transcoding.policy', 'Conversion policy', 'select', [
    ['follow_provider', 'Follow the media server'],
    ['disabled', 'Disabled'],
    ['override', 'Allow conversion'],
  ]);
  policy.hidden = true;
  const policyGroup = node('div', policy.parentElement, null, 'button-group');
  policyGroup.setAttribute('role', 'group');
  policyGroup.setAttribute('aria-label', 'Conversion policy');
  for (const option of policy.options) {
    const button = node('button', policyGroup, option.textContent, 'group-button');
    button.type = 'button';
    button.dataset.value = option.value;
  }
  controls.bindSelect(policy, policyGroup);
  const encoderOptions = node('div', conversion);
  const encoderGrid = node('div', encoderOptions, null, 'server-settings-grid');
  field(encoderGrid, 'transcoding.encoder', 'uburoom encoder', 'select', [
    ['auto', 'Automatic'],
    ['hardware', 'Hardware'],
    ['qsv', 'Intel Quick Sync'],
    ['nvenc', 'NVIDIA NVENC'],
    ['software', 'Software'],
  ]);
  field(encoderGrid, 'transcoding.max_jobs', 'Maximum shared conversion jobs', 'number');
  checkbox(encoderOptions, 'transcoding.provider', 'Allow media server conversion');
  checkbox(encoderOptions, 'transcoding.uburoom', 'Allow uburoom conversion');
  checkbox(encoderOptions, 'transcoding.cpu_fallback', 'Allow software fallback');
  node('h3', encoderOptions, 'uburoom video formats');
  node('p', encoderOptions, 'Discord Activity can play these formats with hardware acceleration turned off.', 'hint');
  labels['transcoding.formats'] = 'uburoom video formats';
  const formatInputs = [];
  for (const format of ['av1', 'vp9', 'vp8']) {
    const row = node('label', encoderOptions, null, 'form-checkbox'),
      input = node('input', row);
    input.type = 'checkbox';
    node('span', row, format.toUpperCase());
    formatInputs.push([format, input]);
    input.addEventListener('change', () =>
      set(
        'transcoding.formats',
        input.checked
          ? [...draft['transcoding.formats'], format]
          : draft['transcoding.formats'].filter(name => name !== format),
      ),
    );
  }
  writers.set('transcoding.formats', value => {
    for (const [format, input] of formatInputs) input.checked = value.includes(format);
  });
  const qualityPanel = settingsPanel(panels.transcoding, 'Offered video qualities');
  checkbox(qualityPanel, 'transcoding.allow_original', 'Offer Original quality');
  node('p', qualityPanel, 'Maximum height and bitrate; videos are not upscaled. Original is separate.', 'hint');
  const qualityHead = node('div', qualityPanel, null, 'server-quality-row hint');
  node('span', qualityHead, 'Height (px)');
  node('span', qualityHead, 'Bitrate (Mbps)');
  const qualities = node('div', qualityPanel);
  const duplicateQuality = node(
    'p',
    qualityPanel,
    'Each quality needs a different height or bitrate.',
    'server-settings-error',
  );
  duplicateQuality.setAttribute('role', 'status');
  qualities.id = 'server-settings-qualities';
  labels['transcoding.qualities'] = 'Offered video qualities';
  const add = node('button', qualityPanel, 'Add quality', 'quiet');
  add.type = 'button';
  add.id = 'server-settings-add-quality';
  function renderQualities(value) {
    qualities.replaceChildren();
    value.forEach((pair, index) => {
      const row = node('div', qualities, null, 'server-quality-row');
      for (const [position, label, min, max, step] of [
        [0, 'Height (px)', 144, 4320, 2],
        [1, 'Bitrate (Mbps)', 0.1, 200, 0.001],
      ]) {
        const input = node('input', row);
        input.type = 'number';
        input.min = min;
        input.max = max;
        input.step = step;
        input.required = true;
        input.value = pair[position];
        input.setAttribute('aria-label', label + ' for quality ' + (index + 1));
        input.addEventListener('input', () => {
          draft['transcoding.qualities'][index][position] = input.valueAsNumber;
          state();
        });
      }
      const remove = controls.button(document, {
        label: 'Remove quality ' + (index + 1),
        icon: 'close',
        iconOnly: true,
        action: () => {
          draft['transcoding.qualities'].splice(index, 1);
          renderQualities(draft['transcoding.qualities']);
          state();
          add.focus();
        },
      });
      row.append(remove);
    });
  }
  writers.set('transcoding.qualities', renderQualities);
  add.addEventListener('click', () => {
    if (draft['transcoding.qualities'].length >= 32) return;
    draft['transcoding.qualities'].push([480, 1]);
    renderQualities(draft['transcoding.qualities']);
    state();
    qualities.lastElementChild.querySelector('input').focus();
  });

  // Downloads (docs/ui-behavior.md, Server settings → Downloads).
  const downloadsPanel = settingsPanel(panels.downloads, 'Downloads');
  node(
    'p',
    downloadsPanel,
    'Converted copies use the Transcoding settings and count against its shared conversion jobs.',
    'hint',
  );
  switchRow(downloadsPanel, 'downloads.enabled', 'Allow downloads');
  const downloadsGroup = node('div', downloadsPanel, null, 'server-settings-downloads');
  checkbox(downloadsGroup, 'downloads.allow_original', 'Original files');
  const convertedInput = checkbox(downloadsGroup, 'downloads.allow_converted', 'Converted copies');
  const convertedHint = node('p', downloadsGroup, null, 'hint');
  convertedHint.id = 'server-downloads-converted-hint';
  const downloadsGrid = node('div', downloadsGroup, null, 'server-settings-grid');
  field(downloadsGrid, 'downloads.max_copies_per_person', 'Copies per person', 'number').max = '50';
  const uploadCap = field(downloadsGrid, 'downloads.max_upload_mbps', 'Upload cap (Mbps)', 'number');
  uploadCap.min = '0';
  uploadCap.max = '100000';
  field(downloadsGrid, 'downloads.keep_hours', 'Keep copies (hours)', 'number').max = '720';
  field(downloadsGrid, 'downloads.max_total_gb', 'Disk budget (GB)', 'number').max = '100000';
  const downloadsFolder = field(downloadsGrid, 'downloads.directory', 'Folder', 'text');
  downloadsFolder.placeholder = 'Blank: downloads in the data folder';
  node('small', uploadCap.parentElement, '0 for unlimited', 'hint');
  node('h3', downloadsGroup, 'Libraries');
  labels['downloads.libraries'] = 'Download libraries';
  const everyRow = node('label', downloadsGroup, null, 'form-checkbox'),
    everyInput = node('input', everyRow);
  everyInput.type = 'checkbox';
  everyInput.id = 'server-downloads-every-library';
  node('span', everyRow, 'Every library');
  const libraryList = node('div', downloadsGroup, null, 'server-downloads-libraries');
  libraryList.id = 'server-downloads-libraries';
  /** @type {{id: string, name: string, libraries?: {id: string, name: string}[]}[] | undefined} */
  let downloadSources;
  let downloadSourcesLoading = false;
  const libraryInputs = [];
  // Every source with the libraries it offers; one with none to choose from (YouTube) is one choice.
  async function loadDownloadSources() {
    const id = generation;
    const list = await request('/api/operator/sources').catch(() => null);
    const sources = await Promise.all(
      (list?.sources || []).map(async source => {
        const details = await request('/api/operator/sources/details?id=' + encodeURIComponent(source.id)).catch(
          () => null,
        );
        const libraries = details?.libraries?.filter(library => library.offered);
        return { id: source.id, name: source.name || source.id, libraries: libraries?.length ? libraries : undefined };
      }),
    );
    if (id !== generation) return;
    downloadSources = sources;
    renderDownloadLibraries();
    state();
  }
  function everyChoice() {
    return Object.fromEntries(
      (downloadSources || []).map(source => [
        source.id,
        source.libraries ? source.libraries.map(library => library.id) : true,
      ]),
    );
  }
  function renderDownloadLibraries() {
    libraryList.replaceChildren();
    libraryInputs.length = 0;
    if (!downloadSources) {
      node('p', libraryList, 'Reading libraries…', 'hint');
      return;
    }
    if (!downloadSources.length) node('p', libraryList, 'No media sources yet.', 'hint');
    for (const source of downloadSources) {
      const group = node('fieldset', libraryList, null, 'server-source-libraries');
      node('legend', group, source.name);
      for (const library of source.libraries || [undefined]) {
        const row = node('label', group, null, 'form-checkbox'),
          input = node('input', row);
        input.type = 'checkbox';
        node('span', row, library ? library.name : 'All of ' + source.name);
        input.addEventListener('change', () => {
          const next = structuredClone(draft['downloads.libraries'] || everyChoice());
          if (!library) next[source.id] = input.checked;
          else {
            const all = source.libraries.map(item => item.id),
              current = next[source.id];
            const chosen = new Set(Array.isArray(current) ? current : current === true ? all : []);
            if (input.checked) chosen.add(library.id);
            else chosen.delete(library.id);
            next[source.id] = all.filter(item => chosen.has(item));
          }
          set('downloads.libraries', next);
        });
        libraryInputs.push({ input, source, library });
      }
    }
  }
  // Turning it off starts from every library chosen, so nothing is taken away until it is unticked.
  everyInput.addEventListener('change', () => set('downloads.libraries', everyInput.checked ? null : everyChoice()));
  writers.set('downloads.libraries', () => {});
  function updateDownloadsUi() {
    if (!draft) return;
    downloadsGroup.hidden = !draft['downloads.enabled'];
    // Converted copies are uburoom's own encodes: they need conversion allowed and an uburoom format.
    const why =
      draft['transcoding.policy'] === 'disabled'
        ? 'Off while Transcoding is disabled. Original files still work.'
        : !draft['transcoding.formats']?.length
          ? 'Off until Transcoding offers an uburoom video format. Original files still work.'
          : '';
    convertedInput.dataset.fixed = why ? 'true' : '';
    convertedHint.textContent = why;
    convertedHint.hidden = !why;
    const choice = draft['downloads.libraries'];
    everyInput.checked = choice === null || choice === undefined;
    libraryList.hidden = everyInput.checked;
    if (!downloadSources && !downloadSourcesLoading && dialog.open) {
      downloadSourcesLoading = true;
      renderDownloadLibraries();
      void loadDownloadSources().finally(() => (downloadSourcesLoading = false));
    }
    // A choice can only be made once the libraries are known.
    everyInput.dataset.fixed = downloadSources ? '' : 'true';
    for (const { input, source, library } of libraryInputs) {
      const value = choice?.[source.id];
      input.checked = library ? value === true || (Array.isArray(value) && value.includes(library.id)) : value === true;
    }
  }
  function render() {
    for (const [key, write] of writers) write(draft[key]);
    content.hidden = false;
    state();
  }
  function showConflicts() {
    resolutions.replaceChildren();
    for (const key of conflicts) {
      const row = node('div', resolutions, null, 'server-conflict');
      node('strong', row, labels[key]);
      const describe = value =>
        key === 'server.network'
          ? networkAddress(value, networkMeta) + ', port ' + value.port
          : typeof value === 'boolean'
            ? value
              ? 'Enabled'
              : 'Disabled'
            : Array.isArray(value)
              ? key === 'transcoding.qualities'
                ? value.map(pair => pair[0] + 'p / ' + pair[1] + ' Mbps').join(', ')
                : key === 'access.source_members'
                  ? value.map(id => (accessMeta?.sources || []).find(s => s.id === id)?.name || id).join(', ') || 'None'
                  : value.map(name => PERMISSION_LABELS[name] || name.toUpperCase()).join(', ') || 'None'
              : {
                  follow_provider: 'Follow media server settings',
                  override: 'Allow conversion',
                  disabled: 'Disable conversion',
                  auto: 'Automatic',
                  hardware: 'Hardware',
                  qsv: 'Intel Quick Sync',
                  nvenc: 'NVIDIA NVENC',
                  software: 'Software',
                }[value] || String(value);
      node('p', row, 'Saved: ' + describe(base[key]) + '. Your draft: ' + describe(draft[key]) + '.', 'hint');
      for (const [label, useSaved] of [
        ['Use saved value', true],
        ['Keep my change', false],
      ]) {
        const button = node('button', row, label, 'quiet');
        button.type = 'button';
        button.setAttribute('aria-label', label + ' for ' + labels[key]);
        button.addEventListener('click', () => {
          if (useSaved) draft[key] = structuredClone(base[key]);
          conflicts.delete(key);
          showConflicts();
          render();
          if (!conflicts.size) message.textContent = 'Your draft is kept. Review and Save.';
        });
      }
    }
    state();
  }
  async function load(rebase = false) {
    if (busy) return;
    const id = ++generation,
      patch = rebase ? changes() : {},
      reviewFocused = document.activeElement === review;
    busy = true;
    state();
    message.textContent = 'Loading saved settings…';
    error.textContent = '';
    try {
      const [value, guilds, running] = await Promise.all([
        request('/api/operator/settings/saved'),
        request('/api/operator/discord/servers').catch(() => null),
        request('/api/operator/settings').catch(() => null),
      ]);
      if (id !== generation || !dialog.open) return;
      canRestart = !!running?.canRestart;
      restartPending = Boolean(value.restartPending);
      joinedGuilds = Array.isArray(guilds?.servers) ? guilds.servers : undefined;
      accessMeta = value.access;
      networkMeta = value.network;
      networkPanel.setContext(networkMeta);
      sourcesDirty = false;
      const keepPassword = rebase ? patch['secrets.server_password'] : undefined;
      delete patch['secrets.server_password'];
      conflicts = new Set(
        Object.keys(patch).filter(
          key => !same(key, base[key], value.settings[key]) && !same(key, patch[key], value.settings[key]),
        ),
      );
      base = structuredClone(value.settings);
      draft = { ...structuredClone(base), ...patch };
      serverPasswordDraft = keepPassword || '';
      serverPasswordInput.value = serverPasswordDraft;
      revision = value.revision;
      review.hidden = true;
      showConflicts();
      render();
      message.textContent = rebase
        ? conflicts.size
          ? 'Choose which values to keep below, then review and Save.'
          : 'Latest settings loaded. Your changes are kept; review and Save.'
        : '';
    } catch (failure) {
      if (id === generation && dialog.open) {
        message.textContent = '';
        error.textContent = failure.message;
        review.hidden = false;
        review.textContent = rebase ? 'Review latest settings' : 'Retry loading';
      }
    } finally {
      if (id === generation && dialog.open) {
        busy = false;
        state();
        if (reviewFocused)
          (!review.hidden ? review : resolutions.querySelector('button') || (dirty() ? save : tabs[section])).focus({
            preventScroll: true,
          });
        refreshAfterSourceSave();
      }
    }
  }
  review.addEventListener('click', () => void load(!!base));
  /** The address uburoom moves to at this restart, when it is a different one. */
  function newAddress() {
    const saved = base?.['server.network']?.publicUrl;
    return saved && saved !== networkMeta?.current ? saved : '';
  }
  async function waitForRestart(id, previousBoot) {
    const moved = newAddress();
    if (moved) {
      const box = node('div', resolutions, null, 'server-conflict');
      node('strong', box, 'uburoom is moving to a new address');
      const line = node('p', box, 'In a few seconds, open ');
      const link = node('a', line, moved);
      link.href = moved;
      line.append(
        ` and sign in within ${networkMeta.trialMinutes} minutes to keep it. Otherwise it goes back to ${networkMeta.current}.`,
      );
      if (networkMeta.certificateWarning)
        node('p', box, 'Your browser may show a security warning there first. Accept it to continue.', 'hint');
      link.focus();
    }
    const deadline = Date.now() + 20000;
    await new Promise(resolve => setTimeout(resolve, 400));
    while (id === generation && dialog.open && Date.now() < deadline) {
      try {
        const res = await fetch('/health', { cache: 'no-store', signal: AbortSignal.timeout(2000) });
        const health = res.ok ? await res.json() : null;
        if (id !== generation || !dialog.open) return;
        if (
          health?.ok === true &&
          health.service === 'uburoom' &&
          health.setup !== true &&
          typeof health.bootId === 'string' &&
          health.bootId &&
          health.bootId !== previousBoot
        ) {
          if (moved) location.assign(moved);
          else location.reload();
          return;
        }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 400));
    }
    if (id === generation && dialog.open) {
      restarting = false;
      // The old address may simply be gone: the link is the way on, not another restart.
      if (moved) restartPending = sourcesPending = false;
      state();
      message.textContent = moved ? '' : 'Could not confirm uburoom restarted. Refresh the page to check.';
      if (!moved && document.activeElement === document.body)
        (restartButton.hidden ? manualRestart : restartButton).focus();
    }
  }
  async function triggerRestart(confirmActive) {
    if (restarting || busy || saving || sourcesWriting || downloadingBackup) return;
    if (dirty()) {
      error.textContent = 'Save or discard your draft changes before restarting.';
      return;
    }
    if (sourcesPanel.hasDraft()) {
      error.textContent = 'Save or cancel the open Sources form before restarting.';
      return;
    }
    const id = generation;
    restarting = true;
    state();
    error.textContent = '';
    resolutions.replaceChildren();
    message.textContent = 'Restarting uburoom…';
    try {
      const result = await request('/api/operator/restart', { confirmActive });
      if (id !== generation || !dialog.open) return;
      if (typeof result?.bootId !== 'string' || !result.bootId) {
        restarting = false;
        state();
        message.textContent =
          'Restart requested, but could not verify the running instance. Refresh the page to check.';
        (restartButton.hidden ? manualRestart : restartButton).focus();
        return;
      }
      message.textContent = 'Restarting uburoom… Waiting for the server to reconnect.';
      void waitForRestart(id, result.bootId);
    } catch (failure) {
      if (id !== generation || !dialog.open) return;
      restarting = false;
      state();
      message.textContent = '';
      if (failure.status === 409 && failure.response?.code === 'ACTIVE_ROOMS') {
        const box = node('div', resolutions, null, 'server-conflict');
        node('strong', box, 'Active watch rooms');
        const viewers = failure.response.activeViewers || 0;
        const rooms = failure.response.openRooms || 0;
        node(
          'p',
          box,
          `${viewers} active ${viewers === 1 ? 'viewer' : 'viewers'} across ${rooms} open ${rooms === 1 ? 'room' : 'rooms'}. Restarting now will interrupt playback.`,
          'hint',
        );
        const proceed = node('button', box, 'Restart anyway', 'danger-button');
        proceed.type = 'button';
        proceed.addEventListener('click', () => void triggerRestart(true));
        const keep = node('button', box, 'Keep running', 'quiet');
        keep.type = 'button';
        keep.addEventListener('click', () => {
          resolutions.replaceChildren();
          (restartButton.hidden ? manualRestart : restartButton).focus();
        });
        proceed.focus();
      } else {
        error.textContent = failure.message;
        if (document.activeElement === document.body) (restartButton.hidden ? manualRestart : restartButton).focus();
      }
    }
  }
  restartButton.addEventListener('click', () => void triggerRestart(false));
  async function performSave({ andRestart = false } = {}) {
    if (save.disabled || busy) return;
    if (andRestart && sourcesPanel.hasDraft()) {
      error.textContent = 'Save or cancel the open Sources form before restarting.';
      selectSection('sources');
      return;
    }
    for (const input of content.querySelectorAll('input,select'))
      if (savedControl(input) && !input.validity.valid) {
        selectSection(Object.keys(panels).find(key => panels[key].contains(input)));
        input.reportValidity();
        return;
      }
    if (!hasEntryRule()) {
      selectSection('access');
      error.textContent = 'Turn on at least one sign-in method.';
      return;
    }
    if (draft['access.password'] && !base['access.password'] && !serverPasswordDraft) {
      selectSection('access');
      error.textContent = 'Enter a server password to enable password entry.';
      serverPasswordInput.focus();
      return;
    }
    if (serverPasswordDraft.length > 0 && [...serverPasswordDraft].length < 8) {
      selectSection('access');
      error.textContent = 'Server password must contain at least 8 characters.';
      serverPasswordInput.focus();
      return;
    }
    if (draft['uploads.max_total_mb'] < draft['uploads.max_file_mb']) {
      selectSection('rooms');
      error.textContent = 'Total room upload storage limit must be at least the max file size.';
      maxTotalInput.focus();
      return;
    }
    const pairs = draft['transcoding.qualities'];
    if (
      (!draft['transcoding.allow_original'] && !pairs.length) ||
      new Set(pairs.map(pair => pair.join(':'))).size !== pairs.length
    ) {
      selectSection('transcoding');
      error.textContent = 'Offer Original or at least one quality, without duplicate qualities.';
      return;
    }
    if (
      !draft['transcoding.allow_original'] &&
      (draft['transcoding.policy'] === 'disabled' || (!draft['transcoding.provider'] && !draft['transcoding.uburoom']))
    ) {
      selectSection('transcoding');
      error.textContent = 'Without Original, every video needs conversion. Allow conversion or offer Original.';
      return;
    }
    const id = generation,
      submitted = structuredClone(draft),
      patch = changes(),
      activeBtn = andRestart ? saveAndRestart : save,
      saveFocused = document.activeElement === activeBtn;
    busy = saving = true;
    savingRestart = andRestart;
    state();
    error.textContent = '';
    message.textContent = andRestart ? 'Saving settings…' : 'Saving…';
    let auditWarning = false;
    let savedOk = false;
    try {
      try {
        await request('/api/operator/settings/saved', { revision, changes: patch });
      } catch (failure) {
        if (!failure.response?.saved) throw failure;
        auditWarning = true;
      }
      if (id !== generation || !dialog.open) return;
      savedOk = true;
      base = structuredClone(submitted);
      draft = submitted;
      serverPasswordDraft = '';
      serverPasswordInput.value = '';
      revision = undefined;
      restartPending = true;
      message.textContent = auditWarning ? 'Saved, but audit recording could not be confirmed.' : '';
      try {
        const latest = await request('/api/operator/settings/saved');
        if (id !== generation || !dialog.open) return;
        accessMeta = latest.access;
        networkMeta = latest.network;
        networkPanel.setContext(networkMeta);
        base = structuredClone(latest.settings);
        draft = structuredClone(base);
        revision = latest.revision;
        restartPending = Boolean(latest.restartPending);
        sourcesPanel.setRevision?.(latest.revision);
        render();
      } catch (failure) {
        if (id === generation && dialog.open) {
          error.textContent = 'Settings were saved, but could not be reloaded. ' + failure.message;
          review.hidden = false;
          review.textContent = 'Reload saved settings';
        }
      }
    } catch (failure) {
      if (id === generation && dialog.open) {
        if (failure.status === 409) {
          error.textContent = 'Another edit was saved. Your draft is kept. Review the latest settings before saving.';
          message.textContent = '';
          review.hidden = false;
          review.textContent = 'Review latest settings';
          revision = undefined;
        } else {
          error.textContent = failure.message;
          message.textContent = 'Your draft is kept.';
        }
      }
    } finally {
      if (id === generation && dialog.open) {
        busy = saving = savingRestart = false;
        state();
        if (!andRestart && saveFocused && [document.body, dialog, activeBtn].includes(document.activeElement))
          (!review.hidden ? review : !restartButton.hidden ? restartButton : close).focus({ preventScroll: true });
      }
    }
    if (savedOk && andRestart && id === generation && dialog.open) {
      await triggerRestart(false);
    }
  }
  save.addEventListener('click', () => void performSave({ andRestart: false }));
  saveAndRestart.addEventListener('click', () => void performSave({ andRestart: true }));
  selectSection(section);
  state();
  return {
    open() {
      if (dialog.open) return;
      generation++;
      base = draft = undefined;
      revision = undefined;
      accessMeta = undefined;
      serverPasswordDraft = '';
      serverPasswordInput.value = '';
      sourcesDirty = false;
      restartPending = false;
      sourcesPending = false;
      conflicts.clear();
      canRestart = false;
      restarting = false;
      downloadingBackup = false;
      busy = saving = savingRestart = false;
      resolutions.replaceChildren();
      resetBackupPanel();
      content.hidden = true;
      review.hidden = true;
      message.textContent = error.textContent = '';
      selectSection('rooms');
      popups.open(dialog, trigger);
      void load();
    },
  };
}
export { mount };
