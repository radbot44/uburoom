/* Self-hosted Tabler outline icons (MIT) + uburoom's original monochrome oomark.
 * Add SVGs to this distributed pack according to AGENTS.md and docs/design-guide.md.
 * Upstream: https://github.com/tabler/tabler-icons/tree/main/icons/outline
 * No runtime CDN, fonts, build-time icon dependency, or externally fetched icon imagery.
 */
const aliases = Object.freeze({
  home: 'home',
  sun: 'sun',
  moon: 'moon',
  libraryCards: 'columns-2',
  libraryList: 'list-details',
  libraryPosters: 'border-all',
  media: 'video',
  film: 'movie',
  tv: 'device-tv',
  filter: 'filter-2',
  sort: 'sort-descending',
  queue: 'playlist-add',
  shuffle: 'arrows-shuffle',
  search: 'search',
  admin: 'shield-check',
  chevron: 'chevron-down',
  check: 'check',
  copy: 'copy',
  close: 'x',
  play: 'player-play',
  pause: 'player-pause',
  start: 'player-skip-back',
  end: 'player-skip-forward',
  back: 'rewind-backward-15',
  forward: 'rewind-forward-15',
  zoom: 'search',
  fullscreen: 'maximize',
  fullscreenExit: 'minimize',
  captions: 'subtitles',
  pip: 'picture-in-picture',
  theater: 'rectangle',
  drawer: 'layout-sidebar-right',
  stretchX: 'arrows-horizontal',
  stretchY: 'arrows-vertical',
  minus: 'minus',
  plus: 'plus',
  up: 'arrow-up',
  down: 'arrow-down',
  left: 'arrow-left',
  right: 'arrow-right',
  center: 'viewfinder',
  bookmark: 'bookmark',
  open: 'external-link',
  lock: 'lock',
  mic: 'microphone',
  users: 'users',
  reopen: 'history',
  refresh: 'refresh',
  login: 'login',
  logout: 'logout',
  website: 'world',
  creator: 'crown',
  host: 'chair-director',
  settings: 'settings',
  sparkle: 'sparkles',
  sparkles: 'sparkles',
  calendar: 'calendar-event',
  'calendar-event': 'calendar-event',
  clock: 'clock',
  upload: 'upload',
  youtube: 'brand-youtube',
});
const glyphs = Object.freeze({
  bookmark: [['path', { d: 'M18 7v14l-6 -4l-6 4v-14a4 4 0 0 1 4 -4h4a4 4 0 0 1 4 4' }]],
  'brand-youtube': [
    ['path', { d: 'M2 8a4 4 0 0 1 4 -4h12a4 4 0 0 1 4 4v8a4 4 0 0 1 -4 4h-12a4 4 0 0 1 -4 -4v-8z' }],
    ['path', { d: 'M10 9l5 3l-5 3z' }],
  ],
  check: [['path', { d: 'M5 12l5 5l10 -10' }]],
  copy: [
    [
      'path',
      {
        d: 'M7 9.667a2.667 2.667 0 0 1 2.667 -2.667h8.666a2.667 2.667 0 0 1 2.667 2.667v8.666a2.667 2.667 0 0 1 -2.667 2.667h-8.666a2.667 2.667 0 0 1 -2.667 -2.667l0 -8.666',
      },
    ],
    ['path', { d: 'M4.012 16.737a2.005 2.005 0 0 1 -1.012 -1.737v-10c0 -1.1 .9 -2 2 -2h10c.75 0 1.158 .385 1.5 1' }],
  ],
  home: [
    ['path', { d: 'M5 12l-2 0l9 -9l9 9l-2 0' }],
    ['path', { d: 'M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2 -2v-7' }],
    ['path', { d: 'M9 21v-6a2 2 0 0 1 2 -2h2a2 2 0 0 1 2 2v6' }],
  ],
  lock: [
    ['path', { d: 'M5 13a2 2 0 0 1 2 -2h10a2 2 0 0 1 2 2v6a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-6' }],
    ['path', { d: 'M11 16a1 1 0 1 0 2 0a1 1 0 0 0 -2 0' }],
    ['path', { d: 'M8 11v-4a4 4 0 1 1 8 0v4' }],
  ],
  login: [
    ['path', { d: 'M15 8v-2a2 2 0 0 0 -2 -2h-7a2 2 0 0 0 -2 2v12a2 2 0 0 0 2 2h7a2 2 0 0 0 2 -2v-2' }],
    ['path', { d: 'M21 12h-13l3 -3' }],
    ['path', { d: 'M11 15l-3 -3' }],
  ],
  logout: [
    ['path', { d: 'M14 8v-2a2 2 0 0 0 -2 -2h-7a2 2 0 0 0 -2 2v12a2 2 0 0 0 2 2h7a2 2 0 0 0 2 -2v-2' }],
    ['path', { d: 'M9 12h12l-3 -3' }],
    ['path', { d: 'M18 15l3 -3' }],
  ],
  minus: [['path', { d: 'M5 12l14 0' }]],
  moon: [['path', { d: 'M12 3c.132 0 .263 0 .393 0a7.5 7.5 0 0 0 7.92 12.446a9 9 0 1 1 -8.313 -12.454l0 .008' }]],
  plus: [
    ['path', { d: 'M12 5l0 14' }],
    ['path', { d: 'M5 12l14 0' }],
  ],
  refresh: [
    ['path', { d: 'M20 11a8.1 8.1 0 0 0 -15.5 -2m-.5 -4v4h4' }],
    ['path', { d: 'M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4' }],
  ],
  search: [
    ['path', { d: 'M3 10a7 7 0 1 0 14 0a7 7 0 1 0 -14 0' }],
    ['path', { d: 'M21 21l-6 -6' }],
  ],
  settings: [
    [
      'path',
      {
        d: 'M10.325 4.317c.426 -1.756 2.924 -1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543 -.94 3.31 .826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756 .426 1.756 2.924 0 3.35a1.724 1.724 0 0 0 -1.066 2.573c.94 1.543 -.826 3.31 -2.37 2.37a1.724 1.724 0 0 0 -2.572 1.065c-.426 1.756 -2.924 1.756 -3.35 0a1.724 1.724 0 0 0 -2.573 -1.066c-1.543 .94 -3.31 -.826 -2.37 -2.37a1.724 1.724 0 0 0 -1.065 -2.572c-1.756 -.426 -1.756 -2.924 0 -3.35a1.724 1.724 0 0 0 1.066 -2.573c-.94 -1.543 .826 -3.31 2.37 -2.37c1 .608 2.296 .07 2.572 -1.065',
      },
    ],
    ['path', { d: 'M9 12a3 3 0 1 0 6 0a3 3 0 0 0 -6 0' }],
  ],
  sun: [
    ['path', { d: 'M8 12a4 4 0 1 0 8 0a4 4 0 1 0 -8 0' }],
    ['path', { d: 'M3 12h1m8 -9v1m8 8h1m-9 8v1m-6.4 -15.4l.7 .7m12.1 -.7l-.7 .7m0 11.4l.7 .7m-12.1 -.7l-.7 .7' }],
  ],
  users: [
    ['path', { d: 'M5 7a4 4 0 1 0 8 0a4 4 0 1 0 -8 0' }],
    ['path', { d: 'M3 21v-2a4 4 0 0 1 4 -4h4a4 4 0 0 1 4 4v2' }],
    ['path', { d: 'M16 3.13a4 4 0 0 1 0 7.75' }],
    ['path', { d: 'M21 21v-2a4 4 0 0 0 -3 -3.85' }],
  ],
  oomark: [
    [
      'circle',
      {
        cx: '618.4600',
        cy: '634.4500',
        r: '48.3813',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '35.3374',
      },
    ],
    [
      'circle',
      {
        cx: '737.3500',
        cy: '634.4500',
        r: '48.3813',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '35.3374',
      },
    ],
    [
      'line',
      {
        x1: '601.9475',
        x2: '753.8625',
        y1: '743.0031',
        y2: '743.0031',
        stroke: 'currentColor',
        'stroke-width': '53.0061',
        'stroke-linecap': 'butt',
      },
    ],
  ],
  'adjustments-horizontal': [
    ['path', { d: 'M12 6a2 2 0 1 0 4 0a2 2 0 1 0 -4 0' }],
    ['path', { d: 'M4 6l8 0' }],
    ['path', { d: 'M16 6l4 0' }],
    ['path', { d: 'M6 12a2 2 0 1 0 4 0a2 2 0 1 0 -4 0' }],
    ['path', { d: 'M4 12l2 0' }],
    ['path', { d: 'M10 12l10 0' }],
    ['path', { d: 'M15 18a2 2 0 1 0 4 0a2 2 0 1 0 -4 0' }],
    ['path', { d: 'M4 18l11 0' }],
    ['path', { d: 'M19 18l1 0' }],
  ],
  'arrow-down': [
    ['path', { d: 'M12 5l0 14' }],
    ['path', { d: 'M18 13l-6 6' }],
    ['path', { d: 'M6 13l6 6' }],
  ],
  'arrow-left': [
    ['path', { d: 'M5 12l14 0' }],
    ['path', { d: 'M5 12l6 6' }],
    ['path', { d: 'M5 12l6 -6' }],
  ],
  'arrow-right': [
    ['path', { d: 'M5 12l14 0' }],
    ['path', { d: 'M13 18l6 -6' }],
    ['path', { d: 'M13 6l6 6' }],
  ],
  'arrow-up': [
    ['path', { d: 'M12 5l0 14' }],
    ['path', { d: 'M18 11l-6 -6' }],
    ['path', { d: 'M6 11l6 -6' }],
  ],
  'arrow-bar-to-up': [
    ['path', { d: 'M12 10l0 10' }],
    ['path', { d: 'M12 10l4 4' }],
    ['path', { d: 'M12 10l-4 4' }],
    ['path', { d: 'M4 4l16 0' }],
  ],
  'arrows-horizontal': [
    ['path', { d: 'M7 8l-4 4l4 4' }],
    ['path', { d: 'M17 8l4 4l-4 4' }],
    ['path', { d: 'M3 12l18 0' }],
  ],
  'arrows-shuffle': [
    ['path', { d: 'M18 4l3 3l-3 3' }],
    ['path', { d: 'M18 20l3 -3l-3 -3' }],
    ['path', { d: 'M3 7h3a5 5 0 0 1 5 5a5 5 0 0 0 5 5h5' }],
    ['path', { d: 'M21 7h-5a4.978 4.978 0 0 0 -3 1m-4 8a4.984 4.984 0 0 1 -3 1h-3' }],
  ],
  'arrows-vertical': [
    ['path', { d: 'M8 7l4 -4l4 4' }],
    ['path', { d: 'M8 17l4 4l4 -4' }],
    ['path', { d: 'M12 3l0 18' }],
  ],
  'badge-cc': [
    ['path', { d: 'M3 7a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-10' }],
    ['path', { d: 'M10 10.5a1.5 1.5 0 0 0 -3 0v3a1.5 1.5 0 0 0 3 0' }],
    ['path', { d: 'M17 10.5a1.5 1.5 0 0 0 -3 0v3a1.5 1.5 0 0 0 3 0' }],
  ],
  ban: [
    ['path', { d: 'M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0' }],
    ['path', { d: 'M5.7 5.7l12.6 12.6' }],
  ],
  'border-all': [
    ['path', { d: 'M4 6a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2l0 -12' }],
    ['path', { d: 'M4 12l16 0' }],
    ['path', { d: 'M12 4l0 16' }],
  ],
  'chair-director': [
    ['path', { d: 'M6 21l12 -9' }],
    ['path', { d: 'M6 12l12 9' }],
    ['path', { d: 'M5 12h14' }],
    ['path', { d: 'M6 3v9' }],
    ['path', { d: 'M18 3v9' }],
    ['path', { d: 'M6 8h12' }],
    ['path', { d: 'M6 5h12' }],
  ],
  'chevron-down': [['path', { d: 'M6 9l6 6l6 -6' }]],
  'columns-2': [
    ['path', { d: 'M3 4a1 1 0 0 1 1 -1h16a1 1 0 0 1 1 1v16a1 1 0 0 1 -1 1h-16a1 1 0 0 1 -1 -1v-16' }],
    ['path', { d: 'M12 3v18' }],
  ],
  crown: [['path', { d: 'M12 6l4 6l5 -4l-2 10h-14l-2 -10l5 4l4 -6' }]],
  'device-tv': [
    ['path', { d: 'M3 9a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v9a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2l0 -9' }],
    ['path', { d: 'M16 3l-4 4l-4 -4' }],
  ],
  door: [
    ['path', { d: 'M14 12v.01' }],
    ['path', { d: 'M3 21h18' }],
    ['path', { d: 'M6 21v-16a2 2 0 0 1 2 -2h8a2 2 0 0 1 2 2v16' }],
  ],
  'external-link': [
    ['path', { d: 'M12 6h-6a2 2 0 0 0 -2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2 -2v-6' }],
    ['path', { d: 'M11 13l9 -9' }],
    ['path', { d: 'M15 4h5v5' }],
  ],
  'filter-2': [
    ['path', { d: 'M4 6h16' }],
    ['path', { d: 'M6 12h12' }],
    ['path', { d: 'M9 18h6' }],
  ],
  history: [
    ['path', { d: 'M12 8l0 4l2 2' }],
    ['path', { d: 'M3.05 11a9 9 0 1 1 .5 4m-.5 5v-5h5' }],
  ],
  karate: [
    ['path', { d: 'M3 9l4.5 1l3 2.5' }],
    ['path', { d: 'M13 21v-8l3 -5.5' }],
    ['path', { d: 'M8 4.5l4 2l4 1l4 3.5l-2 3.5' }],
    ['path', { d: 'M15.007 5a2 2 0 1 0 4 0a2 2 0 1 0 -4 0' }],
  ],
  'layout-sidebar-right': [
    ['path', { d: 'M4 6a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2l0 -12' }],
    ['path', { d: 'M15 4l0 16' }],
  ],
  'list-details': [
    ['path', { d: 'M13 5h8' }],
    ['path', { d: 'M13 9h5' }],
    ['path', { d: 'M13 15h8' }],
    ['path', { d: 'M13 19h5' }],
    ['path', { d: 'M3 5a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4' }],
    ['path', { d: 'M3 15a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4' }],
  ],
  maximize: [
    ['path', { d: 'M4 8v-2a2 2 0 0 1 2 -2h2' }],
    ['path', { d: 'M4 16v2a2 2 0 0 0 2 2h2' }],
    ['path', { d: 'M16 4h2a2 2 0 0 1 2 2v2' }],
    ['path', { d: 'M16 20h2a2 2 0 0 0 2 -2v-2' }],
  ],
  microphone: [
    ['path', { d: 'M9 5a3 3 0 0 1 3 -3a3 3 0 0 1 3 3v5a3 3 0 0 1 -3 3a3 3 0 0 1 -3 -3l0 -5' }],
    ['path', { d: 'M5 10a7 7 0 0 0 14 0' }],
    ['path', { d: 'M8 21l8 0' }],
    ['path', { d: 'M12 17l0 4' }],
  ],
  minimize: [
    ['path', { d: 'M15 19v-2a2 2 0 0 1 2 -2h2' }],
    ['path', { d: 'M15 5v2a2 2 0 0 0 2 2h2' }],
    ['path', { d: 'M5 15h2a2 2 0 0 1 2 2v2' }],
    ['path', { d: 'M5 9h2a2 2 0 0 0 2 -2v-2' }],
  ],
  movie: [
    ['path', { d: 'M4 6a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2l0 -12' }],
    ['path', { d: 'M8 4l0 16' }],
    ['path', { d: 'M16 4l0 16' }],
    ['path', { d: 'M4 8l4 0' }],
    ['path', { d: 'M4 16l4 0' }],
    ['path', { d: 'M4 12l16 0' }],
    ['path', { d: 'M16 8l4 0' }],
    ['path', { d: 'M16 16l4 0' }],
  ],
  'photo-video': [
    ['path', { d: 'M9 15h-3a3 3 0 0 1 -3 -3v-6a3 3 0 0 1 3 -3h6a3 3 0 0 1 3 3v3' }],
    ['path', { d: 'M9 12a3 3 0 0 1 3 -3h6a3 3 0 0 1 3 3v6a3 3 0 0 1 -3 3h-6a3 3 0 0 1 -3 -3l0 -6' }],
    ['path', { d: 'M3 12l2.296 -2.296a2.41 2.41 0 0 1 3.408 0l.296 .296' }],
    ['path', { d: 'M14 13.5v3l2.5 -1.5l-2.5 -1.5' }],
    ['path', { d: 'M7 6v.01' }],
  ],
  'picture-in-picture': [
    ['path', { d: 'M11 19h-6a2 2 0 0 1 -2 -2v-10a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v4' }],
    ['path', { d: 'M15 14a1 1 0 0 1 1 -1h5a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-5a1 1 0 0 1 -1 -1z' }],
  ],
  'player-pause': [
    ['path', { d: 'M6 6a1 1 0 0 1 1 -1h2a1 1 0 0 1 1 1v12a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1l0 -12' }],
    ['path', { d: 'M14 6a1 1 0 0 1 1 -1h2a1 1 0 0 1 1 1v12a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1l0 -12' }],
  ],
  'player-play': [['path', { d: 'M7 4v16l13 -8l-13 -8' }]],
  'player-skip-back': [
    ['path', { d: 'M20 5v14l-12 -7l12 -7' }],
    ['path', { d: 'M4 5l0 14' }],
  ],
  'player-skip-forward': [
    ['path', { d: 'M4 5v14l12 -7l-12 -7' }],
    ['path', { d: 'M20 5l0 14' }],
  ],
  'playlist-add': [
    ['path', { d: 'M19 8h-14' }],
    ['path', { d: 'M5 12h9' }],
    ['path', { d: 'M11 16h-6' }],
    ['path', { d: 'M15 16h6' }],
    ['path', { d: 'M18 13v6' }],
  ],
  rectangle: [['path', { d: 'M3 7a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-10' }]],
  'rewind-backward-15': [
    ['path', { d: 'M8 20h2a1 1 0 0 0 1 -1v-1a1 1 0 0 0 -1 -1h-2v-3h3' }],
    ['path', { d: 'M15 18a6 6 0 1 0 0 -12h-11' }],
    ['path', { d: 'M5 14v6' }],
    ['path', { d: 'M7 9l-3 -3l3 -3' }],
  ],
  'rewind-backward-30': [
    ['path', { d: 'M19.007 16.466a6 6 0 0 0 -4.007 -10.466h-11' }],
    ['path', { d: 'M12 15.5v3a1.5 1.5 0 0 0 3 0v-3a1.5 1.5 0 0 0 -3 0' }],
    ['path', { d: 'M6 14h1.5a1.5 1.5 0 0 1 0 3h-.5h.5a1.5 1.5 0 0 1 0 3h-1.5' }],
    ['path', { d: 'M7 9l-3 -3l3 -3' }],
  ],
  'rewind-backward-60': [
    ['path', { d: 'M19.007 16.466a6 6 0 0 0 -4.007 -10.466h-11' }],
    ['path', { d: 'M7 9l-3 -3l3 -3' }],
    ['path', { d: 'M12 15.5v3a1.5 1.5 0 0 0 3 0v-3a1.5 1.5 0 0 0 -3 0' }],
    ['path', { d: 'M9 14h-2a1 1 0 0 0 -1 1v4a1 1 0 0 0 1 1h1a1 1 0 0 0 1 -1v-1a1 1 0 0 0 -1 -1h-2' }],
  ],
  'rewind-forward-15': [
    ['path', { d: 'M17 9l3 -3l-3 -3' }],
    ['path', { d: 'M9 18a6 6 0 1 1 0 -12h11' }],
    ['path', { d: 'M16 20h2a1 1 0 0 0 1 -1v-1a1 1 0 0 0 -1 -1h-2v-3h3' }],
    ['path', { d: 'M13 14v6' }],
  ],
  'rewind-forward-30': [
    ['path', { d: 'M5.007 16.478a6 6 0 0 1 3.993 -10.478h11' }],
    ['path', { d: 'M15 15.5v3a1.5 1.5 0 0 0 3 0v-3a1.5 1.5 0 0 0 -3 0' }],
    ['path', { d: 'M17 9l3 -3l-3 -3' }],
    ['path', { d: 'M9 14h1.5a1.5 1.5 0 0 1 0 3h-.5h.5a1.5 1.5 0 0 1 0 3h-1.5' }],
  ],
  'rewind-forward-60': [
    ['path', { d: 'M5.007 16.478a6 6 0 0 1 3.993 -10.478h11' }],
    ['path', { d: 'M15 15.5v3a1.5 1.5 0 0 0 3 0v-3a1.5 1.5 0 0 0 -3 0' }],
    ['path', { d: 'M17 9l3 -3l-3 -3' }],
    ['path', { d: 'M12 14h-2a1 1 0 0 0 -1 1v4a1 1 0 0 0 1 1h1a1 1 0 0 0 1 -1v-1a1 1 0 0 0 -1 -1h-2' }],
  ],
  'shield-check': [
    [
      'path',
      { d: 'M11.46 20.846a12 12 0 0 1 -7.96 -14.846a12 12 0 0 0 8.5 -3a12 12 0 0 0 8.5 3a12 12 0 0 1 -.09 7.06' },
    ],
    ['path', { d: 'M15 19l2 2l4 -4' }],
  ],
  'sort-descending': [
    ['path', { d: 'M4 6l9 0' }],
    ['path', { d: 'M4 12l7 0' }],
    ['path', { d: 'M4 18l7 0' }],
    ['path', { d: 'M15 15l3 3l3 -3' }],
    ['path', { d: 'M18 6l0 12' }],
  ],
  sparkles: [
    [
      'path',
      {
        d: 'M16 18a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m0 -12a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m-7 12a6 6 0 0 1 6 -6a6 6 0 0 1 -6 -6a6 6 0 0 1 -6 6a6 6 0 0 1 6 6',
      },
    ],
  ],
  'thumb-up': [
    [
      'path',
      {
        d: 'M7 11v8a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1v-7a1 1 0 0 1 1 -1h3a4 4 0 0 0 4 -4v-1a2 2 0 0 1 4 0v5h3a2 2 0 0 1 2 2l-1 5a2 3 0 0 1 -2 2h-7a3 3 0 0 1 -3 -3',
      },
    ],
  ],
  'thumb-down': [
    [
      'path',
      {
        d: 'M7 13v-8a1 1 0 0 0 -1 -1h-2a1 1 0 0 0 -1 1v7a1 1 0 0 0 1 1h3a4 4 0 0 1 4 4v1a2 2 0 0 0 4 0v-5h3a2 2 0 0 0 2 -2l-1 -5a2 3 0 0 0 -2 -2h-7a3 3 0 0 0 -3 3',
      },
    ],
  ],
  'thumb-up-off': [
    [
      'path',
      {
        d: 'M7 11v8a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1v-7a1 1 0 0 1 1 -1h3a3.987 3.987 0 0 0 2.828 -1.172m1.172 -2.828v-1a2 2 0 1 1 4 0v5h3a2 2 0 0 1 2 2c-.222 1.112 -.39 1.947 -.5 2.503m-.758 3.244c-.392 .823 -1.044 1.312 -1.742 1.253h-7a3 3 0 0 1 -3 -3',
      },
    ],
    ['path', { d: 'M3 3l18 18' }],
  ],
  'thumb-down-off': [
    [
      'path',
      {
        d: 'M7 13v-6m-3 -3a1 1 0 0 0 -1 1v7a1 1 0 0 0 1 1h3a4 4 0 0 1 4 4v1a2 2 0 1 0 4 0v-3m2 -2h1a2 2 0 0 0 2 -2l-1 -5c-.295 -1.26 -1.11 -2.076 -2 -2h-7c-.57 0 -1.102 .159 -1.556 .434',
      },
    ],
    ['path', { d: 'M3 3l18 18' }],
  ],
  user: [
    ['path', { d: 'M8 7a4 4 0 1 0 8 0a4 4 0 0 0 -8 0' }],
    ['path', { d: 'M6 21v-2a4 4 0 0 1 4 -4h4a4 4 0 0 1 4 4v2' }],
  ],
  viewfinder: [
    ['path', { d: 'M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0' }],
    ['path', { d: 'M12 3l0 4' }],
    ['path', { d: 'M12 21l0 -3' }],
    ['path', { d: 'M3 12l4 0' }],
    ['path', { d: 'M21 12l-3 0' }],
    ['path', { d: 'M12 12l0 .01' }],
  ],
  volume: [
    ['path', { d: 'M15 8a5 5 0 0 1 0 8' }],
    ['path', { d: 'M17.7 5a9 9 0 0 1 0 14' }],
    [
      'path',
      {
        d: 'M6 15h-2a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h2l3.5 -4.5a.8 .8 0 0 1 1.5 .5v14a.8 .8 0 0 1 -1.5 .5l-3.5 -4.5',
      },
    ],
  ],
  'volume-2': [
    ['path', { d: 'M15 8a5 5 0 0 1 0 8' }],
    [
      'path',
      {
        d: 'M6 15h-2a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h2l3.5 -4.5a.8 .8 0 0 1 1.5 .5v14a.8 .8 0 0 1 -1.5 .5l-3.5 -4.5',
      },
    ],
  ],
  'volume-4': [
    [
      'path',
      {
        d: 'M9.5 15h-2a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h2l3.5 -4.5a.8 .8 0 0 1 1.5 .5v14a.8 .8 0 0 1 -1.5 .5l-3.5 -4.5',
      },
    ],
  ],
  'volume-off': [
    ['path', { d: 'M15 8a5 5 0 0 1 1.912 4.934m-1.377 2.602a5 5 0 0 1 -.535 .464' }],
    ['path', { d: 'M17.7 5a9 9 0 0 1 2.362 11.086m-1.676 2.299a9 9 0 0 1 -.686 .615' }],
    [
      'path',
      {
        d: 'M9.069 5.054l.431 -.554a.8 .8 0 0 1 1.5 .5v2m0 4v8a.8 .8 0 0 1 -1.5 .5l-3.5 -4.5h-2a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h2l1.294 -1.664',
      },
    ],
    ['path', { d: 'M3 3l18 18' }],
  ],
  world: [
    ['path', { d: 'M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0' }],
    ['path', { d: 'M3.6 9h16.8' }],
    ['path', { d: 'M3.6 15h16.8' }],
    ['path', { d: 'M11.5 3a17 17 0 0 0 0 18' }],
    ['path', { d: 'M12.5 3a17 17 0 0 1 0 18' }],
  ],
  x: [
    ['path', { d: 'M18 6l-12 12' }],
    ['path', { d: 'M6 6l12 12' }],
  ],
  bell: [
    ['path', { d: 'M10 5a2 2 0 1 1 4 0a7 7 0 0 1 4 6v3a4 4 0 0 0 2 3h-16a4 4 0 0 0 2 -3v-3a7 7 0 0 1 4 -6' }],
    ['path', { d: 'M9 17v1a3 3 0 0 0 6 0v-1' }],
  ],
  'bell-off': [
    [
      'path',
      {
        d: 'M9.346 5.353c.21 -.129 .428 -.246 .654 -.353a2 2 0 1 1 4 0a7 7 0 0 1 4 6v3m-1 3h-13a4 4 0 0 0 2 -3v-3a6.996 6.996 0 0 1 1.273 -3.707',
      },
    ],
    ['path', { d: 'M9 17v1a3 3 0 0 0 6 0v-1' }],
    ['path', { d: 'M3 3l18 18' }],
  ],
  subtitles: [
    ['path', { d: 'M18 5a3 3 0 0 1 3 3v8a3 3 0 0 1 -3 3h-12a3 3 0 0 1 -3 -3v-8a3 3 0 0 1 3 -3l12 0' }],
    ['path', { d: 'M7 15h5' }],
    ['path', { d: 'M15 15h2' }],
    ['path', { d: 'M17 12h-3' }],
    ['path', { d: 'M11 12h-1' }],
  ],
  'subtitles-off': [
    [
      'path',
      {
        d: 'M9 5h9a3 3 0 0 1 3 3v8a3 3 0 0 1 -.13 .874m-2.006 2a3 3 0 0 1 -.864 .126h-12a3 3 0 0 1 -3 -3v-8c0 -1.35 .893 -2.493 2.12 -2.869',
      },
    ],
    ['path', { d: 'M7 15h5' }],
    ['path', { d: 'M17 12h-1' }],
    ['path', { d: 'M12 12h-2' }],
    ['path', { d: 'M3 3l18 18' }],
  ],
  'layout-grid': [
    ['path', { d: 'M4 5a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4' }],
    ['path', { d: 'M14 5a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4' }],
    ['path', { d: 'M4 15a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4' }],
    ['path', { d: 'M14 15a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4' }],
  ],
  wifi: [
    ['path', { d: 'M12 18l.01 0' }],
    ['path', { d: 'M9.172 15.172a4 4 0 0 1 5.656 0' }],
    ['path', { d: 'M6.343 12.343a8 8 0 0 1 11.314 0' }],
    ['path', { d: 'M3.515 9.515c4.686 -4.687 12.284 -4.687 17 0' }],
  ],
  'wifi-off': [
    ['path', { d: 'M12 18l.01 0' }],
    ['path', { d: 'M9.172 15.172a4 4 0 0 1 5.656 0' }],
    ['path', { d: 'M6.343 12.343a7.963 7.963 0 0 1 3.864 -2.14m4.163 .155a7.965 7.965 0 0 1 3.287 2' }],
    ['path', { d: 'M3.515 9.515a12 12 0 0 1 3.544 -2.455m3.101 -.92a12 12 0 0 1 10.325 3.374' }],
    ['path', { d: 'M3 3l18 18' }],
  ],
  'wifi-0': [['path', { d: 'M12 18l.01 0' }]],
  'wifi-1': [
    ['path', { d: 'M12 18l.01 0' }],
    ['path', { d: 'M9.172 15.172a4 4 0 0 1 5.656 0' }],
  ],
  'wifi-2': [
    ['path', { d: 'M12 18l.01 0' }],
    ['path', { d: 'M9.172 15.172a4 4 0 0 1 5.656 0' }],
    ['path', { d: 'M6.343 12.343a8 8 0 0 1 11.314 0' }],
  ],
  'ghost-2': [
    ['path', { d: 'M10 9h.01' }],
    ['path', { d: 'M14 9h.01' }],
    [
      'path',
      {
        d: 'M12 3a7 7 0 0 1 7 7v1l1 0a2 2 0 1 1 0 4l-1 0v3l2 3h-10a6 6 0 0 1 -6 -5.775l0 -.226l-1 0a2 2 0 0 1 0 -4l1 0v-1a7 7 0 0 1 7 -7l0 .001',
      },
    ],
    ['path', { d: 'M11 14h2a1 1 0 0 0 -2 0' }],
  ],
  robot: [
    ['path', { d: 'M6 6a2 2 0 0 1 2 -2h8a2 2 0 0 1 2 2v4a2 2 0 0 1 -2 2h-8a2 2 0 0 1 -2 -2l0 -4' }],
    ['path', { d: 'M12 2v2' }],
    ['path', { d: 'M9 12v9' }],
    ['path', { d: 'M15 12v9' }],
    ['path', { d: 'M5 16l4 -2' }],
    ['path', { d: 'M15 14l4 2' }],
    ['path', { d: 'M9 18h6' }],
    ['path', { d: 'M10 8v.01' }],
    ['path', { d: 'M14 8v.01' }],
  ],
  heart: [['path', { d: 'M19.5 12.572l-7.5 7.428l-7.5 -7.428a5 5 0 1 1 7.5 -6.566a5 5 0 1 1 7.5 6.572' }]],
  'player-track-next': [
    ['path', { d: 'M3 5v14l8 -7l-8 -7' }],
    ['path', { d: 'M14 5v14l8 -7l-8 -7' }],
  ],
  'player-track-prev': [
    ['path', { d: 'M21 5v14l-8 -7l8 -7' }],
    ['path', { d: 'M10 5v14l-8 -7l8 -7' }],
  ],
  'rotate-clockwise': [['path', { d: 'M4.05 11a8 8 0 1 1 .5 4m-.5 5v-5h5' }]],
  'loader-2': [['path', { d: 'M12 3a9 9 0 1 0 9 9' }]],
  'loader-4': [
    [
      'path',
      {
        d: 'M12 21v-3m6.36 .36l-2.12 -2.12m4.76 -4.24h-3m.36 -6.36l-2.12 2.12m-4.24 -4.76v3m-6.36 -.36l2.12 2.12m-3.76 4.24h2m1 4.95l.71 -.71',
      },
    ],
  ],
  rotate: [['path', { d: 'M19.95 11a8 8 0 1 0 -.5 4m.5 5v-5h-5' }]],
  shield: [['path', { d: 'M12 3a12 12 0 0 0 8.5 3a12 12 0 0 1 -8.5 15a12 12 0 0 1 -8.5 -15a12 12 0 0 0 8.5 -3' }]],
  'users-group': [
    ['path', { d: 'M10 13a2 2 0 1 0 4 0a2 2 0 0 0 -4 0' }],
    ['path', { d: 'M8 21v-1a2 2 0 0 1 2 -2h4a2 2 0 0 1 2 2v1' }],
    ['path', { d: 'M15 5a2 2 0 1 0 4 0a2 2 0 0 0 -4 0' }],
    ['path', { d: 'M17 10h2a2 2 0 0 1 2 2v1' }],
    ['path', { d: 'M5 5a2 2 0 1 0 4 0a2 2 0 0 0 -4 0' }],
    ['path', { d: 'M3 13v-1a2 2 0 0 1 2 -2h2' }],
  ],
  video: [
    ['path', { d: 'M15 10l4.553 -2.276a1 1 0 0 1 1.447 .894v6.764a1 1 0 0 1 -1.447 .894l-4.553 -2.276v-4' }],
    ['path', { d: 'M3 8a2 2 0 0 1 2 -2h8a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-8a2 2 0 0 1 -2 -2l0 -8' }],
  ],
  'armchair-2': [
    ['path', { d: 'M5 10v-4a3 3 0 0 1 3 -3h8a3 3 0 0 1 3 3v4' }],
    ['path', { d: 'M16 15v-2a3 3 0 1 1 3 3v3h-14v-3a3 3 0 1 1 3 -3v2' }],
    ['path', { d: 'M8 12h8' }],
    ['path', { d: 'M7 19v2' }],
    ['path', { d: 'M17 19v2' }],
  ],
  'hand-finger-down': [
    ['path', { d: 'M8 12v8.5a1.5 1.5 0 0 0 3 0v-7.5' }],
    ['path', { d: 'M11 13.5v2a1.5 1.5 0 0 0 3 0v-2.5' }],
    ['path', { d: 'M14 14.5a1.5 1.5 0 0 0 3 0v-1.5' }],
    [
      'path',
      {
        d: 'M17 13.5a1.5 1.5 0 0 0 3 0v-4.5a6 6 0 0 0 -6 -6h-2h.208a6 6 0 0 0 -5.012 2.7l-.196 .3q -.468 .718 -3.286 5.728a1.5 1.5 0 0 0 .536 2.022c.734 .44 1.674 .325 2.28 -.28l1.47 -1.47',
      },
    ],
  ],
  'alert-triangle': [
    ['path', { d: 'M12 9v4' }],
    [
      'path',
      {
        d: 'M10.363 3.591l-8.106 13.534a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636 -2.87l-8.106 -13.536a1.914 1.914 0 0 0 -3.274 0',
      },
    ],
    ['path', { d: 'M12 16h.01' }],
  ],
  edit: [
    ['path', { d: 'M7 7h-1a2 2 0 0 0 -2 2v9a2 2 0 0 0 2 2h9a2 2 0 0 0 2 -2v-1' }],
    ['path', { d: 'M20.385 6.585a2.1 2.1 0 0 0 -2.97 -2.97l-8.415 8.385v3h3l8.385 -8.415' }],
    ['path', { d: 'M16 5l3 3' }],
  ],
  trash: [
    ['path', { d: 'M4 7l16 0' }],
    ['path', { d: 'M10 11l0 6' }],
    ['path', { d: 'M14 11l0 6' }],
    ['path', { d: 'M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2 -2l1 -12' }],
    ['path', { d: 'M9 7v-3a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v3' }],
  ],
  download: [
    ['path', { d: 'M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2' }],
    ['path', { d: 'M7 11l5 5l5 -5' }],
    ['path', { d: 'M12 4l0 12' }],
  ],
  upload: [
    ['path', { d: 'M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2' }],
    ['path', { d: 'M7 9l5 -5l5 5' }],
    ['path', { d: 'M12 4l0 12' }],
  ],
  'arrow-back-up': [
    ['path', { d: 'M9 14l-4 -4l4 -4' }],
    ['path', { d: 'M5 10h11a4 4 0 1 1 0 8h-1' }],
  ],
  share: [
    ['path', { d: 'M3 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0' }],
    ['path', { d: 'M15 6a3 3 0 1 0 6 0a3 3 0 1 0 -6 0' }],
    ['path', { d: 'M15 18a3 3 0 1 0 6 0a3 3 0 1 0 -6 0' }],
    ['path', { d: 'M8.7 10.7l6.6 -3.4' }],
    ['path', { d: 'M8.7 13.3l6.6 3.4' }],
  ],
  'info-circle': [
    ['path', { d: 'M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0' }],
    ['path', { d: 'M12 9h.01' }],
    ['path', { d: 'M11 12h1v4h1' }],
  ],
  'arrows-left-right': [
    ['path', { d: 'M21 17l-18 0' }],
    ['path', { d: 'M6 10l-3 -3l3 -3' }],
    ['path', { d: 'M3 7l18 0' }],
    ['path', { d: 'M18 20l3 -3l-3 -3' }],
  ],
  'arrow-narrow-right': [
    ['path', { d: 'M5 12l14 0' }],
    ['path', { d: 'M15 16l4 -4' }],
    ['path', { d: 'M15 8l4 4' }],
  ],
  dots: [
    ['path', { d: 'M4 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
    ['path', { d: 'M11 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
    ['path', { d: 'M18 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
  ],
  'arrows-sort': [
    ['path', { d: 'M3 9l4 -4l4 4m-4 -4v14' }],
    ['path', { d: 'M21 15l-4 4l-4 -4m4 4v-14' }],
  ],
  help: [
    ['path', { d: 'M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0' }],
    ['path', { d: 'M12 17l0 .01' }],
    ['path', { d: 'M12 13.5a1.5 1.5 0 0 1 1 -1.5a2.6 2.6 0 1 0 -3 -4' }],
  ],
  'chevron-left': [['path', { d: 'M15 6l-6 6l6 6' }]],
  'chevron-right': [['path', { d: 'M9 6l6 6l-6 6' }]],
  target: [
    ['path', { d: 'M11 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
    ['path', { d: 'M7 12a5 5 0 1 0 10 0a5 5 0 1 0 -10 0' }],
    ['path', { d: 'M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0' }],
  ],
  flame: [
    [
      'path',
      {
        d: 'M12 10.941c2.333 -3.308 .167 -7.823 -1 -8.941c0 3.395 -2.235 5.299 -3.667 6.706c-1.43 1.408 -2.333 3.294 -2.333 5.588c0 3.704 3.134 6.706 7 6.706c3.866 0 7 -3.002 7 -6.706c0 -1.712 -1.232 -4.403 -2.333 -5.588c-2.084 3.353 -3.257 3.353 -4.667 2.235',
      },
    ],
  ],
  trophy: [
    ['path', { d: 'M8 21l8 0' }],
    ['path', { d: 'M12 17l0 4' }],
    ['path', { d: 'M7 4l10 0' }],
    ['path', { d: 'M17 4v8a5 5 0 0 1 -10 0v-8' }],
    ['path', { d: 'M3 9a2 2 0 1 0 4 0a2 2 0 1 0 -4 0' }],
    ['path', { d: 'M17 9a2 2 0 1 0 4 0a2 2 0 1 0 -4 0' }],
  ],
  'chart-bar': [
    ['path', { d: 'M3 13a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v6a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -6' }],
    ['path', { d: 'M15 9a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v10a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -10' }],
    ['path', { d: 'M9 5a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v14a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -14' }],
    ['path', { d: 'M4 20h14' }],
  ],
  'crop-portrait': [['path', { d: 'M6 6a2 2 0 0 1 2 -2h8a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-8a2 2 0 0 1 -2 -2l0 -12' }]],
  'crop-landscape': [['path', { d: 'M4 8a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2l0 -8' }]],
  'user-question': [
    ['path', { d: 'M8 7a4 4 0 1 0 8 0a4 4 0 0 0 -8 0' }],
    ['path', { d: 'M6 21v-2a4 4 0 0 1 4 -4h3.5' }],
    ['path', { d: 'M19 22v.01' }],
    ['path', { d: 'M19 19a2.003 2.003 0 0 0 .914 -3.782a1.98 1.98 0 0 0 -2.414 .483' }],
  ],
  'calendar-event': [
    ['path', { d: 'M4 5m0 2a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2z' }],
    ['path', { d: 'M16 3l0 4' }],
    ['path', { d: 'M8 3l0 4' }],
    ['path', { d: 'M4 11l16 0' }],
    ['path', { d: 'M8 15h2v2h-2z' }],
  ],
  clock: [
    ['path', { d: 'M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0' }],
    ['path', { d: 'M12 7v5l3 3' }],
  ],
  bulb: [
    ['path', { d: 'M3 12h1m8 -9v1m8 8h1m-15.4 -6.4l.7 .7m12.1 -.7l-.7 .7' }],
    ['path', { d: 'M9 16a5 5 0 1 1 6 0a3.5 3.5 0 0 0 -1 3a2 2 0 0 1 -4 0a3.5 3.5 0 0 0 -1 -3' }],
    ['path', { d: 'M9.7 17l4.6 0' }],
  ],
  folder: [['path', { d: 'M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-11a2 2 0 0 1 2 -2' }]],
  link: [
    ['path', { d: 'M9 15l6 -6' }],
    ['path', { d: 'M11 6l.463 -.536a5 5 0 0 1 7.071 7.072l-.534 .464' }],
    ['path', { d: 'M13 18l-.397 .534a5.068 5.068 0 0 1 -7.127 0a4.972 4.972 0 0 1 0 -7.071l.524 -.463' }],
  ],
  bolt: [['path', { d: 'M13 3l0 7l6 0l-8 11l0 -7l-6 0l8 -11' }]],
  graph: [
    ['path', { d: 'M4 18v-12a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2' }],
    ['path', { d: 'M7 14l3 -3l2 2l3 -3l2 2' }],
  ],
  tool: [['path', { d: 'M7 10h3v-3l-3.5 -3.5a6 6 0 0 1 8 8l6 6a2 2 0 0 1 -3 3l-6 -6a6 6 0 0 1 -8 -8l3.5 3.5' }]],
  tools: [
    ['path', { d: 'M3 21h4l13 -13a1.5 1.5 0 0 0 -4 -4l-13 13v4' }],
    ['path', { d: 'M14.5 5.5l4 4' }],
    ['path', { d: 'M12 8l-5 -5l-4 4l5 5' }],
    ['path', { d: 'M7 8l-1.5 1.5' }],
    ['path', { d: 'M16 12l5 5l-4 4l-5 -5' }],
    ['path', { d: 'M16 17l-1.5 1.5' }],
  ],
  'users-check': [
    ['path', { d: 'M5 7a4 4 0 1 0 8 0a4 4 0 1 0 -8 0' }],
    ['path', { d: 'M3 21v-2c0 -2.209 1.791 -4 4 -4h4c.73 0 1.415 .196 2.004 .538' }],
    ['path', { d: 'M16 3.13a4 4 0 0 1 0 7.75' }],
    ['path', { d: 'M15 19l2 2l4 -4' }],
  ],
  speakerphone: [
    ['path', { d: 'M18 8a3 3 0 0 1 0 6' }],
    ['path', { d: 'M10 8v11a1 1 0 0 1 -1 1h-1a1 1 0 0 1 -1 -1v-5' }],
    [
      'path',
      {
        d: 'M12 8l4.524 -3.77a.9 .9 0 0 1 1.476 .692v12.156a.9 .9 0 0 1 -1.476 .692l-4.524 -3.77h-8a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h8',
      },
    ],
  ],
  wood: [
    ['path', { d: 'M6 5.5a6 2.5 0 1 0 12 0a6 2.5 0 1 0 -12 0' }],
    [
      'path',
      {
        d: 'M18 5.5v4.626a1.415 1.415 0 0 1 1.683 2.18l-.097 .108l-1.586 1.586v4c0 1.61 -2.54 2.925 -5.725 3l-.275 0c-3.314 0 -6 -1.343 -6 -3v-2l-1.586 -1.586a1.414 1.414 0 0 1 1.586 -2.287v-6.627',
      },
    ],
    ['path', { d: 'M10 12.5v1.5' }],
    ['path', { d: 'M14 16v1' }],
  ],
  'grip-vertical': [
    ['path', { d: 'M8 5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
    ['path', { d: 'M8 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
    ['path', { d: 'M8 19a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
    ['path', { d: 'M14 5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
    ['path', { d: 'M14 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
    ['path', { d: 'M14 19a1 1 0 1 0 2 0a1 1 0 1 0 -2 0' }],
  ],
});
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
function resolveName(name, seekSeconds = 15) {
  if (name === 'back' || name === 'forward') {
    const seconds = Number(seekSeconds),
      direction = name === 'back' ? 'backward' : 'forward';
    if ([15, 30, 60].includes(seconds)) return 'rewind-' + direction + '-' + seconds;
    return name === 'back' ? 'player-skip-back' : 'player-skip-forward';
  }
  return own(aliases, name) ? aliases[name] : own(glyphs, name) ? name : null;
}
function volumeName(volume, muted = false) {
  const value = Number(volume);
  if (muted || !Number.isFinite(value) || value <= 0) return 'volume-off';
  if (value < 10) return 'volume-4';
  if (value <= 50) return 'volume-2';
  return 'volume';
}
function svgMarkup(name, seekSeconds = 15) {
  const asset = resolveName(name, seekSeconds);
  if (!asset || !own(glyphs, asset)) throw new Error('Unknown uburoom icon: ' + name);
  const viewBox = asset === 'oomark' ? '528.41 544.4 298.99 249.1061' : '0 0 24 24';
  const linecap = asset === 'oomark' ? 'butt' : 'round';
  const cls = asset === 'oomark' ? ' class="oomark-icon"' : '';
  return (
    '<svg viewBox="' +
    viewBox +
    '" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="' +
    linecap +
    '" stroke-linejoin="round" aria-hidden="true" data-tabler-icon="' +
    asset +
    '"' +
    cls +
    '><use href="#icon-' +
    asset +
    '"></use></svg>'
  );
}
let cachedSprite;
function spriteMarkup() {
  if (cachedSprite) return cachedSprite;
  const symbols = [];
  for (const [id, shapes] of Object.entries(glyphs)) {
    const viewBox = id === 'oomark' ? '528.41 544.4 298.99 249.1061' : '0 0 24 24';
    const inner = shapes
      .map(
        ([tag, attrs]) =>
          '<' +
          tag +
          Object.entries(attrs)
            .map(([k, v]) => ' ' + k + '="' + v + '"')
            .join('') +
          '/>',
      )
      .join('');
    symbols.push('<symbol id="icon-' + id + '" viewBox="' + viewBox + '">' + inner + '</symbol>');
  }
  cachedSprite =
    '<svg id="icon-sprite" class="icon-sprite" hidden aria-hidden="true" width="0" height="0"><defs>' +
    symbols.join('') +
    '</defs></svg>';
  return cachedSprite;
}
export { svgMarkup, spriteMarkup, resolveName, volumeName, aliases, glyphs };
