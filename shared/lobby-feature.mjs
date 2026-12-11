// @ts-check
/**
 * What the lobby's stage shows, given the open rooms and watch nights someone can see. The server paints the
 * first screen with it and the page keeps it current, so both always feature the same thing.
 *
 * An open room leads: one whose watch night is on, then the one with the most viewers. Out of the default
 * room, that room leads so it can be rejoined. With no room open, the next night leads. `next` is the night
 * after whatever leads; a night already underway in the featured room is not announced twice.
 * @param {{
 *   rooms?: {id: string, locked?: boolean, viewers?: number, title?: string, name?: string}[],
 *   events?: {key: string, roomId: string, start: string, active?: boolean, qualifiesShowtime?: boolean}[],
 *   home?: string,
 *   now?: number,
 * }} input `home` is the default room's ID while someone is out of it
 */
export function lobbyFeature({ rooms = [], events = [], home, now = Date.now() }) {
  const started = event => Date.parse(event.start) <= now;
  const showing = room =>
    events.some(event => event.roomId === room.id && event.active && (started(event) || event.qualifiesShowtime));
  const room = home
    ? rooms.find(item => item.id === home) || { id: home }
    : rooms
        .filter(item => !item.locked)
        .sort((a, b) => Number(showing(b)) - Number(showing(a)) || (b.viewers || 0) - (a.viewers || 0))[0];
  const upcoming = byStart(events).filter(event => !(room && event.roomId === room.id && started(event)));
  return {
    room,
    night: room ? undefined : upcoming[0],
    next: upcoming[room ? 0 : 1],
    others: rooms.filter(item => item.id !== room?.id).length,
  };
}

/** @template {{start: string}} T @param {T[]} events @returns {T[]} */
export function byStart(events) {
  return [...events].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}
