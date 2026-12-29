// @ts-check
'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { createHash } = require('node:crypto');
const { pipeline: streamToFile } = require('node:stream/promises');
const { Readable } = require('node:stream');
const { mediaIdentity } = require('../../shared/room-protocol.mjs');
const { fileStream } = require('../file-stream');
const { originalTag } = require('../media-provider');
const { roomUploadRoomId } = require('../room-uploads');
const { silentLogger } = require('../logger');
const { DownloadGrants } = require('../admission/downloads');
const { PreparedStore } = require('./store');
const { copyPlan, copyArgs, runEncoder } = require('./convert');
const { matroskaLayout } = require('./matroska');
const { parseRange, conditions, disposition, contentType, EXTENSIONS, UploadCap, send } = require('./serve');

const refusal = (message, status = 400, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const DEMO_SERVER = 'local-demo';
const ACTIVE = new Set(['queued', 'preparing', 'ready']);

/**
 * Downloads (docs/downloads.md): originals read from their source with Range and a stable ETag, and
 * prepared copies (converted, or originals fetched from a source that cannot be read again later) in the
 * prepared-file store, readable while they are written. Nothing here reads a source's settings: an item is
 * reached only through its scope's `download` capability (server/media-provider.js). Who may download is
 * decided by server/admission/downloads.js, on every request and again after awaited provider work.
 *
 * Converted copies are conversion jobs: they count against `transcoding.max_jobs` and wait behind live
 * room playback. Each download being served counts against the server's connection budget.
 *
 * @param {{config: any, providers: any, pipeline: any, admission: any, capacity: InstanceType<typeof import('../connection-capacity').ConnectionCapacity>,
 *   logger?: any, now?: () => number}} services
 */
function createDownloads({ config, providers, pipeline, admission, capacity, logger = silentLogger, now = Date.now }) {
  const settings = config.downloads || { enabled: false };
  const grants = new DownloadGrants({ admission, settings, now });
  const store = new PreparedStore({
    directory: settings.directory || path.join(config.dataDirectory || 'data', 'downloads'),
    maxTotalBytes: settings.maxTotalBytes || 0,
    keepMs: (settings.keepHours || 72) * 3600000,
    now,
    logger,
  });
  const cap = new UploadCap(settings.maxUploadMbps || 0);
  const formats = config.transcoding?.formats || [];
  /** @type {Map<string, AbortController>} Running jobs per copy. */
  const jobs = new Map();
  /** What each copy being written has done: bytes, seconds encoded, speed. */
  const live = new Map();
  /** One request at a time per person, so the per-person limit holds. */
  const people = new Map();
  /** Items looked up for a grant, reused briefly across the range requests of one download. */
  const described = new Map();
  let fetching = 0;
  const fetchWaiters = [];
  let lastSweep = 0,
    closed = false;
  const ready = settings.enabled
    ? store.open().then(
        restart => {
          for (const copy of restart) start(copy);
        },
        error => {
          logger.error?.('Downloads', 'The downloads folder could not be opened: ' + (error?.message || error));
          throw refusal('Downloads are unavailable: the downloads folder could not be opened', 503);
        },
      )
    : Promise.resolve();
  ready.catch(() => {});
  store.on('removed', copy => {
    jobs.get(copy.id)?.abort(refusal('This copy was removed', 410));
    live.delete(copy.id);
    grants.revokeCopy(copy.id);
  });

  const converted = () =>
    settings.converted && pipeline?.av1?.ffmpeg
      ? undefined
      : settings.convertedOff || (settings.allowConverted ? 'FFmpeg was not found' : 'off');

  /** The item a request names, through the source's own download capability. */
  async function locate(actor, serverId, mediaId) {
    if (
      typeof serverId !== 'string' ||
      !serverId ||
      serverId.length > 256 ||
      serverId === DEMO_SERVER ||
      roomUploadRoomId(serverId)
    )
      throw refusal('Select an item from a library', 400);
    if (typeof mediaId !== 'string' || mediaId.length > 256 || !mediaIdentity(mediaId))
      throw refusal('Select an item from a library', 400);
    const provider = await providers.select(serverId);
    const scope = await provider.scopeFor(actor);
    if (typeof scope?.download !== 'function') throw refusal('This source does not offer downloads', 404);
    const item = await scope.download(mediaId);
    return { provider, scope, item, sourceId: provider.id || '' };
  }

  /** A grant's item, looked up again at most every 15 seconds. */
  async function describe(grant, actor) {
    const held = described.get(grant.id);
    if (held && now() - held.at < 15000) return held.located;
    const located = await locate(actor, grant.serverId, grant.mediaId);
    described.set(grant.id, { at: now(), located });
    return located;
  }

  /** Runs one person's requests in order. */
  function serial(userId, action) {
    const previous = people.get(userId) || Promise.resolve();
    const next = previous.catch(() => {}).then(action);
    people.set(userId, next);
    next
      .finally(() => {
        if (people.get(userId) === next) people.delete(userId);
      })
      .catch(() => {});
    return next;
  }

  const copyTag = copy => `"c-${copy.id}-${copy.attempt}"`;

  /** A copy's status; `written` is what is on disk and can be read now (the encoder's count runs ahead of it). */
  async function copyStatus(copy) {
    const written = copy.status === 'preparing' ? await store.written(copy) : 0;
    const progress = live.get(copy.id);
    return {
      status: copy.status,
      ...(copy.reason ? { reason: copy.reason } : {}),
      attempt: copy.attempt,
      name: copy.name,
      ...(copy.status === 'ready'
        ? { size: copy.size, etag: copyTag(copy), sha256: copy.sha256 }
        : {
            etag: 'W/' + copyTag(copy),
            written,
            ...(copy.estimatedTotal ? { estimatedTotal: copy.estimatedTotal } : {}),
            ...(progress ? { bytesPerSecond: Math.round(progress.rate || 0) } : {}),
            ...(progress?.speed ? { encodeSpeed: progress.speed } : {}),
            ...(progress?.seconds && copy.settings?.duration
              ? { progress: Math.min(1, progress.seconds / copy.settings.duration) }
              : {}),
          }),
      ...(copy.mutablePrefix !== undefined ? { mutablePrefix: copy.mutablePrefix } : {}),
      ...(copy.cuesAtFront !== undefined ? { cuesAtFront: copy.cuesAtFront } : {}),
      ...(copy.kind === 'converted'
        ? {
            originalTag: copy.settings.originalTag,
            converted: {
              quality: copy.settings.quality,
              audio: copy.settings.audio,
              subtitles: copy.settings.subtitles,
              keepAudio: copy.settings.keepAudio,
            },
          }
        : {}),
    };
  }

  /** What a client is told about one grant: its media identity, where its bytes are and how far along they are. */
  async function status(grant, auth) {
    const base = {
      id: grant.id,
      kind: grant.kind,
      media: { serverId: grant.serverId, mediaId: grant.mediaId },
      file: `/api/downloads/${grant.id}/file`,
      expiresAt: grant.expires,
    };
    if (grant.copyId) {
      const copy = store.get(grant.copyId);
      if (!copy) return { ...base, status: 'failed', reason: 'This copy is no longer on the server' };
      return { ...base, title: copy.title, subtitle: copy.subtitle, ...(await copyStatus(copy)) };
    }
    const { item } = await describe(grant, auth.actor);
    return {
      ...base,
      title: item.title,
      subtitle: item.subtitle,
      status: 'ready',
      name: item.name,
      ...(item.size ? { size: item.size } : {}),
      etag: originalTag(grant.serverId, grant.mediaId, item.version),
    };
  }

  /** The tracks a converted copy may carry, as the client chooses them (embedded or external, with a way to read them). */
  const usableTrack = track => (track.external ? !!track.resources?.data : track.index !== undefined);
  const trackRow = track => ({
    id: track.id,
    label: track.label,
    language: track.language || undefined,
    codec: track.codec || undefined,
    ...(track.channels ? { channels: track.channels } : {}),
    ...(track.default ? { default: true } : {}),
    ...(track.forced ? { forced: true } : {}),
    ...(track.external ? { external: true } : {}),
  });

  /** The qualities of the room ladder a source can fill. */
  function qualities(media) {
    return (pipeline?.qualities?.(media) || config.transcoding?.qualities || []).filter(
      quality => quality.id !== 'direct',
    );
  }

  /** The tracks and qualities of an item, read from its source without fetching it. */
  async function tracksOf(located, signal) {
    if (located.item.fetch) return undefined;
    const { media } = await located.scope.source(located.item.mediaId, undefined, { signal });
    try {
      return {
        qualities: qualities(media),
        audio: media.tracks.audio.filter(usableTrack),
        subtitles: media.tracks.subtitles.filter(usableTrack),
        selectedAudio: media.selection?.audio?.id,
        duration: media.duration,
      };
    } finally {
      await located.scope.stop(media);
    }
  }

  /** What this person may download of an item, and how. */
  async function options(auth, serverId, mediaId) {
    const located = await locate(auth.actor, serverId, mediaId);
    const { item, sourceId } = located;
    const allowed = async kind => {
      try {
        await grants.decide({ ...auth, sourceId, library: item.library, kind });
        return undefined;
      } catch (error) {
        return error.message;
      }
    };
    const originalRefused = await allowed('original');
    const convertedRefused = (await allowed('converted')) || (converted() && 'Converted copies are off on this server');
    let tracks, unreadable;
    if (!convertedRefused)
      tracks = await tracksOf(located).catch(error => {
        unreadable = 'This file could not be read as a video: ' + (error?.message || 'unknown error');
      });
    if (!(await admission.admit(auth.actor.userId, auth.identity)))
      throw refusal('Your access to this server ended', 403);
    return {
      media: { serverId, mediaId },
      title: item.title,
      subtitle: item.subtitle,
      type: item.type,
      original: originalRefused
        ? { available: false, reason: originalRefused }
        : { available: true, name: item.name, ...(item.size ? { size: item.size } : {}), prepared: !!item.fetch },
      converted:
        convertedRefused || unreadable
          ? { available: false, reason: convertedRefused || unreadable }
          : {
              available: true,
              qualities: (tracks?.qualities || qualities(undefined)).map(quality => ({
                id: quality.id,
                label: quality.label,
                height: quality.height,
                bitrate: quality.bitrate,
              })),
              // A video fetched first (YouTube) says its tracks once fetched; its default sound is used.
              ...(tracks
                ? {
                    audio: tracks.audio.map(trackRow),
                    subtitles: tracks.subtitles.map(trackRow),
                    defaultAudio: tracks.selectedAudio,
                  }
                : { tracksKnown: false }),
            },
      copies: { max: settings.maxCopiesPerPerson, held: store.heldBy(auth.actor.userId).length },
    };
  }

  const idList = (value, max, label) => {
    if (value === undefined || value === null) return undefined;
    if (
      !Array.isArray(value) ||
      value.length > max ||
      value.some(id => typeof id !== 'string' || !id || id.length > 64) ||
      new Set(value).size !== value.length
    )
      throw refusal(`Choose up to ${max} ${label} tracks`, 400);
    return value;
  };

  /** A person asks for a download: a grant, and for a converted copy or fetched original, a hold on its copy. */
  function request(auth, body) {
    return serial(auth.actor.userId, async () => {
      await ready;
      const kind = body?.kind === 'converted' ? 'converted' : body?.kind === 'original' ? 'original' : undefined;
      if (!kind) throw refusal('Choose an original file or a converted copy', 400);
      const located = await locate(auth.actor, body.server, body.media);
      const { item, sourceId } = located;
      const serverId = body.server;
      await grants.decide({ ...auth, sourceId, library: item.library, kind });
      if (kind === 'converted' && converted()) throw refusal('Converted copies are off on this server', 403);
      if (kind === 'original' && !item.fetch) {
        const grant = grants.issue({ actor: auth.actor, kind, serverId, sourceId, mediaId: item.mediaId });
        described.set(grant.id, { at: now(), located });
        return status(grant, auth);
      }
      let fields;
      if (kind === 'original')
        fields = {
          key: JSON.stringify([serverId, item.mediaId, item.version, 'fetched']),
          kind: 'fetched',
          name: item.name,
          settings: {},
        };
      else {
        const tracks = await tracksOf(located).catch(error => {
          throw refusal('This file could not be read as a video: ' + (error?.message || 'unknown error'), 409);
        });
        const offered = tracks?.qualities || qualities(undefined);
        const quality = offered.find(q => q.id === body.quality) || (body.quality === undefined && offered[0]);
        if (!quality) throw refusal('Choose one of the offered qualities', 400);
        const audio = idList(body.audio, 8, 'audio'),
          subtitles = idList(body.subtitles, 16, 'subtitle') || [];
        if (tracks) {
          if (audio?.some(id => !tracks.audio.some(track => track.id === id)))
            throw refusal('Choose audio tracks this item has', 400);
          if (subtitles.some(id => !tracks.subtitles.some(track => track.id === id)))
            throw refusal('Choose subtitle tracks this item has', 400);
        } else if (audio?.length || subtitles.length)
          throw refusal('This video uses its default sound; tracks can be chosen once it is fetched', 400);
        const chosenAudio = audio || (tracks?.selectedAudio ? [tracks.selectedAudio] : null),
          keepAudio = body.keepAudio === true;
        const stem = item.name.replace(/\.[A-Za-z0-9]{1,5}$/, '');
        fields = {
          key: JSON.stringify([
            serverId,
            item.mediaId,
            item.version,
            'converted',
            formats.join('/'),
            quality.id,
            chosenAudio,
            keepAudio,
            subtitles,
          ]),
          kind: 'converted',
          name: `${stem} (${quality.label || quality.id}).mkv`,
          settings: {
            originalTag: item.fetch ? undefined : originalTag(serverId, item.mediaId, item.version),
            quality: quality.id,
            audio: chosenAudio,
            subtitles,
            keepAudio,
            duration: tracks?.duration,
          },
        };
      }
      const id = PreparedStore.id(fields.key);
      const existing = store.get(id);
      const mine = !!existing && ACTIVE.has(existing.status) && existing.holders.includes(auth.actor.userId);
      if (!mine && store.heldBy(auth.actor.userId).length >= settings.maxCopiesPerPerson)
        throw refusal(
          `You have ${settings.maxCopiesPerPerson} prepared copies on this server; remove one before asking for another`,
          429,
          { limit: 'copies' },
        );
      // Asked again after the source was: access may have ended meanwhile.
      await grants.decide({ ...auth, sourceId, library: item.library, kind });
      const { copy } = await store.ensure({
        ...fields,
        serverId,
        sourceId,
        mediaId: item.mediaId,
        library: item.library,
        title: item.title,
        ...(item.subtitle ? { subtitle: item.subtitle } : {}),
      });
      const grant = grants.issue({
        actor: auth.actor,
        kind,
        serverId,
        sourceId,
        mediaId: item.mediaId,
        copyId: copy.id,
      });
      try {
        await store.hold(copy, auth.actor.userId, grant.id);
      } catch (error) {
        // issue() can return a grant another tab is already using. Only revoke a new one.
        if (!store.heldForRelease(auth.actor.userId, grant.id)) grants.revoke(grant.id);
        if (copy.status === 'queued' && !copy.holders.length) await store.remove(copy);
        throw error;
      }
      if (copy.status === 'queued') start(copy);
      return status(grant, auth);
    });
  }

  /** Lets go of a person's hold; a copy nobody holds any more stops being made (one that is ready stays for reuse). */
  async function letGo(copy, userId) {
    if (grants.of(userId).some(grant => grant.copyId === copy.id)) return;
    if (await store.release(copy, userId)) return;
    if (copy.status === 'queued' || copy.status === 'preparing' || copy.status === 'failed') {
      jobs.get(copy.id)?.abort(refusal('Nobody is waiting for this copy any more', 410, { cancelled: true }));
      await store.remove(copy);
    }
  }

  async function cancel(grant) {
    grants.revoke(grant.id);
    described.delete(grant.id);
    const copy = grant.copyId && store.get(grant.copyId);
    if (copy) await letGo(copy, grant.userId);
  }

  /** Ends the downloads of people whose access was revoked, and lets go of their copies. */
  async function revokeUsers(ids) {
    for (const grant of grants.revokeUsers(ids)) described.delete(grant.id);
    for (const copy of [...store.copies.values()])
      for (const id of ids) if (copy.holders.includes(id)) await letGo(copy, id);
  }

  // Making copies.
  function start(copy) {
    if (jobs.has(copy.id) || closed) return;
    const controller = new AbortController();
    jobs.set(copy.id, controller);
    run(copy, controller.signal)
      .catch(() => {})
      .finally(() => {
        if (jobs.get(copy.id) === controller) jobs.delete(copy.id);
      });
  }

  async function run(copy, signal) {
    const attempt = copy.attempt;
    const current = () => store.get(copy.id) === copy && copy.attempt === attempt && !signal.aborted;
    try {
      const provider = await providers.select(copy.serverId);
      const scope = await provider.scopeFor({ userId: copy.holders[0] });
      if (copy.kind === 'fetched') await fetched(copy, scope, signal);
      else await convert(copy, scope, signal);
      signal.throwIfAborted();
      const file = store.file(copy);
      const size = (await fsp.stat(file)).size;
      const sha256 = await hashFile(file, signal);
      let layout = {};
      if (copy.kind === 'converted') {
        const handle = await fsp.open(file, 'r');
        try {
          const head = Buffer.alloc(Math.min(size, 16 * 1024 * 1024));
          await handle.read(head, 0, head.length, 0);
          layout = matroskaLayout(head);
        } finally {
          await handle.close();
        }
      }
      if (!current()) return;
      live.delete(copy.id);
      store.progress.delete(copy.id);
      await store.set(copy, {
        status: 'ready',
        size,
        sha256,
        finished: now(),
        reserved: 0,
        ...(layout.firstCluster !== undefined ? { mutablePrefix: layout.firstCluster } : {}),
        ...(copy.kind === 'converted' ? { cuesAtFront: !!layout.cuesAtFront } : {}),
      });
      logger.info?.('Downloads', `Prepared ${copy.name} (${Math.round(size / 1048576)} MB)`);
    } catch (error) {
      if (store.get(copy.id) !== copy || copy.attempt !== attempt) return;
      if (signal.aborted && signal.reason?.cancelled) return;
      const reason = signal.aborted ? signal.reason?.message || 'Stopped' : error?.message || 'Preparing failed';
      live.delete(copy.id);
      store.progress.delete(copy.id);
      await fsp.rm(store.file(copy), { force: true }).catch(() => {});
      await store.set(copy, { status: 'failed', reason: String(reason).slice(0, 300), reserved: 0 });
      logger.warn?.('Downloads', `Could not prepare ${copy.name}: ${reason}`);
    }
  }

  /** Bytes written so far and the rate they come at, for status and for anyone following the file. */
  function note(copy, bytes, extra = {}) {
    const previous = live.get(copy.id) || { bytes: 0, at: now(), rate: 0 };
    const at = now(),
      elapsed = (at - previous.at) / 1000;
    const rate = elapsed >= 1 ? (bytes - previous.bytes) / elapsed : previous.rate;
    live.set(copy.id, {
      ...previous,
      ...extra,
      bytes,
      ...(elapsed >= 1 ? { at, rate, mark: bytes } : {}),
    });
    store.progress.set(copy.id, bytes);
    store.emit('progress', copy);
  }

  /** The copy may not outgrow the disk budget while it is written. */
  function overBudget(copy, inner) {
    if (store.usedBytes() > store.maxTotalBytes)
      inner.abort(refusal('Download storage is full (downloads.max_total_gb); remove copies or raise the limit', 507));
  }

  /** An original whose source cannot be read again later, fetched into the store (at most two at once). */
  async function fetched(copy, scope, signal) {
    if (fetching >= 2) await new Promise(resolve => fetchWaiters.push(resolve));
    fetching++;
    try {
      signal.throwIfAborted();
      await store.set(copy, { status: 'preparing' });
      const item = await scope.download(copy.mediaId);
      const response = await item.read({ signal });
      const type = (response.headers.get('content-type') || '').split(';')[0].trim();
      const length = Number(response.headers.get('content-length')) || undefined;
      if (!path.extname(copy.name) && EXTENSIONS[type]) await store.set(copy, { name: copy.name + EXTENSIONS[type] });
      if (type) copy.contentType = type;
      if (!(await store.reserve(copy, length || 0))) {
        await response.body?.cancel().catch(() => {});
        throw refusal('Download storage is full (downloads.max_total_gb); remove copies or raise the limit', 507);
      }
      if (length) await store.set(copy, { estimatedTotal: length });
      const inner = new AbortController();
      const stop = () => inner.abort(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
      let bytes = 0;
      try {
        signal.throwIfAborted();
        const input = Readable.fromWeb(/** @type {any} */ (response.body));
        await streamToFile(
          input,
          async function* (source) {
            for await (const piece of source) {
              bytes += piece.length;
              note(copy, bytes);
              overBudget(copy, inner);
              inner.signal.throwIfAborted();
              yield piece;
            }
          },
          fs.createWriteStream(store.file(copy), { flags: 'w' }),
          { signal: inner.signal },
        );
      } catch (error) {
        throw inner.signal.aborted ? inner.signal.reason : error;
      } finally {
        signal.removeEventListener('abort', stop);
      }
      if (length && bytes !== length) throw refusal('The source ended the file early', 502);
    } finally {
      fetching--;
      fetchWaiters.shift()?.();
    }
  }

  /** A converted Matroska copy, encoded by uburoom as a conversion job queued behind live playback. */
  async function convert(copy, scope, signal) {
    const av1 = pipeline.av1;
    if (!av1?.ffmpeg) throw refusal('Converted copies need FFmpeg', 503);
    const { media } = await scope.source(copy.mediaId, undefined, {});
    try {
      const want = copy.settings;
      if (
        want.originalTag &&
        media.originalVersion &&
        originalTag(copy.serverId, copy.mediaId, media.originalVersion) !== want.originalTag
      )
        throw refusal('The source changed before this copy could be prepared', 409);
      const find = (list, id) => {
        const track = list.find(candidate => candidate.id === id);
        if (!track || !usableTrack(track)) throw refusal('A chosen track is no longer in this file', 409);
        return track;
      };
      const audio = (want.audio || [media.selection?.audio?.id].filter(Boolean)).map(id =>
        find(media.tracks.audio, id),
      );
      const subtitles = (want.subtitles || []).map(id => find(media.tracks.subtitles, id));
      const quality = qualities(media).find(q => q.id === want.quality);
      if (!quality) throw refusal('The chosen quality is no longer offered for this file', 409);
      let codec, encoder, refusedWhy;
      for (const format of formats) {
        try {
          await pipeline.conversionPolicy.video('uburoom', format, scope);
          encoder = await av1.selectEncoder(format);
          codec = format;
          break;
        } catch (error) {
          refusedWhy ||= error;
        }
      }
      if (!codec) throw refusedWhy || refusal('No uburoom video format can be encoded here', 503);
      const facts = await pipeline.mediaFacts.inspect({ ...media, start: media.sourceStart }, { signal });
      const plan = copyPlan({
        info: facts.frameGridInfo,
        media,
        quality,
        maxQuality: pipeline.maxTranscodeQuality(),
        audio,
        subtitles,
        keepAudio: !!want.keepAudio,
      });
      if (!(await store.reserve(copy, plan.estimate)))
        throw refusal('Download storage is full (downloads.max_total_gb); remove copies or raise the limit', 507);
      await store.set(copy, { estimatedTotal: plan.estimate, settings: { ...want, duration: plan.duration } });
      // Live room playback goes first: this waits for a free job with no viewer waiting.
      const releaseJob = await pipeline.conversionPolicy.queue({ signal });
      try {
        if (!copy.holders.length) throw refusal('Nobody is waiting for this copy any more', 410, { cancelled: true });
        await store.set(copy, { status: 'preparing' });
        const inner = new AbortController();
        const stop = () => inner.abort(signal.reason);
        signal.addEventListener('abort', stop, { once: true });
        const sources = [
          { provider: scope, start: media.sourceStart },
          ...subtitles.filter(track => track.external).map(track => ({ provider: scope, start: track.resources.data })),
        ];
        const open = (index, inputs) =>
          index === sources.length
            ? runEncoder({
                ffmpeg: av1.ffmpeg,
                args: copyArgs(plan, {
                  inputs,
                  codec,
                  encoder,
                  threads: av1.cpuShare?.() || 2,
                  file: store.file(copy),
                  title: copy.title,
                }),
                signal: inner.signal,
                onProgress: ({ seconds, bytes, speed }) => {
                  // Once enough is encoded, the rate so far says more than the targets did.
                  if (seconds > 30 && plan.duration) copy.estimatedTotal = Math.ceil((bytes / seconds) * plan.duration);
                  note(copy, bytes, { seconds, speed });
                  overBudget(copy, inner);
                },
              })
            : av1.input(sources[index], inner.signal, url => open(index + 1, [...inputs, url]));
        try {
          await open(0, []);
        } finally {
          signal.removeEventListener('abort', stop);
        }
      } finally {
        releaseJob();
      }
    } finally {
      await scope.stop(media);
    }
  }

  async function hashFile(file, signal) {
    const hash = createHash('sha256');
    for await (const piece of fileStream(file, { signal })) hash.update(piece);
    return hash.digest('hex');
  }

  // Serving.
  /** Waits for a copy being written to grow or change, or a second, whichever comes first. */
  function changed(copy, signal) {
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        store.off('progress', check);
        store.off('change', check);
        store.off('removed', check);
        signal.removeEventListener('abort', done);
        resolve(undefined);
      };
      const check = other => other === copy && done();
      const timer = setTimeout(done, 1000);
      store.on('progress', check);
      store.on('change', check);
      store.on('removed', check);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  /** The bytes of a copy from `start`, following the file as it is written until it is finished. */
  async function* follow(copy, start, signal) {
    const attempt = copy.attempt;
    let at = start;
    for (;;) {
      signal.throwIfAborted();
      if (store.get(copy.id) !== copy || copy.attempt !== attempt || copy.status === 'failed')
        throw refusal('This copy failed while it was downloading', 410);
      const size = await store.written(copy);
      if (at < size) {
        for await (const piece of fileStream(store.file(copy), { start: at, end: size - 1, signal })) {
          at += piece.length;
          yield piece;
        }
        continue;
      }
      if (copy.status === 'ready') return;
      await changed(copy, signal);
    }
  }

  const answer = (res, json, code, value, headers = {}) => {
    for (const [name, header] of Object.entries(headers)) res.setHeader(name, header);
    json(res, code, value);
  };

  /** Streams a grant's bytes; every download counts against the connection budget and the upload cap. */
  async function serve(req, res, grant, auth, json) {
    const release = capacity.beginDownload();
    if (!release)
      return answer(
        res,
        json,
        503,
        { error: 'The server is at its connection limit; try again shortly' },
        { 'Retry-After': '5' },
      );
    const closedSignal = new AbortController();
    res.once('close', () => closedSignal.abort());
    const signal = AbortSignal.any([closedSignal.signal, grant.abort.signal]);
    // A long download keeps checking that its person still has access.
    const recheck = setInterval(async () => {
      if (!(await grants.check(grant.id, auth).catch(() => undefined))) res.destroy();
    }, 60000);
    recheck.unref();
    let releaseReading = () => {};
    try {
      if (grant.copyId) {
        const copy = store.get(grant.copyId);
        if (!copy) return answer(res, json, 410, { error: 'This copy is no longer on the server' });
        if (!(await grants.check(grant.id, auth, { library: copy.library })))
          return answer(res, json, 403, { error: 'This download is no longer allowed' });
        if (copy.status === 'failed')
          return answer(res, json, 410, { error: copy.reason || 'Preparing this copy failed' });
        if (copy.status === 'queued')
          return answer(
            res,
            json,
            409,
            { error: 'This copy is waiting for a conversion job', status: 'queued' },
            { 'Retry-After': '5' },
          );
        releaseReading = store.reading(copy);
        const finished = copy.status === 'ready';
        const etag = finished ? copyTag(copy) : 'W/' + copyTag(copy);
        const conditional = conditions(req.headers, etag);
        if (!conditional.ok)
          return answer(res, json, 412, { error: 'This copy changed; start the download again', etag });
        const written = await store.written(copy);
        const range = conditional.useRange ? parseRange(req.headers.range, written) : null;
        const headers = {
          'Content-Type': copy.contentType || contentType(copy.name),
          'Accept-Ranges': 'bytes',
          ETag: etag,
          'Content-Disposition': disposition(copy.name),
          'Cache-Control': 'private, no-store',
        };
        if (range === 'unsatisfiable')
          return answer(
            res,
            json,
            416,
            { error: finished ? 'Requested range is outside this file' : 'Those bytes are not written yet', written },
            finished ? { 'Content-Range': `bytes */${written}` } : { 'Retry-After': '2' },
          );
        if (range && range !== 'invalid') {
          res.writeHead(206, {
            ...headers,
            'Content-Length': String(range.end - range.start + 1),
            'Content-Range': `bytes ${range.start}-${range.end}/${finished ? written : '*'}`,
          });
          if (req.method === 'HEAD') return res.end();
          return await send(fileStream(store.file(copy), { ...range, signal }), res, { cap, signal });
        }
        if (finished) {
          res.writeHead(200, { ...headers, 'Content-Length': String(written) });
          if (req.method === 'HEAD') return res.end();
          return await send(fileStream(store.file(copy), { signal }), res, { cap, signal });
        }
        // The whole copy while it is written: the response follows the file and ends when it is finished.
        res.writeHead(200, headers);
        if (req.method === 'HEAD') return res.end();
        return await send(follow(copy, 0, signal), res, { cap, signal });
      }
      const located = await describe(grant, auth.actor);
      if (!(await grants.check(grant.id, auth, { library: located.item.library })))
        return answer(res, json, 403, { error: 'This download is no longer allowed' });
      const { item } = located;
      const etag = originalTag(grant.serverId, grant.mediaId, item.version);
      const conditional = conditions(req.headers, etag);
      if (!conditional.ok)
        return answer(res, json, 412, { error: 'The file changed on its server; start the download again', etag });
      const asked = conditional.useRange ? req.headers.range : undefined;
      // With the size known the range is checked here; otherwise the source answers it.
      const range = asked && item.size ? parseRange(asked, item.size) : null;
      const upstreamRange =
        range && typeof range === 'object' ? `bytes=${range.start}-${range.end}` : !item.size ? asked : undefined;
      if (range === 'unsatisfiable')
        return answer(
          res,
          json,
          416,
          { error: 'Requested range is outside this file' },
          item.size ? { 'Content-Range': `bytes */${item.size}` } : {},
        );
      let upstream;
      try {
        upstream = await item.read({
          method: req.method === 'HEAD' ? 'HEAD' : 'GET',
          headers: upstreamRange ? { Range: upstreamRange } : {},
          signal,
        });
      } catch (error) {
        if (error?.status === 416)
          return answer(
            res,
            json,
            416,
            { error: 'Requested range is outside this file' },
            item.size ? { 'Content-Range': `bytes */${item.size}` } : {},
          );
        throw error;
      }
      // Asked again after the source answered.
      if (!(await grants.check(grant.id, auth, { library: item.library }))) {
        await upstream.body?.cancel().catch(() => {});
        return answer(res, json, 403, { error: 'This download is no longer allowed' });
      }
      const total =
        Number(/\/(\d+)$/.exec(upstream.headers.get('content-range') || '')?.[1]) ||
        (upstream.status === 200 ? Number(upstream.headers.get('content-length')) : 0);
      if (upstream.status === 412 || (item.size && total && total !== item.size)) {
        await upstream.body?.cancel().catch(() => {});
        described.delete(grant.id);
        return answer(res, json, 412, { error: 'The file changed on its server; start the download again' });
      }
      const headers = {
        'Content-Type': item.contentType || contentType(item.name),
        'Accept-Ranges': 'bytes',
        ETag: etag,
        'Content-Disposition': disposition(item.name),
        'Cache-Control': 'private, no-store',
      };
      for (const name of ['content-length', 'content-range'])
        if (upstream.headers.has(name))
          headers[name === 'content-length' ? 'Content-Length' : 'Content-Range'] = upstream.headers.get(name);
      res.writeHead(upstream.status === 206 ? 206 : 200, headers);
      if (req.method === 'HEAD' || !upstream.body) {
        await upstream.body?.cancel().catch(() => {});
        return res.end();
      }
      await send(Readable.fromWeb(/** @type {any} */ (upstream.body)), res, { cap, signal });
    } catch (error) {
      if (res.headersSent) res.destroy();
      else if (!res.destroyed)
        answer(res, json, error?.status >= 400 && error.status < 600 ? error.status : 502, {
          error: error?.status ? error.message : 'The source could not be read; try again shortly',
        });
    } finally {
      clearInterval(recheck);
      releaseReading();
      release();
    }
  }

  /**
   * The routes, given the watch API's sign-in check:
   *   GET    /api/downloads                    this person's downloads
   *   GET    /api/downloads/options?server=&media=   what of an item may be downloaded, and how
   *   POST   /api/downloads                    {server, media, kind, quality?, audio?, subtitles?, keepAudio?}
   *   GET    /api/downloads/:id                one download's status
   *   DELETE /api/downloads/:id                stop it (a copy someone else waits for keeps going)
   *   GET    /api/downloads/:id/file           the bytes (Range, If-Range, If-Match; HEAD too)
   * @param {{authorized: (req: any, write?: boolean) => Promise<any>, json: Function, body: Function, throttle: Function,
   *   clientAddress: (req: any) => string | undefined}} http
   * @returns {import('../http/router').Route[]}
   */
  function routes({ authorized, json, body, throttle, clientAddress }) {
    const failure = (res, error) =>
      json(res, error?.status >= 400 && error.status < 600 ? error.status : 500, {
        error: error?.status ? error.message : 'Downloads are unavailable right now',
        ...(error?.reason ? { reason: error.reason } : {}),
        ...(error?.limit ? { limit: error.limit } : {}),
      });
    const guarded = handler => async (ctx, matched) => {
      const { req, res } = ctx;
      if (!throttle('downloads:' + (clientAddress(req) || 'local'), 600))
        return json(res, 429, { error: 'Too many requests; try again shortly' });
      if (!settings.enabled) return json(res, 404, { error: 'Downloads are off on this server' });
      const write = !['GET', 'HEAD'].includes(req.method);
      const auth = await authorized(req, write);
      if (!auth) return json(res, 401, { error: 'Sign in required' });
      try {
        await ready;
        return await handler({ ...ctx, auth }, matched);
      } catch (error) {
        if (!error?.status) logger.warn?.('Downloads', 'Request failed: ' + (error?.message || error));
        if (res.headersSent) res.destroy();
        else failure(res, error);
      }
    };
    const owned = async (auth, id) => {
      const grant = await grants.check(id, auth);
      if (!grant) throw refusal('This download is not available', 404);
      return grant;
    };
    return [
      {
        name: 'downloads list',
        methods: ['GET'],
        path: '/api/downloads',
        handle: guarded(async ({ res, auth }) => {
          const list = [];
          for (const grant of grants.of(auth.actor.userId))
            list.push(
              await status(grant, auth).catch(error => ({ id: grant.id, status: 'failed', reason: error.message })),
            );
          json(res, 200, {
            downloads: list,
            copies: { max: settings.maxCopiesPerPerson, held: store.heldBy(auth.actor.userId).length },
          });
        }),
      },
      {
        name: 'download options',
        methods: ['GET'],
        path: '/api/downloads/options',
        handle: guarded(async ({ res, url, auth }) =>
          json(res, 200, await options(auth, url.searchParams.get('server'), url.searchParams.get('media'))),
        ),
      },
      {
        name: 'download request',
        methods: ['POST'],
        path: '/api/downloads',
        handle: guarded(async ({ req, res, auth }) => json(res, 201, await request(auth, await body(req)))),
      },
      {
        name: 'download status',
        methods: ['GET', 'DELETE'],
        path: /^\/api\/downloads\/([a-f0-9]{32})$/,
        handle: guarded(async ({ req, res, auth }, matched) => {
          if (req.method === 'DELETE') {
            const id = matched[1],
              userId = auth.actor.userId;
            await serial(userId, async () => {
              const grant = await grants.check(id, auth);
              if (grant) return cancel(grant);
              // Grant expiry or restart ends read access, but the prepared-file hold survives.
              const copy = store.heldForRelease(userId, id, req.headers['x-download-etag']);
              if (!copy || auth.actor.guestRoomId || auth.identity.guestRoom || grants.grants.has(id))
                throw refusal('This download is not available', 404);
              await letGo(copy, userId);
            });
            return json(res, 200, { ok: true });
          }
          json(res, 200, await status(await owned(auth, matched[1]), auth));
        }),
      },
      {
        name: 'download file',
        methods: ['GET', 'HEAD'],
        path: /^\/api\/downloads\/([a-f0-9]{32})\/file$/,
        handle: guarded(async ({ req, res, auth }, matched) =>
          serve(req, res, await owned(auth, matched[1]), auth, json),
        ),
      },
    ];
  }

  function sweep() {
    if (!settings.enabled || now() - lastSweep < 60000) return;
    lastSweep = now();
    grants.sweep();
    for (const [id, held] of described) if (now() - held.at > 60000) described.delete(id);
    void ready.then(() => store.sweep()).catch(() => {});
  }

  async function close() {
    closed = true;
    grants.close();
    for (const controller of jobs.values())
      controller.abort(refusal('Server is shutting down', 503, { cancelled: true }));
    await ready.catch(() => {});
    await store.close();
  }

  return { routes, request, options, status, cancel, revokeUsers, sweep, close, grants, store, ready, settings };
}

module.exports = { createDownloads };
