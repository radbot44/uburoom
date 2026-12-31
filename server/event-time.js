'use strict';
const { eventTime, wallTime, formatter, MAX_EVENT_MINUTES } = require('../shared/event-time.mjs');
const fail = message => Object.assign(new Error(message), { status: 400 });

/**
 * @param {any} args @param {any} [previous] the night being edited: a start it keeps may have passed
 * @param {{anyStart?: boolean}} [options] accept a start already past, to look for the night it made
 */
function eventDetails(args, previous, { anyStart = false } = {}) {
  const start = args.startLocal === undefined ? previous.start : eventTime(args.startLocal, args.timeZone);
  const startMs = Date.parse(start);
  const end =
    args.durationMinutes !== undefined
      ? new Date(startMs + args.durationMinutes * 60000)
      : new Date(args.endLocal === undefined ? previous.end : eventTime(args.endLocal, args.timeZone));
  const kept = !!previous && startMs === Date.parse(previous.start);
  if (!anyStart && !kept && startMs <= Date.now()) throw fail('The event must start in the future.');
  if (!Number.isFinite(end.getTime()) || end.getTime() <= startMs) throw fail('The event must end after it starts.');
  if (end.getTime() - startMs > MAX_EVENT_MINUTES * 60000)
    throw fail('A watch night can last at most ' + MAX_EVENT_MINUTES / 60 + ' hours.');
  return {
    title: args.title,
    description: args.description,
    start,
    end: args.durationMinutes === undefined && args.endLocal === undefined ? previous.end : end.toISOString(),
    timeZone: args.timeZone === undefined ? previous.timeZone : formatter(args.timeZone).resolvedOptions().timeZone,
    // A night's own Mystery preference; the room's is separate (server/room-mystery.js).
    mystery: args.mystery === undefined ? !!previous?.mystery : args.mystery,
  };
}
module.exports = { eventTime, eventDetails, wallTime, formatter, MAX_EVENT_MINUTES };
