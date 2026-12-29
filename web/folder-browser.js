/* Live folder path input + dynamic directory browser shared by Server settings and Setup wizard.
 * Updates only the folder list in place so typing in the path input never loses focus or caret. */
import * as uburoomIcons from './icons.js';

const DEBOUNCE_MS = 180;

/**
 * Splits a partial path into its parent directory and the trailing name prefix being typed.
 * Handles both Windows (`C:\Foo\Bar`, `C:\`, `C:`) and POSIX (`/mnt/vid`) paths.
 * @param {string} raw
 * @returns {{parent: string, prefix: string} | null}
 */
export function splitPartialPath(raw) {
  const value = raw.trim();
  if (!value) return null;
  // Partial Windows drive like "c" or "c:" -> browse drive roots ("") and filter by prefix.
  if (/^[a-zA-Z]:?$/.test(value)) return { parent: '', prefix: value.toLowerCase() };
  const slash = Math.max(value.lastIndexOf('\\'), value.lastIndexOf('/'));
  if (slash < 0) return null;
  const prefix = value.slice(slash + 1).toLowerCase();
  if (!prefix) return null;
  let parent = value.slice(0, slash);
  if (!parent) parent = value.startsWith('/') ? '/' : '';
  else if (/^[a-zA-Z]:$/.test(parent)) parent += '\\';
  return { parent, prefix };
}

/**
 * Mounts a live folder path input + dynamic subfolder list into `host`.
 * @param {HTMLElement} host
 * @param {{
 *   browse: (path: string) => Promise<{path: string, parent: string|null, folders: {name: string, path: string}[], videoCount?: number}>,
 *   initialPath?: string,
 *   initialListing?: any,
 *   inputId?: string,
 *   listClass?: string,
 *   rowClass?: string,
 *   inputClass?: string,
 *   onSelect?: (state: {path: string, typed: string, valid: boolean, listing: any}) => void,
 *   onError?: (message: string) => void,
 * }} options
 */
