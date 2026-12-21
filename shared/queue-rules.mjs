// @ts-check
export const ENDING_COUNTDOWN_MS = 10_000;

/**
 * Time to play the current selection and each automatic transition, excluding breaks.
 * @typedef {{duration: number, position?: number}} TimedEntry
 * @param {TimedEntry} current
 * @param {TimedEntry[]} upcoming
 */
export function queueRemainingSeconds(current, upcoming) {
  /** @param {TimedEntry} entry */
  function remaining({ duration, position = 0 }) {
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position)) return NaN;
    return Math.max(0, duration - Math.max(0, position));
  }
  let seconds = remaining(current);
  for (const entry of upcoming) seconds += ENDING_COUNTDOWN_MS / 1000 + remaining(entry);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/** An active countdown takes priority over a manual start or a suggested episode.
 * @param {{countdown?: unknown, next?: unknown, offer?: unknown}} options
 */
export function endingState({ countdown, next, offer }) {
  return countdown ? 'countdown' : next ? 'upNext' : offer ? 'offer' : 'finished';
}

/**
 * History is newest first. Going back puts intervening titles in playback order
 * ahead of the pending queue. Hosts assign new IDs only after checking capacity.
 * @template {{ id: string, duration: number, position?: number, outcome?: string | null }} T
 * @param {T} target
 * @param {{history: T[], current?: T | null, restore: boolean, resume: boolean, space: number}} options
 */
export function historyReplayPlan(target, { history, current, restore, resume, space }) {
  const index = restore ? history.findIndex(item => item.id === target.id) : 0;
  if (index < 0) return null;
  const restored = history.slice(0, index).reverse();
  if (restore && current) restored.push(current);
  if (restored.length > space) return null;
  const seek = restore ? target.outcome !== 'completed' : resume;
  return { restored, position: seek ? Math.min(target.duration, Math.max(0, target.position || 0)) : 0 };
}
