// @ts-check
/** @typedef {{id: string, name?: string, isDefault?: boolean, locked?: boolean, viewers?: number}} ListedRoom */
/**
 * Where someone arriving at the server goes, given the rooms they can see: the default room, if it's one of them.
 * The server uses this to paint the first screen, and the page for arrivals the server didn't paint.
 * @param {ListedRoom[]} rooms
 */
export const landingRoom = rooms => rooms.find(room => room.isDefault && !room.locked);
/**
 * The busiest other room, for someone alone in a default room with nothing on.
 * @template {ListedRoom} T @param {T[]} rooms @returns {T | undefined}
 */
export function busyElsewhere(rooms) {
  return rooms
    .filter(room => !room.isDefault && !room.locked && (room.viewers ?? 0) > 0)
    .sort((a, b) => (b.viewers ?? 0) - (a.viewers ?? 0))[0];
}
