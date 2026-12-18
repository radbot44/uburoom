/* One bounded preparation path for quality changes, fallback and return probes. */
import { uburoomAV1 } from './watch-av1.js';
import * as uburoomPlayback from './playback-policy.js';
import { hlsTarget } from './watch/hls-handoff.js';

function prepare(next, { target: roomTarget, seconds = 1, attempts = 1, hlsConfig, onFragmentBuffered }) {
  if (next?.format === 'youtube-embed') {
    return {
      cache: { recording: false, bytes: 0, segments: new Map(), windows: new Map() },
      failed: true,
      ahead: () => 0,
      close() {},
    };
  }
  const element = document.createElement('video'),
    cache = { recording: true, bytes: 0, segments: new Map(), windows: new Map() };
  element.muted = true;
  element.playsInline = true;
  element.preload = 'auto';
  if (next?.directDelivery || next?.directHls) element.crossOrigin = 'anonymous';
  else element.removeAttribute('crossorigin');
  let client,
    promote,
    failed = false,
    closed = false,
    anchored = false;
  const target = () => (next.format === 'hls' ? hlsTarget(client, roomTarget()) : roomTarget());
  const failure = () => {
    failed = true;
  };
  const seek = () => {
    if (!closed && element.readyState && Math.abs(element.currentTime - target()) > 1) element.currentTime = target();
  };
  element.addEventListener('loadedmetadata', seek);
  element.addEventListener('error', failure);
  if (uburoomPlayback.localFormat(next.format))
    client = new uburoomAV1(element, next.mediaUrl, target, failure, attempts, {
      cache,
      ahead: seconds,
      background: true,
    });
  else if (next.format === 'hls' && typeof Hls !== 'undefined' && Hls.isSupported()) {
    const config = hlsConfig(next, cache);
    client = new Hls({
      ...config,
      maxBufferLength: seconds,
      maxMaxBufferLength: Math.max(30, seconds),
    });
    const onError = (_, data) => {
      if (data.fatal) failure();
    };
    const onLoaded = () => {
      if (!anchored) client.pauseBuffering();
    };
    const onBuffered = () => {
      if (!anchored) {
        anchored = true;
        seek();
        client.resumeBuffering?.();
        client.startLoad(target());
      }
      onFragmentBuffered?.();
    };
    client.on(Hls.Events.ERROR, onError);
    client.on(Hls.Events.FRAG_LOADED, onLoaded);
    client.on(Hls.Events.FRAG_BUFFERED, onBuffered);
    // Keep the running decoder and its timestamp origin. Only the owner of
    // the visible player should react to further seeks, errors and fragments.
    promote = () => {
      if (closed || failed || !anchored || element.seeking || element.paused || element.readyState < 3) return;
      closed = true;
      client.off(Hls.Events.ERROR, onError);
      client.off(Hls.Events.FRAG_LOADED, onLoaded);
      client.off(Hls.Events.FRAG_BUFFERED, onBuffered);
      element.removeEventListener('error', failure);
      element.removeEventListener('loadedmetadata', seek);
      client.config.maxBufferLength = config.maxBufferLength;
      client.config.maxMaxBufferLength = config.maxMaxBufferLength;
      cache.recording = false;
      cache.segments.clear();
      cache.windows.clear();
      cache.bytes = 0;
      return client;
    };
    client.loadSource(next.mediaUrl);
    client.attachMedia(element);
  } else if (next.format === 'file') element.src = next.mediaUrl;
  else failed = true;
  return {
    cache,
    element,
    promote,
    target,
    get hlsDetails() {
      return next.format === 'hls' ? client?.latestLevelDetails : undefined;
    },
    get failed() {
      return failed;
    },
    ahead() {
      if (closed || failed) return 0;
      seek();
      // A moving target cannot turn preparation into an episode-sized cache.
      for (const [url, bytes] of cache.segments) {
        const index = /\/chunk-(?:video|audio)-(\d+)$/.exec(String(url))?.[1];
        if (index !== undefined && Number(index) < Math.floor(target() / uburoomPlayback.BUFFER.chunkSeconds)) {
          cache.segments.delete(url);
          cache.bytes -= bytes.byteLength;
        }
        if (url !== 0 && cache.windows.get(url)?.end < target()) {
          cache.segments.delete(url);
          cache.windows.delete(url);
          cache.bytes -= bytes.byteLength;
        }
      }
      return uburoomPlayback.bufferedAhead(element.buffered, target());
    },
    close(adopt = false) {
      if (closed) return;
      closed = true;
      cache.recording = false;
      client?.destroy();
      element.removeAttribute('src');
      element.load();
      if (!adopt) {
        cache.segments.clear();
        cache.windows.clear();
        cache.bytes = 0;
      }
    },
  };
}
export { prepare };
