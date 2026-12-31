/* Server settings → Network: where people watch, saved as one choice (server/network-settings.js). */

const PLACES = [
  ['home', 'My home network'],
  ['internet', 'The internet'],
  ['computer', 'This computer only'],
];
const ROUTES = [
  ['tailscale', 'Tailscale'],
  ['cloudflare', 'Cloudflare Tunnel'],
  ['caddy', 'Caddy / proxy'],
  ['https', 'Direct HTTPS'],
];
const ROUTE_HINTS = {
  tailscale: port =>
    `Free, with no domain or router changes. On this computer, run “tailscale funnel --bg ${port}”, then enter the address it prints.`,
  cloudflare: port => `Point your Cloudflare Tunnel at http://localhost:${port}.`,
  caddy: port => `Point Caddy or nginx at http://localhost:${port}.`,
  https: port =>
    `uburoom serves HTTPS itself. Forward port ${port} on your router to this computer. Without a certificate of your own, browsers show a security warning the first time.`,
};
const GUIDE = 'https://github.com/radbot44/uburoom/blob/main/docs/remote-access.md';
const PROXIES = { local: ['127.0.0.1', '::1'], published: ['172.30.0.0/24'] };

const withPort = (address, port) => {
  try {
    const url = new URL(address);
    if (Number.isInteger(port) && port > 0 && port < 65536) url.port = String(port);
    return url.origin;
  } catch {
    return address;
  }
};

/** The address people will open for a choice. */
export function networkAddress(choice, context) {
  if (choice.where === 'internet') return choice.publicUrl;
  const address = choice.where === 'home' ? context?.home : context?.computer;
  return address ? (context.published ? address : withPort(address, choice.port)) : '';
}

/**
 * @param {HTMLElement} panel
 * @param {{node: Function, onChange: (choice: any) => void}} services - `onChange` gets the edited choice
 */
