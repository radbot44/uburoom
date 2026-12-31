import { NO_TAILSCALE, describeTailscale, sameTailscaleStatus, tailscaleAddress } from './tailscale-status.js';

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
  tailscale: () => 'Free, with no domain or router changes. Friends don’t need Tailscale on their device.',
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
 * @param {{node: Function, onChange: (choice: any) => void, request: (path: string, data?: any) => Promise<any>}} services -
 *   `onChange` gets the edited choice
 */
export function mountNetworkSettings(panel, { node, onChange, request }) {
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
    void checkTailscale();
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
      // A Tailscale address belongs to Tailscale; the other routes can share one.
      publicUrl: kept?.publicUrl ?? ([route, choice.route].includes('tailscale') ? '' : choice.publicUrl),
      trustedProxies: kept?.trustedProxies ?? defaultProxies(),
    });
    show();
    void checkTailscale();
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
  // Buttons first: the text under them changes with every check.
  const tailscalePane = node('div', options, null, 'server-network-place server-network-tailscale');
  const tailscaleActions = node('div', tailscalePane, null, 'server-network-actions');
  const recheck = node('button', tailscaleActions, 'Recheck', 'quiet');
  const enable = node('button', tailscaleActions, 'Enable Funnel', 'quiet');
  recheck.type = enable.type = 'button';
  const tailscaleText = node('p', tailscalePane);
  tailscaleText.setAttribute('role', 'status');
  const tailscaleDetail = node('p', tailscalePane, '', 'hint');
  let tailscale, funnel, autofilled, enabling;
  let probe = 0;
  const usesTailscale = () => choice?.where === 'internet' && choice.route === 'tailscale';
  const visible = () => panel.getClientRects().length > 0;
  const usedPort = () => (Number.isInteger(choice.port) ? choice.port : saved.port);
  const outside = (parent, text, href) =>
    Object.assign(node('a', parent, text), { href, target: '_blank', rel: 'noopener noreferrer' });
  function renderTailscale() {
    const view = describeTailscale(tailscale, funnel, {
      port: usedPort(),
      published: context?.published,
      unsaved: choice.publicUrl !== context?.current,
    });
    tailscaleText.textContent = enabling ? 'Enabling Funnel…' : view.status;
    tailscaleDetail.replaceChildren(enabling ? '' : view.detail + ' ');
    if (!enabling && view.link === 'download')
      outside(tailscaleDetail, 'Download Tailscale', 'https://tailscale.com/download');
    if (!enabling && view.link === 'dns') {
      tailscaleDetail.append('Turn both on in ');
      outside(tailscaleDetail, 'Tailscale DNS settings', 'https://login.tailscale.com/admin/dns');
      tailscaleDetail.append(', then click Recheck.');
    }
    if (!enabling && view.link === 'approve') {
      tailscaleDetail.append('Open the ');
      outside(tailscaleDetail, 'Tailscale Funnel approval page', view.approveUrl);
      tailscaleDetail.append(', allow Funnel, then click Enable Funnel again.');
    }
    if (!enabling && view.showCommand) {
      tailscaleDetail.append(' Command: ');
      node('code', tailscaleDetail, view.command);
    }
    recheck.disabled = enabling || !!view.checking;
    enable.disabled = !!enabling;
    enable.classList.toggle('server-network-hidden', !view.canEnable);
  }
  /** Fills in the address found, unless one was typed. */
  function applyTailscale(status) {
    tailscale = status;
    const address = tailscaleAddress(status);
    if (address && usesTailscale() && visible() && (!choice.publicUrl || choice.publicUrl === autofilled)) {
      autofilled = address;
      if (choice.publicUrl !== address) {
        update({ publicUrl: address });
        publicUrl.value = address;
      }
    }
    renderTailscale();
  }
  async function checkTailscale({ quiet = !!tailscale } = {}) {
    if (!usesTailscale() || enabling || !visible()) return;
    const mine = ++probe;
    if (!quiet) {
      tailscale = 'loading';
      funnel = undefined;
      renderTailscale();
    }
    const status = await request('/api/operator/network/tailscale').catch(() => NO_TAILSCALE);
    if (mine !== probe || !choice) return;
    if (quiet && funnel?.needsApproval && (status.funnelEnabled || status.funnelActive)) funnel = undefined;
    else if (quiet && sameTailscaleStatus(tailscale, status) && choice.publicUrl) return;
    applyTailscale(status);
  }
  recheck.addEventListener('click', () => void checkTailscale({ quiet: false }));
  enable.addEventListener('click', async () => {
    if (enabling) return;
    enabling = true;
    probe++;
    renderTailscale();
    funnel = await request('/api/operator/network/tailscale/funnel', { port: usedPort() }).catch(error => ({
      ok: false,
      error: error.message,
    }));
    enabling = false;
    if (choice) applyTailscale((funnel.ok && funnel.status) || tailscale);
  });
  // Back from installing Tailscale, signing in or approving Funnel in another window.
  panel.ownerDocument.defaultView.addEventListener('focus', () => void checkTailscale());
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
    showPane(tailscalePane, internet && choice.route === 'tailscale');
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
    routeHint.textContent = ROUTE_HINTS[choice.route](usedPort()) + ' ';
    renderTailscale();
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
    // The last attempt was for another port.
    funnel = undefined;
    update({ port: port.valueAsNumber });
    renderAddresses();
  });

  return {
    /** The Network section came into view. */
    opened() {
      void checkTailscale();
    },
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
      // Once the section is on screen.
      queueMicrotask(() => void checkTailscale());
    },
  };
}
