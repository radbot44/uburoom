/* Library UX against synthetic Plex data in Chrome and Firefox (--browsers=chrome,firefox); no private media or accounts. */
'use strict';
const { validateSources } = require('../server/sources');
const { EVIDENCE } = require('./lib/evidence');
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict');
const { createApp } = require('../server/app'),
  { accountFixture } = require('./account-fixture'),
  { act } = require('./lib/ui-fixture'),
  { playbackBrowser } = require('./lib/playback-browser');
const root = path.resolve(__dirname, '..'),
  pause = ms => new Promise(r => setTimeout(r, ms));
const TOOLS_SLIDE = 300; // .library-tools transitions transform over 0.2s
async function main(name) {
  // The isolated account demo: fixture Discord and Plex accounts, never private configuration.
  const fixture = accountFixture();
  const config = {
    cert: fs.readFileSync(path.join(root, 'certs/server-cert.pem')),
    key: fs.readFileSync(path.join(root, 'certs/server-key.pem')),
    publicUrl: 'https://localhost:6768',
    ownerId: fixture.subjects.host,
    guildId: 'demo-guild',
    channels: ['demo-commands'],
    demo: true,
    unifiedAccounts: true,
    demoSubjects: fixture.subjects,
    sources: validateSources([
      { id: 'plex', type: 'plex', url: 'http://127.0.0.1:32400', token: 'synthetic-fixture-only' },
      { id: 'cabin', type: 'plex', name: 'Cabin Plex', url: 'http://cabin.invalid:32400', token: 'fixture-cabin' },
    ]),
  };
  let failNext;
  let failCabinSearch = false;
  let historySearchReads = 0;
  let shelfReads = 0;
  let newShelfItem = false;
  const artworkReads = [];
  const movies = Array.from({ length: 250 }, (_, i) => ({
    ratingKey: String(i + 1),
    type: 'movie',
    title:
      i < 2
        ? 'A Sample Movie'
        : i === 2
          ? 'A Movie with a Longer Title to Check Wrapping'
          : i === 249
            ? 'Needle beyond the first two hundred'
            : 'Sample Movie ' + String(i + 1).padStart(3, '0'),
    year: i % 2 ? 2023 : 2020,
    duration: 7200000,
    editionTitle: i === 0 ? 'Theatrical Cut' : i === 1 ? 'The Final Cut' : undefined,
    Genre: [{ id: 5, tag: 'Sci-Fi' }],
    contentRating: 'PG-13',
    summary: 'A synthetic movie synopsis for checking the library design.',
    thumb: `/library/metadata/${i + 1}/thumb/123`,
    Director: [{ tag: 'Sample director' }],
    Role: [{ tag: 'Sample actor' }],
  }));
  const cabinMovie = {
    ...movies[0],
    title: 'Cabin Feature',
    duration: 60000,
    librarySectionID: 1,
    thumb: '/library/metadata/1/thumb/456',
    addedAt: 1700000001,
  };
  const show = {
    ratingKey: '10000',
    type: 'show',
    title: 'A Sample Show',
    year: 2020,
    childCount: 2,
    thumb: '/library/metadata/10000/thumb/123',
    summary: 'A synthetic television show.',
  };
  const seasons = [1, 2].map(i => ({
    ratingKey: String(10000 + i),
    type: 'season',
    title: 'Season ' + i,
    index: i,
    leafCount: 2,
    parentRatingKey: '10000',
    parentTitle: show.title,
    thumb: `/library/metadata/${10000 + i}/thumb/123`,
  }));
  const episodes = [1, 2].map(i => ({
    ratingKey: String(10100 + i),
    type: 'episode',
    title: 'Episode title ' + i,
    index: i,
    parentIndex: 1,
    parentRatingKey: '10001',
    parentTitle: 'Season 1',
    grandparentRatingKey: '10000',
    grandparentTitle: show.title,
    year: 2020,
    duration: 1800000,
    summary: 'Episode description, kept short enough to scan in a compact row.',
    thumb: `/library/metadata/${10100 + i}/thumb/123`,
    grandparentThumb: show.thumb,
  }));
  for (const episode of episodes)
    Object.assign(episode, {
      contentRating: 'TV-14',
      Genre: [
        { id: 5, tag: 'Comedy' },
        { id: 6, tag: 'Drama' },
      ],
      Director: [{ tag: 'Sample director' }],
      Role: [
        'Sample actor one',
        'Sample actor two',
        'Sample actor three',
        'Sample actor four',
        'Sample actor five',
        'Sample actor six',
        'Sample actor seven',
        'Sample actor eight',
      ].map(tag => ({ tag })),
      rating: 7.9,
      ratingImage: 'themoviedb://image',
      Media: [
        {
          videoResolution: '1080',
          videoCodec: 'h264',
          bitrate: 8000,
          audioCodec: 'aac',
          audioChannels: 2,
          container: 'mkv',
        },
      ],
    });
  const collection = {
    ratingKey: '9000',
    type: 'collection',
    title: 'Sample collection',
    childCount: 250,
    thumb: '/library/collections/9000/thumb/123',
    summary: 'A collection with a defined order.',
  };
  const solo = {
    ...show,
    ratingKey: '11000',
    title: 'B Single Season Show',
    childCount: 1,
    thumb: '/library/metadata/11000/thumb/123',
  };
  const soloSeason = {
    ...seasons[0],
    ratingKey: '11001',
    parentRatingKey: '11000',
    parentTitle: solo.title,
    thumb: '/library/metadata/11001/thumb/123',
  };
  const soloEpisodes = episodes.map((x, i) => ({
    ...x,
    ratingKey: String(11101 + i),
    grandparentRatingKey: '11000',
    grandparentTitle: solo.title,
    parentRatingKey: '11001',
    grandparentThumb: solo.thumb,
  }));
  const all = [...movies, show, solo, ...seasons, ...episodes, soloSeason, ...soloEpisodes, collection];
  // The fake Plex server, injected the supported way: the Plex client wraps it like real fetch.
  const plexFetch = async (input, options) => {
    const url = new URL(input),
      p = url.pathname,
      query = url.searchParams;
    if (p === '/photo/:/transcode') {
      artworkReads.push(query.get('url'));
      return new Response(
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          'base64',
        ),
        { headers: { 'Content-Type': 'image/png' } },
      );
    }
    if (url.hostname === 'cabin.invalid') {
      let data = {};
      if (p === '/' || p === '/identity') data = { machineIdentifier: 'cabin-fixture' };
      else if (p === '/library/sections') data = { Directory: [{ key: '1', type: 'movie', title: 'Cabin Films' }] };
      else if (p === '/library/sections/1/genre') data = { Directory: [{ key: '8', title: 'Cabin genre' }] };
      else if (p === '/library/sections/1/all' || p === '/library/metadata/1') {
        if (failCabinSearch && query.get('title') === 'History fixture') {
          historySearchReads++;
          return new Response('', { status: 503 });
        }
        if (query.get('title') === 'History fixture') {
          historySearchReads++;
          return Response.json({ MediaContainer: { totalSize: 0, Metadata: [] } });
        }
        data = { Metadata: [cabinMovie], size: 1, totalSize: 1 };
      } else if (p === '/library/recentlyAdded') data = { Metadata: newShelfItem ? [cabinMovie] : [] };
      return Response.json({ MediaContainer: data });
    }
    // plex.tv sign-in and account checks belong to the account fixture; the library is this server.
    if (url.origin !== new URL(config.sources[0].url).origin) return fixture.fetch(input, options);
    // The server root names the machine; the server pins it as this provider's identity.
    if (p === '/') return new Response(JSON.stringify({ MediaContainer: { machineIdentifier: 'library-fixture' } }));
    if (failNext?.(p, query)) {
      failNext = undefined;
      return new Response('fixture failure', { status: 503 });
    }
    let data;
    if (p === '/library/sections')
      data = {
        Directory: [
          { key: '1', type: 'movie', title: 'Movies' },
          { key: '2', type: 'show', title: 'TV Shows' },
        ],
      };
    else if (p === '/library/recentlyAdded') {
      data = { Metadata: movies.slice(0, 20).map((item, index) => ({ ...item, addedAt: 1700000000 - index })) };
    } else if (p === '/library/onDeck')
      data = { Metadata: movies.slice(0, 8).map(item => ({ ...item, viewOffset: 1200000 })) };
    else if (p.endsWith('/genre')) data = { Directory: [{ key: '5', title: 'Sci-Fi' }] };
    else if (p.endsWith('/year'))
      data = {
        Directory: [
          { key: '2020', title: '2020' },
          { key: '2023', title: '2023' },
        ],
      };
    else if (p.endsWith('/collections')) data = { Metadata: [collection], totalSize: 1 };
    else if (p.endsWith('/all') || p.endsWith('/children')) {
      if (p === '/library/sections/1/all' && query.get('title') === 'History fixture') {
        historySearchReads++;
        return Response.json({
          MediaContainer: {
            totalSize: 60,
            Metadata: movies.slice(0, 3),
          },
        });
      }
      let rows =
        p === '/library/collections/9000/children'
          ? [...movies].reverse()
          : p === '/library/metadata/10000/children'
            ? seasons
            : p === '/library/metadata/10001/children' || p === '/library/metadata/10002/children'
              ? episodes
              : p === '/library/metadata/11000/children'
                ? [soloSeason]
                : p === '/library/metadata/11001/children'
                  ? soloEpisodes
                  : p.includes('/sections/2/')
                    ? [show, solo]
                    : movies;
      if (query.get('title')) rows = rows.filter(x => x.title.toLowerCase().includes(query.get('title').toLowerCase()));
      if (query.get('year')) rows = rows.filter(x => String(x.year) === query.get('year'));
      if (query.get('sort')) {
        const [field, order] = query.get('sort').split(':');
        rows = [...rows].sort((a, b) => {
          const result = field === 'titleSort' ? a.title.localeCompare(b.title) : (a[field] || 0) - (b[field] || 0);
          return order === 'desc' ? -result : result;
        });
      }
      const start = Number(query.get('X-Plex-Container-Start') || 0),
        size = Number(query.get('X-Plex-Container-Size') || 120);
      data = { Metadata: rows.slice(start, start + size), totalSize: rows.length };
    } else {
      const ids = p.split('/').at(-1).split(',');
      data = { Metadata: all.filter(x => ids.includes(x.ratingKey)) };
    }
    return new Response(JSON.stringify({ MediaContainer: data }));
  };
  const app = createApp(config, { plexFetch, oauthFetch: fixture.discordFetch, plexDemo: fixture });
  const readShelves = app.watch.providers.shelves.bind(app.watch.providers);
  app.watch.providers.shelves = async (...args) => {
    shelfReads++;
    return readShelves(...args);
  };
  app.watch.providers.primary.root.prepare = async id => ({
    ...app.watch.demoMedia,
    id,
    serverId: 'library-fixture',
    title: all.find(x => x.ratingKey === id)?.title || 'Fixture',
    subtitle: all.find(x => x.ratingKey === id)?.editionTitle || '',
    kind: 'demo',
  });
  app.access.connect({
    refresh: async () => true,
    isMember: () => true,
    voiceChannel: () => 'call',
    validVoiceChannel: () => true,
    options: () => ({ available: true }),
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  config.publicUrl = `https://localhost:${app.server.address().port}`;
  let browser, context;
  try {
    browser = await playbackBrowser(name);
    const evaluate = (page, expression) => browser.evaluate(page, expression);
    const until = (page, expression, label) => browser.until(page, expression, label, 15000);
    context = await browser.page(config.publicUrl + '/?demo=host');
    await browser.viewport(context, 1360, 1200);
    await browser.activate(context);
    // Creating a room needs the room connection, not just the sign-in.
    await until(context, '!!me && transport?.ready', 'demo login and room connection');
    await evaluate(context, 'document.getElementById("create").click()');
    await until(context, 'document.getElementById("room-dialog").open', 'room chooser');
    await evaluate(context, 'document.getElementById("room-create").click()');
    await until(context, 'document.querySelectorAll(".library-home-card").length===3', 'Libraries home');
    // Phone layouts show one section at a time (Room first in a saved room); these checks browse Media.
    await evaluate(context, act.selectSection('media'));
    await until(
      context,
      'getComputedStyle(document.querySelector(".library-home-card")).visibility === "visible"',
      'Media Home becomes usable after the first catalog read',
    );
    assert.equal(
      await evaluate(context, 'document.querySelectorAll(".library-shelf-row.poster .library-tile").length'),
      20,
      'Home reveals the library cards with the available shelves already above them',
    );
    await until(
      context,
      'document.querySelectorAll(".library-shelf-row.poster .library-tile").length===20',
      'Recently added',
    );
    await evaluate(context, 'document.querySelector(".library-shelf-row.poster").scrollIntoView({block:"center"})');
    await until(
      context,
      'document.querySelector(".library-shelf-row.poster .library-tile:first-child .library-art.loaded")',
      'Recently added loads artwork on multi-source Home',
    );
    await evaluate(
      context,
      `(()=>{
      const row=document.querySelector('.library-shelf-row.poster');
      row.scrollLeft=300;
      const focus=row.querySelectorAll('.library-title')[3];
      focus.focus({preventScroll:true});
      window.shelfCheck={row,focus,left:row.scrollLeft,tile:row.children[3],identities:0};
      const onMessage=transport.onMessage;
      transport.onMessage=message=>{
        const result=onMessage(message);
        if (message.type==='lobby') window.shelfCheck.identities++;
        return result;
      };
    })()`,
    );
    app.watch.changed(undefined, { lobby: true });
    await until(context, 'window.shelfCheck.identities>0', 'Account refresh');
    const stableShelf = `(()=>{const s=window.shelfCheck;return s.row===document.querySelector('.library-shelf-row.poster') && s.tile===s.row.children[3] && Math.abs(s.row.scrollLeft-s.left)<1 && document.activeElement===s.focus})()`;
    assert.equal(await evaluate(context, stableShelf), true, 'Account refresh preserves shelf nodes, focus and scroll');
    const reads = shelfReads;
    await evaluate(context, 'window.shelfClock=Date.now;Date.now=()=>window.shelfClock()+61000');
    app.watch.changed(undefined, { lobby: true });
    await until(context, 'window.shelfCheck.identities>1', 'Stale shelf refresh');
    for (let i = 0; i < 100 && shelfReads === reads; i++) await pause(20);
    assert.ok(shelfReads > reads, 'Stale shelves fetch fresh data');
    await pause(200);
    await evaluate(context, 'Date.now=window.shelfClock');
    assert.equal(
      await evaluate(context, stableShelf),
      true,
      'Unchanged fetched data preserves tiles, focus and scroll',
    );
    await evaluate(
      context,
      `window.shelfCheck.anchorLeft=window.shelfCheck.tile.getBoundingClientRect().left;Date.now=()=>window.shelfClock()+122000`,
    );
    newShelfItem = true;
    // The browser clock advance expires its shelf data; expire the fixture's upstream response too.
    const cabin = app.watch.providers.list.find(provider => provider.id === 'cabin');
    cabin.root.catalogCache.delete('/library/recentlyAdded?X-Plex-Container-Start=0&X-Plex-Container-Size=20');
    app.watch.changed(undefined, { lobby: true });
    await until(
      context,
      'window.shelfCheck.row.children[0].dataset.item===window.shelfCheck.row.children[1].dataset.item',
      'New title from another server',
    );
    await evaluate(context, 'Date.now=window.shelfClock');
    assert.equal(
      await evaluate(
        context,
        `(()=>{const s=window.shelfCheck;return s.row.children.length===20 && s.row.children[4]===s.tile && document.activeElement===s.focus && Math.abs(s.tile.getBoundingClientRect().left-s.anchorLeft)<1})()`,
      ),
      true,
      'New arrivals preserve the visible title, unchanged focus and separate server identities',
    );
    await evaluate(context, 'document.querySelector(".library-shelf-row.poster").scrollLeft=0');
    await until(
      context,
      `(()=>{const [cabin,main]=document.querySelector('.library-shelf-row.poster').children;
      const added=cabin.querySelector('.library-art.loaded img'), original=main.querySelector('.library-art.loaded img');
      return added && original && added.src!==original.src;})()`,
      'Recently added loads distinct posters for matching item IDs on different servers',
    );
    assert.ok(artworkReads.includes(movies[0].thumb) && artworkReads.includes(cabinMovie.thumb));
    await evaluate(
      context,
      `(()=>{
      const row=document.querySelector('.library-shelf-row.poster');
      row.scrollLeft=0;
      row.parentNode.querySelector('.next').click();
    })()`,
    );
    await until(context, 'document.querySelector(".library-shelf-row.poster").scrollLeft>300', 'Shelf right arrow');
    await evaluate(context, 'document.querySelector(".library-shelf-row.poster").scrollLeft=100000');
    await until(
      context,
      'document.querySelector(".library-shelf-row.poster").parentNode.dataset.right==="false"',
      'Shelf end',
    );
    await evaluate(
      context,
      'document.querySelector(".library-shelf-row.poster").parentNode.querySelector(".previous").click()',
    );
    await until(
      context,
      'document.querySelector(".library-shelf-row.poster").parentNode.dataset.right==="true"',
      'Shelf left arrow',
    );
    await evaluate(context, 'document.querySelector(".library-shelf-row.poster").focus()');
    await browser.key(context, 'Home');
    await until(context, 'document.querySelector(".library-shelf-row.poster").scrollLeft===0', 'Shelf keyboard Home');
    await browser.key(context, 'ArrowRight');
    await until(context, 'document.querySelector(".library-shelf-row.poster").scrollLeft>100', 'Shelf keyboard Right');
    for (const width of [1360, 390]) {
      await browser.viewport(context, width, 1200);
      // The viewport command can finish before the resize handler moves the
      // focused shelf into the single-column Media panel.
      await until(
        context,
        'innerWidth===' +
          width +
          ' && document.body.dataset.layout===' +
          JSON.stringify(width === 390 ? 'phone' : 'wide'),
        'Shelf layout at ' + width,
      );
      await evaluate(
        context,
        "document.getElementById('library-panel').scrollIntoView({block:'start'});document.querySelector('.library-shelf-row.poster').scrollLeft=0",
      );
      assert.equal(
        await evaluate(
          context,
          "(()=>{const row=document.querySelector('.library-shelf-row.poster');return getComputedStyle(row).scrollbarWidth==='none' && document.documentElement.scrollWidth<=innerWidth+1})()",
        ),
        true,
        'Shelves hide scrollbars and fit the viewport',
      );
    }
    await browser.viewport(context, 1360, 1200);
    assert.equal(await evaluate(context, '!!document.getElementById("library-select")'), false);
    await until(context, '!!selected && location.pathname !== "/lobby"', 'room address');
    const roomPath = await evaluate(context, 'location.pathname');
    await evaluate(context, 'history.back()');
    await pause(200);
    assert.equal(
      await evaluate(
        context,
        'location.pathname===' +
          JSON.stringify(roomPath) +
          ' && !!selected && !document.querySelector(".library-landing").hidden',
      ),
      true,
      'Browser Back at Home stays on the room page',
    );
    await evaluate(context, 'document.querySelector(".library-home-card[data-tab=library]").click()');
    await until(context, 'document.querySelectorAll(".library-tile").length===48', 'first library page');
    assert.equal(
      await evaluate(context, 'document.querySelectorAll(".library-shelf-row .library-tile").length'),
      0,
      'Leaving Home releases its tiles',
    );
    await evaluate(context, 'history.back()');
    await until(context, '!document.querySelector(".library-landing").hidden', 'browser Back to Home');
    await evaluate(context, 'history.forward()');
    await until(
      context,
      '!document.querySelector(".library").hidden && document.querySelectorAll(".library-tile").length===48',
      'browser Forward to library',
    );
    await evaluate(context, 'document.getElementById("library-back").click()');
    await until(context, '!document.querySelector(".library-landing").hidden', 'arrow Back to Home');
    await evaluate(context, 'document.getElementById("library-forward").click()');
    await until(context, '!document.querySelector(".library").hidden', 'arrow Forward to library');
    await evaluate(context, 'document.getElementById("library-panel").scrollIntoView()');
    await until(context, 'document.querySelector(".library-art.loaded")', 'authenticated blob artwork');
    // Keyboard navigation on segmented view switch + library choice focus survival across rerender.
    await evaluate(context, 'document.querySelector(".library-views [data-view=cards]").focus()');
    await browser.key(context, 'ArrowRight');
    assert.equal(await evaluate(context, 'document.activeElement.dataset.view'), 'list');
    assert.equal(
      await evaluate(context, 'document.querySelector(".library-views [aria-pressed=true]").dataset.view'),
      'cards',
      'Arrow focus does not select',
    );
    await browser.key(context, 'Enter');
    assert.equal(
      await evaluate(context, 'document.querySelector(".library-views [aria-pressed=true]").dataset.view'),
      'list',
    );
    const libraryChoices = await evaluate(
      context,
      '[...document.querySelectorAll(".library-choices .library-choice:not(.library-more)")].map(b=>[b.dataset.section,b.textContent])',
    );
    assert.ok(libraryChoices.length >= 2);
    await evaluate(context, 'document.querySelector(".library-choices button:first-child").focus()');
    await browser.key(context, 'Tab');
    assert.equal(await evaluate(context, 'document.activeElement.dataset.section'), libraryChoices[1][0]);
    assert.equal(
      await evaluate(context, 'document.querySelector(".library-choices [aria-current=page]").dataset.section'),
      libraryChoices[0][0],
      'Moving focus between libraries does not navigate',
    );
    await browser.key(context, 'Enter');
    await until(
      context,
      'document.querySelector(".library-choices button:nth-child(2)[aria-current=page]")',
      'Choose second library',
    );
    assert.equal(
      await evaluate(context, 'document.activeElement.dataset.section'),
      libraryChoices[1][0],
      'Focused library choice survives rerender',
    );
    // Restoring the movie grid can expose its sentinel before the explicit scroll.
    // Fail the second movie page even if the first request comes from that observer.
    failNext = (path, query) => path === '/library/sections/1/all' && query.get('X-Plex-Container-Start') === '48';
    await evaluate(
      context,
      'document.querySelector(".library-choices button:first-child").click();document.querySelector(".library-views [data-view=cards]").click()',
    );
    await until(
      context,
      'document.querySelector(".library-choices button:first-child[aria-current=page]") && document.querySelectorAll(".library-tile").length>=48',
      'Return to first library',
    );
    assert.equal(
      await evaluate(
        context,
        'document.querySelector("[data-item=\\\"1\\\"] .library-meta").textContent.includes("Theatrical Cut")',
      ),
      true,
    );
    await evaluate(context, 'document.querySelector(".library-sentinel").scrollIntoView({block:"end"})');
    await until(
      context,
      'document.getElementById("library-note").classList.contains("library-error")',
      'next-page error',
    );
    await pause(400);
    assert.equal(
      await evaluate(context, 'document.querySelectorAll(".library-tile").length'),
      48,
      'Failed page keeps existing items and waits for Retry',
    );
    await evaluate(context, 'document.querySelector(".library-footer button").click()');
    await until(
      context,
      'document.querySelectorAll(".library-tile").length>=96',
      'automatically load next page after Retry',
    );
    // Keep the room open when its host leaves so the active-room chooser can join it again.
    const keptRoom = await evaluate(context, 'selected');
    const keeper = await browser.page(config.publicUrl + '/?demo=guest');
    await until(keeper, '!!me && transport?.ready', 'Second viewer signs in');
    await evaluate(keeper, `selectRoom(${JSON.stringify(keptRoom)})`);
    await until(keeper, '!!selected && !!state', 'Second viewer keeps the room open');
    await browser.activate(context);
    await evaluate(
      context,
      `(()=>{
        window.scrollTo(0, document.querySelectorAll('.library-tile')[24].getBoundingClientRect().top + scrollY);
        const tile=document.querySelector('.library-tile'), input=document.querySelector('[aria-label="Search this library"]');
        input.focus({preventScroll:true});
        input.value='Draft search';
        window.mediaBeforeLeave={tile,input,top:scrollY,id:selected,queue:tile.querySelector('[data-queue-item]')};
        document.getElementById('close-room').click();
      })()`,
    );
    await until(context, '!selected && location.pathname==="/"', 'Leave while scrolled in a catalog');
    const sameCatalog = `(()=>{const {tile,input,top}=window.mediaBeforeLeave;
      return tile===document.querySelector('.library-tile') && input.value==='Draft search' && Math.abs(scrollY-top)<2;})()`;
    assert.equal(await evaluate(context, sameCatalog), true, 'Leaving preserves the catalog DOM, draft and scroll');
    assert.equal(
      await evaluate(
        context,
        'document.activeElement===window.mediaBeforeLeave.input && window.mediaBeforeLeave.queue.hidden',
      ),
      true,
      'Leaving keeps search focus and hides the room queue action',
    );
    await evaluate(context, 'document.getElementById("choose-room").click()');
    const rejoin = 'document.querySelector(`.rooms-menu:popover-open [data-room-id="${window.mediaBeforeLeave.id}"]`)';
    await until(context, rejoin, 'Previously joined room is available');
    await evaluate(context, rejoin + '.click()');
    await until(
      context,
      'selected===window.mediaBeforeLeave.id && !document.getElementById("room-dialog").open',
      'Rejoin while browsing',
    );
    assert.equal(await evaluate(context, sameCatalog), true, 'Joining preserves the catalog DOM, draft and scroll');
    assert.equal(
      await evaluate(context, '!window.mediaBeforeLeave.queue.hidden'),
      true,
      'Queue action returns in place',
    );
    await evaluate(keeper, 'document.getElementById("close-room").click()');
    await until(keeper, '!selected', 'Second viewer leaves');
    await evaluate(context, 'search.value="Needle";search.dispatchEvent(new Event("input"))');
    await until(
      context,
      'document.querySelectorAll(".library-tile").length===1 && document.querySelector(".library-title").textContent.includes("Needle")',
      'search beyond 200',
    );
    await evaluate(context, 'document.querySelector(".library-open").click()');
    await until(context, 'document.querySelector(".library-summary")', 'title details');
    await evaluate(context, 'history.back()');
    await until(context, 'document.querySelector(".library").hidden===false', 'back to the search results');
    assert.equal(await evaluate(context, 'search.value'), 'Needle');
    assert.equal(await evaluate(context, 'document.querySelectorAll(".library-tile").length'), 1);
    await evaluate(context, 'search.value="";search.dispatchEvent(new Event("input"))');
    await until(context, 'document.querySelectorAll(".library-tile").length===48', 'restore library');
    for (let i = 0; i < 5 && (await evaluate(context, 'document.querySelectorAll(".library-tile").length<250')); i++) {
      const before = await evaluate(context, 'document.querySelectorAll(".library-tile").length');
      await evaluate(context, 'document.querySelector(".library-sentinel").scrollIntoView({block:"end"})');
      await until(context, `document.querySelectorAll('.library-tile').length>${before}`, 'infinite scroll advances');
    }
    assert.equal(await evaluate(context, 'document.querySelectorAll(".library-tile").length'), 250);
    assert.equal(
      await evaluate(context, 'new Set([...document.querySelectorAll(".library-tile")].map(n=>n.dataset.item)).size'),
      250,
    );
    await evaluate(
      context,
      `globalThis.fixtureAnchor=()=>{const top=document.querySelector('.library-tools').getBoundingClientRect().bottom;const tile=[...document.querySelectorAll('.library-tile')].find(n=>n.getBoundingClientRect().bottom>top);return {id:tile.dataset.item,offset:tile.getBoundingClientRect().top-top,edge:top};};const tile=document.querySelectorAll('.library-tile')[220];document.getElementById('library-panel').scrollBy(0,tile.getBoundingClientRect().top-document.querySelector('.library-tools').getBoundingClientRect().bottom-12);`,
    );
    // The tool rows may tuck behind the header as the view restores its scroll position, so wait for them
    // to settle and keep the item where it was on screen, measured from the edge it was anchored below.
    await pause(TOOLS_SLIDE);
    for (const view of ['list', 'posters', 'cards']) {
      const anchor = JSON.parse(await evaluate(context, 'JSON.stringify(fixtureAnchor())'));
      await evaluate(context, `document.querySelector('.library-views [data-view="${view}"]').click()`);
      await pause(TOOLS_SLIDE);
      const offset = await evaluate(
        context,
        `document.querySelector('[data-item="${anchor.id}"]').getBoundingClientRect().top-${anchor.edge}`,
      );
      const height = await evaluate(
        context,
        `document.querySelector('[data-item="${anchor.id}"]').getBoundingClientRect().height`,
      );
      const expected = Math.max(anchor.offset, -Math.max(0, height - 44));
      assert.ok(
        Math.abs(offset - expected) < 2,
        `Keep ${anchor.id} visible at ${expected} after ${view}, got ${offset}`,
      );
    }
    const anchor = JSON.parse(await evaluate(context, 'JSON.stringify(fixtureAnchor())'));
    await evaluate(context, `document.querySelector('[data-item="${anchor.id}"] .library-open').click()`);
    await until(context, 'document.querySelector(".library-summary")', 'deep item details');
    // Details have no tool rows: they sit directly below the pinned Media header.
    assert.ok(
      await evaluate(
        context,
        '(()=>{const h=document.querySelector("#library-panel>.library-header").getBoundingClientRect(),o=document.querySelector(".library-overview").getBoundingClientRect().top;return document.querySelector(".library-tools").hidden && o>=h.bottom-1 && o-h.bottom<50})()',
      ),
      'Details appear directly below the header',
    );
    assert.ok(
      await evaluate(
        context,
        'Math.abs(document.querySelector("#library-panel>.library-header").getBoundingClientRect().top-Math.max(0,document.getElementById("library-panel").getBoundingClientRect().top))<2',
      ),
      'Details remain below the pinned library heading',
    );
    await evaluate(context, 'history.back()');
    await until(context, '!document.querySelector(".library").hidden', 'Browser Back from deep details');
    await pause(TOOLS_SLIDE);
    const restored = await evaluate(
      context,
      `document.querySelector('[data-item="${anchor.id}"]').getBoundingClientRect().top-${anchor.edge}`,
    );
    assert.ok(
      Math.abs(restored - anchor.offset) < 2,
      `Back restores deep item position: expected ${anchor.offset}, got ${restored}`,
    );
    await evaluate(context, 'history.forward()');
    await until(context, 'document.querySelector(".library-summary")', 'Browser Forward restores details');
    await evaluate(context, 'history.back()');
    await until(context, '!document.querySelector(".library").hidden', 'Browser Back restores library again');
    for (const view of ['list', 'posters', 'cards']) {
      await evaluate(context, `document.querySelector('.library-views [data-view="${view}"]').click()`);
      assert.equal(await evaluate(context, 'document.getElementById("library-content").dataset.view'), view);
    }
    await evaluate(
      context,
      'document.querySelector(".library-views [data-view=list]").click();document.querySelector(".library-tile").click()',
    );
    await until(
      context,
      'document.querySelector(".library-summary") && document.querySelector(".library").hidden',
      'Whole movie row opens details',
    );
    await evaluate(context, 'history.back()');
    await until(context, '!document.querySelector(".library").hidden', 'Back to list');
    await evaluate(context, 'document.querySelector(".library-tile .library-meta").click()');
    await until(context, 'document.querySelector(".library").hidden', 'Row metadata also opens details');
    await evaluate(context, 'history.back()');
    await until(context, '!document.querySelector(".library").hidden', 'Back to list again');
    await evaluate(context, 'document.querySelector(".library-views [data-view=cards]").click()');
    await evaluate(
      context,
      'document.getElementById("library-home").click();document.querySelector(".library-home-collections").click()',
    );
    await until(context, 'document.querySelector(".library-title")?.textContent==="Sample collection"', 'collections');
    await evaluate(context, 'document.querySelector(".library-open").click()');
    await until(context, 'document.querySelectorAll(".library-tile").length===48', 'collection members');
    assert.equal(
      await evaluate(context, 'document.querySelector(".library-title").textContent'),
      'Needle beyond the first two hundred',
    );
    await evaluate(context, 'search.value="A Sample Movie";search.dispatchEvent(new Event("input"))');
    await until(context, 'document.querySelectorAll(".library-tile").length===2', 'whole collection search');
    await evaluate(
      context,
      'document.getElementById("library-filters-toggle").click();const gs=document.querySelector(".library-filters select");gs.value="5";gs.dispatchEvent(new Event("change"))',
    );
    await until(
      context,
      'document.querySelector(".library-count").textContent==="2 items" && document.querySelector(".library-filter-chip")',
      'collection genre filter',
    );
    await evaluate(
      context,
      'document.getElementById("library-home").click();[...document.querySelectorAll(".library-home-card[data-tab=library]")].find(n=>n.dataset.section==="2").click()',
    );
    await until(context, 'document.querySelector(".library-title")?.textContent==="A Sample Show"', 'show library');
    await evaluate(context, 'document.querySelector(".library-open").click()');
    await until(context, 'document.querySelectorAll(".library-tile").length===2', 'seasons');
    await evaluate(context, 'search.value="Season 1";search.dispatchEvent(new Event("input"))');
    await until(
      context,
      'document.querySelectorAll(".library-tile").length===1 && document.querySelector(".library-title").textContent==="Season 1"',
      'Filtering a multi-season show does not skip the season',
    );
    assert.equal(await evaluate(context, 'document.querySelectorAll(".library-tile.episode").length'), 0);
    await evaluate(context, 'search.value="";search.dispatchEvent(new Event("input"))');
    await until(context, 'document.querySelectorAll(".library-tile").length===2', 'Restore seasons');
    await evaluate(context, 'document.querySelector(".library-open").click()');
    await until(context, 'document.querySelectorAll(".library-tile.episode").length===2', 'episode rows');
    assert.equal(
      await evaluate(
        context,
        'document.querySelector(".library-tile.episode .library-art").classList.contains("landscape")',
      ),
      true,
    );
    await evaluate(context, 'document.querySelector(".library-open").click()');
    await until(context, 'document.querySelector(".library-summary")', 'Episode details');
    assert.equal(
      await evaluate(
        context,
        '[...document.querySelectorAll(".library-detail-parent-link")].map(n=>n.textContent).join("|")',
      ),
      'A Sample Show|Season 1',
    );
    await until(
      context,
      'document.querySelectorAll(".library-detail-art .library-art.loaded").length===1 && document.querySelector(".library-facts")',
      'Episode scene artwork, with full details',
    );
    assert.ok(
      artworkReads.includes('/library/metadata/10101/thumb/123'),
      'Episode details use the scene artwork source',
    );
    assert.equal(
      await evaluate(context, 'document.querySelectorAll(".library-detail-art .library-art").length'),
      1,
      'Episode details have no show poster',
    );
    assert.equal(
      await evaluate(context, 'document.querySelector(".library-detail-art .landscape img").dataset.kind'),
      'landscape',
    );
    assert.equal(
      await evaluate(context, '[...document.querySelectorAll(".library-facts dt")].map(n=>n.textContent).join("|")'),
      'Director|Cast|Ratings',
    );
    for (const text of [
      'TV-14',
      'Comedy',
      'Drama',
      'Sample director',
      'Sample actor eight',
      'TMDB 7.9/10',
      '1080p',
      'h264',
      '8.0 Mbps',
      'aac',
      '2 channels',
      'mkv',
    ])
      assert.equal(
        await evaluate(
          context,
          `document.querySelector('.library-overview').textContent.includes(${JSON.stringify(text)})`,
        ),
        true,
        'Detail retains ' + text,
      );
    await evaluate(context, 'document.querySelector(".library-media-info").open=true');
    await browser.viewport(context, 390, 1100);
    await evaluate(context, act.setTheater(true) + ';' + act.openDrawer());
    assert.ok(
      await evaluate(
        context,
        'document.getElementById("library-content").scrollWidth<=document.getElementById("library-content").clientWidth+1',
      ),
      'Phone episode details fit',
    );
    await evaluate(context, act.setTheater(false));
    await browser.viewport(context, 1360, 1200);
    await evaluate(
      context,
      '[...document.querySelectorAll(".library-detail-parent-link")].find(n=>n.textContent==="A Sample Show").click()',
    );
    await until(
      context,
      'document.querySelectorAll(".library-tile").length===2 && !document.querySelector(".library").hidden',
      'Show link restores seasons',
    );
    await evaluate(context, 'history.back()');
    await until(
      context,
      'document.querySelector(".library-summary")?.textContent==="Episode description, kept short enough to scan in a compact row." && document.querySelector(".library-overview h3").textContent==="Episode title 1"',
      'Back follows show link visit history',
    );
    await evaluate(context, 'document.querySelector(".library-choices .library-choice:nth-child(2)").click()');
    await until(
      context,
      '[...document.querySelectorAll(".library-title")].some(n=>n.textContent==="B Single Season Show")',
      'TV root',
    );
    await evaluate(
      context,
      '[...document.querySelectorAll(".library-title")].find(n=>n.textContent==="B Single Season Show").click()',
    );
    await until(
      context,
      'document.querySelectorAll(".library-tile.episode").length===2 && document.querySelector(".library-overview h3")?.textContent==="B Single Season Show"',
      'Single-season show opens episodes directly',
    );
    assert.equal(
      await evaluate(context, 'document.querySelector(".library-tile .library-title").textContent'),
      'Episode title 1',
    );
    assert.equal(await evaluate(context, 'search.placeholder'), 'Search episodes');
    await evaluate(context, 'search.value="Episode title 2";search.dispatchEvent(new Event("input"))');
    await until(
      context,
      'document.querySelectorAll(".library-tile.episode").length===1 && document.querySelector(".library-title").textContent==="Episode title 2"',
      'Search direct episodes',
    );
    await evaluate(context, 'document.querySelector(".library-open").click()');
    await until(
      context,
      'document.querySelector(".library-overview h3")?.textContent==="Episode title 2"',
      'Single-season episode details',
    );
    assert.equal(
      await evaluate(
        context,
        '[...document.querySelectorAll(".library-detail-parent-link")].map(n=>n.textContent).join("|")',
      ),
      'B Single Season Show|Season 1',
    );
    await evaluate(context, 'history.back()');
    await until(
      context,
      '!document.querySelector(".library").hidden && document.querySelectorAll(".library-tile.episode").length===1',
      'Back restores filtered direct episodes',
    );
    await evaluate(context, 'history.forward()');
    await until(
      context,
      'document.querySelector(".library-overview h3")?.textContent==="Episode title 2"',
      'Forward restores single-season episode',
    );
    await evaluate(
      context,
      '[...document.querySelectorAll(".library-detail-parent-link")].find(n=>n.textContent==="Season 1").click()',
    );
    await until(
      context,
      '!document.querySelector(".library").hidden && document.querySelectorAll(".library-tile.episode").length===1',
      'Season link returns to direct episode list',
    );
    await evaluate(context, 'document.querySelector(".library-choices .library-choice:first-child").click()');
    await until(context, 'document.querySelectorAll(".library-tile").length>=48', 'library restored');
    await evaluate(
      context,
      'document.querySelector(".library-views [data-view=cards]").click();document.getElementById("library-filters-toggle").click()',
    );
    await until(context, 'document.querySelector(".library-filters select").options.length>1', 'facets');
    await evaluate(
      context,
      'const ys=document.querySelectorAll(".library-filters select")[1];ys.value="2023";ys.dispatchEvent(new Event("change"))',
    );
    await until(context, 'document.querySelector(".library-count").textContent.includes("125")', 'year filter');
    await evaluate(context, 'document.querySelector(".library-filter-chip").click()');
    await until(context, 'document.querySelector(".library-count").textContent.includes("250")', 'remove filter');
    await evaluate(context, 'document.getElementById("library-filters-toggle").click()');
    failNext = path => path.endsWith('/all');
    await evaluate(context, 'search.value="Temporary failure";search.dispatchEvent(new Event("input"))');
    await until(
      context,
      'document.querySelector(".library-note.library-error") || document.getElementById("library-note").classList.contains("library-error")',
      'local query error',
    );
    await evaluate(context, 'document.querySelector(".library-footer button").click()');
    await until(context, 'document.querySelector(".library-count").textContent==="0 items"', 'explicit retry');
    await evaluate(context, 'search.value="";search.dispatchEvent(new Event("input"))');
    await until(context, 'document.querySelectorAll(".library-tile").length===48', 'library after retry');
    const firstPageOrder =
      '[...document.querySelectorAll(".library-tile")].slice(0,48).map(n=>n.dataset.item).join(",")';
    const titleOrder = await evaluate(context, firstPageOrder);
    await evaluate(
      context,
      'document.getElementById("library-sort").value="random";document.getElementById("library-sort").dispatchEvent(new Event("change"))',
    );
    await until(
      context,
      'document.querySelectorAll(".library-tile").length===48 && document.getElementById("library-direction").title==="Shuffle again"',
      'Random sort',
    );
    const randomOrder = await evaluate(context, firstPageOrder);
    await evaluate(context, 'document.querySelector(".library-sentinel").scrollIntoView({block:"end"})');
    await until(context, 'document.querySelectorAll(".library-tile").length>=96', 'Random next page');
    assert.equal(
      await evaluate(
        context,
        '[...document.querySelectorAll(".library-tile")].slice(0,48).map(n=>n.dataset.item).join(",")',
      ),
      randomOrder,
    );
    assert.equal(
      await evaluate(
        context,
        'new Set([...document.querySelectorAll(".library-tile")].map(n=>n.dataset.item)).size===document.querySelectorAll(".library-tile").length',
      ),
      true,
    );
    await evaluate(context, 'document.getElementById("library-direction").click()');
    // The observer can load the next page before the browser driver sees the first one.
    await until(
      context,
      `document.querySelectorAll('.library-tile').length >= 48 && ${firstPageOrder} !== ${JSON.stringify(randomOrder)}`,
      'Shuffle again',
    );
    await evaluate(
      context,
      'document.getElementById("library-sort").value="title";document.getElementById("library-sort").dispatchEvent(new Event("change"))',
    );
    await until(context, `${firstPageOrder} === ${JSON.stringify(titleOrder)}`, 'Title sort restored');
    await evaluate(context, 'document.getElementById("library-home").click()');
    assert.equal(
      await evaluate(
        context,
        '!!document.getElementById("library-playback-test") || !!document.getElementById("playback-dialog")',
      ),
      false,
    );
    assert.ok(
      await evaluate(
        context,
        'document.getElementById("library-content").getBoundingClientRect().height<innerHeight*2',
      ),
      'Home does not retain the old grid height',
    );
    // Incomplete cross-library search notice + Back history without refetch + Retry.
    failCabinSearch = true;
    await evaluate(context, 'search.value="History fixture";search.dispatchEvent(new Event("input"))');
    const mixedNotice =
      'document.getElementById("library-note").textContent.includes("the search limit was reached") && ' +
      '!document.querySelector(".library-footer button").hidden';
    await until(context, mixedNotice, 'Incomplete search results and Retry');
    const readsAtFirstResults = historySearchReads;
    const firstSearchTile = 'document.querySelector(".library-tile .library-open")';
    await evaluate(context, firstSearchTile + '.focus();' + firstSearchTile + '.click()');
    await until(context, '!document.querySelector(".library-overview").hidden', 'Search item details');
    await evaluate(context, 'document.getElementById("library-back").click()');
    await until(context, mixedNotice, 'Incomplete search notice and Retry restored from history');
    await until(context, firstSearchTile + '===document.activeElement', 'Focus restored to original result');
    assert.equal(historySearchReads, readsAtFirstResults, 'Back does not repeat the search');
    failCabinSearch = false;
    await evaluate(context, 'document.querySelector(".library-footer button").click()');
    const limitNotice =
      'document.getElementById("library-note").textContent.startsWith("Not all libraries were searched.") && ' +
      'document.querySelector(".library-footer button").hidden';
    await until(context, limitNotice, 'Retry replaces mixed notice with limit-only notice');
    assert.ok(historySearchReads > readsAtFirstResults);
    const readsAfterRetry = historySearchReads;
    await evaluate(context, firstSearchTile + '.focus();' + firstSearchTile + '.click()');
    await until(context, '!document.querySelector(".library-overview").hidden', 'Search item details after Retry');
    await evaluate(context, 'document.getElementById("library-back").click()');
    await until(context, limitNotice, 'Limit-only notice restored without Retry');
    assert.equal(historySearchReads, readsAfterRetry, 'Back does not repeat the retried search');
    await evaluate(context, 'document.getElementById("library-home").click()');

    await evaluate(context, 'document.querySelector(".library-home-card[data-tab=library]").click()');
    await until(context, '!document.querySelector(".library").hidden', 'Return to Movies');
    assert.equal(
      await evaluate(context, 'document.getElementById("library-forward").disabled'),
      true,
      'New navigation discards Forward branch',
    );
    for (const [width, height, theater] of [
      [1360, 1200, true],
      [390, 1100, true],
    ]) {
      await browser.viewport(context, width, height);
      await evaluate(context, `${act.setTheater(theater)};document.getElementById("library-panel").scrollIntoView();`);
      const report = JSON.parse(
        await evaluate(
          context,
          `(()=>{const area=document.getElementById('library-content').getBoundingClientRect();const overflow=[...document.querySelectorAll('#library-content button,#library-content input,#library-content select')].filter(n=>{const b=n.getBoundingClientRect();return b.width&&(b.left<area.left-1||b.right>area.right+1);}).map(n=>n.className);return JSON.stringify({width:innerWidth,overflow});})()`,
        ),
      );
      assert.deepEqual(report.overflow, [], JSON.stringify(report));
      if (width === 390) {
        await evaluate(context, 'document.getElementById("library-home").click()');
        assert.ok(
          await evaluate(
            context,
            'document.getElementById("library-content").scrollWidth<=document.getElementById("library-content").clientWidth+1',
          ),
          'Phone Home cards fit',
        );
        await evaluate(context, 'document.querySelector(".library-home-card[data-tab=library]").click()');
        await until(context, '!document.querySelector(".library").hidden', 'Phone library restored');
      }
      if (theater && width > 700) {
        // Browsing down tucks the tool rows behind the sticky header; scrolling up a little returns them.
        const pinned = tucked =>
          '(()=>{const header=document.querySelector("#library-panel>.library-header"),h=header.getBoundingClientRect(),tools=document.querySelector(".library-tools"),t=tools.getBoundingClientRect();return document.getElementById("library-panel").scrollTop===0&&getComputedStyle(header).position==="sticky"&&Math.abs(h.top)<2&&tools.classList.contains("library-tools-tucked")===' +
          tucked +
          '&&Math.abs(' +
          (tucked ? 't.bottom' : 't.top') +
          '-h.bottom)<2})()';
        await evaluate(context, 'document.getElementById("library-content").scrollIntoView()');
        await pause(TOOLS_SLIDE);
        await evaluate(context, 'window.scrollBy(0,600)');
        await pause(TOOLS_SLIDE);
        assert.equal(
          await evaluate(context, pinned(true)),
          true,
          'Theater library scrolls with page, tucking the tools beneath sticky navigation',
        );
        await evaluate(context, 'window.scrollBy(0,-80)');
        await pause(TOOLS_SLIDE);
        assert.equal(
          await evaluate(context, pinned(false)),
          true,
          'Theater library scrolls with page beneath sticky navigation',
        );
      }
    }
    await evaluate(context, act.setTheater(false));
    await browser.viewport(context, 1360, 1200);
    await evaluate(
      context,
      'document.querySelector(".library-views [data-view=list]").click();document.querySelector("[data-item=\\\"2\\\"] [data-action=play]").click()',
    );
    await until(context, 'state?.mediaId==="2" && drawer.hidden', 'exact edition accepted and drawer closed');
    assert.equal(
      await evaluate(context, 'scrollY===0&&document.activeElement.id==="stage"'),
      true,
      'Accepted library playback returns to the video',
    );
    assert.equal(await evaluate(context, 'state.subtitle'), 'The Final Cut');
    assert.equal(
      await evaluate(context, 'document.querySelector(".library-overview").hidden'),
      true,
      'List Play does not also open details',
    );
    await evaluate(
      context,
      'execute({action:"media.pause"}).then(()=>execute({action:"media.seek.absolute",args:{seconds:17}}))',
    );
    const activity = await browser.page(config.publicUrl + '/?demo=host&frame_id=fixture');
    await browser.viewport(activity, 1920, 1080);
    await until(activity, 'document.querySelector("#rooms button")', 'Activity rooms');
    await evaluate(activity, 'document.querySelector("#rooms button").click()');
    await until(activity, '!!selected && document.querySelectorAll(".library-home-card").length===3', 'Activity home');
    await until(
      activity,
      act.pressUntil('.library-home-card[data-tab=library]', 'document.querySelectorAll(".library-tile").length===48'),
      'Activity library',
    );
    await evaluate(activity, act.openDrawer());
    assert.equal(
      await evaluate(
        activity,
        'immersive && !theater && document.body.classList.contains("activity") && !document.getElementById("playback-test-link")',
      ),
      true,
    );
    // Without the Discord SDK, an Activity frame this small is picture-in-picture.
    await browser.viewport(activity, 480, 300);
    await until(activity, 'document.body.classList.contains("activity-pip")', 'Activity PIP');
    assert.equal(await evaluate(activity, 'getComputedStyle(drawer).display'), 'none', 'PIP stays video-only');
    // Exercise both playback surfaces without replacing the room's paused decoder.
    assert.equal(
      await evaluate(
        activity,
        `(() => {
          const video = document.getElementById('video');
          const canvas = document.getElementById('ubuplayer-canvas');
          if (!video.offsetWidth || !canvas.hidden || canvas.offsetWidth) return false;
          video.hidden = true;
          canvas.hidden = false;
          try {
            return !video.offsetWidth && canvas.offsetWidth > 0 && canvas.offsetHeight > 0;
          } finally {
            canvas.hidden = true;
            video.hidden = false;
          }
        })()`,
      ),
      true,
      'Activity PIP shows only the active native or UbuPlayer picture',
    );
    await browser.viewport(activity, 1920, 1080);
    await until(activity, '!document.body.classList.contains("activity-pip")', 'Activity leaves PIP');
    await evaluate(activity, act.openDrawer() + ';document.querySelector(\'[data-item="2"] .library-title\').click()');
    await until(
      activity,
      'document.querySelector(".library-play-now.library-now-playing")?.textContent==="Now playing" && ' +
        'document.querySelector(".library-resume[hidden]")?.textContent==="Resume at 0:17" && ' +
        '!!document.querySelector(".library-detail-art .library-progress-fill")',
      'Now playing shows progress without a competing Resume action',
    );
    await evaluate(activity, 'window.mediaBeforeLeave=document.querySelector(".library-summary");');
    await evaluate(activity, 'document.getElementById("close-room").click()');
    await until(activity, '!selected && !document.getElementById("library-panel").hidden', 'Activity leaves the room');
    assert.equal(
      await evaluate(
        activity,
        'window.mediaBeforeLeave===document.querySelector(".library-summary") && document.querySelector(".library-resume").hidden && ' +
          '!document.querySelector(".library-detail-art .library-progress, .library-now-playing")',
      ),
      true,
      'Leaving preserves the open details and removes this room’s resume point',
    );
    await evaluate(activity, 'history.back()');
    await until(activity, 'document.querySelector(".library-tile")', 'Media Back restores the catalog after leaving');
    await evaluate(activity, 'history.back()');
    await pause(150);
    assert.equal(
      await evaluate(
        activity,
        'location.pathname==="/" && document.querySelectorAll(".library > .library-tile").length===0 && !document.querySelector(".library-landing").hidden',
      ),
      true,
      'Media Back keeps its history after leaving the room',
    );
    const cabinCard = 'document.querySelector(\'.library-home-card[aria-label="Cabin Films"]\')';
    const cabinCatalog = 'document.querySelector(".library-tile .library-title")?.textContent==="Cabin Feature"';
    await until(activity, cabinCard, 'The second server has its own section-1 card');
    await evaluate(activity, cabinCard + '.click()');
    await until(activity, cabinCatalog, 'The second card opens its own server');
    await until(
      activity,
      'document.querySelector(\'select[aria-label="Genre"] option[value="8"]\')',
      'Facets use the second server',
    );
    await evaluate(activity, 'document.querySelector(\'.library-choice[aria-label="Movies"]\').click()');
    await until(
      activity,
      'document.querySelector(\'select[aria-label="Genre"] option[value="5"]\') && !(' + cabinCatalog + ')',
      'The first server can also open section 1',
    );
    await evaluate(activity, 'document.getElementById("library-back").click()');
    await until(activity, cabinCatalog, 'Back restores the second server catalog');
    await evaluate(activity, 'document.getElementById("library-forward").click()');
    await until(
      activity,
      'document.querySelector(\'select[aria-label="Genre"] option[value="5"]\') && !(' + cabinCatalog + ')',
      'Forward restores the first server catalog',
    );
    console.log(
      '[Plex library ' +
        name +
        '] PASS: Home cards, navigation arrows/browser history, keyboard/search history, separate library switcher, episode show and season links, single-season episodes/search/history, scene-only episode art, whole-row details, all detail fields, room history isolation, authenticated artwork, infinite scroll, stable Random pages/shuffle, deep view/detail/back scroll anchors, theater sticky tools, editions, collections/order, seasons/episodes, filters and responsive layouts.',
    );
  } catch (error) {
    if (browser && context) {
      fs.mkdirSync(EVIDENCE, { recursive: true });
      await browser
        .screenshot(context, path.resolve(EVIDENCE, 'plex-library-' + name + '-failure.png'))
        .catch(() => {});
    }
    throw error;
  } finally {
    await browser?.close();
    await app.close();
  }
}
(async () => {
  const browsers = (process.argv.find(arg => arg.startsWith('--browsers='))?.slice(11) || 'chrome,firefox').split(',');
  for (const name of browsers) await main(name);
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