export function mountNetworkSettings(panel, { node, onChange }) {
  let saved, choice, context;
  // What was typed for each route comes back when it is chosen again.
  const routes = new Map();
  const group = (parent, label, options, pick) => {
    const element = node('div', parent, null, 'button-group');
    element.setAttribute('role', 'group');
    element.setAttribute('aria-label', label);
    for (const [value, text] of options) {
      const button = node('button', element, text, 'group-button');
      button.type = 'button';
      button.dataset.value = value;
      button.addEventListener('click', () => pick(value));
    }
    return value => {
      for (const button of element.children)
        button.setAttribute('aria-pressed', String(button.dataset.value === value));
    };
  };
  const field = (parent, label, id, properties, hint) => {
    const wrapper = node('label', parent, null, 'server-settings-field');
    node('span', wrapper, label);
    const input = Object.assign(node('input', wrapper), { id, autocomplete: 'off', ...properties });
    if (hint) node('small', wrapper, hint, 'hint');
    return input;
  };

  const note = node('p', panel, '', 'hint');
  const showPlace = group(panel, 'Where people watch', PLACES, where => {
    if (where === choice.where) return;
    update({ where });
    show();
  });
  const port = field(panel, 'Port', 'server-network-port', { type: 'number', min: '1', max: '65535', required: true });
  port.step = '1';
  const portHint = node('small', port.parentElement, 'Set by the container’s port mapping', 'hint');
  // The three places share one area as tall as the largest, so choosing one moves nothing.
  const places = node('div', panel, null, 'server-network-places');
  const panes = Object.fromEntries(PLACES.map(([key]) => [key, node('div', places, null, 'server-network-place')]));
  const computerAddress = node('strong', node('p', panes.computer, 'Open uburoom at '));
  node('p', panes.computer, 'Nobody else can join. Good for trying it out.', 'hint');
  const homeText = node('p', panes.home);
  const homeHint = node('p', panes.home, '', 'hint');
  const showRoute = group(panes.internet, 'How it connects', ROUTES, route => {
    if (route === choice.route) return;
    routes.set(choice.route, { publicUrl: choice.publicUrl, trustedProxies: choice.trustedProxies });
    const kept = routes.get(route);
    update({
      route,
      publicUrl: kept?.publicUrl ?? choice.publicUrl,
      trustedProxies: kept?.trustedProxies ?? defaultProxies(),
    });
    show();
  });
  panes.internet.firstElementChild.classList.add('server-network-routes');
  const routeLine = node('p', panes.internet, null, 'hint server-network-route-hint');
  const routeHint = node('span', routeLine);
  const guide = node('a', routeLine, 'Remote access guide');
  Object.assign(guide, { href: GUIDE, target: '_blank', rel: 'noopener noreferrer' });
  const publicUrl = field(
    panes.internet,
    'Public HTTPS address',
    'server-network-public-url',
    { type: 'url', placeholder: 'https://watch.example.com' },
    'What people open in their browser.',
  );
  const options = node('div', panes.internet, null, 'server-network-places');
  const proxyPane = node('div', options, null, 'server-network-place');
  const proxies = field(
    proxyPane,
    'Trusted proxy addresses',
    'server-network-proxies',
    { type: 'text' },
    'Where your proxy or tunnel connects from. Keep the default when it runs on this computer.',
  );
  const lanPane = node('label', options, null, 'form-checkbox server-network-place');
  const lan = Object.assign(node('input', lanPane), { type: 'checkbox', id: 'server-network-lan' });
  node('span', lanPane, 'Also open it directly on the home network');
  // Last, so it can come and go without moving anything.
  const discordNote = node('p', panel, '', 'hint');

  const defaultProxies = () => (context?.published ? PROXIES.published : PROXIES.local).slice();
  function update(change) {
    choice = { ...choice, ...change };
    // Back at the saved place and route, what they do not use is the saved value again: no false change.
    const unused = choice.where !== 'internet' ? ['route', 'publicUrl', 'trustedProxies', 'allowLan'] : [];
    const result = { ...choice };
    if (choice.where === saved.where) for (const key of unused) result[key] = saved[key];
    onChange(result);
    renderNote();
  }
  function renderNote() {
    const address = networkAddress(choice, context);
    const changed = !!context && !!address && address !== context.current;
    note.textContent =
      `Changes apply after a restart. Then sign in at the new address within ${context?.trialMinutes ?? 15} minutes, ` +
      'or uburoom goes back to the current settings.';
    discordNote.textContent =
      context?.discordRedirect && changed
        ? `For Discord sign-in, add ${address}/auth/callback under OAuth2 → Redirects in the Discord Developer Portal.`
        : '';
  }
  function showPane(pane, visible) {
    pane.classList.toggle('server-network-hidden', !visible);
    pane.inert = !visible;
  }
  function show() {
    showPlace(choice.where);
    showRoute(choice.route);
    for (const [key, pane] of Object.entries(panes)) showPane(pane, key === choice.where);
    const internet = choice.where === 'internet',
      direct = choice.route === 'https',
      fixedProxy = choice.route === 'tailscale' && !context?.published;
    showPane(proxyPane, internet && !direct && !fixedProxy);
    showPane(lanPane, internet && direct && !context?.published);
    // Hidden fields must not hold back Save.
    publicUrl.required = internet;
    proxies.required = internet && !direct && !fixedProxy;
    if (publicUrl.value !== (choice.publicUrl || '')) publicUrl.value = choice.publicUrl || '';
    proxies.value = (choice.trustedProxies.length ? choice.trustedProxies : defaultProxies()).join(', ');
    lan.checked = choice.allowLan;
    renderAddresses();
  }
  function renderAddresses() {
    computerAddress.textContent = networkAddress({ ...choice, where: 'computer' }, context);
    const home = networkAddress({ ...choice, where: 'home' }, context);
    homeText.replaceChildren(home ? 'People on your network open ' : 'uburoom couldn’t find a home network address.');
    if (home) node('strong', homeText, home);
    homeHint.textContent = home
      ? 'Browsers show a certificate warning the first time. Each person accepts it once.'
      : context?.published
        ? 'Open uburoom at the Docker host’s LAN address, then come back here.'
        : 'Connect this computer to your network, then open Server settings again.';
    const used = Number.isInteger(choice.port) ? choice.port : saved.port;
    routeHint.textContent = ROUTE_HINTS[choice.route](used) + ' ';
    renderNote();
  }
  publicUrl.addEventListener('input', () => update({ publicUrl: publicUrl.value.trim() }));
  proxies.addEventListener('input', () =>
    update({
      trustedProxies: proxies.value
        .split(',')
        .map(entry => entry.trim())
        .filter(Boolean),
    }),
  );
  lan.addEventListener('change', () => update({ allowLan: lan.checked }));
  port.addEventListener('input', () => {
    update({ port: port.valueAsNumber });
    renderAddresses();
  });

  return {
    setContext(value) {
      context = value;
    },
    /** Shows a saved or kept draft choice. */
    write(value, base) {
      saved = base;
      choice = structuredClone(value);
      routes.clear();
      port.value = Number.isInteger(choice.port) ? String(choice.port) : '';
      port.readOnly = !!context?.published;
      portHint.hidden = !context?.published;
      // Leaving a local address: the public one is still to be entered.
      if (choice.where !== 'internet') choice = { ...choice, publicUrl: '', trustedProxies: defaultProxies() };
      show();
    },
  };
}
