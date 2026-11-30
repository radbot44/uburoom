// @ts-check
/* Nearest-vsync frame pacing helper for UbuPlayer's render loop (web/ubuplayer-worker.js). */

/**
 * Present the frame on the current vsync if its PTS is within half a display refresh period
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
