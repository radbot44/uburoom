'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');

const draft = import('../web/watch/night-draft.js');
const minutes = 60 * 1000;

test('a night starts at 8 PM, or about an hour away once that is later, and keeps its time on another day', async () => {
  const { suggestedStart, onDay, daysAhead } = await draft;
  const now = new Date(2026, 11, 30, 23, 10).getTime();
  const start = suggestedStart(now);
  assert.equal(start.getTime(), new Date(2026, 11, 31, 0, 15).getTime());
  assert.equal(daysAhead(start, now), 0, 'past midnight is still tonight');
  const later = onDay(start, 3, now);
  assert.equal(later.getTime(), new Date(2027, 0, 3, 0, 15).getTime());
  assert.equal(daysAhead(later, now), 3);
  // Starting now leaves Discord a start that is still ahead, and + goes on to the next quarter-hour.
  const { nowStart, nextQuarter } = await draft;
  for (const seconds of [0, 1, 59]) {
    const at = now + seconds * 1000,
      lead = nowStart(at).getTime() - at;
    assert.ok(lead >= minutes && lead <= 2 * minutes && nowStart(at).getSeconds() === 0);
  }
  assert.equal(nextQuarter(now).getTime(), new Date(2026, 11, 30, 23, 15).getTime());
  assert.equal(nextQuarter(new Date(2026, 11, 30, 23, 15).getTime()).getMinutes(), 30);
  // 8 PM while that is at least an hour off, whichever side of midnight and 4 AM it is asked on.
  for (const [hour, minute, expected] of [
    [4, 0, '20:0'],
    [12, 16, '20:0'],
    [19, 0, '20:0'],
    [19, 1, '20:15'],
    [1, 0, '2:0'],
  ]) {
    const at = suggestedStart(new Date(2026, 5, 1, hour, minute).getTime());
    assert.equal(at.getHours() + ':' + at.getMinutes(), expected);
    assert.equal(at.getDate(), 1);
  }
  // An exact quarter-hour is already an hour away.
  assert.equal((suggestedStart(new Date(2026, 5, 1, 19, 0).getTime()).getTime() / minutes) % 60, 0);
});

test('a night runs until 4 AM, wherever its day is named', async () => {
  const { onDay, daysAhead } = await draft;
  const { dayLabel, isToday, isTomorrow, nextChange } = await import('../web/watch/night-time.js');
  const at = (day, hours, mins = 0) => new Date(2026, 11, day, hours, mins).getTime();
  const evening = at(30, 23, 10);
  assert.equal(dayLabel(at(31, 0, 15), evening), 'Tonight');
  assert.equal(dayLabel(at(31, 3, 45), evening), 'Tonight');
  assert.equal(dayLabel(at(31, 4), evening), 'Tomorrow');
  assert.equal(dayLabel(at(31, 20), evening), 'Tomorrow');
  assert.deepEqual([isToday(at(31, 0, 15), evening), isTomorrow(at(31, 0, 15), evening)], [true, false]);
  // Once it is past midnight, that night and the coming evening are both ahead.
  const small = at(31, 0, 5);
  assert.equal(dayLabel(at(31, 1), small), 'Tonight');
  assert.equal(dayLabel(at(31, 20), small), 'Tonight');
  assert.equal(daysAhead(new Date(at(31, 20)), small), 1, 'the planner offers it under its own day');
  assert.equal(dayLabel(at(31, 0, 30), at(31, 15)), 'Today', 'not tonight again that afternoon');
  // The small hours of a later night carry the next date.
  assert.equal(onDay(new Date(at(30, 0, 30)), 1, evening).getTime(), at(32, 0, 30));
  assert.equal(nextChange([], evening), at(31, 0));
  assert.equal(nextChange([], small), at(31, 4));
});

