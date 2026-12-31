// @ts-check
'use strict';

const DISCORD_LIMIT = 3000;
const COVER = '/assets/discord-event-cover.png';
const ICON = '/assets/app-icon-512.png';
const ORANGE = 0xff9954;
const GRAY = 0x7b7f8a;

const short = (value, length = 100) => {
  const chars = Array.from(
    String(value || '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .trim(),
  );
  return chars.length > length ? chars.slice(0, length - 1).join('') + '…' : chars.join('');
};
const markdown = value => String(value).replace(/([\\`*_{}\[\]()<>#+.!|~@:-])/g, '\\$1');
const seconds = value => Math.floor(new Date(value).getTime() / 1000);

/** A start time in the night's own zone, for apps that cannot show each reader theirs. */
function zonedTime({ start, timeZone }) {
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: timeZone || 'UTC',
    timeZoneName: 'short',
  }).format(new Date(start));
}

/**
 * The preview of an invite link: Open Graph text for every chat app, and Discord's own component card.
 * @param {string} origin
 * @param {any} [invite] a public room card (server/room-card.js) with its link and access, or nothing for an
 *   unknown, replaced or blocked invite
 */
function inviteCard(origin, invite) {
  const link = invite && origin + '/join/' + invite.code + (invite.night?.code ? '?n=' + invite.night.code : '');
  const art = invite?.image;
  const picture = { url: origin + (art?.path || COVER), type: art?.type || 'image/png', wide: art ? art.wide : true };
  if (!invite || invite.access !== 'open') {
    const name = invite ? short(invite.name) : 'uburoom';
    const line = !invite
      ? 'This invite may have changed. Ask for a new link.'
      : invite.access === 'activity'
        ? 'Open uburoom in Discord to join.'
        : 'Sign in to join.';
    return {
      link,
      title: name,
      description: line,
      picture: { ...picture, alt: 'uburoom' },
      discord: discordCard(origin, {
        head: ['### ' + markdown(name), markdown(line)],
        buttons: invite?.access === 'sign-in' ? [['Sign in', link]] : [],
        color: invite ? ORANGE : GRAY,
      }),
    };
  }
  const { state, night } = invite;
  const welcome = 'Guests welcome. No sign-in needed.';
  const title = short(invite.title);
  const lineup = short(invite.lineup, 320);
  const upNext = ['starting', 'next'].includes(state);
  const planned = !!night && ['planned', 'next', 'idle'].includes(state);
  const when = planned ? `<t:${seconds(night.start)}:F> · <t:${seconds(night.start)}:R>` : '';
  const what = planned ? '' : title && (upNext ? 'Up next: ' : '') + title;
  // A night named after its only title says it once, in the heading, with the year.
  const line = planned ? lineup : what;
  const same = line.replace(/ \(\d{4}\)$/, '').toLowerCase() === short(invite.name).toLowerCase();
  const name = same ? line : short(invite.name);
  const started = invite.startedAt && !upNext ? `Started <t:${seconds(invite.startedAt)}:R>` : '';
  const buttons =
    planned && !invite.open
      ? [
          [lineup ? 'See lineup' : 'Watch in browser', link],
          ['View event', night.eventUrl],
        ]
      : [
          ['Watch in Discord', night?.channelUrl],
          ['Watch in browser', link],
        ];
  const plain = planned
    ? [zonedTime(night) + '.', !same && lineup && lineup + '.', 'Guests welcome.']
    : [what && (upNext ? what : 'Watching ' + what) + '.', what ? welcome : 'Watch together on uburoom. ' + welcome];
  return {
    link,
    title: name,
    description: plain.filter(Boolean).join(' '),
    picture: { ...picture, alt: art && title && !planned ? short('Artwork for ' + title) : 'uburoom' },
    discord: discordCard(origin, {
      head: [
        '### ' + markdown(name),
        when,
        what && !same ? `**${markdown(what)}**` : '',
        started,
        !planned && !what ? 'Watch together on uburoom\\.' : '',
      ],
      // A room with nothing on keeps the small icon; everything else has a wide picture.
      picture: planned || what ? picture : undefined,
      foot: [planned && !same ? markdown(lineup) : '', '-# ' + welcome],
      buttons,
      color: ORANGE,
    }),
  };
}

// https://docs.discord.com/developers/link-previews/component-embeds
/**
 * @param {string} origin
 * @param {{head: string[], picture?: {url: string, wide: boolean}, foot?: string[],
 *   buttons: (string | undefined)[][], color: number}} card
 */
function discordCard(origin, { head, picture, foot = [], buttons, color }) {
  const text = lines => ({ type: 10, content: lines.filter(Boolean).join('\n') });
  const wide = picture?.wide;
  const links = buttons.filter(([, url]) => url && url.length <= 512);
  const parts = [
    wide
      ? text(head)
      : {
          type: 9,
          components: [text(picture ? head : [...head, ...foot])],
          accessory: { type: 11, media: { url: picture?.url || origin + ICON } },
        },
    ...(wide ? [{ type: 12, items: [{ media: { url: picture.url } }] }] : []),
    ...(picture && foot.some(Boolean) ? [text(foot)] : []),
    ...(links.length
      ? [{ type: 1, components: links.map(([label, url]) => ({ type: 2, style: 5, label, url })) }]
      : []),
  ];
  // The markup sits in a script element, so nothing in it may end that element.
  const json = JSON.stringify({ component: { type: 17, accent_color: color, components: parts } }).replace(
    /[<\u2028\u2029]/g,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
  );
  // Over its limit Discord drops the card, so leave it out and let the plain preview show.
  return Buffer.byteLength(json) <= DISCORD_LIMIT ? json : undefined;
}

module.exports = { inviteCard, COVER, seconds };
