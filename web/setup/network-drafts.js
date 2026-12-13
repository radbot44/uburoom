// @ts-check
/**
 * Per-route Step 5 ("Where will people watch?" -> "The internet") draft state for the first-run setup UI.
 *
 * Keeps `publicUrl`, `trustedProxies`, and `allowLan` isolated per route (`tailscale`, `cloudflare`, `caddy`, `https`)
 * so switching from Caddy or Cloudflare back to Tailscale never carries over a stale proxy IP or custom-domain URL,
 * and bare-metal Tailscale (`!published`) always submits loopback proxy addresses (`127.0.0.1, ::1`).
 */

const ROUTES = ['tailscale', 'cloudflare', 'caddy', 'https'];
const LOOPBACK_PROXIES = '127.0.0.1, ::1';
const PUBLISHED_DEFAULT_PROXIES = '172.30.0.0/24';

/**
 * @param {string} route
 * @param {boolean} published
 */
function defaultProxiesFor(route, published) {
  if (route === 'tailscale' && !published) return LOOPBACK_PROXIES;
  return published ? PUBLISHED_DEFAULT_PROXIES : LOOPBACK_PROXIES;
}

export function createNetworkRouteDrafts() {
  let published = false;
  let activeRoute = 'tailscale';
  let tailscaleAutoFilled = '';
  /** @type {Record<string, {publicUrl: string, trustedProxies: string, allowLan: boolean}> | null} */
  let drafts = null;

  /** @param {boolean} nextPublished */
  function ensureDrafts(nextPublished = published) {
    if (!drafts || nextPublished !== published) {
      published = nextPublished;
      drafts = Object.fromEntries(
        ROUTES.map(route => [
          route,
          {
            publicUrl: '',
            trustedProxies: defaultProxiesFor(route, published),
            allowLan: true,
          },
        ]),
      );
    }
    return drafts;
  }

  /** @param {string} [route] */
  function snapshot(route = activeRoute) {
    const map = ensureDrafts();
    const entry = map[route] || map.tailscale;
    return {
      route,
      publicUrl: entry.publicUrl,
      trustedProxies: route === 'tailscale' && !published ? LOOPBACK_PROXIES : entry.trustedProxies,
      allowLan: map.https.allowLan,
    };
  }

  /**
   * @param {string} value
   * @param {string} [route]
   */
  function setPublicUrl(value, route = activeRoute) {
    const map = ensureDrafts();
    const entry = map[route];
    if (!entry) return;
    const raw = String(value ?? '');
    const trimmed = raw.trim();
    if (route === 'tailscale' && tailscaleAutoFilled && trimmed === tailscaleAutoFilled) {
      entry.publicUrl = '';
      return;
    }
    if (route === 'tailscale') tailscaleAutoFilled = '';
    entry.publicUrl = raw;
  }

  /**
   * @param {string} value
   * @param {string} [route]
   */
  function setTrustedProxies(value, route = activeRoute) {
    const map = ensureDrafts();
    const entry = map[route];
    if (!entry || route === 'https' || (route === 'tailscale' && !published)) return;
    entry.trustedProxies = String(value ?? '');
  }

  /** @param {boolean} value */
  function setAllowLan(value) {
    ensureDrafts().https.allowLan = Boolean(value);
  }

  /**
   * Hydrates route drafts from `GET /setup/api/network` without leaking one route's settings into another.
   * @param {any} networkView
   */
  function loadFromServer(networkView) {
    const map = ensureDrafts(Boolean(networkView?.published));
    if (networkView?.routes && typeof networkView.routes === 'object') {
      for (const route of ROUTES) {
        const saved = networkView.routes[route];
        if (!saved || typeof saved !== 'object') continue;
        if (typeof saved.publicUrl === 'string') map[route].publicUrl = saved.publicUrl;
        if (route === 'https' && typeof saved.allowLan === 'boolean') map.https.allowLan = saved.allowLan;
        if (
          route !== 'https' &&
          !(route === 'tailscale' && !published) &&
          Array.isArray(saved.trustedProxies) &&
          saved.trustedProxies.length > 0
        ) {
          map[route].trustedProxies = saved.trustedProxies.join(', ');
        }
      }
    }
    activeRoute = ROUTES.includes(networkView?.route) ? networkView.route : 'tailscale';
    if (networkView?.where === 'internet') {
      map[activeRoute].publicUrl = networkView.publicUrl || '';
      if (activeRoute === 'https') {
        map.https.allowLan = networkView.allowLan !== false;
      } else if (
        !(activeRoute === 'tailscale' && !published) &&
        Array.isArray(networkView.trustedProxies) &&
        networkView.trustedProxies.length > 0
      ) {
        map[activeRoute].trustedProxies = networkView.trustedProxies.join(', ');
      }
    }
    tailscaleAutoFilled = '';
    return snapshot(activeRoute);
  }

  /**
   * Fills `https://<Self.DNSName>` on the Tailscale route only when the user has not typed a custom Tailscale URL.
   * @param {string} detectedDnsName
   * @param {string} currentInputValue
   */
  function autofillTailscale(detectedDnsName, currentInputValue) {
    if (activeRoute !== 'tailscale' || !detectedDnsName) return null;
    const map = ensureDrafts();
    if (map.tailscale.publicUrl.trim()) return null;
    const current = String(currentInputValue ?? '').trim();
    if (!current || current === tailscaleAutoFilled) {
      tailscaleAutoFilled = detectedDnsName;
      return detectedDnsName;
    }
    return null;
  }

  /**
   * Saves the outgoing route's draft, activates `nextRoute`, and returns the restored inputs for `nextRoute`
   * (auto-filling `detectedDnsName` when switching to Tailscale with an empty Tailscale URL draft).
   * @param {string} nextRoute
   * @param {{publicUrl?: string, trustedProxies?: string, allowLan?: boolean, detectedDnsName?: string}} [currentInputs]
   */
  function switchRoute(nextRoute, currentInputs = {}) {
    if (!ROUTES.includes(nextRoute)) return snapshot(activeRoute);
    if (currentInputs.publicUrl !== undefined) setPublicUrl(currentInputs.publicUrl, activeRoute);
    if (currentInputs.trustedProxies !== undefined) setTrustedProxies(currentInputs.trustedProxies, activeRoute);
    if (currentInputs.allowLan !== undefined) setAllowLan(currentInputs.allowLan);
    activeRoute = nextRoute;
    if (activeRoute !== 'tailscale') tailscaleAutoFilled = '';
    const next = snapshot(activeRoute);
    if (activeRoute === 'tailscale' && !next.publicUrl.trim() && currentInputs.detectedDnsName) {
      tailscaleAutoFilled = currentInputs.detectedDnsName;
      next.publicUrl = currentInputs.detectedDnsName;
    }
    return next;
  }

  /**
   * Builds the `POST /setup/api/network` payload, guaranteeing bare-metal Tailscale always submits loopback proxies.
   * @param {{where: string, port: string, publicUrl?: string, trustedProxies?: string, allowLan?: boolean}} inputs
   */
  function buildPayload({ where, port, publicUrl = '', trustedProxies = '', allowLan = true }) {
    if (where === 'internet') {
      setPublicUrl(publicUrl, activeRoute);
      setTrustedProxies(trustedProxies, activeRoute);
      setAllowLan(allowLan);
    }
    /** @type {Record<string, any>} */
    const payload = { where, port: String(port ?? '').trim() };
    if (where === 'internet') {
      payload.publicUrl = String(publicUrl ?? '').trim();
      payload.route = activeRoute;
      if (activeRoute === 'https') {
        payload.allowLan = Boolean(allowLan);
      } else if (activeRoute === 'tailscale' && !published) {
        payload.trustedProxies = LOOPBACK_PROXIES;
      } else {
        payload.trustedProxies = String(trustedProxies ?? '').trim();
      }
    }
    return payload;
  }

  return {
    loadFromServer,
    switchRoute,
    setPublicUrl,
    setTrustedProxies,
    setAllowLan,
    autofillTailscale,
    buildPayload,
    snapshot,
  };
}
