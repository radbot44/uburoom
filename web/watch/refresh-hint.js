// @ts-check
/* One-time, dismissible refresh-rate cadence hint (Phase 5): measures display Hz from rAF timing,
 * observes rendered content frame rate from video frame callbacks, and advises when switching
 * display refresh rate would eliminate judder (e.g. 24p on a 60 Hz display). */
import {
  STANDARD_CONTENT_FPS,
  STANDARD_DISPLAY_HZ,
  cadenceAssessment,
  estimateRateFromDeltas,
} from '../refresh-rate.js';

const DISMISSED_KEY = 'uburoom-refresh-hint-dismissed';

function loadDismissed() {
  try {
    const raw = globalThis.localStorage?.getItem(DISMISSED_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    return new Set();
  }
}

function saveDismissed(set) {
  try {
    globalThis.localStorage?.setItem(DISMISSED_KEY, JSON.stringify([...set].slice(-24)));
  } catch {}
}

/**
 * @param {{
 *   toasts: { show: Function, dismiss: Function },
 *   isPlaying: () => boolean,
 *   getPlaybackRate: () => number,
 * }} deps
 */
export function createRefreshHint(deps) {
  const dismissed = loadDismissed();
  const shownThisSession = new Set();

  let displayHz;
  let measuringDisplay = false;
  let lastMediaTime;
  /** @type {number[]} */
  let contentDeltas = [];
  let contentFps;

  function measureDisplayRate() {
    if (measuringDisplay || typeof globalThis.requestAnimationFrame !== 'function') return;
    if (document.visibilityState === 'hidden') return;
    measuringDisplay = true;
    /** @type {number[]} */
    const deltas = [];
    let prev = 0;
    let count = 0;
    const step = ts => {
      if (document.visibilityState === 'hidden') {
        measuringDisplay = false;
        return;
      }
      if (prev > 0) deltas.push(ts - prev);
      prev = ts;
      count++;
      if (count < 42) {
        globalThis.requestAnimationFrame(step);
        return;
      }
      measuringDisplay = false;
      const estimated = estimateRateFromDeltas(deltas, {
        minSamples: 24,
        standardRates: STANDARD_DISPLAY_HZ,
      });
      if (estimated) {
        displayHz = estimated;
        maybeAdvise();
      }
    };
    globalThis.requestAnimationFrame(step);
  }

  function resetContent() {
    lastMediaTime = undefined;
    contentDeltas = [];
    contentFps = undefined;
  }

  function maybeAdvise() {
    if (!displayHz || !contentFps || !deps.isPlaying()) return;
    const result = cadenceAssessment(displayHz, contentFps);
    if (result.match || !result.key) return;
    if (dismissed.has(result.key) || shownThisSession.has(result.key)) return;
    shownThisSession.add(result.key);
    const key = result.key;
    deps.toasts.show('refresh-cadence', {
      title: result.title,
      hint: result.hint,
      symbol: 'device-tv',
      duration: 14000,
      onDismiss: () => {
        dismissed.add(key);
        saveDismissed(dismissed);
      },
    });
  }

  /** Called from watchFrames() on each presented video frame. */
  function observeFrame(mediaTime) {
    if (!Number.isFinite(mediaTime) || !deps.isPlaying()) {
      lastMediaTime = undefined;
      return;
    }
    const rate = deps.getPlaybackRate();
    if (!Number.isFinite(rate) || Math.abs(rate - 1) > 0.06) {
      lastMediaTime = undefined;
      return;
    }
    if (!displayHz && !measuringDisplay) measureDisplayRate();
    if (contentFps) return;

    if (lastMediaTime !== undefined) {
      const dtMs = (mediaTime - lastMediaTime) * 1000;
      // Ignore duplicates (dt === 0), seeks, or stalled gaps; keep plausible 15–65 fps deltas.
      if (dtMs >= 12 && dtMs <= 70) {
        contentDeltas.push(dtMs);
        if (contentDeltas.length >= 30) {
          const estimated = estimateRateFromDeltas(contentDeltas, {
            minSamples: 24,
            standardRates: STANDARD_CONTENT_FPS,
          });
          if (estimated) {
            contentFps = estimated;
            maybeAdvise();
          } else {
            contentDeltas = contentDeltas.slice(-15);
          }
        }
      } else if (dtMs < 0 || dtMs > 250) {
        contentDeltas = [];
      }
    }
    lastMediaTime = mediaTime;
  }

  // Re-measure display refresh rate if the window moves to another monitor or screen configuration changes.
  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('resize', () => {
      displayHz = undefined;
    });
  }

  return {
    observeFrame,
    resetContent,
    measureDisplayRate,
    get displayHz() {
      return displayHz;
    },
    get contentFps() {
      return contentFps;
    },
  };
}
