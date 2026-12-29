import * as uburoomControls from './watch-controls.js';
import * as uburoomDialogs from './watch-dialogs.js';
import * as uburoomIcons from './icons.js';
import * as uburoomPlayback from './playback-policy.js';
import * as uburoomPopover from './watch-popover.js';
import { formatSubtitleOffset } from './watch-subtitles.js';

/* Player menus and pointer interaction; playback still uses the shared command engine. */
// After moving the stage back, let Chromium finish the floating document's
// pending video frame callbacks. Destroying it immediately can permanently
// stall requestVideoFrameCallback on the otherwise playing inline video.
export function closePictureInPicture(win) {
  if (win.closed) return;
  const close = () => {
    clearTimeout(timer);
    win.close();
  };
  const timer = setTimeout(close, 200);
  win.requestAnimationFrame(() => win.requestAnimationFrame(close));
}

function trackLanguage(track) {
  let language = ['und', 'unknown'].includes(track.languageName?.toLowerCase()) ? undefined : track.languageName;
  const code =
    language && /^[a-z]{2,3}(?:-[a-z0-9]+)*$/i.test(language) ? language : !language ? track.language : undefined;
  if (code && !['und', 'unknown'].includes(code)) {
    try {
      language = new Intl.DisplayNames(['en'], { type: 'language' }).of(code);
    } catch {}
  }
  return language || 'Unknown';
}
function audioChangeLabel(previous, next) {
  const previousLanguage = trackLanguage(previous);
  const language = trackLanguage(next);
  if (previousLanguage !== language) return 'Switching from ' + previousLanguage + ' to ' + language + '…';
  const from = previous.title || trackLabel(previous);
  const to = next.title || trackLabel(next);
  return from === to ? 'Switching audio track…' : 'Switching from ' + from + ' to ' + to + '…';
}
function trackLabel(track) {
  const channels =
    track.channels === 1
      ? 'Mono'
      : track.channels === 2
        ? 'Stereo'
        : track.channels === 6
          ? '5.1'
          : track.channels === 8
            ? '7.1'
            : track.channels
              ? track.channels + ' ch'
              : '';
  const codec = /^pcm/.test(track.codec || '') ? 'PCM' : track.codec?.toUpperCase();
  return [
    trackLanguage(track),
    codec,
    channels,
    track.forced && 'Forced',
    track.sdh && 'SDH',
    track.commentary && 'Commentary',
    track.description && 'Audio description',
    !track.available && 'Unavailable',
  ]
    .filter(Boolean)
    .join(' · ');
}
function bindShortcutHints($, mobile, shortcuts) {
  let timer, hint, anchor, label;
  const changes = new MutationObserver(() => {
    if (!anchor) return;
    if (anchor.disabled || anchor.hidden) hide();
    else if (hint && label !== anchor.ariaLabel) {
      label = anchor.ariaLabel;
      hint.update(label);
    }
  });
  function hide() {
    clearTimeout(timer);
    changes.disconnect();
    hint?.dismiss();
    hint = anchor = undefined;
  }
  for (const [id, key] of Object.entries(shortcuts)) {
    const control = $(id);
    control.setAttribute('aria-keyshortcuts', key);
    control.removeAttribute('title');
    function show() {
      hide();
      if (mobile() || control.disabled) return;
      anchor = control;
      changes.observe(control, { attributeFilter: ['disabled', 'hidden', 'aria-label'] });
      timer = setTimeout(() => {
        if (!control.getClientRects().length || control.closest('.settings-open')) return;
        label = control.ariaLabel;
        hint = uburoomPopover.show(control, {
          state: 'tooltip',
          text: label,
          shortcut: { ArrowLeft: '←', ArrowRight: '→' }[key] || key,
          verticalAnchor: $('timeline-row'),
          duration: 0,
        });
      }, 350);
    }
    control.addEventListener('pointerenter', event => {
      if (event.pointerType === 'mouse') show();
    });
    control.addEventListener('focus', () => {
      if (control.matches(':focus-visible')) show();
    });
    for (const type of ['blur', 'pointerleave', 'pointerdown', 'click'])
      control.addEventListener(type, () => {
        if (anchor === control) hide();
      });
  }
  return hide;
}
function mount({
  getState,
  getAudioChange,
  execute,
  fail,
  beforeSettings,
  afterSettings,
  changeTrack,
  captions,
  shortcuts,
}) {
  const stage = document.getElementById('stage'),
    ownerDoc = () => (typeof stage?.ownerDocument?.getElementById === 'function' ? stage.ownerDocument : document),
    $ = id => ownerDoc().getElementById(id) || document.getElementById(id),
    cog = $('tracks-open'),
    dialog = $('tracks-dialog');
  const activeElement = () => ownerDoc().activeElement;
  const mobile = () => ownerDoc() === document && document.body.dataset.layout === 'phone';
  const hideShortcut = bindShortcutHints($, mobile, {
    'player-play': 'Space',
    'seek-back': 'ArrowLeft',
    'seek-forward': 'ArrowRight',
    'player-mute': 'M',
    'captions-toggle': 'C',
    theater: 'T',
    fullscreen: 'F',
    ...shortcuts,
  });
  const menu = document.createElement('div');
  menu.id = 'player-settings-menu';
  menu.className = 'player-settings-menu';
  menu.popover = 'manual';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Player settings');
  stage.append(menu);
  const mainMenu = document.createElement('div');
  mainMenu.className = 'settings-main';
  menu.append(mainMenu);
  const submenu = document.createElement('div');
  submenu.id = 'player-settings-choices';
  submenu.className = 'settings-submenu';
  submenu.setAttribute('role', 'menu');
  submenu.inert = true;
  submenu.setAttribute('aria-hidden', 'true');
  menu.append(submenu);
  const options = document.createElement('div');
  options.className = 'settings-options';
  submenu.append(options);
  const audioNotice = document.createElement('span');
  audioNotice.className = 'settings-caption';
  const badge = document.createElement('span');
  badge.id = 'quality-badge';
  badge.classList.add('quality-badge');
  badge.setAttribute('aria-hidden', 'true');
  cog.append(badge);
  const spinner = document.createElement('span');
  spinner.id = 'captions-spinner';
  spinner.classList.add('captions-spinner');
  spinner.setAttribute('aria-hidden', 'true');
  spinner.append(uburoomIcons.icon(document, 'loader-4'));
  const choices = [
    ['quality', 'Quality'],
    ['audio-track', 'Audio track'],
    ['audio-mode', 'Audio mode'],
    ['chapters', 'Chapters'],
    ['subtitle-track', 'Subtitle track'],
  ];
  const rows = [];
  let opened = false,
    activeChoice,
    choiceSignature,
    chromeTimer,
    tapTimer,
    feedbackTimer,
    press,
    taps,
    lastSubtitle,
    touching = false,
    touchedPicture = false,
    volumeOpen = false;
  function layoutCaptions() {
    const transport = stage.querySelector('.transport');
    captions.layout(getComputedStyle(transport).pointerEvents !== 'none' ? transport.offsetHeight : 0);
  }
  // A command can update both room lanes and the controls before the next paint.
  // Read the final bar geometry once, after those writes.
  let captionFrame;
  function scheduleCaptionLayout() {
    if (captionFrame !== undefined) return;
    captionFrame = boundWin.requestAnimationFrame(() => {
      captionFrame = undefined;
      layoutCaptions();
    });
  }
  const captionLayoutObserver = new ResizeObserver(layoutCaptions);
  captionLayoutObserver.observe(stage.querySelector('.transport'));
  for (const event of ['pointerenter', 'pointerleave', 'focusin', 'focusout'])
    stage.addEventListener(event, scheduleCaptionLayout);
  function button(parent, label) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    parent.append(b);
    return b;
  }
  for (const [id, label] of choices) {
    const row = button(mainMenu, label);
    row.id = 'settings-' + id;
    row.setAttribute('role', 'menuitem');
    row.setAttribute('aria-haspopup', 'menu');
    row.setAttribute('aria-expanded', 'false');
    row.setAttribute('aria-controls', submenu.id);
    const value = document.createElement('span');
    value.className = 'settings-value';
    row.append(value, uburoomIcons.icon(document, 'right'));
    row.onclick = () => openChoices(id);
    rows.push({ id, row, value });
  }
  const loadSubtitle = button(mainMenu, 'Subtitles');
  loadSubtitle.id = 'settings-load-subtitle';
  loadSubtitle.setAttribute('role', 'menuitem');
  const loadValue = document.createElement('span');
  loadValue.className = 'settings-value';
  loadValue.textContent = 'Load file…';
  loadSubtitle.append(loadValue, uburoomIcons.icon(document, 'right'));
  loadSubtitle.onclick = () => {
    closeSettings(true);
    $('local-subtitle-choose').click();
  };
  const playbackSource = button(mainMenu, 'Playback source');
  playbackSource.id = 'settings-playback-source';
  playbackSource.setAttribute('role', 'menuitem');
  playbackSource.setAttribute('aria-haspopup', 'dialog');
  playbackSource.setAttribute('aria-controls', dialog.id);
  const playbackSourceValue = document.createElement('span');
  playbackSourceValue.className = 'settings-value';
  playbackSource.append(playbackSourceValue, uburoomIcons.icon(document, 'right'));
  playbackSource.onclick = () => {
    if (!playbackSource.disabled) {
      const clear = getState()?.format === 'local' && !$('local-file-clear').hidden;
      openDialog(clear ? 'local-file-clear' : 'local-file-choose');
    }
  };
  const subtitleSync = button(mainMenu, 'Subtitle sync');
  subtitleSync.id = 'settings-subtitle-sync';
  subtitleSync.setAttribute('role', 'menuitem');
  subtitleSync.setAttribute('aria-haspopup', 'dialog');
  subtitleSync.setAttribute('aria-controls', dialog.id);
  const subtitleSyncValue = document.createElement('span');
  subtitleSyncValue.className = 'settings-value';
  subtitleSync.append(subtitleSyncValue, uburoomIcons.icon(document, 'right'));
  subtitleSync.onclick = () => {
    if (!subtitleSync.disabled) openDialog('subtitle-offset');
  };
  const more = button(mainMenu, 'More settings');
  more.id = 'settings-more';
  more.setAttribute('role', 'menuitem');
  more.setAttribute('aria-haspopup', 'dialog');
  more.setAttribute('aria-controls', dialog.id);
  more.append(uburoomIcons.icon(document, 'settings'));
  more.onclick = () => openDialog();
  const back = button(submenu, 'Back');
  back.id = 'settings-back';
  back.classList.add('settings-back');
  back.setAttribute('role', 'menuitem');
  back.prepend(uburoomIcons.icon(document, 'left'));
  back.onclick = backToSettings;
  function placeMenu() {
    if (!opened) return;
    const anchor = cog.getBoundingClientRect(),
      width = menu.getBoundingClientRect().width,
      scale = width / menu.offsetWidth;
    const height =
      Math.min(
        activeChoice ? options.scrollHeight + back.offsetHeight : mainMenu.scrollHeight,
        340,
        Math.max(40, anchor.top / scale - 28),
      ) + 14;
    // Position and height go to the stylesheet as --x, --y and --menu-height (tracks-menu.css).
    menu.style.setProperty('--menu-height', height + 'px');
    const view = ownerDoc().defaultView || window;
    const left = Math.max(8, Math.min(view.innerWidth - width - 8, anchor.right - width));
    menu.style.setProperty('--x', left / scale + 'px');
    menu.style.setProperty('--y', Math.max(8, anchor.top - menu.offsetHeight * scale - 8) / scale + 'px');
  }
  function closeSettings(focus = false) {
    if (opened) menu.hidePopover();
    opened = false;
    activeChoice = undefined;
    choiceSignature = undefined;
    menu.classList.remove('show-choices');
    mainMenu.inert = false;
    mainMenu.removeAttribute('aria-hidden');
    submenu.inert = true;
    submenu.setAttribute('aria-hidden', 'true');
    rows.forEach(({ row }) => row.setAttribute('aria-expanded', 'false'));
    cog.setAttribute('aria-expanded', 'false');
    stage.classList.remove('settings-open');
    if (!dialog.open) afterSettings();
    if (focus) cog.focus();
    layoutCaptions();
  }
  const sectionNav = dialog.querySelector('.player-settings-nav');
  function selectSettingsPage(id) {
    for (const button of sectionNav.querySelectorAll('button')) {
      const page = $(button.getAttribute('aria-controls'));
      page.hidden = page.id !== id;
      button.setAttribute('aria-current', String(!page.hidden));
    }
    dialog.querySelector('.player-settings-body').scrollTop = 0;
  }
  sectionNav.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (button) selectSettingsPage(button.getAttribute('aria-controls'));
  });
  uburoomControls.tabs(sectionNav, {
    onSelect: button => selectSettingsPage(button.getAttribute('aria-controls')),
  });
  function openDialog(focusId) {
    closeSettings();
    beforeSettings();
    const requested = typeof focusId === 'string' ? $(focusId) : undefined;
    selectSettingsPage(requested?.closest('.player-settings-grid')?.id || 'player-page-playback');
    uburoomDialogs.open(dialog, cog);
    stage.classList.add('settings-open');
    cog.setAttribute('aria-expanded', 'true');
    const target = requested && !requested.disabled ? requested : $('tracks-close');
    target.focus({ preventScroll: true });
    if (requested) requested.scrollIntoView({ block: 'nearest' });
    showChrome();
  }
  function openSettings() {
    if (mobile()) return openDialog();
    if (opened) return closeSettings(true);
    beforeSettings();
    opened = true;
    menu.showPopover();
    stage.classList.add('settings-open');
    cog.setAttribute('aria-expanded', 'true');
    render();
    placeMenu();
    focusFirstSetting();
    showChrome();
  }
  function focusFirstSetting() {
    mainMenu.querySelector('button:enabled:not([hidden])')?.focus();
  }
  function openChoices(id) {
    if ($(id).disabled) return;
    activeChoice = id;
    choiceSignature = undefined;
    mainMenu.inert = true;
    mainMenu.setAttribute('aria-hidden', 'true');
    submenu.inert = false;
    submenu.removeAttribute('aria-hidden');
    menu.classList.add('show-choices');
    submenu.setAttribute('aria-label', choices.find(choice => choice[0] === id)[1]);
    rows.forEach(({ id: other, row }) => row.setAttribute('aria-expanded', String(other === id)));
    renderChoices();
    placeMenu();
    submenu.querySelector('[aria-checked=true]:not(:disabled),button:not(:disabled)')?.focus();
  }
  function backToSettings() {
    const previous = activeChoice;
    activeChoice = undefined;
    choiceSignature = undefined;
    menu.classList.remove('show-choices');
    mainMenu.inert = false;
    mainMenu.removeAttribute('aria-hidden');
    submenu.inert = true;
    submenu.setAttribute('aria-hidden', 'true');
    rows.forEach(({ row }) => row.setAttribute('aria-expanded', 'false'));
    placeMenu();
    const row = rows.find(r => r.id === previous)?.row;
    if (row && !row.hidden && !row.disabled) row.focus();
    else focusFirstSetting();
  }
  function renderChoices() {
    if (!activeChoice) return;
    const select = $(activeChoice),
      tracks = getState()?.tracks,
      audio = activeChoice === 'audio-track',
      isAudioMode = activeChoice === 'audio-mode',
      isChapters = activeChoice === 'chapters';
    const trackRows =
      activeChoice === 'quality' || isAudioMode || isChapters
        ? []
        : audio
          ? tracks?.audio || []
          : tracks?.subtitles || [];
    const resolved = audio ? tracks?.audioId : tracks?.subtitleId;
    const signature = JSON.stringify([
      select.value,
      select.disabled,
      resolved,
      trackRows,
      getState()?.fallbackActive,
      [...select.options].map(o => [o.value, o.textContent, o.disabled]),
    ]);
    // The checked choice is the requested track. Keep the focused button
    // and scroll position when only the playing language catches up.
    const notice = audio && getAudioChange();
    if (!notice) audioNotice.remove();
    else if (audioNotice.textContent !== notice) audioNotice.textContent = notice;
    if (signature === choiceSignature) return;
    choiceSignature = signature;
    const active = activeElement();
    const focused = options.contains(active),
      previous = active?.dataset.value,
      scrollTop = options.scrollTop;
    options.replaceChildren();
    const current = getState();
    if (activeChoice === 'quality' && current?.fallbackActive) {
      const status = document.createElement('p');
      status.className = 'settings-caption';
      status.setAttribute('role', 'status');
      status.textContent =
        'Using fallback · ' + current.fallbackStream.height + 'p · ' + current.fallbackStream.bitrate + ' Mbps';
      options.append(status);
    }
    for (const option of select.options) {
      const track = trackRows.find(row => row.id === option.value);
      const b = button(options, track ? trackLabel(track) : option.textContent);
      b.dataset.value = option.value;
      b.disabled = select.disabled || option.disabled;
      const captionText = track?.title || option.dataset.caption;
      if (captionText) {
        const caption = document.createElement('span');
        caption.className = 'settings-caption';
        caption.textContent = captionText;
        b.append(caption);
      }
      if (select.value === 'auto' && option.value === resolved) {
        const marker = document.createElement('span');
        marker.className = 'settings-auto';
        marker.textContent = 'Used by Automatic';
        b.append(marker);
      }
      if (
        option.value === 'auto' &&
        activeChoice === 'subtitle-track' &&
        !resolved &&
        trackRows.some(track => track.available)
      ) {
        const caption = document.createElement('span');
        caption.className = 'settings-caption';
        caption.textContent = 'Currently Off';
        b.append(caption);
      }
      b.setAttribute('role', 'menuitemradio');
      b.setAttribute('aria-checked', String(option.value === select.value));
      if (notice && option.value === select.value) b.append(audioNotice);
      b.onclick = () => {
        select.value = option.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        closeSettings(true);
      };
      if (focused && option.value === previous) b.focus();
    }
    options.scrollTop = scrollTop;
    if (focused && !options.contains(activeElement())) back.focus();
  }
  function render() {
    syncHostListeners();
    const state = getState(),
      tracks = state?.tracks;
    cog.setAttribute('aria-haspopup', mobile() ? 'dialog' : 'menu');
    cog.setAttribute('aria-controls', mobile() ? dialog.id : menu.id);
    badge.textContent =
      state?.format === 'local'
        ? state.localFileSource?.badge || 'LOC'
        : state?.fallbackActive
          ? 'FB'
          : state?.quality === 'direct'
            ? uburoomPlayback.convertedOriginal(state)
              ? 'MAX'
              : 'ORIG'
            : state?.quality?.startsWith('1080p')
              ? 'HD'
              : '';
    badge.hidden = !badge.textContent;
    const enabled = !!tracks?.subtitleId,
      available = tracks?.subtitles.some(t => t.available);
    const cc = $('captions-toggle');
    cc.disabled = !available || $('subtitle-track').disabled;
    cc.setAttribute('aria-pressed', String(enabled));
    cc.ariaLabel = !available ? 'No subtitles available' : enabled ? 'Disable subtitles' : 'Enable subtitles';
    setAttribute(cc, 'title', cc.disabled ? cc.ariaLabel : undefined);
    const symbol = enabled ? 'subtitles' : 'subtitles-off';
    if (cc.dataset.symbol !== symbol) {
      cc.replaceChildren(uburoomIcons.icon(document, symbol), spinner);
      cc.dataset.symbol = symbol;
    }
    if (!enabled && cc.dataset.loading === 'true') {
      cc.dataset.loading = 'false';
      cc.removeAttribute('aria-busy');
    }
    if (enabled) lastSubtitle = { media: state.mediaVersion, id: tracks.subtitleId };
    const focused = opened && activeElement();
    for (const { id, row, value } of rows) {
      const select = $(id),
        audio = id === 'audio-track',
        isAudioMode = id === 'audio-mode',
        isChapters = id === 'chapters';
      const track =
        id === 'quality' || isAudioMode || isChapters
          ? undefined
          : (audio ? tracks?.audio : tracks?.subtitles)?.find(
              track => track.id === (audio ? tracks?.audioId : tracks?.subtitleId),
            );
      const chapters = state?.chapters || [];
      const hasTracks =
        id === 'quality' || isAudioMode
          ? true
          : isChapters
            ? chapters.length > 0
            : (audio ? tracks?.audio : tracks?.subtitles)?.some(track => track.available);
      const canSeek = state?.capabilities ? state.capabilities.seek !== false : !!state?.canPlayback;
      row.disabled = isChapters ? chapters.length === 0 || !canSeek : select.disabled;
      row.hidden =
        (isChapters && !hasTracks) ||
        (id === 'subtitle-track' && !hasTracks) ||
        (id === 'quality' && (state?.format === 'local' || state?.format === 'youtube-embed' || !state?.mediaId));
      if (audio) {
        const change = getAudioChange();
        if (change) {
          row.dataset.pending = 'true';
          if (value.textContent !== change) value.textContent = change;
          value.title = change;
          continue;
        }
        delete row.dataset.pending;
      }
      value.textContent = isChapters
        ? chapters.length === 0
          ? 'None'
          : select.selectedOptions[0]?.textContent || chapters.length + ' chapters'
        : isAudioMode
          ? select.selectedOptions[0]?.textContent || 'Normal'
          : !hasTracks
            ? audio
              ? 'No audio available'
              : 'No subtitles available'
            : id === 'quality'
              ? state?.format === 'local'
                ? 'Local file'
                : select.selectedOptions[0]?.textContent || 'Unavailable'
              : track
                ? trackLabel(track)
                : tracks && !audio
                  ? 'Off'
                  : 'Unavailable';
      if (id === 'quality' && state?.fallbackActive) {
        const caption = document.createElement('span');
        caption.className = 'settings-caption';
        caption.textContent =
          'Using fallback · ' + state.fallbackStream.height + 'p · ' + state.fallbackStream.bitrate + ' Mbps';
        value.append(caption);
      }
      if (audio && state?.fallbackActive && tracks?.audioId !== state.fallbackStream.defaultAudioId)
        value.textContent = 'Default (fallback)';
      if (hasTracks && track?.title) {
        const caption = document.createElement('span');
        caption.className = 'settings-caption';
        caption.textContent = track.title;
        value.append(caption);
      }
      value.title = value.textContent;
    }
    const subtitleTrack = tracks?.subtitles.find(track => track.id === tracks?.subtitleId);
    const burned = (tracks?.subtitleDelivery || subtitleTrack?.delivery) === 'burn';
    subtitleSync.hidden = !available || !subtitleTrack || burned;
    subtitleSyncValue.textContent = formatSubtitleOffset(captions?.offset || 0);
    subtitleSyncValue.title = subtitleSyncValue.textContent;
    const canPickLocal = Boolean(state?.mediaId && state?.format !== 'youtube-embed');
    const picker = $('local-subtitle-choose');
    loadSubtitle.hidden = Boolean(available || !canPickLocal || !picker || picker.disabled || picker.hidden);
    playbackSource.disabled = !canPickLocal;
    playbackSourceValue.textContent = !canPickLocal
      ? 'Unavailable'
      : state?.format === 'local'
        ? state.localFileSource?.label || 'Local file'
        : 'Room stream';
    if (state?.format === 'local' && state?.localFileName) {
      const caption = document.createElement('span');
      caption.className = 'settings-caption';
      caption.textContent = state.localFileName;
      playbackSourceValue.append(caption);
    }
    playbackSourceValue.title = playbackSourceValue.textContent;
    if (opened) {
      if (activeChoice && rows.some(({ id, row }) => id === activeChoice && row.hidden)) backToSettings();
      else if (mainMenu.contains(focused) && (focused.hidden || focused.disabled)) focusFirstSetting();
      renderChoices();
      placeMenu();
    }
    scheduleCaptionLayout();
  }
  $('captions-toggle').onclick = () => {
    const state = getState(),
      tracks = state?.tracks;
    if (!tracks) return;
    const available = tracks.subtitles.filter(t => t.available);
    const previous = lastSubtitle?.media === state.mediaVersion && available.find(t => t.id === lastSubtitle.id);
    const track = previous || available.find(t => t.selected) || available.find(t => t.default) || available[0];
    if (!track) return;
    void changeTrack(
      { subtitleId: tracks.subtitleId ? 'off' : track.id },
      { mediaVersion: state.mediaVersion, streamVersion: state.streamVersion },
    );
  };
  cog.onclick = openSettings;
  $('tracks-close').onclick = () => uburoomDialogs.close(dialog);
  dialog.addEventListener('close', () => {
    stage.classList.remove('settings-open');
    cog.setAttribute('aria-expanded', 'false');
    afterSettings();
    cog.focus();
    showChrome();
  });
  const onHostPointerDown = event => {
    if (opened && !menu.contains(event.target) && !cog.contains(event.target)) closeSettings();
    if (volumeOpen && !volumeControl.contains(event.target)) closeVolume();
  };
  menu.addEventListener('focusout', event => {
    if (opened && event.relatedTarget && !menu.contains(event.relatedTarget) && event.relatedTarget !== cog)
      closeSettings();
  });
  const onHostFocusIn = event => {
    if (opened && !menu.contains(event.target) && event.target !== cog) closeSettings();
  };
  menu.addEventListener('keydown', event => {
    if (event.key === 'Tab') {
      closeSettings(true);
      return;
    }
    const group = activeChoice ? submenu : mainMenu;
    const active = activeElement();
    const buttons = [...group.querySelectorAll('button:enabled:not([hidden])')],
      index = buttons.indexOf(active);
    if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const next =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? buttons.length - 1
            : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    } else if (event.key === 'ArrowLeft' && activeChoice) {
      event.preventDefault();
      backToSettings();
    } else if (event.key === 'ArrowRight' && !activeChoice) {
      event.preventDefault();
      rows.find(r => r.row === active)?.row.click();
    }
  });
  const onHostKeyDownCapture = event => {
    if (event.key === 'Escape') hideShortcut();
    if (event.key === 'Escape' && opened) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (activeChoice) backToSettings();
      else closeSettings(true);
    }
    if (event.key === 'Tab') stage.classList.remove('touch-controls');
  };
  const onHostKeyDownBubble = event => {
    if (event.key === 'Escape' && volumeOpen) {
      event.preventDefault();
      closeVolume(true);
    }
  };
  const onHostFullscreenChange = () => {
    hideShortcut();
    if (opened) closeSettings();
    wakeMouse();
  };
  const onHostResize = () => {
    hideShortcut();
    // The original document's ResizeObserver can miss a PiP-only resize.
    captions.place();
    scheduleCaptionLayout();
    if (opened && mobile()) closeSettings();
    else placeMenu();
  };
  let boundDoc, boundWin;
  function syncHostListeners() {
    const doc = ownerDoc();
    const win = doc.defaultView || window;
    if (doc === boundDoc && win === boundWin) return;
    hideShortcut();
    if (boundDoc) {
      phone.removeEventListener('change', mirrorSpeaker);
      boundDoc.removeEventListener?.('pointerdown', onHostPointerDown);
      boundDoc.removeEventListener?.('focusin', onHostFocusIn);
      boundDoc.removeEventListener?.('keydown', onHostKeyDownCapture, true);
      boundDoc.removeEventListener?.('keydown', onHostKeyDownBubble);
      boundDoc.removeEventListener?.('fullscreenchange', onHostFullscreenChange);
    }
    if (captionFrame !== undefined) {
      boundWin.cancelAnimationFrame(captionFrame);
      captionFrame = undefined;
    }
    if (boundWin) boundWin.removeEventListener?.('resize', onHostResize);
    boundDoc = doc;
    boundWin = win;
    captions.place();
    phone = win.matchMedia('(max-width: 600px)');
    phone.addEventListener('change', mirrorSpeaker);
    mirrorSpeaker();
    doc.addEventListener?.('pointerdown', onHostPointerDown);
    doc.addEventListener?.('focusin', onHostFocusIn);
    doc.addEventListener?.('keydown', onHostKeyDownCapture, true);
    doc.addEventListener?.('keydown', onHostKeyDownBubble);
    doc.addEventListener?.('fullscreenchange', onHostFullscreenChange);
    win.addEventListener?.('resize', onHostResize);
  }
  let mouseTimer;
  function showChrome() {
    clearTimeout(chromeTimer);
    stage.classList.add('controls-visible');
    layoutCaptions();
    chromeTimer = setTimeout(() => {
      if (touching || opened || volumeOpen || dialog.open || stage.classList.contains('drawer-open'))
        return showChrome();
      stage.classList.remove('controls-visible');
      layoutCaptions();
    }, 2500);
  }
  // A resting pointer over the picture should not keep controls covering it.
  // Keyboard focus and active menus still take precedence.
  function wakeMouse() {
    clearTimeout(mouseTimer);
    stage.classList.remove('mouse-idle');
    layoutCaptions();
    if (ownerDoc().fullscreenElement !== stage && !stage.matches(':hover')) return;
    mouseTimer = setTimeout(() => {
      if (opened || dialog.open || stage.querySelector('.player-chrome:hover')) return wakeMouse();
      stage.classList.add('mouse-idle');
      layoutCaptions();
    }, 2500);
  }
  for (const event of ['pointerenter', 'pointermove', 'pointerdown'])
    stage.addEventListener(event, value => {
      if (value.pointerType === 'mouse' && !touching) {
        stage.classList.remove('touch-controls');
        wakeMouse();
      }
    });
  function finishTaps() {
    clearTimeout(tapTimer);
    const sequence = taps;
    taps = undefined;
    const state = getState();
    if (
      !sequence ||
      sequence.count < 2 ||
      !state?.canPlayback ||
      state.id !== sequence.room ||
      state.epoch !== sequence.epoch ||
      state.mediaVersion !== sequence.media
    )
      return;
    void execute({
      action: 'media.seek.relative',
      args: { seconds: sequence.side * 15 * (sequence.count - 1) },
    }).catch(error => fail(error.message));
  }
  // Touch browsers can retarget the compatibility click after pointerdown
  // reveals the transport. A tap that began on the picture belongs to it.
  stage.addEventListener(
    'click',
    event => {
      if (touchedPicture && event.detail && event.target.closest('.player-chrome, .center-play')) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      touchedPicture = false;
    },
    true,
  );
  stage.addEventListener('pointerdown', event => {
    touchedPicture = false;
    if (event.pointerType === 'mouse' || !event.isPrimary) return;
    // Fullscreen starts a mouse idle timer even on touch-only devices. Its
    // hidden state must not outlive a switch to touch input.
    clearTimeout(mouseTimer);
    stage.classList.remove('mouse-idle');
    touching = true;
    stage.classList.add('touch-controls');
    showChrome();
    if (
      event.target === $('video') ||
      event.target?.classList?.contains?.('ubuplayer-canvas') ||
      event.target === $('youtube-shield') ||
      event.target === stage
    ) {
      touchedPicture = true;
      press = { x: event.clientX, y: event.clientY, id: event.pointerId };
    }
  });
  stage.addEventListener('pointercancel', () => {
    touchedPicture = false;
    press = undefined;
    touching = false;
  });
  stage.addEventListener('pointerup', event => {
    touching = false;
    if (!press || press.id !== event.pointerId) return;
    const start = press;
    press = undefined;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 12) return;
    showChrome();
    const state = getState();
    if (!state?.mediaUrl || !state.canPlayback) return;
    const rect = stage.getBoundingClientRect(),
      x = (event.clientX - rect.left) / rect.width,
      side = x < 0.35 ? -1 : x > 0.65 ? 1 : 0;
    if (!side) return;
    if (taps && taps.side !== side) finishTaps();
    if (!taps) taps = { side, count: 0, room: state.id, epoch: state.epoch, media: state.mediaVersion };
    taps.count++;
    clearTimeout(tapTimer);
    tapTimer = setTimeout(finishTaps, 400);
    if (taps.count > 1) {
      const feedback = $('seek-feedback');
      feedback.textContent = (side < 0 ? '−' : '+') + (taps.count - 1) * 15 + ' seconds';
      feedback.dataset.side = side < 0 ? 'left' : 'right';
      feedback.hidden = false;
      clearTimeout(feedbackTimer);
      feedbackTimer = setTimeout(() => {
        feedback.hidden = true;
      }, 900);
    }
  });
  // Phone transport (600px wide and below): Notifications and Picture-in-Picture move into Player settings,
  // and the speaker button opens a vertical volume panel. The bar buttons stay the single source of truth;
  // the settings entries mirror them and act through them.
  let phone;
  const extras = document.createElement('section');
  extras.id = 'player-extras';
  extras.className = 'settings-group settings-panel player-extras';
  const extrasTitle = document.createElement('h3');
  extrasTitle.textContent = 'Player';
  const notifyLabel = document.createElement('label');
  notifyLabel.className = 'watch-switch-label';
  const notify = document.createElement('input');
  notify.type = 'checkbox';
  notify.id = 'player-extras-notifications';
  notify.className = 'watch-switch';
  notify.setAttribute('role', 'switch');
  notifyLabel.append(notify, document.createTextNode('Room notifications'));
  const pipEntry = document.createElement('button');
  pipEntry.type = 'button';
  pipEntry.id = 'player-extras-pip';
  pipEntry.className = 'player-extras-pip quiet';
  extras.append(extrasTitle, notifyLabel, pipEntry);
  $('player-page-playback').prepend(extras);
  function mirrorExtras() {
    const bell = $('notifications-toggle'),
      pip = $('pip');
    notify.checked = bell.getAttribute('aria-pressed') === 'true';
    notifyLabel.hidden = bell.hidden;
    const label = pip.getAttribute('aria-label') || 'Picture-in-Picture';
    if (pipEntry.dataset.label !== label) {
      pipEntry.replaceChildren(uburoomIcons.icon(document, 'picture-in-picture'), document.createTextNode(label));
      pipEntry.dataset.label = label;
    }
    pipEntry.disabled = pip.disabled;
    pipEntry.hidden = pip.hidden || document.body.classList.contains('no-pip');
    extras.hidden = notifyLabel.hidden && pipEntry.hidden;
  }
  notify.addEventListener('change', () => {
    $('notifications-toggle').click();
    mirrorExtras();
  });
  pipEntry.addEventListener('click', () => {
    if (pipEntry.disabled) return;
    uburoomDialogs.close(dialog);
    $('pip').click();
  });
  new MutationObserver(mirrorExtras).observe($('notifications-toggle'), { attributes: true });
  new MutationObserver(mirrorExtras).observe($('pip'), { attributes: true });
  mirrorExtras();

  const speaker = $('player-mute'),
    slider = $('player-volume'),
    volumeControl = speaker.closest('.volume-control');
  const volumePanel = document.createElement('div');
  volumePanel.id = 'volume-panel';
  volumePanel.className = 'volume-panel';
  const panelMute = document.createElement('button');
  panelMute.type = 'button';
  panelMute.id = 'volume-panel-mute';
  panelMute.className = 'player-button volume-panel-mute';
  slider.before(volumePanel);
  volumePanel.append(slider, panelMute);
  // iOS Safari ignores a page-set video volume; probe a detached element so playback is untouched.
  const volumeSettable = (() => {
    try {
      const probe = document.createElement('video');
      probe.volume = 0.5;
      return Math.abs(probe.volume - 0.5) < 0.01;
    } catch {
      return false;
    }
  })();
  volumeControl.classList.toggle('volume-mute-only', !volumeSettable);
  let volumeTimer,
    speakerMuting = false;
  const panelMode = () => volumeSettable && phone.matches;
  function idleVolume() {
    clearTimeout(volumeTimer);
    if (volumePanel.contains(activeElement())) return;
    volumeTimer = setTimeout(() => closeVolume(), 3000);
  }
  function openVolume() {
    volumeOpen = true;
    volumeControl.classList.add('volume-open');
    speaker.setAttribute('aria-expanded', 'true');
    showChrome();
    idleVolume();
  }
  function closeVolume(focus = false) {
    clearTimeout(volumeTimer);
    if (!volumeOpen) return;
    volumeOpen = false;
    volumeControl.classList.remove('volume-open');
    speaker.setAttribute('aria-expanded', 'false');
    if (focus) speaker.focus();
  }
  // Only changed attributes are written, so the observer below settles after one pass.
  function setAttribute(element, name, value) {
    if (value === undefined) element.removeAttribute(name);
    else if (element.getAttribute(name) !== value) element.setAttribute(name, value);
  }
  function mirrorSpeaker() {
    const panel = panelMode(),
      muted = speaker.getAttribute('aria-pressed') === 'true',
      muteLabel = muted ? 'Unmute' : 'Mute';
    if (!panel) closeVolume();
    setAttribute(speaker, 'aria-controls', panel ? volumePanel.id : undefined);
    setAttribute(speaker, 'aria-expanded', panel ? String(volumeOpen) : undefined);
    // In panel mode the speaker opens the volume panel; otherwise it mutes.
    setAttribute(speaker, 'aria-label', panel ? 'Volume' : muteLabel);
    setAttribute(speaker, 'title', panel ? 'Volume' : undefined);
    const svg = speaker.querySelector('svg');
    if (svg) panelMute.replaceChildren(svg.cloneNode(true));
    setAttribute(panelMute, 'aria-label', muteLabel);
    setAttribute(panelMute, 'title', muteLabel);
    setAttribute(panelMute, 'aria-pressed', String(muted));
    panelMute.disabled = speaker.disabled;
  }
  // In panel mode the speaker opens the panel; its own mute action runs only from the panel's mute button.
  volumeControl.addEventListener(
    'click',
    event => {
      if (
        typeof event.target?.closest !== 'function' ||
        event.target.closest('#player-mute') !== speaker ||
        speakerMuting ||
        !panelMode()
      )
        return;
      event.stopImmediatePropagation();
      event.preventDefault();
      if (volumeOpen) closeVolume();
      else openVolume();
    },
    true,
  );
  panelMute.addEventListener('click', () => {
    speakerMuting = true;
    try {
      speaker.click();
    } finally {
      speakerMuting = false;
    }
    idleVolume();
  });
  for (const type of ['pointerdown', 'pointermove', 'input', 'keydown', 'focusin'])
    volumePanel.addEventListener(type, () => volumeOpen && idleVolume());
  volumePanel.addEventListener('focusout', () => {
    boundWin.requestAnimationFrame(() => {
      if (volumeOpen && !volumePanel.contains(activeElement())) idleVolume();
    });
  });
  new MutationObserver(mirrorSpeaker).observe(speaker, {
    attributes: true,
    attributeFilter: ['aria-label', 'title', 'aria-pressed', 'disabled'],
    childList: true,
  });
  syncHostListeners();

  const reset = () => {
    hideShortcut();
    clearTimeout(tapTimer);
    taps = press = undefined;
    touching = false;
    closeSettings();
    closeVolume();
    if (dialog.open) dialog.close();
    // Opening a modal moves it to the document body. Keep its controls and
    // listeners with the stage when it moves into or out of Document PiP.
    if (dialog.parentElement !== stage) stage.append(dialog);
  };
  return { render, closeSettings, openDialog, reset, settingsOpen: () => opened || dialog.open, showChrome };
}
export { audioChangeLabel, mount, trackLabel };
