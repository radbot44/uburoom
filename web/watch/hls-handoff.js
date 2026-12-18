// @ts-check
// Keep the playing MediaSource through an audio selection or a quality rollback.
// A second selection before the splice completes uses the ordinary player reset.
const pending = new WeakSet();

export function handoffPending(client) {
  return pending.has(client);
}

export function canHandoff(previous, next, rollback = false) {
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
    previous.quality === next.quality &&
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
    (rollback ? previous.tracks.audioId === next.tracks.audioId : previous.tracks.audioId !== next.tracks.audioId) &&
    previous.tracks.subtitleDelivery !== 'burn' &&
    next.tracks.subtitleDelivery !== 'burn'
  );
}

// Only splice on an already buffered independent segment. A manifest duration
// is an estimate. The two elementary streams can start at different PTS.
export function splicePoint(details, position, bufferedEnd) {
  const fragments = details?.fragments;
  if (!fragments?.length || details.live || position < fragments[0].end + 0.5) return;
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
    )
      return { boundary, audioBoundary };
  }
}

// Before taking ownership of the playing buffers the new transmuxer must
// have seen the first TS fragment, even if the playhead is minutes ahead.
export function anchorMatches(details, frag, position, { boundary, audioBoundary }) {
  return (
    !!details?.fragments?.length &&
    !details.live &&
    frag.sn === details.fragments[0].sn &&
    Number.isFinite(frag.elementaryStreams?.video?.startPTS) &&
    Number.isFinite(frag.elementaryStreams?.audio?.startPTS) &&
    frag.end + 0.25 < position &&
    position + 0.4 < Math.min(boundary, audioBoundary) &&
    details.fragments.some(part => !part.gap && Math.abs(part.start - boundary) < 0.25)
  );
}

export function planHlsHandoff(client, video, previous, next, rollback = false) {
  if (
    !canHandoff(previous, next, rollback) ||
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
    const point = splicePoint(client.latestLevelDetails, currentTime, buffered.end(i));
    if (point) return { client, video, rollback, ...point };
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
  const deadline = setTimeout(fail, Math.max(300, ((cut - video.currentTime) * 1000) / video.playbackRate - 200));
  let old = client;
  pending.add(fresh);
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
    if (plan.rollback) return close();
    clearTimeout(deadline);
    fresh.off(events.FRAG_BUFFERED, appended);
    video.addEventListener('timeupdate', trim);
    trim();
  }
  function trim() {
    if (video.currentTime < audioBoundary + 0.25) return;
    // Seeking backwards must never replay a buffered copy of the old language.
    close();
    fresh.trigger(events.BUFFER_FLUSHING, { type: 'audio', startOffset: 0, endOffset: audioBoundary - 0.001 });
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
