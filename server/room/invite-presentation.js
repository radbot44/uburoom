'use strict';
const qrCode = require('qrcode-generator');
const { isLocalAddress } = require('../client-address');
const { BlockList, isIP } = require('node:net');

const localOnly = new BlockList();
localOnly.addSubnet('127.0.0.0', 8);
localOnly.addAddress('0.0.0.0');
localOnly.addAddress('::', 'ipv6');
localOnly.addAddress('::1', 'ipv6');

// Cache only the last rendered invite. Rerolled codes always get a new image.
let previousUrl, previousImage;
function invitePresentation(url) {
  const host = new URL(url).hostname.replace(/\.$/, '').replace(/^\[|\]$/g, '');
  const family = isIP(host);
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    (family && localOnly.check(host, family === 6 ? 'ipv6' : 'ipv4'))
  ) {
    return { computerOnly: true };
  }
  if (previousUrl !== url) {
    const code = qrCode(0, 'M');
    code.addData(url, 'Byte');
    code.make();
    previousImage = code.createDataURL(4);
    previousUrl = url;
  }
  const networkHint = host.endsWith('.ts.net')
    ? 'Use the same Tailscale network unless the host enabled public access with Funnel.'
    : (family && isLocalAddress(host)) || host.endsWith('.local') || (!family && !host.includes('.'))
      ? 'Use a device on the same network as the server.'
      : 'Use a device that can reach this server address.';
  return { inviteQr: previousImage, networkHint };
}

module.exports = { invitePresentation };
