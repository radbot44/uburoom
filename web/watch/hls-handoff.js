// @ts-check
// Keep the playing MediaSource through a compatible audio or quality change.
// A second selection before the splice completes uses the ordinary player reset.
// The handoff owns this state. Closing, failing or replacing its client also
// retires the outgoing language, independent of command acknowledgement.
const pending = new WeakMap();

// A VOD's first picture can follow the decoder's timestamp origin by a
// couple of frames. hls.js discards the timestamps when segment zero is
// evicted, so retain the measured offset for this client across seeks.
const origins = new WeakMap();
export function hlsOrigin(client) {
  if (!client) return 0;
  const cached = origins.get(client);
  if (cached !== undefined) return cached;
  const details = client.latestLevelDetails;
  const first = details?.fragments?.[0];
  const video = first?.elementaryStreams?.video;
  const pts = video?.startPTS;
  // Ignore substantial gaps (possibly authored), live playlists and
  // estimated timestamps. Audio may start before the first picture.
  if (
    details?.live !== false ||
    first?.sn !== 0 ||
    first.start !== 0 ||
    first.gap ||
    video?.partial ||
    !Number.isFinite(pts) ||
    pts < 0 ||
    pts > 0.25
  )
    return 0;
  const origin = Math.min(0.08, pts);
  origins.set(client, origin);
  return origin;
}

export function hlsTarget(client, position) {
  return Number.isFinite(position) ? position + hlsOrigin(client) : position;
}

export function handoffPending(client) {
  return pending.has(client);
}

export function pendingAudio(client) {
  return pending.get(client);
}

export function outgoingAudio(change, tracks, position) {
  if (change && tracks?.audioId === change.to && position < change.at)
    return tracks.audio.find(track => track.id === change.from);
}

/** @param {'audio'|'rollback'|'quality'} mode */
export function canHandoff(previous, next, mode = 'audio') {
  return (
    previous?.format === 'hls' &&
    next?.format === 'hls' &&
    !!previous.mediaUrl &&
    !!next.mediaUrl &&
    previous.mediaUrl !== next.mediaUrl &&
    !!previous.id &&
    previous.id === next.id &&
    !!previous.epoch &&
    previous.epoch === next.epoch &&
    previous.readinessVersion === next.readinessVersion &&
    !!previous.mediaVersion &&
    previous.mediaVersion === next.mediaVersion &&
    previous.mediaServerId === next.mediaServerId &&
    !!previous.mediaId &&
    previous.mediaId === next.mediaId &&
    !!previous.directHls === !!next.directHls &&
    !!previous.compatible === !!next.compatible &&
    previous.videoCodec === next.videoCodec &&
    previous.audioCodec === next.audioCodec &&
    !previous.fallbackActive &&
    !next.fallbackActive &&
    !previous.state?.paused &&
    !next.state?.paused &&
    !previous.waitingForReady &&
    !next.waitingForReady &&
    !!previous.tracks?.audioId &&
    !!next.tracks?.audioId &&
    previous.tracks.subtitleDelivery !== 'burn' &&
    next.tracks.subtitleDelivery !== 'burn' &&
    (mode === 'audio'
      ? previous.tracks.audioId !== next.tracks.audioId
      : previous.tracks.audioId === next.tracks.audioId) &&
    (mode === 'quality'
      ? !!previous.quality &&
        !!next.quality &&
        previous.quality !== next.quality &&
        !!next.videoCodec &&
        !!next.audioCodec &&
        previous.tracks.subtitleDelivery === next.tracks.subtitleDelivery &&
        previous.tracks.subtitleId === next.tracks.subtitleId
      : previous.quality === next.quality)
  );
}

// Even two VOD playlists with identical EXTINF durations may have different
// keyframes or AAC offsets. Allow only sub-frame rounding in the measured PTS.
function aligned(part, boundary, audioBoundary) {
  const { video, audio } = part.elementaryStreams ?? {};
  return (
    !part.gap &&
    Number.isFinite(video?.startPTS) &&
    Number.isFinite(audio?.startPTS) &&
    !video.partial &&
    !audio.partial &&
    Math.abs(video.startPTS - boundary) < 0.005 &&
    Math.abs(audio.startPTS - audioBoundary) < 0.005
  );
}

