// @ts-check
/* Refresh-rate detection, cadence mismatch advice, and nearest-vsync frame pacing helpers (Phase 5).
 * Pure math/state module shared by web/watch/refresh-hint.js, web/ubuplayer-worker.js, and unit tests. */

export const STANDARD_DISPLAY_HZ = Object.freeze([
  24, 25, 30, 48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 180, 240, 360,
]);
export const STANDARD_CONTENT_FPS = Object.freeze([23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60]);

/**
 * Estimate a stable frequency (Hz or fps) from an array of inter-frame deltas in milliseconds.
 * Filters out background/outlier deltas and requires low jitter (IQR / median <= 0.15).
 * @param {number[]} deltasMs
 * @param {{minSamples?: number, standardRates?: readonly number[], snapTolerance?: number}} [options]
 * @returns {number | undefined}
 */
export function estimateRateFromDeltas(
  deltasMs,
  { minSamples = 24, standardRates = STANDARD_DISPLAY_HZ, snapTolerance = 0.018 } = {},
) {
  const valid = deltasMs.filter(d => Number.isFinite(d) && d >= 2 && d <= 100).sort((a, b) => a - b);
  if (valid.length < minSamples) return undefined;
  const q1 = valid[Math.floor(valid.length * 0.25)];
  const median = valid[Math.floor(valid.length * 0.5)];
  const q3 = valid[Math.floor(valid.length * 0.75)];
  if (median <= 0 || (q3 - q1) / median > 0.15) return undefined;
  const rawHz = 1000 / median;
  for (const std of standardRates) {
    if (Math.abs(rawHz - std) / std <= snapTolerance) return std;
  }
  return Math.round(rawHz);
}

/**
 * Normalize a content frame rate into its canonical family (24, 25, 30, 48, 50, 60) for advice and storage keys.
 * @param {number} fps
 */
export function contentFpsFamily(fps) {
  if (!Number.isFinite(fps) || fps < 18 || fps > 125) return undefined;
  if (Math.abs(fps - 23.976) <= 0.25 || Math.abs(fps - 24) <= 0.25) return 24;
  if (Math.abs(fps - 25) <= 0.25) return 25;
  if (Math.abs(fps - 29.97) <= 0.25 || Math.abs(fps - 30) <= 0.25) return 30;
  if (Math.abs(fps - 48) <= 0.4) return 48;
  if (Math.abs(fps - 50) <= 0.4) return 50;
  if (Math.abs(fps - 59.94) <= 0.5 || Math.abs(fps - 60) <= 0.5) return 60;
  return undefined;
}

/**
 * Assess whether a display refresh rate evenly divides the content frame rate.
 * Returns `{ match: true }` when cadence is clean (e.g. 24p on 24/48/72/120/144/240 Hz),
 * or `{ match: false, suggestedHz, key, title, hint }` when switching refresh rate would reduce judder.
 * @param {number} displayHz
 * @param {number} contentFps
 */
export function cadenceAssessment(displayHz, contentFps) {
  const family = contentFpsFamily(contentFps);
  if (!Number.isFinite(displayHz) || displayHz < 20 || !family) return { match: true };

  // Integer multiple check: fractional vblank remainder within 0.03 of an integer k >= 1.
  const ratio = displayHz / family;
  const nearestInt = Math.max(1, Math.round(ratio));
  if (Math.abs(ratio - nearestInt) <= 0.03) {
    return { match: true, displayHz: Math.round(displayHz), contentFps: family };
  }

  const roundedHz = Math.round(displayHz);
  /** @type {number[]} */
  let suggestedHz;
  if (family === 24) {
    suggestedHz = roundedHz > 120 ? [120, 144] : [24, 120];
  } else if (family === 25) {
    suggestedHz = [50, 100];
  } else if (family === 30) {
    suggestedHz = [60, 120];
  } else if (family === 48) {
    suggestedHz = [144, 240];
  } else if (family === 50) {
    suggestedHz = [50, 100];
  } else {
    suggestedHz = [60, 120];
  }

  const suggestionText =
    suggestedHz.length === 2 ? `${suggestedHz[0]} Hz or ${suggestedHz[1]} Hz` : `${suggestedHz[0]} Hz`;
  return {
    match: false,
    displayHz: roundedHz,
    contentFps: family,
    suggestedHz,
    key: `${family}@${roundedHz}`,
    title: `${family} fps video on a ${roundedHz} Hz display`,
    hint: `Switching your display to ${suggestionText} avoids judder.`,
  };
}

/**
 * Nearest-vsync frame presentation decision for UbuPlayer's render loop.
 * Presents the frame on the current vsync if its PTS is within half a display refresh period
 * of the current media clock, minimizing presentation jitter on 60/120/144/240 Hz displays.
 * @param {{leadSec: number, displayFrameSec: number, clockRate?: number}} params
 */
export function nearestVsyncShouldPresent({ leadSec, displayFrameSec, clockRate = 1 }) {
  const safeFrameSec =
    Number.isFinite(displayFrameSec) && displayFrameSec >= 1 / 360 && displayFrameSec <= 1 / 20
      ? displayFrameSec
      : 1 / 60;
  const halfVsyncSec = safeFrameSec * 0.5 * Math.max(0.5, Number(clockRate) || 1);
  return leadSec <= halfVsyncSec;
}
