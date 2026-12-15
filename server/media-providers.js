'use strict';
const { randomUUID } = require('node:crypto');
const { QUALITIES } = require('../shared/engine.mjs');
const { runOperation, waitFor } = require('./operation');
const { roomUploadRoomId } = require('./room-uploads');

const failure = (message, status = 409) => Object.assign(new Error(message), { status });
/** What the built-in demo is recorded under. It is not a provider, so it names no server. */
const DEMO_SERVER = 'local-demo';

/**
 * The media providers this server is configured with. Rooms, queues and viewer
 * streams reach a provider only through here, addressed by the server id stored
 * with every queue entry, bookmark and prepared media object. Only a request that
 * has no media yet, such as opening the library, may name no server; it gets the
 * first one that is configured.
 *
 * @typedef {Object} MediaProvider
 * @property {string} kind - The kind of media it prepares (plex, jellyfin, local).
 * @property {string} [id] - The `sources:` entry it was built from; set by server/sources.
 * @property {string} [type] - That entry's source type.
 * @property {string} [label] - That entry's optional name.
 * @property {any} root - The provider seen with its configured credential.
 * @property {(refresh?: boolean) => Promise<string>} identity - The stable server id media from this provider is recorded under.
 * @property {string} [serverName] - The name the server gives itself (Plex's "VIGRID"), once `identity()` has
 *   answered; shown on its libraries' cards. Absent for a provider with no server of its own.
 * @property {(actor: any, context?: {roomId?: string}) => Promise<import('./media-provider').ProviderScope>} scopeFor
 *   The provider as this person may use it; refuses rather than widening access.
 * @property {(services: {hub: any, now: () => number, authorize: (room: any, viewer: any) => Promise<boolean>}) => any} [reporting]
 *   Builds what reports a viewer's playback back to this provider; absent when it takes no reports.
 * @property {any} [direct]
 *   Lets a viewer fetch media straight from this provider's server with a credential of
 *   their own: `file`, `hlsPlan` and `deliveryOrigins`. Absent when it has no such path.
 */

/** Two sources report the same server identity. */
function duplicate(providers) {
  const names = providers.map(provider => provider.id || provider.kind).join(' and ');
  return Object.assign(failure(`Sources ${names} report the same server; keep one of them in sources`, 503), {
    duplicate: true,
  });
}

/** A server's own name as it reports it, made safe to show: one line, at most 60 characters. */
function serverName(value) {
  return typeof value === 'string'
    ? value
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .trim()
        .slice(0, 60)
    : '';
}

/** Playback reports, sent to every provider that takes them; each ignores media that is not its own. */
class ProviderReporting {
  constructor(reporters) {
    this.reporters = reporters;
  }
  each(method, args) {
    return Promise.all(this.reporters.map(reporter => reporter[method](...args)));
  }
  isEligible(userId) {
    return this.reporters.some(reporter => reporter.isEligible(userId));
  }
  /** Whether viewers may opt in to personal watch-state sync for this media (or, with none, for any source). */
  watchStateAllowed(media) {
    return this.reporters.some(reporter => reporter.watchStateAllowed?.(media));
  }
  reconnect(...args) {
    for (const reporter of this.reporters) reporter.reconnect(...args);
  }
  updateConsent(...args) {
    for (const reporter of this.reporters) reporter.updateConsent(...args);
  }
  observe(...args) {
    return this.each('observe', args);
  }
  end(...args) {
    return this.each('end', args);
  }
  endViewer(...args) {
    return this.each('endViewer', args);
  }
  endRoom(...args) {
    return this.each('endRoom', args);
  }
  close() {
    return this.each('close', []);
  }
}

/** Media recorded under a server no configured source answers for. Kept, never deleted; it plays again once that server is back. */
const unavailable = () =>
  Object.assign(failure("This media's source is unavailable: it is not configured on this server"), {
    unavailable: true,
  });

/**
 * What a request that names no server reaches on an installation with no sources (the built-in demo
 * still plays): a scope with nothing in it that refuses every item.
 */
