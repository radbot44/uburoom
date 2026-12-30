'use strict';
const { randomUUID } = require('node:crypto');
const { qualityId } = require('../../../shared/engine.mjs');
const { PlaybackError } = require('../../errors');
const { classifyHdr } = require('../../media-tools');
const Tracks = require('../../media-tracks');
const PlexTracks = require('./tracks');
const Output = require('../../plex-output');
const Sources = require('../../plex-source');
const { prepareStream } = require('../../media-delivery');
const { plexIdentity } = require('./identity');
const { runOperation, currentSignal } = require('../../operation');

function originalVersion(origin, item, original, part) {
  return JSON.stringify([origin, part.id, part.key, part.size, item.updatedAt, original.id]);
}

function parseChapters(item) {
  if (!Array.isArray(item?.Chapter)) return [];
  const durationSec = Number(item.duration || 0) / 1000;
  return item.Chapter.map((ch, idx) => {
    const start = Number(ch.startTimeOffset || 0) / 1000;
    const rawEnd = Number(ch.endTimeOffset || 0) / 1000;
    const end = rawEnd > start ? rawEnd : durationSec > start ? durationSec : start;
    return {
      id: String(ch.id ?? idx + 1),
      index: Number(ch.index ?? idx + 1),
      title: String(ch.tag || 'Chapter ' + (ch.index ?? idx + 1)).slice(0, 100),
      startTime: Math.max(0, Math.round(start * 1000) / 1000),
      endTime: Math.max(0, Math.round(end * 1000) / 1000),
    };
  })
    .filter(ch => Number.isFinite(ch.startTime) && ch.startTime >= 0)
    .sort((a, b) => a.startTime - b.startTime);
}

function parseMarkers(item) {
  if (!Array.isArray(item?.Marker)) return [];
  return item.Marker.map((m, idx) => {
    const type = String(m.type || '').toLowerCase();
    const start = Number(m.startTimeOffset || 0) / 1000;
    const end = Number(m.endTimeOffset || 0) / 1000;
    return {
      id: String(m.id ?? idx + 1),
      type,
      startTime: Math.max(0, Math.round(start * 1000) / 1000),
      endTime: Math.max(0, Math.round(end * 1000) / 1000),
    };
  })
    .filter(
      m =>
        ['intro', 'credits'].includes(m.type) &&
        Number.isFinite(m.startTime) &&
        Number.isFinite(m.endTime) &&
        m.endTime > m.startTime,
    )
    .sort((a, b) => a.startTime - b.startTime);
}

