// @ts-check
/* The catalog this device has seen, kept for offline browsing (docs/ui-behavior.md, Installable app and
 * offline). Library answers and artwork are saved as they arrive, for one account at a time on this server's
 * origin; nothing is prefetched. A request always goes to the server first; only when the server can't be
 * reached does the saved answer stand in, and the catalog then reports itself offline. Signing out, losing
 * admission or another account signing in clears it. Least recently used entries go first past the size cap. */

/** Library reads whose answers are kept. Room-specific and live reads (availability, links) are not. */
export const KEPT_CALLS = new Set(['library.browse', 'library.item', 'library.filters', 'library.shelves']);
const CAP_BYTES = 64 * 1024 * 1024,
  CAP_ENTRIES = 4000,
  // A read refreshes an entry's place in the queue at most this often.
  TOUCH_MS = 60 * 60 * 1000;

/** The same arguments in any key order give the same key. */
export function stableKey(value) {
  if (Array.isArray(value)) return '[' + value.map(stableKey).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.keys(value)
        .filter(key => value[key] !== undefined)
        .sort()
        .map(key => JSON.stringify(key) + ':' + stableKey(value[key]))
        .join(',') +
      '}'
    );
  return JSON.stringify(value ?? null);
}

/**
 * Whether a failed request means the server could not be reached, rather than an answer from it (which has a
 * status) or the viewer cancelling (AbortError). A room connection that is not open yet (`connecting`) counts
 * only once a plain request has already failed to reach the server.
 * @param {any} error
 * @param {boolean} [offline] Whether the server is already known to be unreachable.
 */
export function unreachable(error, offline = false) {
  if (!error || error.status !== undefined || error.name === 'AbortError') return false;
  if (error.connecting) return offline;
  return error.offline === true || error.name === 'TimeoutError' || error instanceof TypeError;
}

/** The key a library read is saved under: its arguments in a fixed order, without the shuffle seed. */
export function requestKey(op, args) {
  const { seed: _seed, ...rest } = args || {};
  return op + ' ' + stableKey(rest);
}

/** A saved-answer miss while the server can't be reached. */
export function needsConnection() {
  return Object.assign(new Error('Needs a connection'), { offline: true });
}

/**
 * @typedef {{key: string, scope: string, value?: any, blob?: Blob, size: number, used: number, at: number}} Entry
 * @typedef {{scope: string, account: string, name: string}} Owner
 * @typedef {{
 *   get: (key: string) => Promise<Entry|undefined>,
 *   put: (entry: Entry) => Promise<void>,
 *   remove: (keys: string[]) => Promise<void>,
 *   list: () => Promise<{key: string, size: number, used: number}[]>,
 *   clear: () => Promise<void>,
 *   owner: () => Promise<Owner|undefined>,
 *   setOwner: (owner: Owner|undefined) => Promise<void>,
 * }} Backend
 */

/**
 * @param {{backend?: Backend, now?: () => number, capBytes?: number, capEntries?: number}} [options]
 */
