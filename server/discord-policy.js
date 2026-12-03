// @ts-check
'use strict';

const SNOWFLAKE = /^\d{17,20}$/;
const MAX_GUILDS = 50;
const MAX_CHANNELS = 500;
const ALLOWED_GUILD_KEYS = new Set([
  'external_events',
  'text_channels',
  'voice_channels',
  'default_text_channel',
  'default_voice_channel',
]);

function plainObject(value, message) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message);
}

function snowflakeList(raw, setting) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_CHANNELS)
    throw new Error(`${setting} must be a list of at most ${MAX_CHANNELS} quoted Discord channel IDs`);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !SNOWFLAKE.test(item))
      throw new Error(`${setting} requires quoted Discord channel IDs`);
    if (seen.has(item)) throw new Error(`${setting} must not repeat a channel ID`);
    seen.add(item);
    out.push(item);
  }
  return out;
}

function defaultChannel(raw, allowed, setting) {
  if (raw === undefined || raw === '') return '';
  if (typeof raw !== 'string' || !SNOWFLAKE.test(raw))
    throw new Error(`${setting} must be blank or a quoted Discord channel ID`);
  if (!allowed.includes(raw)) throw new Error(`${setting} must be listed in its allowed channels`);
  return raw;
}

/**
 * Validates and normalizes `discord.guild_defaults`.
 * @param {unknown} raw
 * @returns {Record<string, {externalEvents: boolean, textChannels: string[], voiceChannels: string[], defaultTextChannel: string, defaultVoiceChannel: string}>}
 */
function validateGuildDefaults(raw) {
  if (raw === undefined) return {};
  plainObject(raw, 'discord.guild_defaults must be a mapping keyed by quoted Discord server ID');
  const entries = Object.entries(raw);
  if (entries.length > MAX_GUILDS)
    throw new Error(`discord.guild_defaults supports at most ${MAX_GUILDS} Discord servers`);
  /** @type {Record<string, any>} */
  const out = {};
  for (const [guildId, entry] of entries) {
    if (!SNOWFLAKE.test(guildId)) throw new Error('discord.guild_defaults keys must be quoted Discord server IDs');
    plainObject(entry, `discord.guild_defaults.${guildId} must be a mapping`);
    for (const key of Object.keys(entry)) {
      if (!ALLOWED_GUILD_KEYS.has(key)) throw new Error(`Unknown setting in discord.guild_defaults.${guildId}: ${key}`);
    }
    const externalEvents = entry.external_events === undefined ? false : entry.external_events;
    if (typeof externalEvents !== 'boolean')
      throw new Error(`discord.guild_defaults.${guildId}.external_events must be true or false`);
    const textChannels = snowflakeList(entry.text_channels, `discord.guild_defaults.${guildId}.text_channels`);
    const voiceChannels = snowflakeList(entry.voice_channels, `discord.guild_defaults.${guildId}.voice_channels`);
    const defaultTextChannel = defaultChannel(
      entry.default_text_channel,
      textChannels,
      `discord.guild_defaults.${guildId}.default_text_channel`,
    );
    const defaultVoiceChannel = defaultChannel(
      entry.default_voice_channel,
      voiceChannels,
      `discord.guild_defaults.${guildId}.default_voice_channel`,
    );
    out[guildId] = {
      externalEvents,
      textChannels,
      voiceChannels,
      defaultTextChannel,
      defaultVoiceChannel,
    };
  }
  return out;
}

/**
 * Serializes normalized guild defaults back into config.yaml shape.
 * @param {Record<string, {externalEvents?: boolean, textChannels?: string[], voiceChannels?: string[], defaultTextChannel?: string, defaultVoiceChannel?: string}>} normalized
 */
function serializeGuildDefaults(normalized = {}) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const guildId of Object.keys(normalized).sort()) {
    const entry = normalized[guildId] || {};
    out[guildId] = {
      external_events: !!entry.externalEvents,
      text_channels: [...(entry.textChannels || [])],
      voice_channels: [...(entry.voiceChannels || [])],
      default_text_channel: entry.defaultTextChannel || '',
      default_voice_channel: entry.defaultVoiceChannel || '',
    };
  }
  return out;
}

/**
 * Resolves the effective Discord publishing policy for one guild.
 * Excluded guilds always win. Explicit `discord.guild_defaults[guildId]` entries replace
 * legacy `discord.share_channel_id` for that guild; unconfigured guilds fall back to the
 * legacy share channel's guild until explicitly configured.
 * @param {any} config
 * @param {string} guildId
 * @param {{legacyShareGuildId?: string}} [options]
 */
function guildPolicy(config, guildId, { legacyShareGuildId } = {}) {
  if (!guildId || config?.discordExcludedGuildIds?.includes(guildId)) {
    return {
      configured: false,
      excluded: true,
      legacy: false,
      externalEvents: false,
      textChannels: [],
      voiceChannels: [],
      defaultTextChannel: '',
      defaultVoiceChannel: '',
    };
  }
  const explicit = config?.discordGuildDefaults && Object.hasOwn(config.discordGuildDefaults, guildId);
  if (explicit) {
    const entry = config.discordGuildDefaults[guildId];
    return {
      configured: true,
      excluded: false,
      legacy: false,
      externalEvents: !!entry.externalEvents,
      textChannels: (entry.textChannels || []).slice(),
      voiceChannels: (entry.voiceChannels || []).slice(),
      defaultTextChannel: entry.defaultTextChannel || '',
      defaultVoiceChannel: entry.defaultVoiceChannel || '',
    };
  }
  if (config?.shareChannelId && legacyShareGuildId === guildId) {
    return {
      configured: true,
      excluded: false,
      legacy: true,
      externalEvents: true,
      textChannels: [config.shareChannelId],
      voiceChannels: [],
      defaultTextChannel: config.shareChannelId,
      defaultVoiceChannel: '',
    };
  }
  return {
    configured: false,
    excluded: false,
    legacy: false,
    externalEvents: false,
    textChannels: [],
    voiceChannels: [],
    defaultTextChannel: '',
    defaultVoiceChannel: '',
  };
}

function hasAnyDestination(config) {
  if (config?.shareChannelId) return true;
  const defaults = config?.discordGuildDefaults || {};
  for (const [guildId, entry] of Object.entries(defaults)) {
    if (config?.discordExcludedGuildIds?.includes(guildId)) continue;
    if (entry.externalEvents || entry.textChannels?.length || entry.voiceChannels?.length) return true;
  }
  return false;
}

function isEventAllowed(config, guildId, kind, channelId, options = {}) {
  const policy = guildPolicy(config, guildId, options);
  if (kind === 'external') return policy.externalEvents;
  if (kind === 'voice') return !!channelId && policy.voiceChannels.includes(channelId);
  return false;
}

function isTextChannelAllowed(config, guildId, channelId, options = {}) {
  const policy = guildPolicy(config, guildId, options);
  return !!channelId && policy.textChannels.includes(channelId);
}

module.exports = {
  SNOWFLAKE,
  validateGuildDefaults,
  serializeGuildDefaults,
  guildPolicy,
  hasAnyDestination,
  isEventAllowed,
  isTextChannelAllowed,
};
