// @ts-check
export const ENDING_COUNTDOWN_MS = 10_000;
export const QUEUE_UNDO_MS = 5000;
// Keep server records and local copies a little longer for the two network trips.
export const QUEUE_UNDO_RETENTION_MS = QUEUE_UNDO_MS + 3000;

// Each live room has at most one undo. Never serialize a removed item or accept its
// contents from the client.
const undos = new WeakMap();
/**
 * @param {{epoch?: unknown}} room
 * @param {string} userId
 * @param {number} revision
 * @param {{item: {id: string}, rank: number} | {order: string[]} | {edit: QueueEdit}} data
 */
function rememberUndo(room, userId, revision, data) {
  const ttl = QUEUE_UNDO_RETENTION_MS;
  clearTimeout(undos.get(room)?.timer);
  // Node timers can be unreferenced. Workers return a numeric handle.
  const timer = /** @type {ReturnType<typeof setTimeout> & {unref?: () => void}} */ (
    setTimeout(() => undos.delete(room), ttl)
  );
  timer.unref?.();
  undos.set(room, { ...data, userId, revision, epoch: room.epoch, expires: Date.now() + ttl, timer });
}

/**
 * @param {{epoch?: unknown}} room
 * @param {string} userId
 * @param {{id: string}} item
 * @param {number} rank
 * @param {number} revision
 */
export function rememberQueueRemoval(room, userId, item, rank, revision) {
  rememberUndo(room, userId, revision, { item, rank });
}

/** @typedef {{kind: 'queue'|'history', items: any[], index?: number} | {kind: 'bulk', ids: string[]} | {kind: 'current', item: any, position: number}} QueueEdit */
/** @param {{epoch?: unknown}} room @param {string} userId @param {QueueEdit} edit @param {number} revision */
export function rememberQueueEdit(room, userId, edit, revision) {
  rememberUndo(room, userId, revision, { edit });
}

/** @param {{epoch?: unknown}} room @param {string} userId @param {number} revision
 * @returns {QueueEdit | null}
 */
export function takeQueueEdit(room, userId, revision) {
  return takeUndo(room, userId, revision, record => !!record.edit)?.edit || null;
}

/**
 * @param {{epoch?: unknown}} room
 * @param {string} userId
 * @param {number} revision
 * @param {(record: any) => boolean} matches
 */
function takeUndo(room, userId, revision, matches) {
  const record = undos.get(room);
  if (
    !record ||
    record.userId !== userId ||
    !matches(record) ||
    record.revision !== revision ||
    record.epoch !== room.epoch ||
    Date.now() >= record.expires
  )
    return null;
  clearTimeout(record.timer);
  undos.delete(room);
  return record;
}

/** @param {{epoch?: unknown}} room @param {string} userId @param {string} entryId @param {number} revision */
export function takeQueueRemoval(room, userId, entryId, revision) {
  return typeof entryId === 'string' ? takeUndo(room, userId, revision, record => record.item?.id === entryId) : null;
}

/** Shuffle upcoming occurrences in place. Keep only their previous IDs for Undo.
 * @param {{id:string}[]} items @param {(max:number) => number} randomIndex
 */
export function shuffleQueue(items, randomIndex) {
  const order = items.map(item => item.id);
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomIndex(i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  // A two-video shuffle in particular should never look like a missed click.
  if (items.length > 1 && items.every((item, i) => item.id === order[i])) {
    [items[0], items[1]] = [items[1], items[0]];
  }
  return order;
}

/** @param {{epoch?: unknown}} room @param {string} userId @param {string[]} order @param {number} revision */
export function rememberQueueShuffle(room, userId, order, revision) {
  rememberUndo(room, userId, revision, { order });
}

/** Restore only the order. Keep the current objects, including any file transfer progress.
 * @template {{id:string}} T
 * @param {{epoch?: unknown}} room @param {string} userId @param {T[]} items @param {number} revision
 * @returns {T[] | null}
 */
export function takeQueueShuffle(room, userId, items, revision) {
  const order = /** @type {string[] | undefined} */ (takeUndo(room, userId, revision, record => !!record.order)?.order);
  if (!order || order.length !== items.length) return null;
  const byId = new Map(items.map(item => [item.id, item]));
  if (!order.every(id => byId.has(id))) return null;
  return order.map(id => /** @type {T} */ (byId.get(id)));
}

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
