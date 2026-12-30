// @ts-check
'use strict';
const { randomBytes } = require('node:crypto');
const { runOperation, waitFor } = require('../../operation');
const { titleArt } = require('../../room-card');

const MAX_IMAGES = 16;
const ART_TIMEOUT_MS = 1500;
const RETRY_MS = 30000;
// Discord reuses a preview for about 30 minutes, so its picture has to outlast that.
const ART_MS = 45 * 60000;

/**
 * @typedef {{key: string, roomId: string, serverId?: string, id?: string, type?: string,
 *    cover?: {bytes: Buffer, type: string}}} Source what a room card says its picture is (server/room-card.js)
 * @typedef {{source: Source, expires: number, pending?: Promise<void>,
 *    art?: {bytes: Buffer, type: string, wide: boolean, token: string}}} Entry
 */

// Chat apps read HTML and fetch its image separately. Only a current invite can prepare art,
// and the image request can only read those exact bytes, never select a provider or an item.
function inviteArt(watch) {
  /** @type {Map<string, Entry>} */
  const entries = new Map();
  const lifetime = new AbortController();

  function bounded(action) {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(ART_TIMEOUT_MS)]);
    return waitFor(
      runOperation(signal, () => action(signal)),
      signal,
    ).catch(() => undefined);
  }

  /** @param {string} link @param {Source | undefined} source */
  function find(link, source) {
    const entry = entries.get(link);
    if (
      entry &&
      source &&
      entry.expires > Date.now() &&
      entry.source.roomId === source.roomId &&
      entry.source.key === source.key
    )
      return entry;
  }

  /** @param {any} provider @param {Source} source */
  const visible = async (provider, { cover, id, type }) => !!cover || !!(await provider?.visible(id, type));

  // Coalesce concurrent previews. Bound memory, provider time and retries for missing images.
  function prepare(link, source, eligible) {
    const previous = find(link, source);
    if (previous) return previous.pending;
    /** @type {Entry} */
    const entry = { source, expires: Date.now() + RETRY_MS };
    entries.delete(link);
    if (entries.size >= MAX_IMAGES) entries.delete(entries.keys().next().value);
    entries.set(link, entry);
    const keep = art => {
      entry.art = { ...art, token: randomBytes(24).toString('hex') };
      entry.expires = Date.now() + ART_MS;
    };
    if (source.cover) {
      keep({ bytes: source.cover.bytes, type: source.cover.type, wide: true });
      return;
    }
    entry.pending = bounded(async signal => {
      const current = () => !signal.aborted && find(link, eligible()) === entry;
      const provider = await watch.catalogScope(undefined, source.serverId, source.roomId);
      const art = await titleArt(provider, source, async () => current() && (await visible(provider, source)));
      if (art && current()) keep(art);
    }).finally(() => {
      entry.pending = undefined;
    });
    return entry.pending;
  }

  function image(link, source) {
    const art = find(link, source)?.art;
    if (art) return { path: '/api/watch/invite-art/' + art.token, type: art.type, wide: art.wide };
  }
  async function resource(token, eligible) {
    for (const [link, entry] of entries) {
      if (entry.art?.token !== token) continue;
      if (find(link, eligible(link)) !== entry) return;
      const allowed = await bounded(async signal => {
        const { source } = entry;
        const provider = source.cover ? undefined : await watch.catalogScope(undefined, source.serverId, source.roomId);
        return !signal.aborted && visible(provider, source);
      });
      if (allowed && find(link, eligible(link)) === entry) return entry.art;
      return;
    }
  }
  function sweep() {
    const now = Date.now();
    for (const [link, entry] of entries) if (entry.expires <= now) entries.delete(link);
  }
  function close() {
    lifetime.abort();
    entries.clear();
  }
  return { prepare, image, resource, sweep, close };
}

module.exports = { inviteArt };
