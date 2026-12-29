/* How a watch night's start reads, in the viewer's own zone. Shared by the lobby, the lounge, the header button and the Queue strip. */
const DAY = 24 * 60 * 60 * 1000;
const sameDay = (a, b) => a.toDateString() === b.toDateString();

/** "9:00 PM" */
export function clockLabel(start) {
  return new Date(start).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}
export function isToday(start, now = Date.now()) {
  return sameDay(new Date(start), new Date(now));
}
/** "Tonight", "Today", "Tomorrow" or "Fri, Dec 18" */
export function dayLabel(start, now = Date.now()) {
  const at = new Date(start),
    today = new Date(now),
    tomorrow = new Date(now);
  tomorrow.setDate(today.getDate() + 1);
  if (sameDay(at, today)) return at.getHours() >= 17 ? 'Tonight' : 'Today';
  if (sameDay(at, tomorrow)) return 'Tomorrow';
  return at.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}
/** "Tonight · 9:00 PM" */
export function whenLabel(start, now = Date.now()) {
  return dayLabel(start, now) + ' · ' + clockLabel(start);
}
/** Beside a date tile: "Tonight · 9:00 PM", then the time alone while the tile's weekday and date say which day. */
export function besideTileLabel(start, now = Date.now()) {
  const ahead = Date.parse(start) - now;
  return ahead > 2 * DAY && ahead < 27 * DAY ? clockLabel(start) : whenLabel(start, now);
}
/** "42 min", "3h" or "3h 12m" until a start still ahead; rounded up, so it never reads 0. */
export function untilLabel(start, now = Date.now()) {
  const total = Math.max(1, Math.ceil((Date.parse(start) - now) / 60000));
  if (total < 60) return total + ' min';
  const rest = total % 60;
  return Math.floor(total / 60) + 'h' + (rest ? ' ' + rest + 'm' : '');
}
/** The date tile: "Fri" over "11". */
export function tileLabel(start) {
  const at = new Date(start);
  return { day: at.toLocaleDateString(undefined, { weekday: 'short' }), date: String(at.getDate()) };
}
// Round displayed runtimes the same way as the lounge total. Scheduling
// still reserves whole minutes, including any partial final minute.
export function titleRuntime(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return Math.max(1, Math.floor(seconds)) + 's';
  return durationLabel(Math.round(seconds / 60));
}

export function durationLabel(total) {
  const hours = Math.floor(total / 60),
    rest = total % 60;
  return hours ? hours + 'h' + (rest ? ' ' + rest + 'm' : '') : rest + 'm';
}

/** Brings a date tile built by dateTile() up to date; `next` marks the night coming up. */
export function patchDateTile(tile, start, next = false) {
  const { day, date } = tileLabel(start);
  if (tile.firstChild.textContent !== day) tile.firstChild.textContent = day;
  if (tile.lastChild.textContent !== date) tile.lastChild.textContent = date;
  tile.classList.toggle('night-date-next', next);
}
export function dateTile(doc) {
  const tile = doc.createElement('span');
  tile.className = 'night-date';
  tile.setAttribute('aria-hidden', 'true');
  tile.append(doc.createElement('span'), doc.createElement('b'));
  return tile;
}
