// @ts-check
/* MediaSurface: Unified stage presentation, intrinsic size, frame callback, and lifecycle
 * event contract across the native `<video id="video">` element and `<canvas id="ubuplayer-canvas">`.
 * Guarantees `#video` is genuinely `hidden = true` whenever `UbuPlayer` owns presentation,
 * and replaces `#ubuplayer-canvas` cleanly before every `transferControlToOffscreen()` session.
 */

import { frameTimeOffset } from '../shared/sync/player-adapter.mjs';

const FORWARDED_EVENTS = [
  'play',
  'playing',
  'pause',
  'waiting',
  'stalled',
  'seeking',
  'seeked',
  'ended',
  'error',
  'emptied',
  'loadstart',
  'loadedmetadata',
  'loadeddata',
  'canplay',
  'abort',
  'ratechange',
  'timeupdate',
  'resize',
  'volumechange',
  'progress',
  'enterpictureinpicture',
  'leavepictureinpicture',
  'webkitbeginfullscreen',
  'webkitendfullscreen',
];

/**
 * @param {{
 *   video: HTMLVideoElement | any,
 *   stage?: HTMLElement | any,
 *   canvas?: HTMLCanvasElement | any,
 *   videoOrigin?: () => number,
 * }} options
 */
export function createMediaSurface({ video, stage, canvas: initialCanvas, videoOrigin = () => 0 }) {
  const hostStage = stage || video?.parentElement || null;
  let currentCanvas =
    initialCanvas ||
    (typeof document !== 'undefined' && typeof document.getElementById === 'function'
      ? document.getElementById('ubuplayer-canvas')
      : null);
  let activeUbuPlayer = null;
  let ubuUnsubscribe = null;
  let nextFrameHandle = 1;
  /** @typedef {{sampled: true, mediaTime: number, width: number, height: number}} FrameSample */
  /** @typedef {{kind: 'ubu' | 'video', rawId: number, callback?: (at: number, meta: VideoFrameCallbackMetadata | FrameSample) => void, rafWindow?: Window}} FrameRequest */
  /** @type {Map<number, FrameRequest>} */
  const frameHandles = new Map();
  /** @type {Map<string, Set<(event?: any) => void>>} */
  const listeners = new Map();
  /** @type {{view: Window, raf?: number, timestamp?: number} | undefined} */
  let returnWatch;

  function dispatch(type, event) {
    const set = listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(event || { type });
      } catch {}
    }
  }

  function bindVideo(element) {
    const handlers = FORWARDED_EVENTS.map(type => {
      const forward = event => {
        if (element !== video || isUbuPlayer()) return;
        if (returnWatch) {
          if (type === 'emptied' || type === 'loadstart') stopReturnWatch();
          else if (type === 'seeking' || type === 'pause') returnWatch.timestamp = undefined;
          else if (type === 'timeupdate' && returnWatch.raf === undefined)
            returnWatch.raf = returnWatch.view.requestAnimationFrame(sampleReturnedVideo);
        }
        dispatch(type, event);
      };
      element?.addEventListener?.(type, forward);
      return () => element?.removeEventListener?.(type, forward);
    });
    return () => handlers.forEach(remove => remove());
  }
  let unbindVideo = bindVideo(video);

  /** @param {FrameRequest} entry */
  function cancelRequest(entry) {
    if (entry.rafWindow) entry.rafWindow.cancelAnimationFrame(entry.rawId);
    else if (entry.kind === 'ubu') activeUbuPlayer?.cancelVideoFrameCallback?.(entry.rawId);
    else video?.cancelVideoFrameCallback?.(entry.rawId);
  }

  // In Document PiP, renew requests at the floating window's paint boundary.
  // A callback queued on a destroyed document can strand Chromium's video
  // callback scheduler. Keep the public handle stable across both kinds of wait.
  /** @param {FrameRequest} entry @param {Window} view */
  function armOnPaint(entry, view) {
    entry.rafWindow = view;
    entry.rawId = view.requestAnimationFrame(() => {
      entry.rafWindow = undefined;
      entry.rawId = video.requestVideoFrameCallback(entry.callback);
    });
  }

  function stopReturnWatch() {
    if (returnWatch?.raf !== undefined) returnWatch.view.cancelAnimationFrame(returnWatch.raf);
    returnWatch = undefined;
  }

  // If Chromium stranded a pending callback at close, read the compositor's
  // current frame on visible paints. Require two advancing frame timestamps.
  // Neither the playback clock nor decoded-frame totals establish presentation.
  function sampleReturnedVideo() {
    const watch = returnWatch;
    if (!watch) return;
    watch.raf = undefined;
    const view = watch.view;
    if (
      !frameHandles.size ||
      video.paused ||
      video.seeking ||
      video.readyState < 2 ||
      video.ownerDocument !== view.document ||
      view.document.visibilityState !== 'visible' ||
      !video.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    ) {
      watch.timestamp = undefined;
      return;
    }
    const rect = video.getBoundingClientRect();
    if (
      !rect.width ||
      !rect.height ||
      rect.right <= 0 ||
      rect.bottom <= 0 ||
      rect.left >= view.innerWidth ||
      rect.top >= view.innerHeight
    ) {
      watch.timestamp = undefined;
      return;
    }
    let timestamp;
    try {
      const frame = new VideoFrame(video);
      timestamp = frame.timestamp;
      frame.close();
    } catch (error) {
      // Protected or cross-origin frames may be unreadable. Fail closed.
      if (error?.name === 'SecurityError') stopReturnWatch();
      watch.timestamp = undefined;
      return;
    }
    const previous = watch.timestamp;
    watch.timestamp = timestamp;
    if (previous !== undefined && timestamp > previous) notifySample(timestamp);
    if (watch === returnWatch) watch.raf = view.requestAnimationFrame(sampleReturnedVideo);
  }

  /** @param {number} timestamp */
  function notifySample(timestamp) {
    // Only notify requests that were pending before this paint. Preserve
    // native requests on the next cycle so real display timing can take over.
    const at = performance.now();
    for (const [handle, entry] of [...frameHandles]) {
      if (!entry.callback || !frameHandles.has(handle)) continue;
      cancelRequest(entry);
      try {
        entry.callback(at, {
          sampled: true,
          mediaTime: timestamp / 1e6,
          width: video.videoWidth,
          height: video.videoHeight,
        });
      } catch (error) {
        // Isolate consumers, as the browser does for native frame callbacks.
        reportError(error);
      }
    }
  }

  // Chromium binds each video's callback queue to its first requesting
  // document. This includes idle videos first used after a quality switch.
  /** @param {HTMLVideoElement} element */
  function primeFrameQueue(element) {
    if (element?.requestVideoFrameCallback)
      element.cancelVideoFrameCallback(element.requestVideoFrameCallback(() => {}));
  }

  /** @param {Window} destination The stage moves synchronously after this call. */
  function beforeStageMove(destination) {
    if (destination !== window) primeFrameQueue(video);
    const recovering = returnWatch;
    stopReturnWatch();
    for (const entry of frameHandles.values()) {
      if (entry.kind !== 'video') continue;
      cancelRequest(entry);
      armOnPaint(entry, destination);
    }
    if (
      (destination === window || recovering) &&
      !isUbuPlayer() &&
      typeof VideoFrame === 'function' &&
      video?.checkVisibility
    ) {
      // The first native callback disarms this. Carry the last sample across
      // repeated moves if the same decoder is still missing its callbacks.
      returnWatch = {
        view: destination,
        timestamp: recovering?.timestamp,
        raf: destination.requestAnimationFrame(sampleReturnedVideo),
      };
    }
  }

  /** Promote a running native decoder without detaching its MediaSource. */
  function replaceVideo(next) {
    stopReturnWatch();
    if (next.ownerDocument !== video.ownerDocument) primeFrameQueue(next);
    // Subtitle renderers also own frame loops. Keep their public handles live.
    for (const entry of frameHandles.values()) {
      if (entry.kind !== 'video' || !entry.callback || entry.rafWindow) continue;
      cancelRequest(entry);
      entry.rawId = next.requestVideoFrameCallback(entry.callback);
    }
    unbindVideo();
    next.className = video.className;
    next.style.cssText = video.style.cssText;
    next.id = video.id;
    video.removeAttribute('id');
    video.hidden = true;
    video.before(next);
    video = next;
    unbindVideo = bindVideo(video);
    dispatch('videochange');
    dispatch('resize');
  }

  /** @param {HTMLCanvasElement} [prepared] A decoded canvas already owned by its worker. */
  function createFreshCanvas(prepared) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return currentCanvas;
    const nextCanvas = prepared || document.createElement('canvas');
    nextCanvas.id = 'ubuplayer-canvas';
    nextCanvas.className = 'video ubuplayer-canvas';
    nextCanvas.hidden = true;
    if (typeof currentCanvas?.parentNode?.replaceChild === 'function') {
      currentCanvas.parentNode.replaceChild(nextCanvas, currentCanvas);
    } else if (typeof video?.after === 'function') {
      video.after(nextCanvas);
    } else if (hostStage?.prepend) {
      hostStage.prepend(nextCanvas);
    }
    currentCanvas = nextCanvas;
    return nextCanvas;
  }

  function isUbuPlayer() {
    return Boolean(activeUbuPlayer && !activeUbuPlayer.destroyed);
  }

  function cancelAllFrames() {
    stopReturnWatch();
    for (const [, entry] of frameHandles) {
      try {
        cancelRequest(entry);
      } catch {}
    }
    frameHandles.clear();
  }

  function detachUbuPlayer() {
    cancelAllFrames();
    if (ubuUnsubscribe) {
      ubuUnsubscribe();
      ubuUnsubscribe = null;
    }
    const hadUbuPlayer = Boolean(activeUbuPlayer);
    if (activeUbuPlayer) {
      const prev = activeUbuPlayer;
      activeUbuPlayer = null;
      prev.destroy?.();
    }
    if (hadUbuPlayer && currentCanvas) {
      createFreshCanvas();
    } else if (currentCanvas) {
      currentCanvas.hidden = true;
    }
    if (video) {
      video.hidden = false;
    }
  }

  /**
   * @template {{
   *   addEventListener?: (type: string, listener: (ev: any) => void) => void,
   *   removeEventListener?: (type: string, listener: (ev: any) => void) => void,
   *   destroy?: () => void,
   * } | null | undefined} T
   * @param {(canvas: HTMLCanvasElement | null) => T} factory
   * @param {HTMLCanvasElement} [preparedCanvas] Promote the running player without transferring its canvas again.
   * @returns {T}
   */
  function attachUbuPlayer(factory, preparedCanvas) {
    detachUbuPlayer();
    const freshCanvas = createFreshCanvas(preparedCanvas);
    if (video) {
      video.pause?.();
      video.removeAttribute?.('src');
      video.removeAttribute?.('crossorigin');
      video.load?.();
      video.hidden = true;
    }
    if (freshCanvas) {
      freshCanvas.hidden = false;
    }
    const instance = factory(freshCanvas);
    activeUbuPlayer = instance;
    const cleanups = [];
    for (const type of FORWARDED_EVENTS) {
      const handler = ev => {
        if (activeUbuPlayer !== instance) return;
        dispatch(type, ev);
      };
      instance?.addEventListener?.(type, handler);
      cleanups.push(() => instance?.removeEventListener?.(type, handler));
    }
    ubuUnsubscribe = () => {
      for (const fn of cleanups) fn();
    };
    return instance;
  }

  return {
    isMediaSurface: true,
    get videoElement() {
      return video;
    },
    replaceVideo,
    beforeStageMove,
    stageElement: () => hostStage || video?.parentElement || null,
    canvasElement: () => currentCanvas,
    activeElement: () => (isUbuPlayer() && currentCanvas ? currentCanvas : video),
    ubuplayer: () => (isUbuPlayer() ? activeUbuPlayer : undefined),
    isUbuPlayer,
    attachUbuPlayer,
    detachUbuPlayer,
    width: () => (isUbuPlayer() ? activeUbuPlayer.videoWidth || 0 : video?.videoWidth || 0),
    height: () => (isUbuPlayer() ? activeUbuPlayer.videoHeight || 0 : video?.videoHeight || 0),
    currentTime: () =>
      isUbuPlayer() ? activeUbuPlayer.currentTime : Math.max(0, (video?.currentTime || 0) - videoOrigin()),
    readyState: () => (isUbuPlayer() ? activeUbuPlayer.readyState : video?.readyState || 0),
    paused: () => (isUbuPlayer() ? activeUbuPlayer.paused : Boolean(video?.paused ?? true)),
    ended: () => (isUbuPlayer() ? activeUbuPlayer.ended : Boolean(video?.ended)),
    seeking: () => (isUbuPlayer() ? activeUbuPlayer.seeking : Boolean(video?.seeking)),
    playbackRate: () => (isUbuPlayer() ? activeUbuPlayer.playbackRate : (video?.playbackRate ?? 1)),
    networkState: () => (isUbuPlayer() ? (activeUbuPlayer.readyState >= 1 ? 2 : 1) : (video?.networkState ?? 0)),
    errorCode: () => (isUbuPlayer() ? activeUbuPlayer.errorCode || undefined : video?.error?.code),
    buffered() {
      if (isUbuPlayer()) return activeUbuPlayer.buffered;
      const ranges = video?.buffered || { length: 0, start: () => 0, end: () => 0 };
      const origin = videoOrigin();
      return origin
        ? {
            length: ranges.length,
            start: i => Math.max(0, ranges.start(i) - origin),
            end: i => Math.max(0, ranges.end(i) - origin),
          }
        : ranges;
    },
    playbackQuality: () =>
      isUbuPlayer() ? activeUbuPlayer.getVideoPlaybackQuality() : video?.getVideoPlaybackQuality?.(),
    supportsFrameCallback: () =>
      isUbuPlayer()
        ? typeof activeUbuPlayer.requestVideoFrameCallback === 'function'
        : typeof video?.requestVideoFrameCallback === 'function',
    requestFrame(callback) {
      if (typeof callback !== 'function') return undefined;
      if (isUbuPlayer() && typeof activeUbuPlayer.requestVideoFrameCallback === 'function') {
        const handle = nextFrameHandle++;
        const rawId = activeUbuPlayer.requestVideoFrameCallback((now, meta) => {
          frameHandles.delete(handle);
          callback(now, meta);
        });
        frameHandles.set(handle, { kind: 'ubu', rawId });
        return handle;
      }
      if (typeof video?.requestVideoFrameCallback === 'function') {
        const handle = nextFrameHandle++;
        const frame = (now, meta) => {
          if (!frameHandles.delete(handle)) return;
          if (!meta.sampled && returnWatch) stopReturnWatch();
          const origin = videoOrigin();
          const offset = meta.sampled ? 0 : frameTimeOffset(video);
          if (offset) {
            meta = {
              ...meta,
              presentationTime: meta.presentationTime + offset,
              expectedDisplayTime: meta.expectedDisplayTime + offset,
            };
          }
          callback(now + offset, origin ? { ...meta, mediaTime: Math.max(0, meta.mediaTime - origin) } : meta);
        };
        const view = video.ownerDocument?.defaultView;
        /** @type {FrameRequest} */
        const entry = { kind: 'video', rawId: 0, callback: frame };
        if (view && view !== globalThis) armOnPaint(entry, view);
        else entry.rawId = video.requestVideoFrameCallback(frame);
        frameHandles.set(handle, entry);
        return handle;
      }
      return undefined;
    },
    cancelFrame(handle) {
      if (handle === undefined) return;
      const entry = frameHandles.get(handle);
      if (!entry) return;
      frameHandles.delete(handle);
      try {
        cancelRequest(entry);
      } catch {}
    },
    addEventListener(type, listener) {
      if (typeof listener !== 'function') return;
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    canRequestVideoPiP: () => !isUbuPlayer(),
    drawCurrentFrameTo(ctx2d) {
      const src = isUbuPlayer() ? currentCanvas : video;
      if (!src || !ctx2d) return false;
      try {
        ctx2d.drawImage(src, 0, 0);
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** The stage's width for the picture: without the right padding an open drawer covers. */
export function stageWidth(stage) {
  const style = stage?.ownerDocument?.defaultView?.getComputedStyle?.(stage);
  return Math.max(0, (stage?.clientWidth || 0) - (parseFloat(style?.paddingRight) || 0));
}

/**
 * Normalize either a `MediaSurface` or a legacy `HTMLVideoElement`-like object into a surface view.
 * @param {any} target
 */
export function asMediaSurface(target) {
  if (target?.isMediaSurface) return target;
  return {
    isMediaSurface: true,
    videoElement: target,
    stageElement: () => target?.parentElement || null,
    canvasElement: () => null,
    activeElement: () => target,
    ubuplayer: () => undefined,
    isUbuPlayer: () => false,
    width: () => target?.videoWidth || 0,
    height: () => target?.videoHeight || 0,
    currentTime: () => target?.currentTime || 0,
    readyState: () => target?.readyState || 0,
    paused: () => Boolean(target?.paused ?? true),
    ended: () => Boolean(target?.ended),
    seeking: () => Boolean(target?.seeking),
    playbackRate: () => target?.playbackRate ?? 1,
    networkState: () => target?.networkState ?? 0,
    errorCode: () => target?.error?.code,
    buffered: () => target?.buffered || { length: 0, start: () => 0, end: () => 0 },
    playbackQuality: () => target?.getVideoPlaybackQuality?.(),
    supportsFrameCallback: () => typeof target?.requestVideoFrameCallback === 'function',
    requestFrame: cb => target?.requestVideoFrameCallback?.(cb),
    cancelFrame: id => target?.cancelVideoFrameCallback?.(id),
    addEventListener: (type, fn) => target?.addEventListener?.(type, fn),
    removeEventListener: (type, fn) => target?.removeEventListener?.(type, fn),
    canRequestVideoPiP: () => true,
    drawCurrentFrameTo(ctx2d) {
      if (!target || !ctx2d) return false;
      try {
        ctx2d.drawImage(target, 0, 0);
        return true;
      } catch {
        return false;
      }
    },
  };
}
