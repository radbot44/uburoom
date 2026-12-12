import { DiscordSDK as ActivitySDK } from '@discord/embedded-app-sdk';
import { withinDiscordLimits } from './discord-payload.mjs';

// SDK 2.5.0 checks the message origin before dispatching here. Bound both
// paths before its embedded Zod parses anything (GHSA-mrhx-c7xc-m3w5).
export class DiscordSDK extends ActivitySDK {
  handleFrame(payload) {
    if (withinDiscordLimits(payload)) return super.handleFrame(payload);
  }

  handleClose(payload) {
    if (withinDiscordLimits(payload)) return super.handleClose(payload);
  }
}