// Only splice on an already buffered independent segment. A manifest duration
// is an estimate. The two elementary streams can start at different PTS.
export function splicePoint(details, position, bufferedEnd, prepared) {
  const fragments = details?.fragments;
  if (!fragments?.length || details.live || prepared?.live || position < fragments[0].end + 0.5) return;
  for (const frag of fragments) {
    if (frag.start > position + 5) break;
    if (frag.gap || frag.start < position + 0.8) continue;
    const { video, audio } = frag.elementaryStreams ?? {};
    const boundary = video?.startPTS;
    const audioBoundary = audio?.startPTS;
    if (
      Number.isFinite(boundary) &&
      Number.isFinite(audioBoundary) &&
      Math.abs(audioBoundary - boundary) < 0.25 &&
      Math.min(boundary, audioBoundary) >= position + 1 &&
      Math.max(boundary, audioBoundary) < bufferedEnd - 0.25
    ) {
      if (!prepared) return { boundary, audioBoundary };
      const parts = prepared.fragments;
      const part = parts?.length && parts[frag.sn - parts[0].sn];
      if (
        frag.cc === fragments[0].cc &&
        !video.partial &&
        !audio.partial &&
        part &&
        part.sn === frag.sn &&
        part.cc === parts[0].cc &&
        aligned(part, boundary, audioBoundary)
      )
        return { boundary, audioBoundary, sn: part.sn, cc: part.cc };
    }
  }
}

// Before taking ownership of the playing buffers the new transmuxer must
// have seen the first TS fragment, even if the playhead is minutes ahead.
export function anchorMatches(details, frag, position, { boundary, audioBoundary, sn, cc }) {
  return (
    !!details?.fragments?.length &&
    !details.live &&
    frag.sn === details.fragments[0].sn &&
    Number.isFinite(frag.elementaryStreams?.video?.startPTS) &&
    Number.isFinite(frag.elementaryStreams?.audio?.startPTS) &&
    frag.end + 0.25 < position &&
    position + 0.4 < Math.min(boundary, audioBoundary) &&
    details.fragments.some(
      part =>
        !part.gap &&
        (sn === undefined || (part.sn === sn && part.cc === cc && frag.cc === cc)) &&
        Math.abs(part.start - boundary) < 0.25,
    )
  );
}

export function planHlsHandoff(client, video, previous, next, rollback = false, prepared) {
  const mode = prepared ? 'quality' : rollback ? 'rollback' : 'audio';
  if (
    (rollback && prepared) ||
    !canHandoff(previous, next, mode) ||
    !client?.transferMedia ||
    pending.has(client) ||
    client.media !== video ||
    video.paused ||
    video.seeking ||
    video.playbackRate <= 0 ||
    video.readyState < 3
  )
    return;
  const { currentTime, buffered } = video;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) > currentTime || currentTime >= buffered.end(i)) continue;
    const point = splicePoint(client.latestLevelDetails, currentTime, buffered.end(i), prepared);
    if (point) {
      const audio =
        mode === 'audio' ? { from: previous.tracks.audioId, to: next.tracks.audioId, at: Infinity } : undefined;
      return { client, video, mode, audio, ...point };
    }
  }
}

function transferBuffers(client, fresh, { boundary, audioBoundary }) {
  const transfer = client.transferMedia();
  try {
    // remove() also reopens a MediaSource which has buffered the entire VOD.
    transfer.tracks.audio.buffer.remove(audioBoundary - 0.0001, Infinity);
    transfer.tracks.video.buffer.remove(boundary - 0.0001, Infinity);
  } finally {
    // Even if a busy buffer rejects the splice, the replacement must own
    // the MediaSource so a normal player reset can revoke its object URL.
    fresh.attachMedia(transfer);
  }
}

