'use strict';
const { runOperation, waitFor, currentSignal } = require('./operation');
const { PlaybackError } = require('./errors');
// Only live, identical outputs in one authorized room/media generation are pooled.
// A cached segment-zero anchor prevents a late join from rewinding the provider's encoder.
class HLSPool {
  constructor(stop, { maxGroups = 32, maxBytes = 64 * 1024 * 1024, anchorBytes = 16 * 1024 * 1024 } = {}) {
    this.stop = stop;
    this.groups = new Map();
    this.live = new Set();
    this.bytes = 0;
    this.pendingBytes = 0;
    this.maxGroups = maxGroups;
    this.maxBytes = maxBytes;
    this.anchorBytes = anchorBytes;
    this.closed = false;
    this.warmLimitMs = 12000;
  }
  async anchor(media, timeoutMs) {
    const provider = media.provider;
    const controller = new AbortController(),
      timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const signal = currentSignal() ? AbortSignal.any([controller.signal, currentSignal()]) : controller.signal;
    const options = { signal, headers: { Accept: '*/*', ...provider.sessionHeaders?.(media) } };
    const wait = promise =>
      new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        if (signal.aborted) {
          Promise.resolve(promise).catch(() => {});
          abort();
          return;
        }
        signal.addEventListener('abort', abort, { once: true });
        Promise.resolve(promise)
          .then(resolve, reject)
          .finally(() => signal.removeEventListener('abort', abort));
      });
    let url = media.start,
      text = media.initialManifest;
    const readBytes = async (targetUrl, maxAllowed) => {
      const response = await wait(provider.request(targetUrl, { ...options, streaming: true })),
        reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await wait(reader.read());
          if (done) break;
          if (size + value.byteLength > maxAllowed || this.bytes + this.pendingBytes + value.byteLength > this.maxBytes)
            return undefined;
          size += value.byteLength;
          this.pendingBytes += value.byteLength;
          chunks.push(value);
        }
        if (!size) return undefined;
        return {
          bytes: Buffer.concat(chunks, size),
          type: response.headers.get('content-type'),
        };
      } finally {
        this.pendingBytes -= size;
        void reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    };
    const hasMp4Box = (buf, names) => {
      for (let at = 0; at + 8 <= buf.length;) {
        let size = buf.readUInt32BE(at);
        if (size === 1) {
          if (at + 16 > buf.length) break;
          size = Number(buf.readBigUInt64BE(at + 8));
        }
        if (size < 8 || at + size > buf.length) break;
        if (names.includes(buf.toString('latin1', at + 4, at + 8))) return true;
        at += size;
      }
      return false;
    };
    try {
      for (let depth = 0; depth < 3; depth++) {
        if (!text) text = await wait((await wait(provider.request(url, options))).text());
        if (text.length > 2e6 || !text.startsWith('#EXTM3U') || /#EXT-X-KEY:/.test(text)) return;
        const first = text
          .split(/\r?\n/)
          .map(line => line.trim())
          .find(line => line && !line.startsWith('#'));
        if (!first) return;
        const target = provider.url(new URL(first.trim(), url).href).href;
        if (!/#EXTINF:/.test(text)) {
          url = target;
          text = undefined;
          continue;
        }
        const sequence = /#EXT-X-MEDIA-SEQUENCE:([^\r\n]+)/.exec(text);
        if (sequence && Number(sequence[1]) !== 0) return;
        const mapMatch = /#EXT-X-MAP:[^\r\n]*URI="([^"]+)"/.exec(text);
        if (mapMatch) {
          const initUrl = provider.url(new URL(mapMatch[1].trim(), url).href).href;
          const initPart = await readBytes(initUrl, this.anchorBytes);
          if (!initPart || !hasMp4Box(initPart.bytes, ['ftyp', 'moov'])) return;
          const initSize = initPart.bytes.length;
          this.pendingBytes += initSize;
          let segPart;
          try {
            segPart = await readBytes(target, this.anchorBytes - initSize);
          } finally {
            this.pendingBytes -= initSize;
          }
          if (!segPart || !hasMp4Box(segPart.bytes, ['moof', 'styp', 'sidx'])) return;
          const totalBytes = initSize + segPart.bytes.length;
          if (totalBytes > this.anchorBytes || this.bytes + this.pendingBytes + totalBytes > this.maxBytes) return;
          this.bytes += totalBytes;
          return {
            url: target,
            bytes: segPart.bytes,
            type: segPart.type || 'video/iso.segment',
            initUrl,
            initBytes: initPart.bytes,
            initType: initPart.type || 'video/mp4',
            totalBytes,
          };
        }
        const tsPart = await readBytes(target, this.anchorBytes);
        if (!tsPart) return;
        const { bytes, type } = tsPart;
        const size = bytes.length;
        if (bytes[0] !== 0x47 || size < 188 || (size > 188 && bytes[188] !== 0x47)) return;
        this.bytes += size;
        return { url: target, bytes, type: type || 'video/mp2t', totalBytes: size };
      }
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  async alive(media, timeoutMs = 3000) {
    const provider = media?.provider,
      first = media?.initialManifest
        ?.split(/\r?\n/)
        .map(line => line.trim())
        .find(line => line && !line.startsWith('#'));
    if (!provider || !first || !media.start) return false;
    const controller = new AbortController(),
      timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const target = provider.url(new URL(first, media.start).href).href;
      const response = await provider.request(target, {
        signal: controller.signal,
        headers: {
          Accept: 'application/vnd.apple.mpegurl',
          ...provider.sessionHeaders?.(media, { session: true }),
        },
      });
      return (await response.text()).startsWith('#EXTM3U');
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  invalidate(lease) {
    const group = lease?.group;
    if (group && this.groups.get(group.key) === group) this.groups.delete(group.key);
  }
  async dispose(group) {
    if (!group.users.size && !group.settled) group.controller?.abort();
    if (group.users.size || group.disposed || !group.settled) return;
    group.disposed = true;
    this.live.delete(group);
    if (this.groups.get(group.key) === group) this.groups.delete(group.key);
    if (group.anchor) {
      this.bytes -= group.anchor.totalBytes ?? group.anchor.bytes.length;
      group.anchor = undefined;
    }
    if (group.media && !group.claimed) await this.stop(group.media);
  }
  // Keep release outside acquire's closure. Its authorization and preparation
  // callbacks can capture the viewer's previous stream, including its lease.
  lease(group, user) {
    const lease = { group, released: false };
    lease.release = async () => {
      if (lease.released) return;
      lease.released = true;
      group.users.delete(user);
      await this.dispose(group);
    };
    return lease;
  }
  async acquire(
    key,
    create,
    authorized,
    exclude,
    warmMs = 1000,
    existingOnly = false,
    direct = false,
    replacing = false,
  ) {
    const unavailable = () => {
      throw Object.assign(new PlaybackError('No matching shared output is available.'), { conversionCapacity: true });
    };
    if (existingOnly && (!this.groups.has(key) || !(this.groups.get(key).anchor || this.groups.get(key).direct)))
      return unavailable();
    this.invalidate(exclude);
    if (this.closed) throw new PlaybackError('Server is shutting down.');
    if (!key || (!this.groups.has(key) && this.live.size >= this.maxGroups)) return { media: await create(authorized) };
    let group = this.groups.get(key),
      producer = false,
      reservedUser;
    if (group && direct && group.settled && group.media) {
      reservedUser = Symbol();
      group.users.add(reservedUser);
      let isAlive = false;
      try {
        isAlive = !this.closed && !group.disposed && (await this.alive(group.media));
      } finally {
        if (!isAlive || this.closed || group.disposed) {
          group.users.delete(reservedUser);
          void this.dispose(group).catch(() => {});
        }
      }
      if (!isAlive || this.closed || group.disposed) {
        if (this.groups.get(key) === group) this.groups.delete(key);
        if (existingOnly) return unavailable();
        if (this.closed) throw new PlaybackError('Server is shutting down.');
        group = this.groups.get(key);
        reservedUser = undefined;
      }
    }
    if (!group) {
      producer = true;
      group = { key, users: new Set(), settled: false, direct, disposed: false, controller: new AbortController() };
      this.groups.set(key, group);
      this.live.add(group);
      group.promise = Promise.resolve().then(() =>
        runOperation(group.controller.signal, async () => {
          try {
            // Source preparation always uses its producer's own authorization.
            group.media = await create(authorized);
            if (!direct)
              try {
                group.anchor = await this.anchor(group.media, Math.min(8000, Math.max(1, warmMs)));
              } catch (error) {
                currentSignal()?.throwIfAborted();
                group.anchorRefused = error?.status >= 400;
                // A slow first segment is ordinary for a cold conversion, and its
                // output still works: never fail a lone viewer for it. When others
                // wait, keep them on this one encoder for a bounded time rather than
                // starting a private encoder each. Unsupported anchors (undefined)
                // retain the existing safe private path.
                if (group.users.size > 1)
                  try {
                    group.anchor = await this.anchor(group.media, this.warmLimitMs);
                  } catch (retry) {
                    currentSignal()?.throwIfAborted();
                    group.anchorRefused = retry?.status >= 400;
                    group.warmFailure = true;
                  }
              }
            if (!direct && !group.anchor && this.groups.get(key) === group) this.groups.delete(key);
            return group.media;
          } catch (error) {
            if (this.groups.get(key) === group) this.groups.delete(key);
            throw error;
          } finally {
            group.settled = true;
            void this.dispose(group).catch(() => {});
          }
        }),
      );
      group.promise.catch(() => {});
    }
    const user = reservedUser || Symbol();
    if (!reservedUser) group.users.add(user);
    let retained = false;
    try {
      let media;
      try {
        media = await waitFor(group.promise);
        currentSignal()?.throwIfAborted();
      } catch (error) {
        currentSignal()?.throwIfAborted();
        if (!producer && !group.warmFailure && !this.closed && (!authorized || (await authorized())))
          return existingOnly ? unavailable() : { media: await create(authorized) };
        throw error;
      }
      const live = !authorized || (await authorized());
      if (this.closed || !live || group.disposed)
        throw new PlaybackError('Viewing access or stream selection expired.');
      if (!direct && !group.anchor) {
        // A known HTTP refusal must not displace an existing stream. A cold
        // start or a slow/uncacheable anchor can still use the private output.
        if (replacing && group.anchorRefused)
          throw new PlaybackError("Couldn't switch. Staying on your previous stream.");
        // No anchor cache means a future join could restart the encoder at zero.
        // Transfer the first private output once; other callers prepare their own.
        if (!group.claimed) {
          group.claimed = true;
          return { media };
        }
        if (group.warmFailure) throw new PlaybackError('Shared playback is still warming up. Retry shortly.');
        return existingOnly ? unavailable() : { media: await create(authorized) };
      }
      retained = true;
      return { media, lease: this.lease(group, user) };
    } finally {
      if (!retained) {
        group.users.delete(user);
        await this.dispose(group);
      }
    }
  }
  response(lease, target, method, range) {
    const anchor = !lease?.released && lease?.group.anchor;
    if (!anchor) return;
    let bodyBytes, contentType;
    if (target === anchor.url) {
      bodyBytes = anchor.bytes;
      contentType = anchor.type;
    } else if (anchor.initUrl && target === anchor.initUrl) {
      bodyBytes = anchor.initBytes;
      contentType = anchor.initType;
    } else {
      return;
    }
    const size = bodyBytes.length,
      headers = { 'Content-Type': contentType, 'Accept-Ranges': 'bytes' };
    let start = 0,
      end = size - 1;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match || (!match[1] && !match[2]))
        return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
      if (!match[1]) start = Math.max(0, size - Number(match[2]));
      else {
        start = Number(match[1]);
        if (match[2]) end = Math.min(end, Number(match[2]));
      }
      if (!Number.isSafeInteger(start) || start > end || start >= size)
        return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
      headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
    }
    headers['Content-Length'] = String(end - start + 1);
    return new Response(method === 'HEAD' ? null : bodyBytes.subarray(start, end + 1), {
      status: range ? 206 : 200,
      headers,
    });
  }
  async close() {
    this.closed = true;
    this.groups.clear();
    await Promise.allSettled(
      [...this.live].map(async group => {
        group.users.clear();
        group.controller?.abort();
        await group.promise.catch(() => {});
        await this.dispose(group);
      }),
    );
  }
}
module.exports = { HLSPool };
