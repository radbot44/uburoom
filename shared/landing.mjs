// @ts-check
/**
 * Where someone arriving at the server goes, given the rooms they can see. With a default room they go
 * straight into it, unless people are watching in another room they can open: then they choose.
 * The server uses this to paint the first screen, and the page for arrivals the server didn't paint.
 * @param {{id: string, isDefault?: boolean, locked?: boolean, viewers?: number}[]} rooms
 */
export function landingRoom(rooms) {
  const home = rooms.find(room => room.isDefault && !room.locked);
  if (!home) return undefined;
  return rooms.some(room => !room.isDefault && !room.locked && (room.viewers ?? 0) > 0) ? undefined : home;
}