export function beginHlsHandoff(plan, fresh, url, fallback) {
  const { client, video, boundary, audioBoundary } = plan;
  const events = fresh.constructor.Events;
  const prefetch = fresh.config.startFragPrefetch;
  const cut = Math.min(boundary, audioBoundary);
  let trimVideo = boundary;
  let trimAudio = audioBoundary;
  const deadline = setTimeout(fail, Math.max(300, ((cut - video.currentTime) * 1000) / video.playbackRate - 200));
  let old = client;
  pending.set(fresh, plan.audio);
  function releaseOld() {
    const owner = old;
    old = undefined;
    owner?.destroy();
  }
  function close() {
    clearTimeout(deadline);
    pending.delete(fresh);
    fresh.config.startFragPrefetch = prefetch;
    fresh.off(events.DESTROYING, close);
    fresh.off(events.FRAG_PARSED, anchored);
    fresh.off(events.FRAG_BUFFERED, appended);
    video.removeEventListener('seeking', fail);
    video.removeEventListener('timeupdate', trim);
    releaseOld();
  }
  function fail() {
    if (!pending.has(fresh)) return;
    close();
    fallback();
  }
  function anchored(_, { frag }) {
    if (frag.type !== 'main') return;
    fresh.off(events.FRAG_PARSED, anchored);
    fresh.config.startFragPrefetch = prefetch;
    // Let hls.js finish queuing the anchor's append operations first.
    queueMicrotask(() => {
      if (!pending.has(fresh)) return;
      if (
        client.media !== video ||
        video.seeking ||
        video.paused ||
        !anchorMatches(fresh.latestLevelDetails, frag, video.currentTime, plan)
      )
        return fail();
      try {
        transferBuffers(client, fresh, plan);
      } catch {
        fail();
      } finally {
        releaseOld();
      }
    });
  }
  function appended(_, { frag }) {
    if (frag.type !== 'main' || frag.end <= cut + 0.2) return;
    if (plan.mode === 'rollback') return close();
    // A buffered replacement is still in the future. Use the audio clock,
    // not the video keyframe or the later cleanup of the old buffer.
    if (plan.audio) plan.audio.at = Math.max(audioBoundary, frag.elementaryStreams?.audio?.startPTS ?? audioBoundary);
    if (plan.mode === 'quality') {
      if (frag.sn !== plan.sn || frag.cc !== plan.cc || !aligned(frag, boundary, audioBoundary)) return fail();
      // Never trim into a slightly earlier new keyframe and remove its entire GOP.
      trimVideo = Math.min(boundary, frag.elementaryStreams.video.startPTS);
      trimAudio = Math.min(audioBoundary, frag.elementaryStreams.audio.startPTS);
    }
    clearTimeout(deadline);
    fresh.off(events.FRAG_BUFFERED, appended);
    video.addEventListener('timeupdate', trim);
    trim();
  }
  function trim() {
    if (video.currentTime < Math.max(boundary, audioBoundary) + 0.25) return;
    // A backward seek should fetch the selected rendition or language.
    close();
    fresh.trigger(events.BUFFER_FLUSHING, { type: 'audio', startOffset: 0, endOffset: trimAudio - 0.001 });
    if (plan.mode === 'quality')
      fresh.trigger(events.BUFFER_FLUSHING, { type: 'video', startOffset: 0, endOffset: trimVideo - 0.001 });
  }
  fresh.on(events.DESTROYING, close);
  fresh.on(events.FRAG_PARSED, anchored);
  fresh.on(events.FRAG_BUFFERED, appended);
  video.addEventListener('seeking', fail);
  try {
    client.stopLoad();
    // Make room for the anchor behind the playhead. Overwriting a fully
    // buffered fragment can make hls.js mark that segment as a gap.
    if (video.buffered.start(0) < 1 && video.currentTime > 2)
      client.trigger(events.BUFFER_FLUSHING, { type: 'audio', startOffset: 0, endOffset: 1 });
    // Loading detached prevents hls.js from picking the currently playing
    // fragment as its timestamp origin. Keep the old player until ready.
    fresh.config.startFragPrefetch = true;
    fresh.loadSource(url);
  } catch {
    fail();
  }
}