function noSource(pipeline) {
  const none = () => Promise.reject(failure('No media source is configured', 404));
  const root = {
    kind: 'none',
    configured: false,
    principal: 'none',
    pipeline,
    get root() {
      return root;
    },
    browse: async () => ({ items: [], total: 0, offset: 0, nextOffset: null }),
    filters: async () => ({ genres: [], years: [] }),
    details: none,
    playableItem: none,
    // Says nothing about any item, the built-in demo included.
    availability: async () => new Map(),
    queueItems: async () => [],
    artwork: none,
    allows: async () => false,
    visible: async () => false,
    url: () => {
      throw failure('No media source is configured', 404);
    },
    request: none,
    prepare: none,
    source: none,
    stop: async () => {},
  };
  return {
    kind: 'none',
    root,
    identity: () => Promise.reject(failure('No media source is configured', 404)),
    scopeFor: async () => root,
  };
}

class MediaProviders {
  /** @param {MediaProvider[]} [list] @param {any} [pipeline] - What every provider plays through. */
  constructor(list = [], pipeline, { roomUploads } = {}) {
    // With no source configured, requests that name no server reach an empty one (the demo still plays).
    this.list = list.length ? list : [noSource(pipeline)];
    this.pipeline = pipeline;
    this.roomUploads = roomUploads;
    /** @type {Map<MediaProvider, boolean>} Whether each source's last identity check answered. */
    this.answered = new Map();
    this.identities = new Map();
  }
  attachRoomUploads(roomUploads) {
    this.roomUploads = roomUploads;
  }
  /** A provider's identity, remembering whether it answered for the source list's availability. */
  identityOf(provider) {
    let entry = this.identities.get(provider);
    if (!entry || entry.fn !== provider.identity) this.identities.set(provider, (entry = { fn: provider.identity }));
    if (entry.pending) return entry.pending;
    if (entry.retryAt > Date.now()) return entry.error ? Promise.reject(entry.error) : Promise.resolve(entry.id);
    const signal = AbortSignal.timeout(5000);
    const refresh = entry.checked;
    entry.checked = true;
    entry.pending = runOperation(signal, async () => {
      try {
        const id = await waitFor(
          Promise.resolve().then(() => provider.identity(refresh)),
          signal,
        );
        entry.id = id;
        entry.error = undefined;
        entry.retryAt = Date.now() + 60000;
        this.answered.set(provider, true);
        return id;
      } catch (error) {
        if (error?.identityChanged) entry.id = undefined;
        entry.error = error;
        entry.retryAt = Date.now() + 1000;
        this.answered.set(provider, false);
        throw error;
      } finally {
        entry.pending = undefined;
      }
    });
    return entry.pending;
  }
  identified(serverId) {
    return this.list.filter(provider => this.identities.get(provider)?.id === serverId);
  }
  /**
   * Every configured source for the page: id, name, type and whether it is available (its server
   * last answered, or has not been asked yet). Never a credential, address or path.
   */
  summary() {
    return this.list
      .filter(provider => provider.id)
      .map(provider => ({
        id: provider.id,
        name: provider.label || provider.serverName || provider.id,
        type: provider.type,
        available: !!provider.root?.configured && this.answered.get(provider) !== false,
      }));
  }
  /** The provider a request reaches by naming no server: the first one that is configured. */
  get primary() {
    return this.list.find(provider => provider.root?.configured) || this.list[0];
  }
  get configured() {
    return this.list.some(provider => provider.root?.configured);
  }
  /**
   * The provider that answers for a server id. A provider that cannot say who it is right now must
   * not hide the ones that can. Two sources answering for the same server are a configuration
   * error, refused rather than guessed between: their media would be one server's twice.
   */
  async find(serverId, options = {}) {
    if (typeof serverId === 'string' && serverId.startsWith('peer:')) {
      if (!options.roomId || serverId !== 'peer:' + options.roomId) return undefined;
      return this.directRoom?.(options.roomId);
    }
    const uploadRoom = roomUploadRoomId(serverId);
    if (uploadRoom) {
      if (!this.roomUploads?.enabled) return undefined;
      if (!options?.roomId) {
        if (options?.silent) return undefined;
        throw failure('Room uploads are only available inside their room.', 403);
      }
      if (options.roomId !== uploadRoom) {
        if (options?.silent) return undefined;
        throw failure('This uploaded file belongs to another room.', 403);
      }
      return this.roomUploads.providerForRoom(uploadRoom);
    }
    const known = this.identified(serverId);
    if (known.length > 1) {
      // Recheck both sides when their identity leases expire. A transient outage
      // cannot clear the conflict, but a verified replacement can.
      await Promise.allSettled(known.map(provider => this.identityOf(provider)));
      const conflicts = this.identified(serverId);
      if (conflicts.length > 1) throw duplicate(conflicts);
    }
    let unanswered;
    let checkedKnown;
    if (known.length === 1) {
      checkedKnown = known[0];
      try {
        if ((await this.identityOf(checkedKnown)) === serverId) {
          const matches = this.identified(serverId);
          if (matches.length > 1) throw duplicate(matches);
          return checkedKnown;
        }
      } catch (error) {
        if (error?.duplicate) throw error;
        if (checkedKnown.root?.configured !== false) unanswered ||= error;
      }
    }
    const candidates = this.list.filter(provider => provider !== checkedKnown);
    if (!candidates.length) {
      if (unanswered) throw unanswered;
      return undefined;
    }
    const noMatch = Symbol('no match');
    const attempts = candidates.map(async provider => {
      try {
        if ((await this.identityOf(provider)) === serverId) return provider;
      } catch (error) {
        // One that is not set up has no id to give; that is not a failure to answer.
        if (provider.root?.configured !== false) unanswered ||= error;
      }
      throw noMatch;
    });
    try {
      const provider = await Promise.any(attempts);
      const matches = this.identified(serverId);
      if (matches.length > 1) throw duplicate(matches);
      if (matches.includes(provider)) return provider;
    } catch (error) {
      if (!(error instanceof AggregateError)) throw error;
      if (unanswered) throw unanswered;
    }
  }
  /** Asks every source who it is and refuses two that report the same server (startup and the doctor). */
  async verify() {
    const results = await Promise.allSettled(this.list.map(provider => this.identityOf(provider)));
    for (const result of results) {
      if (result.status !== 'fulfilled') continue;
      const matches = this.identified(result.value);
      if (matches.length > 1) throw duplicate(matches);
    }
  }
  /** The provider recorded under a server id. */
  async select(serverId, options = {}) {
    if (serverId === DEMO_SERVER) {
      if (!this.primary) throw new Error('No media provider is configured');
      return this.primary;
    }
    if (serverId === undefined || serverId === null || serverId === '') {
      if (this.list.length > 1) throw Object.assign(new Error('Select a media server'), { status: 400 });
      if (!this.primary) throw new Error('No media provider is configured');
      return this.primary;
    }
    const provider = await this.find(serverId, options);
    if (!provider) throw unavailable();
    return provider;
  }
  /** The provider, as this person may use it. */
  async for(actor, serverId, options = {}) {
    return (await this.select(serverId, options)).scopeFor(actor, options);
  }
  /**
   * The server id media is recorded under: the provider that prepared it, else the
   * server it already names. The built-in demo is not a provider.
   */
  async identify(media, options = {}) {
    if (media?.id === 'demo' || media?.mediaId === 'demo') return DEMO_SERVER;
    if (media?.provider?.kind === 'peer') return media.provider.principal;
    if (media?.provider?.kind === 'room-upload') return media.provider.principal;
    const rawServer = media?.roomServerId ?? media?.serverId;
    if (roomUploadRoomId(rawServer)) {
      return (await this.select(rawServer, options)).identity();
    }
    const owner = media?.provider && this.owner(media.provider);
    return (owner || (await this.select(rawServer, options))).identity();
  }
  /** Whether a server id names a configured source that answers for it now. */
  async available(serverId, options = {}) {
    try {
      return !!(await this.find(serverId, { ...options, silent: true }));
    } catch {
      return false;
    }
  }
  /** Whether a saved reference still names a server configured here. */
  async recorded(saved, options = {}) {
    if (saved?.mediaId === 'demo') return saved.serverId === DEMO_SERVER;
    return !!saved?.serverId && !!(await this.find(saved.serverId, { ...options, silent: true }));
  }
  /** The configured provider a scope belongs to. */
  owner(scope) {
    return this.list.find(provider => provider.root === scope || provider.root === scope?.root);
  }
  /**
   * The libraries of every configured provider this person may use, each naming its
   * server. A provider that cannot answer leaves its libraries out rather than
   * hiding the others'; with a single provider its failure is the answer.
   */
  async libraries(actor, scopeFor = (person, serverId) => this.for(person, serverId)) {
    const items = [];
    let unanswered;
    for (const provider of this.list) {
      if (!provider.root?.configured) continue;
      try {
        const serverId = await this.identityOf(provider);
        const scope = await scopeFor(actor, serverId);
        // Each library names the kind and name of the source it is on, for its card on Libraries home.
        const name = provider.label || provider.serverName;
        const server = {
          serverKind: provider.kind,
          ...(provider.id ? { sourceId: provider.id } : {}),
          ...(name ? { serverName: name } : {}),
        };
        for (const item of (await scope.browse({})).items || []) items.push({ ...item, serverId, ...server });
      } catch (error) {
        unanswered ||= error;
      }
    }
    if (unanswered && !items.length) throw unanswered;
    return { items, total: items.length, offset: 0, nextOffset: null };
  }
  /**
   * Searches every configured provider's libraries that this person may use, stamping each matching
   * item with its server and library name. Merges paginated provider results in stable order without
   * replaying initial pages on scroll, reports exact totals only when known, and distinguishes
   * unsupported sections, failed sections, complete zero matches, and partial results.
   */
  async search(actor, query = {}, scopeFor = (person, serverId) => this.for(person, serverId), options = {}) {
    const q = String(query.q || '').trim();
    if (!q) return { items: [], total: 0, offset: 0, nextOffset: null, partial: false };
    const signal = options?.signal;
    const checkAborted = () => {
      if (signal?.aborted) {
        if (signal.reason instanceof Error) throw signal.reason;
        const err = new Error('Search aborted');
        err.name = 'AbortError';
        throw err;
      }
    };
    checkAborted();
    const cacheTtlMs = 2 * 60 * 1000;
    const cacheMax = 32;
    const sort = query.sort || 'title';
    const order = query.order === 'desc' ? 'desc' : 'asc';
    const offset = Math.max(0, Number.parseInt(String(query.offset || '0'), 10) || 0);
    const seedStr = String(query.seed || q);
    this._searchCache ||= new Map();
    const now = Date.now();
    for (const [key, entry] of this._searchCache) {
      if (now - entry.createdAt > cacheTtlMs && !entry.users) this._searchCache.delete(key);
    }
    const actorKey = [actor?.userId || actor?.id || 'anon', actor?.guestRoomId, options.roomId];
    const cacheKey = JSON.stringify([actorKey, q, sort, order, sort === 'random' ? seedStr : '']);
    const continuation = query.continuation;
    let entry;
    if (continuation) {
      entry = this._searchCache.get(String(continuation).split('.')[0]);
      if (entry?.key !== cacheKey || (entry.next !== continuation && !entry.replies.has(continuation)))
        throw failure('Search expired. Search again to refresh the results.');
    } else if (offset > 0) {
      entry = [...this._searchCache.values()].findLast(candidate => candidate.key === cacheKey);
    }
    if (!entry) {
      if (this._searchCache.size >= cacheMax) {
        const idle = [...this._searchCache].find(([, value]) => !value.users);
        if (!idle) throw failure('Search is busy. Try again shortly.', 503);
        this._searchCache.delete(idle[0]);
      }
      entry = {
        id: randomUUID(),
        key: cacheKey,
        createdAt: now,
        users: 0,
        ready: Promise.resolve(),
        replies: new Map(),
        state: {
          initialized: false,
          streams: [],
          failedProviders: 0,
          failedSections: 0,
          answeredSections: 0,
          truncated: false,
          firstError: undefined,
          matches: new Map(),
          sorted: undefined,
        },
      };
      this._searchCache.set(entry.id, entry);
    }
    entry.users++;
    const preceding = entry.ready;
    let unlock;
    entry.ready = new Promise(resolve => (unlock = resolve));
    try {
      await waitFor(preceding, signal);
      checkAborted();
      if (continuation && entry.replies.has(continuation)) {
        const reply = entry.replies.get(continuation);
        if (reply.offset !== offset) throw failure('Search position changed. Refresh the results.');
        return { ...reply };
      }
      if (continuation && (continuation !== entry.next || offset !== entry.nextOffset))
        throw failure('Search position changed. Refresh the results.');
      const page = await this.searchPage(entry.state, actor, { q, sort, order, offset, seedStr }, scopeFor, signal);
      entry.createdAt = Date.now();
      if (page.hasMore) {
        entry.next = `${entry.id}.${randomUUID()}`;
        entry.nextOffset = offset + page.items.length;
        page.continuation = entry.next;
      } else entry.next = undefined;
      delete page.hasMore;
      if (continuation) {
        entry.replies.set(continuation, { ...page });
        if (entry.replies.size > 32) entry.replies.delete(entry.replies.keys().next().value);
      }
      return page;
    } finally {
      // A cancelled waiter still leaves its place in line until the preceding
      // operation settles. It cannot unlock state another caller is mutating.
      void preceding.then(() => {
        entry.users--;
        unlock();
      });
    }
  }
  async searchPage(state, actor, { q, sort, order, offset, seedStr }, scopeFor, signal) {
    const pageSize = 48;
    const maxSectionPages = 10;
    const maxFetchesPerCall = 24;
    const maxMatches = 12000;
    const dir = order === 'desc' ? -1 : 1;
    let seed = 0;
    for (let i = 0; i < seedStr.length; i++) seed = (seed * 31 + seedStr.charCodeAt(i)) | 0;
    const hash = value => {
      let h = seed;
      for (let i = 0; i < value.length; i++) h = Math.imul(h ^ value.charCodeAt(i), 16777619);
      return h >>> 0;
    };
    const compare = (a, b) => {
      let cmp = 0;
      if (sort === 'random') cmp = hash(JSON.stringify([a.serverId, a.id])) - hash(JSON.stringify([b.serverId, b.id]));
      else if (sort === 'added') cmp = ((a.addedAt || 0) - (b.addedAt || 0)) * dir;
      else if (sort === 'year') cmp = ((a.year || 0) - (b.year || 0)) * dir;
      else if (sort === 'runtime') cmp = ((a.duration || 0) - (b.duration || 0)) * dir;
      else
        cmp =
          String(a.sortTitle || a.title || '').localeCompare(String(b.sortTitle || b.title || ''), undefined, {
            sensitivity: 'base',
          }) * dir;
      if (cmp !== 0) return cmp;
      if (sort !== 'title' && sort !== 'random') {
        const byTitle = String(a.title || '').localeCompare(String(b.title || ''), undefined, { sensitivity: 'base' });
        if (byTitle !== 0) return byTitle;
      }
      const byServer = String(a.serverId || '').localeCompare(String(b.serverId || ''));
      if (byServer !== 0) return byServer;
      return String(a.id || '').localeCompare(String(b.id || ''));
    };
    const isUnsupported = error => error?.code === 'UNSUPPORTED' || error?.status === 405 || error?.status === 501;

    const scopes = new Map();
    const resolveScope = async serverId => {
      if (!scopes.has(serverId)) scopes.set(serverId, scopeFor(actor, serverId));
      return scopes.get(serverId);
    };

    if (!state.initialized) {
      const configured = this.list.filter(provider => provider.root?.configured);
      const discovered = await waitFor(
        Promise.all(
          configured.map(async provider => {
            try {
              const serverId = await this.identityOf(provider);
              signal?.throwIfAborted();
              const scope = await resolveScope(serverId);
              signal?.throwIfAborted();
              const name = provider.label || provider.serverName;
              const sections = (await scope.browse({})).items || [];
              return { ok: true, serverId, name, sections };
            } catch (error) {
              return { ok: false, error };
            }
          }),
        ),
        signal,
      );
      signal?.throwIfAborted();
      for (const entry of discovered) {
        if (!entry.ok) {
          state.failedProviders++;
          state.firstError ||= entry.error;
          continue;
        }
        for (const section of entry.sections) {
          if (!section?.id || section.searchable === false) continue;
          state.streams.push({
            index: state.streams.length,
            serverId: entry.serverId,
            serverName: entry.name,
            sectionId: section.id,
            sectionTitle: section.title,
            nextOffset: 0,
            fetchedPages: 0,
            answered: false,
          });
        }
      }
      state.initialized = true;
    }

    let fetchesThisCall = 0;
    // Provider sort keys and collation differ. Finish collecting the bounded
    // candidates before publishing pages in our own order.
    while (fetchesThisCall < maxFetchesPerCall && !state.sorted) {
      const batch = state.streams
        .filter(stream => stream.nextOffset !== null)
        .slice(0, maxFetchesPerCall - fetchesThisCall);
      if (!batch.length) break;
      fetchesThisCall += batch.length;
      const results = await waitFor(
        Promise.all(
          batch.map(async stream => {
            const requestOffset = stream.nextOffset;
            try {
              const scope = await resolveScope(stream.serverId);
              signal?.throwIfAborted();
              const page = await scope.browse({
                section: stream.sectionId,
                q,
                sort: sort === 'random' ? 'title' : sort,
                order,
                offset: requestOffset,
              });
              return { stream, requestOffset, page };
            } catch (error) {
              return { stream, requestOffset, error };
            }
          }),
        ),
        signal,
      );
      signal?.throwIfAborted();
      for (const { stream, requestOffset, page, error } of results) {
        stream.fetchedPages++;
        stream.nextOffset = null;
        if (error) {
          if (!isUnsupported(error)) {
            state.failedSections++;
            state.firstError ||= error;
          }
          continue;
        }
        if (!stream.answered) {
          stream.answered = true;
          state.answeredSections++;
        }
        for (const item of page?.items || []) {
          if (!item?.id) continue;
          const key = JSON.stringify([stream.serverId, item.id]);
          const existing = state.matches.get(key);
          if (existing && existing.index <= stream.index) continue;
          if (!existing && state.matches.size >= maxMatches) {
            state.truncated = true;
            break;
          }
          state.matches.set(key, {
            index: stream.index,
            item: {
              ...item,
              serverId: stream.serverId,
              ...(stream.serverName ? { serverName: stream.serverName } : {}),
              ...(stream.sectionTitle ? { sectionTitle: stream.sectionTitle } : {}),
            },
          });
        }
        const next = page?.nextOffset;
        if (next != null && Number.isFinite(Number(next)) && Number(next) > requestOffset) {
          if (stream.fetchedPages < maxSectionPages) stream.nextOffset = Number(next);
          else state.truncated = true;
        }
      }
      if (state.matches.size >= maxMatches && state.streams.some(stream => stream.nextOffset !== null)) {
        state.truncated = true;
        for (const stream of state.streams) stream.nextOffset = null;
      }
    }
    const unavailableCount = state.failedProviders + state.failedSections;
    const collecting = state.streams.some(stream => stream.nextOffset !== null);
    if (unavailableCount > 0 && state.answeredSections === 0 && !collecting) throw state.firstError;
    if (!collecting && !state.sorted) {
      state.sorted = [...state.matches.values()].map(row => row.item).sort(compare);
      state.matches.clear();
    }
    const items = state.sorted?.slice(offset, offset + pageSize) || [];
    const nextOffset = state.sorted && offset + items.length < state.sorted.length ? offset + items.length : null;
    const partial = unavailableCount > 0;
    const limited = state.truncated || collecting;
    return {
      items,
      total: partial || limited ? null : state.sorted.length,
      offset,
      nextOffset,
      hasMore: collecting || nextOffset !== null,
      partial,
      limited,
      ...(partial ? { unavailableCount } : {}),
    };
  }
  /**
   * The Media Home rows for one viewer: Continue watching from providers that know this viewer's own progress,
   * and Recently added from every provider that lists it, newest first. Each item names its server.
   */
  async shelves(actor, scopeFor = (person, serverId) => this.for(person, serverId)) {
    const providers = this.list.filter(provider => provider.root?.configured);
    // At most two source lanes run at once; each source's own steps stay in order, and results are slotted by
    // configured position so the merged order matches a serial walk.
    const slots = new Array(providers.length);
    let next = 0;
    const lane = async () => {
      while (next < providers.length) {
        const index = next++,
          provider = providers[index],
          mine = { continueWatching: [], recentlyAdded: [] };
        slots[index] = mine;
        try {
          const serverId = await this.identityOf(provider);
          const named = item => ({ ...item, serverId });
          const scope = await scopeFor(actor, serverId);
          if (provider.continueWatching)
            mine.continueWatching.push(...(await provider.continueWatching(actor)).map(named));
          if (scope.recentlyAdded) mine.recentlyAdded.push(...(await scope.recentlyAdded()).map(named));
        } catch {
          // A server that cannot answer leaves its items out; the rest still show.
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(2, providers.length) }, lane));
    const continueWatching = slots.flatMap(slot => slot.continueWatching),
      recentlyAdded = slots.flatMap(slot => slot.recentlyAdded);
    recentlyAdded.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    return { continueWatching: continueWatching.slice(0, 20), recentlyAdded: recentlyAdded.slice(0, 20) };
  }
  /** Whoever prepared a media object releases it; one that no provider prepared holds only pipeline state. */
  stop(media) {
    if (media?.provider) return media.provider.stop(media);
    return runOperation(undefined, async () => this.pipeline?.release(media));
  }
  /** Keep a provider's own transcode alive; media without one has nothing to keep. */
  ping(media) {
    return media?.provider?.ping?.(media);
  }
  /** The qualities offered for a video, which the pipeline decides from its source. */
  qualities(media) {
    if (Array.isArray(media?.qualities) && media.qualities.length) return media.qualities;
    return this.pipeline?.qualities(media) || QUALITIES;
  }
  /** What reports playback back to the providers that take reports. */
  reporting(services) {
    return new ProviderReporting(this.list.filter(provider => provider.reporting).map(p => p.reporting(services)));
  }
  /**
   * An address the viewer can fetch this file from directly. Undefined, with nothing
   * asked of anyone, when its provider has no direct path or the owner left it off.
   */
  directFile(media, auth, valid, remoteAddress) {
    const direct = this.owner(media?.provider)?.direct;
    return direct?.enabled ? direct.file(media, auth, valid, remoteAddress) : undefined;
  }
  /** Where and with what credential this viewer may fetch the provider's own HLS directly. */
  directPlan(scope, viewer, room, valid) {
    const direct = this.owner(scope)?.direct;
    return direct?.enabled ? direct.hlsPlan(scope, viewer, room, valid) : undefined;
  }
  /** Every origin a page may be sent to for direct delivery; the player's security policy names them. */
  async directOrigins(remoteAddress) {
    const origins = [];
    for (const { direct } of this.list)
      if (direct?.enabled) origins.push(...((await direct.deliveryOrigins(remoteAddress)) || []));
    return origins;
  }
  /** Extra CSP script/frame origins and referrer policy needed by configured embedded players. */
  embedPolicy() {
    const scriptSrc = new Set();
    const frameSrc = new Set();
    let referrerPolicy;
    for (const provider of this.list) {
      const policy = provider.embedPolicy;
      if (!provider.root?.configured || !policy) continue;
      for (const origin of policy.scriptSrc || []) scriptSrc.add(origin);
      for (const origin of policy.frameSrc || []) frameSrc.add(origin);
      if (policy.referrerPolicy) referrerPolicy = policy.referrerPolicy;
    }
    return { scriptSrc: [...scriptSrc], frameSrc: [...frameSrc], referrerPolicy };
  }
  /** End provider transcodes uburoom started and no longer holds; each provider reports under its kind. */
  async reconcileSessions(inUse) {
    const reports = {};
    for (const provider of this.list)
      if (provider.root?.configured && provider.root.reconcileSessions)
        reports[provider.id || provider.kind] = await provider.root.reconcileSessions(inUse);
    return reports;
  }
  close() {
    return Promise.all(this.list.map(provider => provider.root?.close?.()));
  }
}

module.exports = { MediaProviders, serverName };
