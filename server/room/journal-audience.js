// @ts-check
'use strict';

/**
 * Which version of a room's journal someone reads. While the key stays the same they need only
 * what is new; when it changes (their role, or a Mystery title's reveal) earlier entries read
 * differently and the whole journal is sent again.
 * @param {any} watch @param {any} hub @param {any} room @param {any} actor
 * @returns {{key: string, hiding: number}}
 */
function journalAudience(watch, hub, room, actor) {
  const mystery = watch.roomState.mystery,
    hiding = mystery.hiding(room.roomId, actor, { room }),
    hidden = mystery.hiddenFor(room.roomId, actor, { room });
  const key = [
    hub.authorize(actor, room, 'kickParticipants').ok ? 1 : 0,
    hub.authorize(actor, room, 'roomSettings').ok ? 1 : 0,
    hiding,
    hidden ? mystery.revealStamp(room.roomId) : 0,
  ].join(':');
  return { key, hiding };
}

module.exports = { journalAudience };