export function createOfflineCatalog({
  backend = indexedDbBackend(),
  now = Date.now,
  capBytes = CAP_BYTES,
  capEntries = CAP_ENTRIES,
} = {}) {
  /** @type {Owner|undefined} */
  let owner;
  /** Settles once the stored owner is known, and after any change to it. */
  let ready = backend.owner().then(
    stored => {
      owner = stored;
    },
    () => {},
  );
  /** Waits for the owner, including a change made while waiting. */
  async function settled() {
    for (let current; current !== ready;) await (current = ready);
  }
  /** While true (the offline shell), saved answers are used without asking the server. */
  let forced = false;
  let state = { offline: false, savedAt: 0 };
  /** @type {Set<(state: {offline: boolean, savedAt: number}) => void>} */
  const listeners = new Set();
  /** @type {Map<string, {size: number, used: number}>|undefined} */
  let sizes;
  let total = 0;
  const emit = next => {
    if (next.offline === state.offline && next.savedAt === state.savedAt) return;
    state = next;
    for (const listener of listeners) listener(state);
  };
  const serving = at => emit({ offline: true, savedAt: Math.max(state.offline ? state.savedAt : 0, at) });
  const live = () => {
    if (!forced) emit({ offline: false, savedAt: 0 });
  };
  async function loadSizes() {
    if (sizes) return sizes;
    sizes = new Map();
    total = 0;
    for (const item of await backend.list().catch(() => [])) {
      sizes.set(item.key, { size: item.size, used: item.used });
      total += item.size;
    }
    return sizes;
  }
  /** Oldest-used entries go until the catalog is back under nine tenths of its caps. */
  async function trim() {
    const known = await loadSizes();
    if (total <= capBytes && known.size <= capEntries) return;
    const order = [...known.entries()].sort((a, b) => a[1].used - b[1].used);
    const gone = [];
    for (const [key, item] of order) {
      if (total <= capBytes * 0.9 && known.size <= capEntries * 0.9) break;
      gone.push(key);
      known.delete(key);
      total -= item.size;
    }
    await backend.remove(gone).catch(() => {});
  }
  async function save(key, data) {
    await settled();
    if (!owner) return;
    const scope = owner.scope,
      at = now();
    const size = data.blob ? data.blob.size : JSON.stringify(data.value).length * 2;
    // One answer larger than a quarter of the cap is not worth evicting everything else for.
    if (size > capBytes / 4) return;
    try {
      const known = await loadSizes();
      await backend.put({ key: scope + '\n' + key, scope, ...data, size, used: at, at });
      total += size - (known.get(scope + '\n' + key)?.size || 0);
      known.set(scope + '\n' + key, { size, used: at });
      await trim();
    } catch {
      /* Storage full or unavailable: browsing still works online. */
    }
  }
  async function saved(key) {
    await settled();
    if (!owner) return;
    const entry = await backend.get(owner.scope + '\n' + key).catch(() => undefined);
    if (!entry || entry.scope !== owner.scope) return;
    if (now() - entry.used > TOUCH_MS) {
      entry.used = now();
      void backend.put(entry).catch(() => {});
      const item = sizes?.get(entry.key);
      if (item) item.used = entry.used;
    }
    return entry;
  }
  /**
   * The answer to a request: the server's when it answers (and then kept), or the saved one when the server
   * can't be reached.
   * @template T
   * @param {string} key
   * @param {() => Promise<T>} ask
   * @param {(value: T) => Promise<{value?: any, blob?: Blob}>} store
   * @param {(entry: Entry) => T} read
   */
  async function through(key, ask, store, read) {
    if (!forced) {
      try {
        const value = await ask();
        live();
        void store(value).then(data => save(key, data));
        return value;
      } catch (error) {
        if (!unreachable(error, state.offline)) throw error;
      }
    }
    const entry = await saved(key);
    if (!entry) throw needsConnection();
    serving(entry.at);
    return read(entry);
  }
  return {
    /** The account whose catalog is kept. Another account than the saved one clears what was saved. */
    async use(account, name = '') {
      await settled();
      const scope = String(account);
      if (owner?.scope === scope && owner.name === name) return;
      const previous = owner;
      owner = { scope, account: String(account), name };
      ready = (async () => {
        try {
          // What was kept belongs to someone else, or to no one after a failed clear.
          if (previous?.scope !== scope) {
            await backend.clear();
            sizes = undefined;
          }
          await backend.setOwner(owner);
        } catch {
          /* Storage unavailable: nothing is kept. */
        }
      })();
      await settled();
    },
    /** Signed out, or no longer admitted: everything saved goes. */
    async forget() {
      await settled();
      owner = undefined;
      sizes = undefined;
      ready = Promise.all([backend.clear(), backend.setOwner(undefined)]).then(
        () => {},
        () => {},
      );
      await settled();
    },
    /** The account whose catalog is saved, if any. */
    async owner() {
      await settled();
      return owner;
    },
    /** The server answered again (its room connection opened): the saved catalog no longer stands in. */
    reachable() {
      live();
    },
    /** The offline shell: use saved answers without asking the server. */
    goOffline() {
      forced = true;
      emit({ offline: true, savedAt: state.savedAt });
    },
    /** A library read (`KEPT_CALLS`), through the saved catalog. Other reads go straight to the server. */
    request(op, args, ask) {
      if (!KEPT_CALLS.has(op)) return forced ? Promise.reject(needsConnection()) : ask();
      return through(
        requestKey(op, args),
        ask,
        async value => ({ value }),
        entry => entry.value,
      );
    },
    /** A library picture, through the saved catalog. */
    art(path, ask) {
      return through(
        'art ' + path,
        ask,
        async blob => ({ blob }),
        entry => /** @type {Blob} */ (entry.blob),
      );
    },
    /** An answer the page already has from its first render (the server's own, not a guess). */
    seed(op, args, value) {
      if (KEPT_CALLS.has(op)) void save(requestKey(op, args), { value });
    },
    get state() {
      return state;
    },
    /** @param {(state: {offline: boolean, savedAt: number}) => void} listener */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The browser's IndexedDB store for the catalog. Every call fails (and nothing is kept) where it is unavailable. */
export function indexedDbBackend(name = 'uburoom-offline') {
  /** @type {Promise<IDBDatabase>|undefined} */
  let opening;
  const open = () =>
    (opening ??= new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') return reject(new Error('No IndexedDB'));
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore('entries', { keyPath: 'key' });
        db.createObjectStore('meta');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('IndexedDB blocked'));
    }));
  /**
   * @template T
   * @param {string[]} stores
   * @param {IDBTransactionMode} mode
   * @param {(tx: IDBTransaction) => IDBRequest|void} work
   * @returns {Promise<T>}
   */
  async function run(stores, mode, work) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      const request = work(tx);
      tx.oncomplete = () => resolve(request ? request.result : undefined);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }
  return {
    get: key => run(['entries'], 'readonly', tx => tx.objectStore('entries').get(key)),
    put: entry => run(['entries'], 'readwrite', tx => void tx.objectStore('entries').put(entry)),
    remove: keys =>
      run(['entries'], 'readwrite', tx => {
        for (const key of keys) tx.objectStore('entries').delete(key);
      }),
    list: () =>
      run(['entries'], 'readonly', tx => {
        const out = [];
        const cursor = tx.objectStore('entries').openCursor();
        cursor.onsuccess = () => {
          const at = cursor.result;
          if (!at) return;
          out.push({ key: at.value.key, size: at.value.size, used: at.value.used });
          at.continue();
        };
        return /** @type {any} */ ({
          get result() {
            return out;
          },
        });
      }),
    clear: () => run(['entries'], 'readwrite', tx => void tx.objectStore('entries').clear()),
    owner: () => run(['meta'], 'readonly', tx => tx.objectStore('meta').get('owner')),
    setOwner: owner =>
      run(['meta'], 'readwrite', tx => {
        if (owner) tx.objectStore('meta').put(owner, 'owner');
        else tx.objectStore('meta').delete('owner');
      }),
  };
}