export function mountFolderBrowser(
  host,
  {
    browse,
    initialPath = '',
    initialListing = null,
    inputId = 'folder-path-input',
    listClass = 'server-source-folders',
    rowClass = 'server-source-folder',
    inputClass = '',
    onSelect,
    onError,
  },
) {
  const doc = host.ownerDocument;
  const el = (tag, parent, text, className) => {
    const node = doc.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    parent?.append(node);
    return node;
  };

  const bar = el('div', host, null, 'folder-browser-bar');
  const label = el('label', bar, 'Folder location', 'visually-hidden');
  label.htmlFor = inputId;
  const input = el('input', bar, null, inputClass || undefined);
  Object.assign(input, {
    id: inputId,
    type: 'text',
    autocomplete: 'off',
    spellcheck: false,
    placeholder: 'Type or paste a folder path, or browse below',
    value: initialPath,
  });
  const openBtn = el('button', bar, 'Open', 'quiet');
  openBtn.type = 'button';
  openBtn.id = inputId + '-go';

  const meta = el('p', host, '', 'hint folder-browser-meta');
  meta.hidden = true;
  const list = el('ul', host, null, listClass);
  list.setAttribute('aria-label', 'Folders');

  let seq = 0;
  let timer = null;
  let currentListing = initialListing;
  let currentPath = initialListing?.path || initialPath || '';
  let valid = Boolean(initialListing?.path);

  function updateMeta(listing, filterNote = '') {
    if (filterNote) {
      meta.textContent = filterNote;
      meta.hidden = false;
      return;
    }
    if (!listing?.path) {
      meta.hidden = true;
      meta.textContent = '';
      return;
    }
    if (listing.videoCount > 0) {
      meta.textContent =
        listing.videoCount === 1
          ? '1 video in this folder'
          : `${listing.videoCount.toLocaleString()} videos in this folder`;
      meta.hidden = false;
    } else if (listing.videoCount === 0) {
      meta.textContent = listing.folders.length
        ? 'No videos directly here (subfolders are scanned)'
        : 'No videos here yet';
      meta.hidden = false;
    } else {
      meta.hidden = true;
      meta.textContent = '';
    }
  }

  function renderEntries(listing, { filterPrefix = '', emptyText = 'No folders here.' } = {}) {
    list.replaceChildren();
    list.setAttribute('aria-label', 'Folders in ' + (listing?.path || 'this computer'));
    if (!listing) {
      el('li', list, emptyText, 'hint folder-browser-empty');
      return;
    }
    const addRow = (text, iconName, targetPath) => {
      const li = el('li', list);
      const btn = el('button', li, null, rowClass);
      btn.type = 'button';
      btn.append(uburoomIcons.icon(doc, iconName));
      el('span', btn, text);
      btn.addEventListener('click', () => {
        input.value = targetPath;
        void navigate(targetPath, { fromClick: true });
      });
    };
    if (listing.parent !== null && !filterPrefix) {
      addRow('Up one level', 'arrow-back-up', listing.parent);
    }
    let folders = listing.folders || [];
    if (filterPrefix) {
      const starts = folders.filter(f => f.name.toLowerCase().startsWith(filterPrefix));
      const matches = starts.length ? starts : folders.filter(f => f.name.toLowerCase().includes(filterPrefix));
      folders = matches;
    }
    for (const folder of folders) addRow(folder.name, 'folder', folder.path);
    if (!folders.length) {
      el('li', list, filterPrefix ? 'No matching folders.' : emptyText, 'hint folder-browser-empty');
    }
  }

  function notify() {
    onSelect?.({ path: currentPath, typed: input.value.trim(), valid, listing: currentListing });
  }

  async function navigate(target, { fromClick = false, live = false } = {}) {
    clearTimeout(timer);
    const mine = ++seq;
    const trimmed = target.trim();
    if (!live) onError?.('');
    try {
      const listing = await browse(trimmed);
      if (mine !== seq) return;
      currentListing = listing;
      currentPath = listing.path || '';
      valid = Boolean(listing.path);
      if (fromClick || (!live && listing.path)) input.value = listing.path || '';
      updateMeta(listing);
      renderEntries(listing);
      notify();
    } catch (error) {
      if (mine !== seq) return;
      if (live && trimmed) {
        const partial = splitPartialPath(trimmed);
        if (partial) {
          try {
            const parentListing = await browse(partial.parent);
            if (mine !== seq) return;
            currentListing = parentListing;
            currentPath = '';
            valid = false;
            updateMeta(null, `Showing folders in ${parentListing.path || 'This computer'}`);
            renderEntries(parentListing, { filterPrefix: partial.prefix });
            notify();
            return;
          } catch {
            if (mine !== seq) return;
          }
        }
        currentListing = null;
        currentPath = '';
        valid = false;
        updateMeta(null);
        renderEntries(null, { emptyText: 'Folder not found.' });
        notify();
        return;
      }
      currentPath = '';
      valid = false;
      onError?.(error?.message || 'That folder can’t be opened');
      notify();
    }
  }

  input.addEventListener('input', () => {
    // Invalidate a running lookup now, before the debounce starts the next one.
    seq++;
    const typed = input.value.trim();
    currentPath = '';
    valid = false;
    notify();
    clearTimeout(timer);
    timer = setTimeout(() => {
      void navigate(typed, { live: true });
    }, DEBOUNCE_MS);
  });

  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    void navigate(input.value.trim(), { fromClick: false, live: false });
  });

  openBtn.addEventListener('click', () => {
    void navigate(input.value.trim(), { fromClick: false, live: false });
  });

  if (initialListing) {
    if (initialListing.path && !input.value) input.value = initialListing.path;
    updateMeta(initialListing);
    renderEntries(initialListing);
  } else {
    el('li', list, 'Reading folders…', 'hint folder-browser-empty');
  }

  return {
    input,
    openButton: openBtn,
    navigate: path => navigate(path, { fromClick: true }),
    getPath: () => (valid ? currentPath : input.value.trim()),
    getListing: () => currentListing,
    isValid: () => valid,
    destroy: () => {
      seq++;
      clearTimeout(timer);
    },
  };
}
