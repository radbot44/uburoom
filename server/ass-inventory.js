'use strict';

const { indexedAss } = require('./ass-index');
const { rangeInfo } = require('./conversion-reads');
const { read } = require('./subtitle-resources');

// A Cue table is a seek hint, not proof of coverage. Keep only bounded
// framecrc metadata, never credentials, subtitle text or a source lease.
// Every hit needs new authorized range responses from the current provider.
const MAX_WINDOWS = 16;
const TTL = 5 * 60000;

function sameFile(a, b) {
  return a && b && a.size === b.size && a.etag === b.etag && a.modified === b.modified;
}

function observeRange(state, range, response) {
  const file = rangeInfo(range, response);
  if (!file || (state.file && !sameFile(state.file, file))) state.unverified = true;
  else state.file = file;
}

function scope(key) {
  const { source, provider, path, version, origin, principal } = key;
  if (
    !provider ||
    !version ||
    !path ||
    principal == null ||
    !source.shareKey ||
    !Number.isSafeInteger(source.fileSize) ||
    source.fileSize <= 0 ||
    source.sourceStart !== path ||
    !source.lifecycleAbort ||
    source.lifecycleAbort.signal.aborted ||
    source.subtitleAbort?.signal.aborted ||
    source.ingest ||
    source.audioSourceStart
  )
    return;
  return JSON.stringify([version, path, principal, source.shareKey, source.partId, source.fileSize, origin]);
}

class AssInventory {
  constructor() {
    this.windows = [];
  }

  begin(key) {
    const id = scope(key);
    if (!id) return;
    const siblings = (key.group.info?.streams || [])
      .filter(
        s =>
          s.codec_type === 'subtitle' &&
          s.codec_name === 'ass' &&
          s.index !== key.index &&
          Number.isSafeInteger(s.index) &&
          s.index >= 0,
      )
      .slice(0, 3)
      .map(s => s.index);
    return { id, siblings };
  }

  remember(key, lookback, state, capture) {
    if (
      !capture?.verified?.size ||
      state?.unverified ||
      state?.upstreamFailed ||
      state?.sourceChanged ||
      state?.file?.size !== key.source.fileSize ||
      scope(key) !== capture.id
    )
      return;
    this.windows.unshift({
      id: capture.id,
      provider: new WeakRef(key.provider),
      file: state.file,
      packets: capture.verified,
      start: Math.max(0, key.start - lookback),
      end: key.end,
      at: performance.now(),
    });
    if (this.windows.length > MAX_WINDOWS) this.windows.pop();
  }

  async lookup(key, lookback, request, check) {
    const id = scope(key);
    if (!id) return;
    const now = performance.now();
    const item = this.windows.find(
      w =>
        w.id === id &&
        w.provider.deref() === key.provider &&
        now - w.at < TTL &&
        w.start <= Math.max(0, key.start - lookback) &&
        w.end >= key.end &&
        w.packets.has(key.index),
    );
    if (!item) return;
    // Limit speculation independently, within the normal extraction deadline.
    const signal = AbortSignal.any([request, AbortSignal.timeout(2000)]);
    const range = async (start, end) => {
      check();
      if (scope(key) !== id) return;
      const Range = 'bytes=' + start + '-' + (end - 1);
      const response = await key.provider.request(key.path, {
        method: 'GET',
        streaming: true,
        signal,
        headers: { Accept: '*/*', Range },
      });
      if (signal.aborted || scope(key) !== id || !sameFile(item.file, rangeInfo(Range, response))) {
        await response.body?.cancel().catch(() => {});
        return;
      }
      const data = await read(response, signal, end - start);
      check();
      if (scope(key) === id) return data;
    };
    let data;
    try {
      data = await indexedAss({
        read: range,
        index: key.index,
        origin: key.origin,
        start: key.start,
        duration: key.end - key.start,
        lookback,
        size: item.file.size,
        signal,
        packets: item.packets.get(key.index),
      });
    } catch {
      // A transport failure or local timeout may still permit normal demux.
      // Never use stale bytes or swallow a revoked lease or caller abort.
      check();
    }
    check();
    if (data && scope(key) === id) return data;
    this.windows = this.windows.filter(w => w !== item);
  }

  close() {
    this.windows.length = 0;
  }
}
module.exports = { AssInventory, observeRange };