test('a night is named and timed from its titles', async () => {
  const { suggestedName, lineupMinutes } = await draft;
  assert.equal(suggestedName({ type: 'movie', title: 'The General' }), 'The General');
  assert.equal(suggestedName({ type: 'episode', title: 'Pilot', grandparentTitle: 'Show' }), 'Show: Pilot');
  assert.equal(suggestedName({ type: 'season', title: 'Season 1', parentTitle: 'Show' }), 'Show: Season 1');
  assert.equal(suggestedName(undefined), '');
  assert.equal(lineupMinutes([{ type: 'movie', duration: 4501 }]), 76);
  assert.equal(lineupMinutes([{ type: 'movie', duration: 60 }]), 15, 'the shortest night');
  assert.equal(lineupMinutes([{ type: 'movie', duration: 3600 }], 30), 90, 'what the night already holds counts');
  assert.equal(lineupMinutes([{ type: 'movie', duration: 3600 }, { type: 'show' }]), undefined);
  assert.equal(lineupMinutes([]), undefined);
});

test('Discord choices start in the usual channel and post in the same server', async () => {
  const { discordChoices, postFor, discordArg, cardArg, serverLabel } = await draft;
  const { events, posts, defaultEvent } = discordChoices({
    external: [{ guildId: '1', guildName: 'One' }],
    voice: [{ guildId: '2', guildName: 'Two', channelId: '20', channelName: 'General', outside: true }],
    text: [
      { guildId: '1', guildName: 'One', channelId: '11', channelName: 'chat', isDefault: true },
      { guildId: '2', guildName: 'Two', channelId: '21', channelName: 'movies' },
    ],
  });
  assert.equal(defaultEvent, 'voice:2:20', 'the only voice channel');
  assert.deepEqual(
    events.map(item => item.label),
    ['General', 'No channel, just a link'],
  );
  assert.equal(serverLabel('Event', events, 'voice:2:20'), 'Event in Two');
  assert.equal(serverLabel('Post', posts, '', ' now'), 'Post now');
  assert.equal(postFor(posts, defaultEvent), '2:21');
  assert.equal(postFor(posts, ''), '1:11');
  assert.deepEqual(discordArg('voice:2:20'), { kind: 'voice', guildId: '2', channelId: '20' });
  assert.deepEqual(discordArg('external:1'), { kind: 'external', guildId: '1' });
  assert.equal(discordArg(''), false);
  assert.deepEqual(cardArg('2:21', { announce: true, showtime: false }), {
    guildId: '2',
    channelId: '21',
    autoPublish: false,
    announce: true,
  });
  assert.equal(cardArg('2:21', { announce: false, showtime: false }), null);
  assert.deepEqual(discordChoices(null), { events: [], posts: [], defaultEvent: '' });
  assert.equal(postFor(posts, 'external:3'), '', 'a server with no channel to post in is not swapped for another');
  const { defaultEvent: only } = discordChoices({ external: [{ guildId: '1', guildName: 'One' }] });
  assert.equal(only, 'external:1', 'the only choice is the usual one');
});

test('the Discord line names both servers when the event and the post are apart', async () => {
  const { discordChoices, discordSummary } = await draft;
  const choices = discordChoices({
    external: [{ guildId: '3', guildName: 'Three' }],
    voice: [
      { guildId: '1', guildName: 'One', channelId: '10', channelName: 'Lounge' },
      { guildId: '2', guildName: 'Two', channelId: '20', channelName: 'Films' },
    ],
    text: [{ guildId: '1', guildName: 'One', channelId: '11', channelName: 'chat' }],
  });
  const [one, two, three] = choices.events,
    [post] = choices.posts;
  assert.equal(discordSummary(choices, two, post), 'Event in Films (Two), posts in #chat (One)');
  assert.equal(discordSummary(choices, one, post), 'Event in Lounge, posts in #chat (One)');
  assert.equal(discordSummary(choices, three, undefined), 'Event in Three');
  assert.equal(discordSummary({ events: [one], posts: [post] }, one, post), 'Event in Lounge, posts in #chat');
});

test('a clock time that a spring change skips is no start', async () => {
  const { startAt } = await draft;
  // Whatever zone this runs in: a wall clock that reads back differently was skipped.
  const now = new Date(2027, 2, 13, 20).getTime();
  const { at, skipped } = startAt('02:30', 0, now);
  assert.equal(skipped, at.getHours() !== 2 || at.getMinutes() !== 30);
  assert.equal(startAt('21:15', 1, now).skipped, false);
  if (Intl.DateTimeFormat().resolvedOptions().timeZone === 'America/New_York') assert.equal(skipped, true);
});