// Session lifecycle: preparing a stream (direct, Plex HLS or local conversion), confirming
// it started, stopping it, and reconciling the Plex sessions uburoom started.
class PlexSessions {
  constructor(plex, shared) {
    this.plex = plex;
    this.sessions = shared.sessions;
    this.partQueues = shared.partQueues;
    this.hlsPool = shared.pipeline.hlsPool;
  }
  prepare(id, quality, compatible = false, source, fallback, choices = {}) {
    return prepareStream(this.plex, id, quality, compatible, source, fallback, choices);
  }
  // Use a post-commit answer only when it proves the same file revision.
  // Each viewer still selects tracks and acquires delivery independently.
  preparationItem(preparation, id, source) {
    if (!preparation) return;
    const { plex } = this;
    const hint = plex.catalogs.preparations.get(preparation);
    if (
      !hint ||
      hint.id !== id ||
      hint.until <= Date.now() ||
      hint.generation !== plex.access.accessGeneration ||
      hint.libraries !== plex.shared.libraries ||
      source?.provider !== plex ||
      source.id !== id ||
      source.principal !== plex.principal ||
      !source.originalVersion ||
      !source.sourceSelection
    )
      return;
    const { item } = hint;
    if (
      plex.catalogs.fileCache.get(String(item.ratingKey)) !== hint.record ||
      (hint.libraries && !hint.libraries.has(String(item.librarySectionID))) ||
      !item.updatedAt ||
      item.type !== source.type
    )
      return;
    const selected = Sources.inventory(item).find(
      ({ identity }) =>
        identity.mediaId === source.sourceSelection.mediaId &&
        identity.partId === source.partId &&
        identity.partKey === source.sourceSelection.partKey &&
        identity.edition === source.sourceSelection.edition &&
        identity.duration === source.sourceSelection.duration,
    );
    if (
      !selected?.eligible ||
      !selected.identity.mediaId ||
      !selected.part.size ||
      !selected.part.Stream?.length ||
      originalVersion(plex.base.origin, item, selected.media, selected.part) !== source.originalVersion
    )
      return;
    return structuredClone(item);
  }
  // What this item is and where its bytes are, as this scope may see it. How it is
  // delivered is decided by server/media-delivery.js.
  async source(id, source, choices = {}) {
    const sameSource = source && (source.principal || 'discord-shared') === this.plex.principal;
    const { ratingKey, mediaId: targetMediaId } = plexIdentity(this.plex.id(id));
    const item =
      this.preparationItem(choices.preparation, id, source) ??
      (await this.plex.json(`/library/metadata/${ratingKey}?checkFiles=1`)).Metadata?.[0];
    if (!item || !['movie', 'episode'].includes(item.type)) throw new Error('Select a movie or episode');
    const pinned = targetMediaId ? { mediaId: targetMediaId } : source?.sourceSelection;
    const selected = Sources.select(item, pinned),
      { media: original, part } = selected;
    const videoStream = part.Stream?.find(x => Number(x.streamType) === 1);
    const hdrInfo = classifyHdr(videoStream || original);
    const sourceBitDepth = Number(videoStream?.bitDepth || original?.bitDepth) || (hdrInfo.hdr ? 10 : 8);
    const media = {
      title: String(item.title).slice(0, 200),
      subtitle: this.plex.subtitle(item),
      duration: item.duration / 1000,
      kind: this.plex.kind,
      type: item.type,
      resources: new Map(),
      id,
      source: item,
      sourceSelection: selected.identity,
      principal: this.plex.principal,
      provider: this.plex,
      container: original.container || part.container || undefined,
      videoCodec: original.videoCodec || videoStream?.codec,
      audioCodec:
        original.audioCodec ||
        part.Stream?.find(x => x.streamType === 2 && x.selected)?.codec ||
        part.Stream?.find(x => x.streamType === 2)?.codec,
      hdr: hdrInfo.hdr,
      hdrKind: hdrInfo.kind,
      hdrLabel: hdrInfo.label,
      doviProfile: hdrInfo.doviProfile,
      bitDepth: sourceBitDepth,
      sourceHdr: hdrInfo.hdr,
      sourceHdrKind: hdrInfo.kind,
      sourceHdrLabel: hdrInfo.label,
      sourceBitrate: Number(original.bitrate) || undefined,
      sourceWidth: Number(original.width) || undefined,
      sourceHeight: Number(original.height) || undefined,
      fileSize: Number(part.size) || undefined,
      originalVersion: item.updatedAt ? originalVersion(this.plex.base.origin, item, original, part) : undefined,
      ...(sameSource ? { previousId: source.previousId, nextId: source.nextId } : await this.plex.neighbors(item)),
    };
    media.chapters = parseChapters(item);
    media.markers = parseMarkers(item);
    media.tracks = Tracks.catalog(PlexTracks.streams(part), {
      browserSubtitles: choices.browserSubtitles,
      extractSubtitles: !!this.plex.pipeline.av1.ffmpeg,
    });
    media.selection = Tracks.select(media.tracks, choices);
    media.sourceStart = this.plex.url(part.key).href;
    const partId = part.id || /^\/library\/parts\/(\d+)\//.exec(part.key || '')?.[1];
    if (!partId) throw new PlaybackError('Plex media part unavailable.');
    media.partId = String(partId);
    media.sourceKey = JSON.stringify([
      this.plex.base.origin,
      id,
      media.partId,
      this.plex.url(part.key).pathname,
      part.size,
      item.duration,
      original.id,
    ]);
    media.captionVersion = randomUUID();
    media.subtitleAbort = new AbortController();
    return { media, detail: { ratingKey, selected, original, hdrInfo, sourceBitDepth } };
  }
  /**
   * The whole original part for a download (server/media-provider.js `download`), read from Plex with
   * this scope's credential and the browser's Range; its version changes when Plex reports a new file.
   */
  async download(id) {
    const { ratingKey, mediaId: targetMediaId } = plexIdentity(this.plex.id(id));
    const item = (await this.plex.json(`/library/metadata/${ratingKey}?checkFiles=1`)).Metadata?.[0];
    if (!item || !['movie', 'episode'].includes(item.type)) throw new Error('Select a movie or episode');
    const { media: original, part } = Sources.select(item, targetMediaId ? { mediaId: targetMediaId } : undefined);
    if (!part?.key) throw new PlaybackError('Plex media part unavailable.');
    const title = String(item.title).slice(0, 200),
      container = original.container || part.container || '';
    const base = String(part.file || '')
      .split(/[\\/]/)
      .pop();
    return {
      mediaId: id,
      library: item.librarySectionID === undefined ? '' : String(item.librarySectionID),
      type: item.type,
      title,
      subtitle: this.plex.subtitle(item),
      name: base || (container ? title + '.' + container : title),
      size: Number(part.size) || undefined,
      version: originalVersion(this.plex.base.origin, item, original, part),
      fetch: false,
      read: (options = {}) => this.plex.request(part.key, { ...options, streaming: true }),
    };
  }
  // Plex's own HLS transcode of a prepared source, serialized per part because
  // starting one briefly changes the part's selected streams.
  async startTranscode(media, detail, { quality, compatible, burn, audio, directHls, choices = {} }) {
    const { ratingKey, selected, original, hdrInfo, sourceBitDepth } = detail;
    {
      const prepare = async () => {
        let copyOnly = false;
        try {
          try {
            await this.plex.pipeline.conversionPolicy.video('provider', undefined, this.plex);
          } catch (error) {
            if (error.videoDisabled) copyOnly = true;
            else throw error;
          }
          if (choices.sharedOnly)
            throw Object.assign(new PlaybackError('No matching shared output is available.'), {
              conversionCapacity: true,
            });
          media.releaseConversion = await this.plex.pipeline.conversionPolicy.wait({ authorized: choices.authorized });
        } catch (error) {
          throw error instanceof PlaybackError ? error : new PlaybackError(error.message);
        }
        if (choices.authorized && !(await choices.authorized()))
          throw new PlaybackError('Viewing access or track selection expired.');
        const restoreAudio = await this.plex.selectAudioForTranscode(media, choices);
        let restoreSubtitle;
        try {
          if (burn) restoreSubtitle = await this.plex.selectSubtitleForBurn(media, choices);
          media.format = 'hls';
          media.transcodeId = randomUUID();
          this.sessions.set(media.transcodeId, { context: this.plex, at: Date.now() });
          const directStream = copyOnly || (!burn && !compatible);
          const params = this.plex.transcodeParams({
            ratingKey,
            selected,
            original,
            quality,
            session: media.transcodeId,
            audio,
            burn,
            directStream,
          });
          const decision = await this.plex.json('/video/:/transcode/universal/decision?' + params);
          const videoDecisions = (decision.Metadata || []).flatMap(item =>
            (item.Media || []).flatMap(output =>
              (output.Part || []).flatMap(part =>
                (part.Stream || []).filter(stream => Number(stream.streamType) === 1).map(stream => stream.decision),
              ),
            ),
          );
          const videoCopied = videoDecisions.length > 0 && videoDecisions.every(value => value === 'copy');
          if (copyOnly && (burn || !videoCopied)) {
            throw new PlaybackError(
              'This media needs video transcoding, which Plex has disabled. ' +
                (this.plex.pipeline?.conversionPolicy?.offersOriginal === false
                  ? 'Ask the server owner to allow it or offer Original.'
                  : 'Try Original playback or another compatible player.'),
            );
          }
          // Original through Plex keeps the picture and converts only the sound. A full
          // re-encode of the original would load the server while still claiming Original.
          if (quality === 'direct' && directStream && videoDecisions.some(value => value && value !== 'copy')) {
            throw new PlaybackError(
              'Plex would re-encode the original video instead of copying it. Choose a lower quality.',
            );
          }
          const preset =
            quality !== 'direct'
              ? this.plex.pipeline.qualityOptions.find(q => q.id === qualityId(quality))
              : !directStream
                ? this.plex.maxTranscodeQuality()
                : undefined;
          const ceiling = {
            bitrate: Number(params.get('maxVideoBitrate')),
            width: preset?.width,
            height: preset?.height,
          };
          const allowHevcCopy = directStream && hdrInfo.kind !== 'dovi-p5';
          const confirmed = Output.confirm(decision, {
            audio,
            burn,
            subtitle: media.selection.subtitle,
            ceiling,
            allowHevcCopy,
          });
          Object.assign(media, confirmed, { compatible, bitrateCeiling: ceiling.bitrate, output: confirmed });
          if (confirmed.videoCodec === 'hevc' && confirmed.videoDecision === 'copy') {
            media.hdr = hdrInfo.hdr;
            media.hdrKind = hdrInfo.kind;
            media.hdrLabel = hdrInfo.label;
            media.doviProfile = hdrInfo.doviProfile;
            media.bitDepth = sourceBitDepth;
          }
          media.start = this.plex.url('/video/:/transcode/universal/start.m3u8?' + params).href;
          if (burn || audio || directHls) {
            if (choices.authorized && !(await choices.authorized()))
              throw new PlaybackError('Viewing access or track selection expired.');
            const response = await this.plex.request(media.start, {
              headers: { Accept: 'application/vnd.apple.mpegurl' },
            });
            const text = await response.text();
            if (!text.startsWith('#EXTM3U') || text.length > 2e6)
              throw new PlaybackError('Plex could not start the requested audio and subtitle transcode.');
            media.initialManifest = text;
            await this.plex.confirmStarted(media, text);
          }
        } finally {
          await runOperation(undefined, async () => {
            const logWarn = message => this.plex.pipeline?.av1?.logger?.warn?.('Plex', message);
            try {
              await restoreSubtitle?.();
            } catch (error) {
              logWarn('Could not restore Plex subtitle preference: ' + (error?.message || error));
            }
            try {
              await restoreAudio?.();
            } catch (error) {
              logWarn('Could not restore Plex audio preference: ' + (error?.message || error));
            }
          });
        }
      };
      try {
        await this.plex.withPartLock((this.plex.principal || 'global') + ':' + media.partId, prepare);
      } catch (error) {
        await this.plex.stop(media);
        const failure =
          error instanceof PlaybackError
            ? error
            : new PlaybackError('Plex playback could not be prepared. Check server access and transcoding support.');
        failure.media = media;
        throw failure;
      }
    }
  }
  // What identifies one of our transcode sessions on requests for its playlists and segments.
  sessionHeaders(media, { session = false } = {}) {
    const id = media?.transcodeId;
    if (!id) return {};
    return { 'X-Plex-Client-Identifier': id, ...(session ? { 'X-Plex-Session-Identifier': id } : {}) };
  }
  // Plex can accept a session and then refuse to run it, for example when its transcode
  // drive is nearly full. Without this the viewer gets a black screen and no error.
  async confirmStarted(media, manifest) {
    const first = manifest
      .split(/\r?\n/)
      .map(line => line.trim())
      .find(line => line && !line.startsWith('#'));
    if (!first?.split('?')[0].endsWith('.m3u8')) return;
    const target = this.plex.url(new URL(first, media.start).href).href,
      id = media.transcodeId;
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await this.plex.request(target, {
          headers: {
            Accept: 'application/vnd.apple.mpegurl',
            'X-Plex-Client-Identifier': id,
            'X-Plex-Session-Identifier': id,
          },
        });
        const body = await response.text();
        if (response.status !== 200 || !body.startsWith('#EXTM3U')) {
          throw new PlaybackError("Plex couldn't start this video. Try a lower quality.");
        }
        return;
      } catch (error) {
        if (!attempt && [404, 500, 502, 503].includes(error?.status)) {
          await new Promise(resolve => setTimeout(resolve, 750));
          continue;
        }
        if (error instanceof PlaybackError) throw error;
        this.plex.pipeline?.av1?.logger?.warn?.(
          'Plex',
          `Plex accepted a session for "${media.title}" and then refused it (HTTP ${error?.status ?? 'error'}). Check Plex's log and its transcode drive's free space.`,
        );
        throw new PlaybackError("Plex couldn't start this video. Try a lower quality.");
      }
    }
  }
  async withPartLock(id, action) {
    const key = String(id);
    const previous = this.partQueues.get(key) || Promise.resolve();
    const signal = currentSignal();
    const job = previous
      .catch(() => {})
      .then(() => {
        signal?.throwIfAborted();
        return action();
      });
    this.partQueues.set(key, job);
    job
      .finally(() => {
        if (this.partQueues.get(key) === job) this.partQueues.delete(key);
      })
      .catch(() => {});
    return job;
  }
  stop(media) {
    return runOperation(undefined, () => this.plex.stopOwned(media));
  }
  stopOwned(media) {
    return this.plex.pipeline.release(media, async () => {
      if (!media.transcodeId) return;
      const id = media.transcodeId,
        headers = { 'X-Plex-Client-Identifier': id, 'X-Plex-Session-Identifier': id };
      const entry = this.sessions.get(id);
      if (entry) entry.stoppedAt = Date.now();
      const scope = media.hlsProvider || media.provider || this.plex;
      const url = '/video/:/transcode/universal/stop?' + new URLSearchParams({ session: id, ...headers });
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await scope.request(url, { headers });
          return;
        } catch (error) {
          if (attempt === 2) {
            this.plex.pipeline?.av1?.logger?.warn?.(
              'Plex',
              `Could not stop Plex transcode session ${id}: ${error?.message || error}`,
            );
            return;
          }
          await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
        }
      }
    });
  }
  /**
   * Desired state for Plex sessions: every transcode uburoom started and no longer uses
   * is ended, whichever path dropped it. Plex keeps a session's files on its transcode
   * drive until the session ends, so a leak fills the disk.
   * @param {Set<string>} inUse transcode IDs that rooms, viewers or shared streams hold
   */
  async reconcileSessions(inUse, now = Date.now()) {
    const data = await this.plex.json('/transcode/sessions');
    const listed = (data?.TranscodeSession || [])
      .map(session =>
        String(session.key || '')
          .split('/')
          .pop(),
      )
      .filter(Boolean);
    const present = new Set(listed),
      ended = [];
    for (const id of listed) {
      const entry = this.sessions.get(id);
      // Never touch other apps' sessions or one still being prepared.
      if (!entry || inUse.has(id) || now - entry.at < 120000) continue;
      const headers = { 'X-Plex-Client-Identifier': id, 'X-Plex-Session-Identifier': id };
      await entry.context
        .request('/video/:/transcode/universal/stop?' + new URLSearchParams({ session: id, ...headers }), { headers })
        .catch(() => {});
      ended.push({ id, stopped: !!entry.stoppedAt });
      entry.stoppedAt = now;
    }
    for (const [id, entry] of this.sessions) {
      if (!present.has(id) && !inUse.has(id) && (entry.stoppedAt || now - entry.at > 86400000))
        this.sessions.delete(id);
    }
    if (ended.length)
      this.plex.pipeline.av1.logger.warn(
        'Plex',
        `Ended ${ended.length} Plex transcode ${ended.length === 1 ? 'session' : 'sessions'} that uburoom no longer used (${ended.filter(item => item.stopped).length} had already been asked to stop).`,
      );
    return {
      plexSessions: listed.length,
      uburoomSessions: listed.filter(id => this.sessions.has(id)).length,
      ended: ended.length,
    };
  }
  async ping(media) {
    if (!media?.transcodeId) return false;
    const id = media.transcodeId,
      headers = { 'X-Plex-Client-Identifier': id, 'X-Plex-Session-Identifier': id };
    try {
      await (media.hlsProvider || media.provider || this.plex).request(
        '/video/:/transcode/universal/ping?' + new URLSearchParams({ session: id, ...headers }),
        { headers },
      );
      return true;
    } catch {
      return false;
    }
  }
}

module.exports = { PlexSessions };
