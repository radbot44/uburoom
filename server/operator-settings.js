'use strict';
const { CAPABILITIES } = require('../shared/sync/policy.mjs');

// Deliberate allowlist of nonprivate running settings. Never spread config or
// its nested objects here: future configuration fields are private by default.
function runningSettings(config, { canRestart = Boolean(process.send) } = {}) {
  const select = (source, keys) => Object.fromEntries(keys.map(key => [key, source?.[key]]));
  const permissions = source => select(source, CAPABILITIES);
  const transcoding = config.transcoding;
  const ubuplayer = config.ubuplayer !== undefined ? !!config.ubuplayer : transcoding?.ubuplayer !== false;
  return {
    source: 'running',
    canRestart: Boolean(canRestart),
    settings: {
      access: select(config.accessPolicy, ['discordServer', 'sourceMembers', 'password', 'accounts', 'publicWeb']),
      rooms: {
        defaultRoom: !!config.defaultRoom,
        creators: config.roomCreators,
        limits: select(config.roomLimits, [
          'maxSaved',
          'maxOpen',
          'minRetained',
          'inactiveDays',
          'maxMembers',
          'maxPeople',
          'recoverySeconds',
          'maxQueue',
          'maxHistory',
        ]),
        hostPermissions: permissions(config.roomPermissions?.host),
        viewerPermissions: permissions(config.roomPermissions?.viewer),
      },
      discord: {
        excludedGuildIds: (config.discordExcludedGuildIds || []).slice(),
        shareChannelId: config.shareChannelId || '',
        guildDefaults: structuredClone(config.discordGuildDefaults || {}),
      },
      events: {
        schedulers: config.events?.schedulers || 'trusted',
      },
      guests: {
        issuers: config.guests?.issuers || 'admins',
      },
      directory: select(config.directory, ['discord']),
      uploads: {
        enabled: !!config.uploads?.enabled,
        maxFileMb: Math.round((config.uploads?.maxFileBytes || 4096 * 1024 * 1024) / (1024 * 1024)),
        maxTotalMb: Math.round((config.uploads?.maxTotalBytes || 20480 * 1024 * 1024) / (1024 * 1024)),
        expireHours: config.uploads?.expireHours ?? 24,
      },
      downloads: {
        ...select(config.downloads, [
          'enabled',
          'allowOriginal',
          'allowConverted',
          'converted',
          'convertedOff',
          'maxCopiesPerPerson',
          'maxUploadMbps',
          'keepHours',
        ]),
        libraries: config.downloads?.libraries ? structuredClone(config.downloads.libraries) : null,
        maxTotalGb: Math.round((config.downloads?.maxTotalBytes || 100 * 1024 ** 3) / 1024 ** 3),
      },
      transcoding: {
        ...select(transcoding, ['policy', 'provider', 'uburoom', 'encoder', 'cpuFallback', 'maxJobs']),
        ubuplayer,
        formats: transcoding?.formats?.slice() || [],
        allowOriginal: !!transcoding?.qualities?.some(quality => quality.id === 'direct'),
        qualities: (transcoding?.qualities || [])
          .filter(quality => quality.id !== 'direct')
          .map(quality => ({ height: quality.height, mbps: quality.bitrate / 1000 })),
      },
    },
  };
}

module.exports = { runningSettings };
