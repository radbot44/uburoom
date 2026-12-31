// @ts-check
/* What Tailscale on the server needs next, in words: shown by setup and by Server settings → Network. */

/**
 * @typedef {{installed: boolean, loggedIn: boolean, dnsName: string, funnelEnabled: boolean, funnelActive: boolean, funnelPort: number | null}} TailscaleStatus
 * @typedef {{ok: boolean, verified?: boolean, needsApproval?: boolean, command?: string, error?: string, enableUrl?: string}} FunnelResult
 */

export const NO_TAILSCALE = {
  installed: false,
  loggedIn: false,
  dnsName: '',
  funnelEnabled: false,
  funnelActive: false,
  funnelPort: null,
};

/**
 * @param {any} a
 * @param {any} b
 */
export function sameTailscaleStatus(a, b) {
  return (
    Boolean(a && typeof a === 'object' && b && typeof b === 'object') &&
    Object.keys(NO_TAILSCALE).every(key => a[key] === b[key])
  );
}

/** The https://*.ts.net address found, or ''. @param {any} status */
export const tailscaleAddress = status => (status?.loggedIn && status.dnsName) || '';

/**
 * @param {TailscaleStatus | 'loading' | null | undefined} status
 * @param {FunnelResult | null | undefined} result - the last attempt to turn Funnel on
 * @param {{port: number, published?: boolean, unsaved?: boolean}} context - `unsaved` means uburoom does not
 *   use this address until the settings are saved and it restarts
 * @returns {{status: string, detail: string, link?: 'download' | 'dns' | 'approve', approveUrl?: string,
 *   command: string, showCommand: boolean, canEnable: boolean, checking?: boolean}}
 */
export function describeTailscale(status, result, { port, published = false, unsaved = false }) {
  const command = result?.command || `tailscale funnel --bg ${port}`;
  const view = { status: '', detail: '', command, showCommand: false, canEnable: false };
  if (!status || status === 'loading')
    return { ...view, status: 'Checking Tailscale on this computer…', checking: true };
  const ready = !!(status.installed && status.loggedIn && status.dnsName && !published);
  if (result && !result.ok) {
    const approve = /** @type {const} */ ('approve');
    const link = result.enableUrl ? { link: approve, approveUrl: result.enableUrl } : {};
    if (result.needsApproval && result.enableUrl)
      return {
        ...view,
        ...link,
        status: 'Allow Tailscale Funnel for your tailnet.',
        showCommand: published,
        canEnable: ready,
      };
    return {
      ...view,
      ...link,
      status: 'Could not enable Tailscale Funnel automatically.',
      detail: result.error || 'Run the command below in a terminal instead.',
      showCommand: true,
      canEnable: ready,
    };
  }
  if (!status.installed)
    return published
      ? {
          ...view,
          status: 'Install Tailscale on the Docker host to share over HTTPS without a custom domain.',
          detail: 'Run Tailscale on the Docker host and enter your https://*.ts.net address.',
          showCommand: true,
        }
      : {
          ...view,
          status: 'Tailscale was not detected on this computer.',
          detail: 'Install Tailscale and sign in to fill in your https://*.ts.net address automatically.',
          link: 'download',
        };
  if (!status.loggedIn)
    return {
      ...view,
      status: 'Tailscale is installed, but not signed in.',
      detail: 'Open Tailscale on this computer and sign in, then return here or click Recheck.',
    };
  if (!status.dnsName)
    return { ...view, status: 'Tailscale is running, but MagicDNS and HTTPS are not enabled yet.', link: 'dns' };
  if (status.funnelActive && (status.funnelPort === null || status.funnelPort === port))
    return {
      ...view,
      status: `Tailscale Funnel is active at ${status.dnsName} (port ${port}).`,
      detail: unsaved
        ? 'Save and restart to finish. Friends can then open this address in any browser, without Tailscale. A new address can take up to 10 minutes to work for them.'
        : 'Friends can open this address in any browser, without Tailscale. A new address can take up to 10 minutes to work for them.',
    };
  if (status.funnelActive && status.funnelPort)
    return {
      ...view,
      status: `Tailscale detected (${status.dnsName}). Funnel currently points to port ${status.funnelPort}.`,
      detail: `Enabling Funnel on port ${port} replaces that. You can also run the command in a terminal.`,
      showCommand: !published,
      canEnable: !published,
    };
  if (result?.ok && result.verified === false)
    return {
      ...view,
      status: `Tailscale Funnel configured for port ${port}, not yet verified.`,
      detail:
        'Tailscale accepted the command, but the follow-up status check did not confirm an active Funnel yet. Click Recheck or run tailscale funnel status.',
      showCommand: true,
      canEnable: !published,
    };
  return {
    ...view,
    status: `Tailscale ready: ${status.dnsName}`,
    detail: published
      ? 'Publish this port on the Docker host with Tailscale Funnel (or Tailscale Serve for your tailnet only).'
      : status.funnelEnabled
        ? 'Turn on Tailscale Funnel for friends over the internet (or run tailscale serve for your tailnet only).'
        : 'Enable Tailscale Funnel for friends over the internet.',
    showCommand: published,
    canEnable: !published,
  };
}
