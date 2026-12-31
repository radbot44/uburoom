'use strict';

const { svgMarkup, spriteMarkup } = require('../shared/icons-data.mjs');
const { homeCards, SYNC_CARD, DOWNLOADS_CARD } = require('../shared/library-cards.mjs');
const { inviteCard } = require('./invite-card');
const { lobbyFeature, byStart } = require('../shared/lobby-feature.mjs');
const { roomFeature, inSentence } = require('../shared/room-text.mjs');

const escapeText = value =>
  String(value ?? '').replace(
    /[&<>"']/g,
    char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Edits the watch.html template by element, so its formatting does not matter. An element is found by one
 * exact attribute (`id="…"`, or `class="…"` for elements without an id); each target must exist exactly once,
 * or rendering fails rather than sending a page with a stale first paint. Values are escaped by the caller.
 * @param {string} source
 */
function template(source) {
  let html = source;
  function find(attribute, value) {
    const pattern = new RegExp(
      '<([a-zA-Z][\\w-]*)((?:\\s[^>]*?)?\\s' + attribute + '="' + escapeRegExp(value) + '"[^>]*)>',
      'g',
    );
    const matches = [...html.matchAll(pattern)];
    if (matches.length !== 1)
      throw new Error(
        'watch.html template target ' + (matches.length ? 'repeated' : 'missing') + ': ' + attribute + '=' + value,
      );
    const [whole, tag, attributes] = matches[0];
    return { start: matches[0].index, end: matches[0].index + whole.length, tag, attributes };
  }
  // The end of the element that opens at `open`, counting nested elements with the same tag name.
  function closeOf(open) {
    const pattern = new RegExp('<(/?)' + open.tag + '\\b[^>]*>', 'g');
    pattern.lastIndex = open.end;
    let depth = 1;
    for (let match; (match = pattern.exec(html));) {
      depth += match[1] ? -1 : 1;
      if (!depth) return { start: match.index, end: match.index + match[0].length };
    }
    throw new Error('watch.html template element is not closed: ' + open.tag);
  }
  function attributes(open, change) {
    let text = open.attributes;
    for (const [name, value] of Object.entries(change)) {
      const existing = new RegExp('\\s' + name + '(?:="[^"]*")?(?=[\\s/]|$)');
      const next =
        value === false || value === undefined ? '' : value === true ? ' ' + name : ' ' + name + '="' + value + '"';
      text = existing.test(text) ? text.replace(existing, next) : text.replace(/\s*$/, next + text.match(/\s*$/)[0]);
    }
    html = html.slice(0, open.start) + '<' + open.tag + text + '>' + html.slice(open.end);
  }
  return {
    /** Sets (string), adds (true) or removes (false) attributes of one element. */
    set(attribute, value, change) {
      attributes(find(attribute, value), change);
      return this;
    },
    /** Replaces one element's contents with markup. */
    content(attribute, value, markup) {
      const open = find(attribute, value),
        close = closeOf(open);
      html = html.slice(0, open.end) + markup + html.slice(close.start);
      return this;
    },
    /** Replaces one whole element with markup. */
    replace(attribute, value, markup) {
      const open = find(attribute, value),
        close = closeOf(open);
      html = html.slice(0, open.start) + markup + html.slice(close.end);
      return this;
    },
    /** Inserts markup right before one element. */
    before(attribute, value, markup) {
      const open = find(attribute, value);
      html = html.slice(0, open.start) + markup + html.slice(open.start);
      return this;
    },
    toString: () => html,
  };
}

/**
 * The lobby as the page will draw it (web/watch/lobby-stage.js, web/watch-lobby-events.js), so nothing moves when
 * it takes over. Starts are in the viewer's own zone, which only the page knows: their places are left blank.
 */
function paintLobby(page, initial) {
  const rooms = initial.rooms.value.rooms,
    events = initial.events?.status === 200 ? initial.events.value?.events || [] : [],
    feature = lobbyFeature({ rooms, events });
  const line = (id, text) => page.set('id', id, { hidden: !text }).content('id', id, escapeText(text || ''));
  page
    .set('id', 'watch-body', { class: 'outside-room idle-player' })
    .set('id', 'auth-overlay', { hidden: true })
    .set('id', 'room-lobby', { hidden: false, 'data-mode': feature.room ? 'room' : feature.night ? 'night' : 'empty' })
    .set('id', 'nights-panel', { hidden: false })
    .set('id', 'options-panel', { hidden: true })
    .content('id', 'section-tab-room', svgMarkup('calendar-event') + 'Nights');
  if (feature.room) {
    const text = roomFeature(feature.room);
    line('lobby-label', 'Open now');
    line('lobby-title', text.title);
    line('lobby-detail', text.detail);
    page.set('id', 'lobby-join', { hidden: false });
  } else if (feature.night) {
    line('lobby-label', 'Next watch night');
    line('lobby-title', feature.night.title);
    line('lobby-detail', (feature.night.lineup?.titles || []).join(', ') || '\u00a0');
    page.set('id', 'lobby-lineup', { hidden: false }).set('id', 'lobby-open', {
      hidden: !feature.night.canManage || !!feature.night.active,
    });
  } else if (initial.me.value.canCreateRooms === false) line('lobby-detail', 'You can join here once a room opens.');
  if (feature.room || feature.night) page.set('id', 'lobby-create', { class: 'quiet lobby-glass' });
  if (feature.next) {
    page.set('id', 'lobby-next', { hidden: false });
    page.content('id', 'lobby-next-title', escapeText(feature.next.title)).content('id', 'lobby-next-when', '&nbsp;');
  }
  const home = initial.me.value.defaultRoomId;
  if (!home) page.content('id', 'lobby-create', svgMarkup('plus') + '<span>New room</span>');
  else {
    const name = inSentence(rooms.find(room => room.id === home)?.name);
    page.content('class', 'queue-empty-text', escapeText('Join ' + name + ' to see what’s next.'));
  }
  if (!events.length) return;
  const rows = byStart(events)
    .slice(0, 3)
    .map(
      event =>
        '<div class="night-row"><span class="night-date"><span></span><b></b></span><span class="night-copy"><strong>' +
        escapeText(event.title) +
        '</strong><span class="night-info">&nbsp;</span></span></div>',
    );
  page
    .set('id', 'lobby-events-empty', { hidden: true })
    .content('id', 'lobby-event-list', rows.join(''))
    .set('id', 'lobby-events-more', { hidden: events.length <= 3 });
}

/**
 * The sign-in screen as web/watch/session.js will draw it, so signed-out visits never flash the
 * empty stage and panels before the script runs.
 */
function paintSignIn(page, initial, returnTo) {
  if (returnTo) {
    const query = '?return=' + encodeURIComponent(returnTo);
    page
      .set('class', 'provider-button discord-button', { href: '/auth/discord' + query })
      .set('id', 'plex-login', { href: '/auth/plex' + query });
  }
  page
    .set('id', 'watch-body', { class: 'outside-room idle-player' })
    .set('id', 'auth-loading', { hidden: true })
    .set('id', 'welcome', { hidden: false })
    .set('id', 'empty-hint', { hidden: true });
  const config = initial.config || {};
  if (!config.access || !initial.admission) {
    page.set('id', 'plex-login', { hidden: !config.unifiedAccounts || !config.plexSignIn });
    return;
  }
  const access = config.access;
  const admission = initial.admission;
  const jellyfin = !admission.activityOnly ? access.jellyfin || [] : [];
  const signIns = access.discord !== false || !!config.plexSignIn || !!access.accounts || jellyfin.length;
  page
    .content(
      'id',
      'empty-title',
      escapeText(
        admission.activityOnly
          ? 'Discord Activity only'
          : admission.identity
            ? 'This account can’t join'
            : access.password && !signIns
              ? 'Enter uburoom'
              : 'Sign in to join',
      ),
    )
    .content(
      'id',
      'entry-status',
      escapeText(
        admission.activityOnly
          ? 'Open uburoom through Discord Activity. Browser playback is disabled.'
          : admission.identity
            ? 'Your account does not meet this server’s entry requirements.' +
              (access.discord !== false || config.plexSignIn
                ? ' Check your Discord membership or Plex server access.'
                : '') +
              (access.password ? ' You can also enter with the server password.' : '')
            : access.password && !signIns
              ? 'Enter this server’s password to continue.'
              : access.password
                ? 'Sign in, or enter with the server password.'
                : 'Sign in to join this server.',
      ),
    )
    .set('class', 'provider-button discord-button', { hidden: access.discord === false || !!admission.activityOnly })
    .set('id', 'plex-login', { hidden: !config.plexSignIn || (!!admission.activityOnly && !admission.identity) })
    .set('id', 'account-sign-in-open', { hidden: !access.accounts || !!admission.activityOnly })
    .set('id', 'entry-password-open', { hidden: !access.password || !!admission.activityOnly })
    .set('id', 'entry-recheck', { hidden: !admission.identity })
    .set('id', 'invite-code-form', { hidden: !!admission.activityOnly });
  if (jellyfin.length) {
    const buttons = jellyfin
      .map(
        source =>
          '<button type="button" class="provider-button quiet" data-jellyfin-entry="" aria-expanded="false" aria-controls="jellyfin-sign-in">' +
          '<img src="/assets/jellyfin-icon.svg" alt="" width="24" height="24">' +
          escapeText('Sign in with Jellyfin' + (jellyfin.length > 1 ? ' (' + source.name + ')' : '')) +
          '</button>',
      )
      .join('');
    page.before('id', 'account-sign-in-open', buttons);
  }
  if (admission.identity && admission.pendingIdentity?.name) {
    const label = escapeText(admission.pendingIdentity.name + (config.demo ? ' · local demo' : ''));
    page
      .set('id', 'identity', {
        'aria-label': label + ' · Account settings',
        disabled: !config.unifiedAccounts,
      })
      .content('id', 'identity-name', label);
  }
}

// Link previews read the first response without running the app. Use the configured origin and
// the room's current code, never a request header or a signed-in viewer's room list.
function paintInviteCard(page, config, invite) {
  const card = inviteCard(config.watchUrl, invite);
  const title = escapeText(card.title),
    description = escapeText(card.description),
    image = escapeText(card.picture.url),
    alt = escapeText(card.picture.alt);
  const tags = [
    '<meta name="robots" content="noindex, nofollow" />',
    `<meta name="description" content="${description}" />`,
    '<meta property="og:site_name" content="uburoom" />',
    '<meta property="og:type" content="website" />',
    ...(card.link ? [`<meta property="og:url" content="${escapeText(card.link)}" />`] : []),
    `<meta property="og:title" content="${title}" />`,
    `<meta property="og:description" content="${description}" />`,
    `<meta property="og:image" content="${image}" />`,
    `<meta property="og:image:type" content="${card.picture.type}" />`,
    `<meta property="og:image:alt" content="${alt}" />`,
    `<meta name="twitter:card" content="${card.picture.wide ? 'summary_large_image' : 'summary'}" />`,
    `<meta name="twitter:title" content="${title}" />`,
    `<meta name="twitter:description" content="${description}" />`,
    `<meta name="twitter:image" content="${image}" />`,
    `<meta name="twitter:image:alt" content="${alt}" />`,
    ...(card.discord ? [`<script id="discord:component-embed" type="application/json">${card.discord}</script>`] : []),
  ];
  // theme.js applies the viewer's own theme color as the page loads.
  page.set('name', 'theme-color', { content: '#ff9954' }).before('name', 'theme-color', tags.join('\n    ') + '\n    ');
}

// Personalized HTML is sent with no-store. JSON remains inert, and every value
// used in the initial visible room rows is escaped independently of that JSON.
function watchPage(source, initial, scrollbarStyleNonce, returnTo, invite) {
  const page = template(source).replace('id', 'icon-sprite', spriteMarkup());
  if (initial.inviteCode) paintInviteCard(page, initial.config, invite);
  // The nonce is a server-generated base64 token (no user input).
  if (scrollbarStyleNonce) page.set('src', '/watch.js', { 'data-os-style-nonce': scrollbarStyleNonce });
  if (initial.me?.status === 200 && initial.rooms?.status === 200) {
    const me = initial.me.value;
    page.set('id', 'library-content', { 'aria-busy': 'true' });
    if (initial.lobby || initial.targetRoom) {
      // The authenticated page starts on Nights or Room on narrow screens.
      const panel = initial.lobby ? 'nights-panel' : 'options-panel';
      page
        .set('id', panel, { class: 'options-panel ' + (initial.lobby ? 'nights-panel ' : '') + 'below-video card' })
        .set('id', 'library-panel', { class: 'library-panel below-video card section-tab-inactive' })
        .set('id', 'section-tab-room', { 'aria-selected': 'true', tabindex: '0' })
        .set('id', 'section-tab-media', { 'aria-selected': 'false', tabindex: '-1' });
    }
    page.set('id', 'queue-empty-browse', { disabled: false });
    if (me.name) {
      const label = escapeText(me.name + (initial.config?.demo ? ' · local demo' : ''));
      page
        .set('id', 'identity', {
          'aria-label': label + ' · Account settings',
          disabled: !initial.config?.unifiedAccounts,
        })
        .content('id', 'identity-name', label);
    }
    if (me.adminEligible ?? me.owner) {
      const checked = Boolean(me.adminMode);
      page
        .set('id', 'account-admin-mode', { hidden: false })
        .set('id', 'admin-mode', {
          'aria-checked': String(checked),
          checked,
        })
        .set('id', 'identity-admin-badge', { hidden: !checked });
    }
    if (me.serverOperator === true) {
      page.set('id', 'server-settings-open', { hidden: false });
    }
    if (me.durableRooms && !me.guestRoomId && me.canCreateRooms !== false) {
      page.set('id', 'lobby-saved', { hidden: false }).set('id', 'saved', { hidden: false });
    }
    if (me.canCreateRooms === false) {
      page.set('id', 'lobby-create', { hidden: true }).set('id', 'create', { hidden: true });
    }
    if (initial.events?.status === 200 && initial.events.value?.canSchedule) {
      page.set('id', 'lobby-schedule', { hidden: false });
    }
    if (initial.library?.status === 200) {
      const lib = initial.library.value;
      // The same cards the page renders itself (web/watch-library.js homeCard), so nothing moves when it takes over.
      const homeCard = (card, attributes, extra = '') => {
        const title = escapeText(card.title);
        const source = card.source
          ? '<span class="library-home-source">' +
            (card.source.logo
              ? '<img src="' +
                card.source.logo +
                '" alt="' +
                escapeText(card.source.label) +
                '" width="16" height="16">'
              : '') +
            '<span>' +
            escapeText(card.source.text) +
            '</span></span>'
          : '';
        return (
          '<div class="library-home-item"><button type="button" class="library-home-card" aria-label="' +
          title +
          '" title="' +
          title +
          '" ' +
          attributes +
          '><span class="library-home-icon">' +
          svgMarkup(card.icon) +
          '</span><span class="library-home-text"><span class="library-home-title">' +
          title +
          '</span>' +
          source +
          '</span></button>' +
          extra +
          '</div>'
        );
      };
      const cards = homeCards(lib.items || []).map(card => {
        const id = escapeText(card.id),
          more = escapeText(card.title + ' collections');
        return homeCard(
          card,
          'data-section="' + id + '" data-tab="library"',
          card.collections
            ? '<button type="button" class="library-home-collections" aria-label="' +
                more +
                '" title="' +
                more +
                '" data-section="' +
                id +
                '" data-tab="collections">' +
                svgMarkup('layout-grid') +
                '<span>Collections</span></button>'
            : '',
        );
      });
      if (initial.config?.downloads?.enabled && !me.guestRoomId)
        cards.push(homeCard(DOWNLOADS_CARD, 'data-downloads=""'));
      if (lib.testVideo && me.adminMode) cards.push(homeCard(SYNC_CARD, 'data-action="play" data-play="demo"'));
      page.content('id', 'library-content', '<div class="library-landing">' + cards.join('') + '</div>');
    }
    if (initial.lobby) {
      paintLobby(page, initial);
    } else if (initial.targetRoom?.name) {
      const roomName = escapeText(initial.targetRoom.name);
      const media = initial.targetRoom.media;
      page
        .set('id', 'watch-body', { 'data-entering-room': 'true' })
        .set('id', 'auth-overlay', { hidden: true })
        .content('id', 'options-title', roomName)
        .set('id', 'current-room', { hidden: false })
        .set('id', 'close-room', { hidden: false, disabled: true });
      if (media?.title) {
        page
          .set('id', 'watch-body', { class: '' })
          .set('id', 'empty-stage', { hidden: true })
          .content('id', 'title', escapeText(media.title))
          .content('id', 'details', escapeText(media.subtitle || ''))
          .set('class', 'queue-empty-title', { hidden: true })
          .set('class', 'queue-empty-text', { hidden: true });
      } else {
        page
          .set('id', 'watch-body', { class: 'idle-player' })
          .content('id', 'empty-title', roomName)
          .content('id', 'empty-hint', '');
      }
    }
  } else if (
    !initial.offlineShell &&
    !initial.inviteCode &&
    ((initial.config?.access && initial.admission && !initial.admission.admitted) ||
      (!initial.config?.access && initial.me?.status === 401))
  ) {
    paintSignIn(page, initial, returnTo);
  }
  const data = JSON.stringify(initial).replace(
    /[<>&\u2028\u2029]/g,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
  );
  return page
    .before('src', '/watch.js', '<script id="watch-bootstrap" type="application/json">' + data + '</script>')
    .toString();
}

module.exports = { watchPage };
