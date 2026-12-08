#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const { configPath, parseConfig, normalizeConfig } = require('../server/config');
const { credentialVault, authenticateDatabaseEnvelopes } = require('../server/accounts');
const { findOnPath, findBundledTool, findSiblingTool } = require('../server/media-tools');

const { readBuildIdentity } = require('../server/build-identity');

/**
 * @typedef {{
 *   category: string,
 *   name: string,
 *   status: 'pass' | 'warn' | 'fail',
 *   message: string,
 *   remediation?: string,
 *   details?: any
 * }} DoctorCheck
 */

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const color = {
  green: t => (useColor ? `\x1b[32m${t}\x1b[0m` : t),
  yellow: t => (useColor ? `\x1b[33m${t}\x1b[0m` : t),
  red: t => (useColor ? `\x1b[31m${t}\x1b[0m` : t),
  bold: t => (useColor ? `\x1b[1m${t}\x1b[0m` : t),
  dim: t => (useColor ? `\x1b[2m${t}\x1b[0m` : t),
};

function formatStatus(status) {
  if (status === 'pass') return color.green('[PASS]');
  if (status === 'warn') return color.yellow('[WARN]');
  return color.red('[FAIL]');
}

async function checkRuntime() {
  /** @type {DoctorCheck[]} */
  const checks = [];

  // Node.js engine check
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    checks.push({
      category: 'Runtime',
      name: 'Node.js version',
      status: 'fail',
      message: `Node.js ${process.version} is unsupported. uburoom requires Node.js >= 22.13.0.`,
      remediation: 'Install Node.js 22 LTS (>= 22.13.0) from https://nodejs.org',
    });
  } else {
    checks.push({
      category: 'Runtime',
      name: 'Node.js version',
      status: 'pass',
      message: `Node.js ${process.version} (${process.platform} ${process.arch})`,
    });
  }

  // SQLite availability
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE _diag (id INTEGER PRIMARY KEY); INSERT INTO _diag VALUES (1);');
    const row = db.prepare('SELECT id FROM _diag').get();
    db.close();
    if (row && row.id === 1) {
      checks.push({
        category: 'Runtime',
        name: 'SQLite engine',
        status: 'pass',
        message: 'Built-in node:sqlite is operational',
      });
    } else {
      throw new Error('SQLite test query returned unexpected result');
    }
  } catch (error) {
    checks.push({
      category: 'Runtime',
      name: 'SQLite engine',
      status: 'fail',
      message: `Built-in node:sqlite failed to initialize: ${error.message}`,
      remediation: 'Ensure you are running an official Node.js build with SQLite support enabled (Node.js 22+).',
    });
  }

  return checks;
}

function checkConfiguration(configFile) {
  /** @type {DoctorCheck[]} */
  const checks = [];
  let rawSource = '';
  let parsedConfig = null;
  let normalizedConfig = null;

  if (!fs.existsSync(configFile)) {
    checks.push({
      category: 'Configuration',
      name: 'Config file presence',
      status: 'fail',
      message: `Configuration file not found at: ${configFile}`,
      remediation: 'Copy config.example.yaml to config.yaml and edit your server settings.',
    });
    return { checks, config: null };
  }

  try {
    rawSource = fs.readFileSync(configFile, 'utf8');
    if (!rawSource.trim()) {
      checks.push({
        category: 'Configuration',
        name: 'Config content',
        status: 'fail',
        message: `Configuration file is empty: ${configFile}`,
        remediation: 'Copy settings from config.example.yaml into your config.yaml.',
      });
      return { checks, config: null };
    }
  } catch (err) {
    checks.push({
      category: 'Configuration',
      name: 'Config readability',
      status: 'fail',
      message: `Cannot read configuration file (${err.code}): ${configFile}`,
      remediation: 'Check file permissions on config.yaml.',
    });
    return { checks, config: null };
  }

  try {
    parsedConfig = parseConfig(rawSource);
  } catch (err) {
    checks.push({
      category: 'Configuration',
      name: 'YAML syntax',
      status: 'fail',
      message: `YAML parsing failed: ${err.message}`,
      remediation: 'Check config.yaml for syntax errors, improper indentation, or unescaped characters.',
    });
    return { checks, config: null };
  }

  try {
    normalizedConfig = normalizeConfig(parsedConfig, {
      base: path.dirname(path.resolve(configFile)),
      discoverTools: false,
    });
    checks.push({
      category: 'Configuration',
      name: 'Config schema & validation',
      status: 'pass',
      message: `Valid YAML syntax and schema (${path.basename(configFile)})`,
    });
  } catch (err) {
    checks.push({
      category: 'Configuration',
      name: 'Config schema & validation',
      status: 'fail',
      message: `Configuration validation error: ${err.message}`,
      remediation: 'Compare your config.yaml settings against config.example.yaml.',
    });
    return { checks, config: null };
  }

  // Public URL validation
  const pub = normalizedConfig.publicUrl;
  if (!pub.startsWith('https://')) {
    checks.push({
      category: 'Configuration',
      name: 'Public URL protocol',
      status: 'warn',
      message: `server.public_url uses ${pub.split(':')[0]}:// (${pub}). HTTPS is strongly recommended for production, Discord Activities, and browser security.`,
      remediation: 'Configure a valid HTTPS domain and TLS certificate.',
    });
  } else {
    checks.push({
      category: 'Configuration',
      name: 'Public URL protocol',
      status: 'pass',
      message: `HTTPS public origin: ${pub}`,
    });
  }

  if (normalizedConfig.lanUrl) {
    if (normalizedConfig.lanUrl === 'auto') {
      const { detectLanOrigins } = require('../server/origins');
      const detected = [...detectLanOrigins(normalizedConfig)];
      checks.push({
        category: 'Configuration',
        name: 'LAN URL protocol',
        status: 'pass',
        message: `HTTPS LAN origins (auto on port ${normalizedConfig.port}): ${detected.join(', ') || 'none detected'}`,
      });
    } else {
      checks.push({
        category: 'Configuration',
        name: 'LAN URL protocol',
        status: 'pass',
        message: `HTTPS LAN origin: ${normalizedConfig.lanUrl}`,
      });
    }
    if (normalizedConfig.listen === 'http-proxy') {
      checks.push({
        category: 'Configuration',
        name: 'LAN URL with http-proxy',
        status: 'warn',
        message: `server.lan_url (${normalizedConfig.lanUrl}) is set with server.listen: 'http-proxy', which rejects direct LAN connections.`,
        remediation:
          normalizedConfig.lanUrl === 'auto'
            ? "Use server.listen: 'https' for server.lan_url: 'auto', or set an explicit HTTPS origin served by a proxy in server.trusted_proxies."
            : "Use server.listen: 'https' for direct LAN access, or serve server.lan_url over HTTPS through a proxy in server.trusted_proxies.",
      });
    } else if (['127.0.0.1', '::1', 'localhost'].includes(normalizedConfig.host)) {
      checks.push({
        category: 'Configuration',
        name: 'LAN URL bind address',
        status: 'warn',
        message: `server.lan_url (${normalizedConfig.lanUrl}) is set, but server.host is loopback-only (${normalizedConfig.host}).`,
        remediation: "Set server.host to '0.0.0.0' or your LAN IP so other devices on the network can reach it.",
      });
    }
  }

  return { checks, config: normalizedConfig };
}

async function checkPortAvailability(host, port) {
  /** @type {DoctorCheck[]} */
  const checks = [];

  await new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', err => {
      if (err.code === 'EADDRINUSE') {
        checks.push({
          category: 'Network',
          name: `Port ${port} availability`,
          status: 'fail',
          message: `Port ${port} on ${host} is already in use by another process.`,
          remediation: `Stop the existing uburoom or conflicting process, or change server.port in config.yaml.`,
        });
      } else {
        checks.push({
          category: 'Network',
          name: `Port ${port} availability`,
          status: 'warn',
          message: `Port probe returned unexpected error (${err.code}): ${err.message}`,
        });
      }
      resolve();
    });
    probe.once('listening', () => {
      probe.close(() => {
        checks.push({
          category: 'Network',
          name: `Port ${port} availability`,
          status: 'pass',
          message: `Port ${port} is available on ${host}`,
        });
        resolve();
      });
    });
    try {
      probe.listen(port, host);
    } catch (e) {
      checks.push({
        category: 'Network',
        name: `Port ${port} availability`,
        status: 'warn',
        message: `Could not probe port ${port}: ${e.message}`,
      });
      resolve();
    }
  });

  return checks;
}

function checkStorageAndKey(config) {
  /** @type {DoctorCheck[]} */
  const checks = [];
  const keyFile = config.credentialKeyFile;
  const dataDir = path.dirname(config.accountFile);
  const dbFile = config.accountFile;

  // 1. Key file verification
  if (!fs.existsSync(keyFile)) {
    if (fs.existsSync(dbFile)) {
      checks.push({
        category: 'Storage & Keys',
        name: 'Credential encryption key',
        status: 'fail',
        message: `Database exists at ${dbFile}, but credential key is missing at: ${keyFile}`,
        remediation:
          'Existing tokens and account secrets cannot be decrypted without the original 32-byte key. Restore your backup credentials.key.',
      });
    } else {
      checks.push({
        category: 'Storage & Keys',
        name: 'Credential encryption key',
        status: 'warn',
        message: `Credential key does not exist yet at: ${keyFile} (will be generated automatically on first server startup).`,
      });
    }
  } else {
    try {
      const stats = fs.statSync(keyFile);
      if (stats.size !== 32) {
        checks.push({
          category: 'Storage & Keys',
          name: 'Credential encryption key',
          status: 'fail',
          message: `Key file size is ${stats.size} bytes. Credential encryption requires an exact 32-byte (256-bit) AES key.`,
          remediation:
            'Ensure the key was generated with crypto.randomBytes(32). Never truncate or pad an existing database key.',
        });
      } else {
        checks.push({
          category: 'Storage & Keys',
          name: 'Credential encryption key',
          status: 'pass',
          message: `Valid 32-byte credential key (${keyFile})`,
        });
      }
    } catch (err) {
      checks.push({
        category: 'Storage & Keys',
        name: 'Credential encryption key',
        status: 'fail',
        message: `Cannot access credential key file (${err.code}): ${keyFile}`,
      });
    }
  }

  // 2. Data directory verification
  try {
    if (!fs.existsSync(dataDir)) {
      checks.push({
        category: 'Storage & Keys',
        name: 'Data directory',
        status: 'pass',
        message: `Data directory will be created at: ${dataDir}`,
      });
    } else {
      fs.accessSync(dataDir, fs.constants.R_OK | fs.constants.W_OK);
      checks.push({
        category: 'Storage & Keys',
        name: 'Data directory',
        status: 'pass',
        message: `Data directory is writable (${dataDir})`,
      });
    }
  } catch (err) {
    checks.push({
      category: 'Storage & Keys',
      name: 'Data directory',
      status: 'fail',
      message: `Data directory at ${dataDir} is not writable (${err.code}).`,
      remediation: 'Verify write permissions for the user account running uburoom.',
    });
  }

  // 3. Existing SQLite integrity check
  if (fs.existsSync(dbFile)) {
    let db;
    try {
      const { DatabaseSync } = require('node:sqlite');
      db = new DatabaseSync(dbFile, { readOnly: true });
      const result = db.prepare('PRAGMA integrity_check;').get();
      if (result && (result.integrity_check === 'ok' || Object.values(result)[0] === 'ok')) {
        checks.push({
          category: 'Storage & Keys',
          name: 'SQLite database integrity',
          status: 'pass',
          message: `SQLite database integrity verified (${path.basename(dbFile)})`,
        });

        // Read-only schema compatibility check
        const version = db.prepare('PRAGMA user_version').get()?.user_version;
        const tables = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
          .all();
        let schemaValid = false;
        if (tables.length > 0 || version !== 0) {
          try {
            const { initializeSchema } = require('../server/storage');
            initializeSchema(db, { checkOnly: true });
            schemaValid = true;
            const userCount = db.prepare('SELECT count(*) as count FROM users').get()?.count ?? 0;
            const roomCount = db.prepare('SELECT count(*) as count FROM watch_rooms').get()?.count ?? 0;
            checks.push({
              category: 'Storage & Keys',
              name: 'Database schema compatibility',
              status: 'pass',
              message: `Database schema verified (${userCount} active users, ${roomCount} rooms)`,
            });
          } catch (schemaErr) {
            checks.push({
              category: 'Storage & Keys',
              name: 'Database schema compatibility',
              status: 'fail',
              message: `Incompatible database schema: ${schemaErr.message}`,
              remediation: 'Restore a matched database backup or run a migration script before starting.',
            });
          }
        }

        // When both a schema-valid dbFile and 32-byte keyFile exist, authenticate envelopes via shared vault helper
        if (schemaValid && fs.existsSync(keyFile)) {
          try {
            const keyStats = fs.statSync(keyFile);
            if (keyStats.size === 32) {
              const keyRaw = fs.readFileSync(keyFile);
              authenticateDatabaseEnvelopes(db, credentialVault(keyRaw));
              checks.push({
                category: 'Storage & Keys',
                name: 'Credential key match',
                status: 'pass',
                message: 'Credential key authenticated encrypted database secrets',
              });
            }
          } catch (cryptoErr) {
            checks.push({
              category: 'Storage & Keys',
              name: 'Credential key match',
              status: 'fail',
              message: `Credential key failed to decrypt database secrets: ${cryptoErr.message}`,
              remediation: 'Restore the exact 32-byte credential key that matches this database.',
            });
          }
        }
      } else {
        checks.push({
          category: 'Storage & Keys',
          name: 'SQLite database integrity',
          status: 'fail',
          message: `SQLite database failed integrity check: ${JSON.stringify(result)}`,
          remediation: 'Database appears corrupted. Check storage disk health or restore from a recent backup.',
        });
      }
    } catch (err) {
      checks.push({
        category: 'Storage & Keys',
        name: 'SQLite database integrity',
        status: 'warn',
        message: `Could not verify database integrity: ${err.message}`,
      });
    } finally {
      if (db) {
        try {
          db.close();
        } catch {}
      }
    }
  }

  // 4. Log file destination check (if configured)
  if (config.logging?.file) {
    const logFile = config.logging.file;
    const logDir = path.dirname(logFile);
    try {
      if (!fs.existsSync(logDir)) {
        checks.push({
          category: 'Storage & Keys',
          name: 'Log directory',
          status: 'pass',
          message: `Log directory will be created at: ${logDir}`,
        });
      } else {
        fs.accessSync(logDir, fs.constants.R_OK | fs.constants.W_OK);
        checks.push({
          category: 'Storage & Keys',
          name: 'Log directory',
          status: 'pass',
          message: `Log directory is writable (${logDir})`,
        });
      }
    } catch (err) {
      checks.push({
        category: 'Storage & Keys',
        name: 'Log directory',
        status: 'fail',
        message: `Log directory at ${logDir} is not writable (${err.code}).`,
        remediation:
          'Verify write permissions for the user account running uburoom or choose a different logging.file path.',
      });
    }
  }

  // 5. Playback diagnostics folder (if kept)
  if (config.diagnostics?.enabled) {
    const { directory, keepDays, maxBytes } = config.diagnostics;
    const existing = fs.existsSync(directory) ? directory : path.dirname(directory);
    try {
      if (fs.existsSync(existing)) fs.accessSync(existing, fs.constants.R_OK | fs.constants.W_OK);
      checks.push({
        category: 'Storage & Keys',
        name: 'Diagnostics folder',
        status: 'pass',
        message: `Playback diagnostics are kept ${keepDays} days, up to ${Math.round(maxBytes / 1048576)} MB, in ${directory}`,
      });
    } catch (err) {
      checks.push({
        category: 'Storage & Keys',
        name: 'Diagnostics folder',
        status: 'fail',
        message: `Diagnostics folder at ${directory} is not writable (${err.code}).`,
        remediation:
          'Give the account running uburoom write access to the data folder, or set diagnostics.enabled to false.',
      });
    }
  }

  // 6. Room file uploads folder (if enabled)
  if (config.uploads?.enabled) {
    const { directory, maxFileBytes, maxTotalBytes, expireHours } = config.uploads;
    const existing = fs.existsSync(directory) ? directory : path.dirname(directory);
    try {
      if (fs.existsSync(existing)) fs.accessSync(existing, fs.constants.R_OK | fs.constants.W_OK);
      checks.push({
        category: 'Storage & Keys',
        name: 'Room uploads folder',
        status: 'pass',
        message: `Room uploads enabled (max ${Math.round(maxFileBytes / 1048576)} MB/file, ${Math.round(maxTotalBytes / 1048576)} MB total, ${expireHours}h expiry) in ${directory}`,
      });
    } catch (err) {
      checks.push({
        category: 'Storage & Keys',
        name: 'Room uploads folder',
        status: 'fail',
        message: `Room uploads folder at ${directory} is not writable (${err.code}).`,
        remediation:
          'Give the account running uburoom write access to uploads.directory (or storage.data_directory), or set uploads.enabled to false.',
      });
    }
  }

  // 7. Downloads: the prepared-copy folder, and whether converted copies can be made.
  if (config.downloads?.enabled) {
    const downloads = config.downloads;
    const { directory } = downloads;
    const existing = fs.existsSync(directory) ? directory : path.dirname(directory);
    const kinds = [downloads.allowOriginal && 'originals', downloads.converted && 'converted copies'].filter(Boolean);
    try {
      if (fs.existsSync(existing)) fs.accessSync(existing, fs.constants.R_OK | fs.constants.W_OK);
      checks.push({
        category: 'Storage & Keys',
        name: 'Downloads folder',
        status: kinds.length ? 'pass' : 'warn',
        message: kinds.length
          ? `Downloads of ${kinds.join(' and ')} enabled (${downloads.maxCopiesPerPerson} prepared copies per person, ${Math.round(downloads.maxTotalBytes / 1024 ** 3)} GB, kept ${downloads.keepHours}h after last use${downloads.maxUploadMbps ? `, serving capped at ${downloads.maxUploadMbps} Mbps` : ''}) in ${directory}`
          : 'Downloads are enabled, but neither originals nor converted copies can be downloaded.',
        ...(kinds.length
          ? {}
          : {
              remediation:
                'Set downloads.allow_original or downloads.allow_converted to true, or set downloads.enabled to false.',
            }),
      });
    } catch (err) {
      checks.push({
        category: 'Storage & Keys',
        name: 'Downloads folder',
        status: 'fail',
        message: `Downloads folder at ${directory} is not writable (${err.code}).`,
        remediation:
          'Give the account running uburoom write access to downloads.directory (or storage.data_directory), or set downloads.enabled to false.',
      });
    }
    if (downloads.allowConverted && !downloads.converted)
      checks.push({
        category: 'Storage & Keys',
        name: 'Converted downloads',
        status: 'warn',
        message: `Converted downloads are off: ${downloads.convertedOff}. Original downloads still work.`,
        remediation:
          'Converted copies are encoded by uburoom: allow conversion (transcoding.policy) and list av1, vp9 or vp8 in transcoding.outputs, or set downloads.allow_converted to false.',
      });
    else if (downloads.converted && !(config.ffmpegPath || findBundledTool('ffmpeg') || findOnPath('ffmpeg')))
      checks.push({
        category: 'Storage & Keys',
        name: 'Converted downloads',
        status: 'warn',
        message: 'Converted downloads are off: FFmpeg was not found. Original downloads still work.',
        remediation: 'Install FFmpeg or set tools.ffmpeg, or set downloads.allow_converted to false.',
      });
  }

  return checks;
}

function checkTlsCertificates(config) {
  /** @type {DoctorCheck[]} */
  const checks = [];
  const certPath = config.tlsCert;
  const keyPath = config.tlsKey;

  // Behind a trusted proxy uburoom speaks plain HTTP to it and reads no certificate
  // (docs/tls-and-remote-access.md).
  if (config.listen === 'http-proxy') {
    const host = new URL(config.publicUrl).hostname;
    const loopbackBind = ['127.0.0.1', '::1', 'localhost'].includes(config.host);
    const container = fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv');
    checks.push({
      category: 'TLS / Certificates',
      name: 'Behind a proxy',
      status: 'pass',
      message: `Plain HTTP only from ${config.trustedProxies.join(', ')}; the proxy serves ${config.publicUrl} over HTTPS.`,
    });
    if (config.tlsFilesSet)
      checks.push({
        category: 'TLS / Certificates',
        name: 'Unused certificate settings',
        status: 'warn',
        message: "server.tls_cert and server.tls_key are not read with server.listen: 'http-proxy'.",
        remediation: 'Remove them, or switch server.listen back to https.',
      });
    if (!loopbackBind && !container)
      checks.push({
        category: 'TLS / Certificates',
        name: 'Proxy bind address',
        status: 'warn',
        message: `Listening for plain HTTP on ${config.host}; only server.trusted_proxies may connect, but other machines can reach the port.`,
        remediation: "With the proxy on this machine, set server.host: '127.0.0.1'.",
      });
    if (['localhost', '127.0.0.1', '::1', '[::1]'].includes(host))
      checks.push({
        category: 'TLS / Certificates',
        name: 'Public address',
        status: 'warn',
        message: `server.public_url is ${config.publicUrl}; behind a proxy it should be the address people open.`,
        remediation: 'Set server.public_url to the HTTPS address the proxy or tunnel publishes.',
      });
    return checks;
  }

  const isHttps = config.publicUrl.startsWith('https:');
  if (!isHttps) {
    checks.push({
      category: 'TLS / Certificates',
      name: 'TLS configuration',
      status: 'pass',
      message: 'Plain HTTP configured; TLS certificate verification skipped.',
    });
    return checks;
  }

  if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
    const isLocal = config.publicUrl.includes('localhost') || config.publicUrl.includes('127.0.0.1');
    checks.push({
      category: 'TLS / Certificates',
      name: 'TLS files presence',
      status: isLocal ? 'warn' : 'fail',
      message: `Certificate or key file missing (Cert: ${certPath}, Key: ${keyPath})`,
      remediation: isLocal
        ? 'Generate a local self-signed certificate with: node scripts/new-dev-cert.js'
        : 'Provide a valid TLS certificate and private key matching your domain.',
    });
    return checks;
  }

  try {
    const certRaw = fs.readFileSync(certPath);
    const keyRaw = fs.readFileSync(keyPath);
    const cert = new crypto.X509Certificate(certRaw);

    const validTo = new Date(cert.validTo);
    const validFrom = new Date(cert.validFrom);
    const now = new Date();
    const daysUntilExpiry = Math.floor((validTo.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));

    if (now < validFrom) {
      checks.push({
        category: 'TLS / Certificates',
        name: 'Certificate validity dates',
        status: 'fail',
        message: `Certificate is not yet valid (valid from ${validFrom.toISOString()}).`,
        remediation: 'Check server clock or re-issue certificate.',
      });
    } else if (daysUntilExpiry < 0) {
      checks.push({
        category: 'TLS / Certificates',
        name: 'Certificate validity dates',
        status: 'fail',
        message: `Certificate expired on ${validTo.toISOString().slice(0, 10)} (${Math.abs(daysUntilExpiry)} days ago).`,
        remediation: 'Renew or re-issue your TLS certificate.',
      });
    } else if (daysUntilExpiry < 14) {
      checks.push({
        category: 'TLS / Certificates',
        name: 'Certificate validity dates',
        status: 'warn',
        message: `Certificate expires soon in ${daysUntilExpiry} days (valid until ${validTo.toISOString().slice(0, 10)}).`,
        remediation: 'Plan certificate renewal.',
      });
    } else {
      checks.push({
        category: 'TLS / Certificates',
        name: 'Certificate validity dates',
        status: 'pass',
        message: `Certificate is valid until ${validTo.toISOString().slice(0, 10)} (${daysUntilExpiry} days remaining)`,
      });
    }

    // Verify key matches cert public key
    try {
      const privateKey = crypto.createPrivateKey(keyRaw);
      if (!cert.checkPrivateKey(privateKey)) {
        checks.push({
          category: 'TLS / Certificates',
          name: 'Certificate & key match',
          status: 'fail',
          message: 'TLS private key does not match the certificate public key.',
          remediation: 'Ensure server.tls_cert and server.tls_key are a matching certificate and private key pair.',
        });
      } else {
        checks.push({
          category: 'TLS / Certificates',
          name: 'Certificate & key match',
          status: 'pass',
          message: 'Certificate and private key match',
        });
      }
    } catch (keyErr) {
      checks.push({
        category: 'TLS / Certificates',
        name: 'Certificate & key match',
        status: 'fail',
        message: `Failed to inspect private key: ${keyErr.message}`,
        remediation: 'Ensure server.tls_key points to an unencrypted PEM private key.',
      });
    }

    if (config?.publicUrl) {
      try {
        const publicHost = new URL(config.publicUrl).hostname.replace(/^\[(.*)\]$/, '$1');
        if (publicHost) {
          const matched = net.isIP(publicHost) ? cert.checkIP(publicHost) : cert.checkHost(publicHost);
          checks.push({
            category: 'TLS / Certificates',
            name: 'Public URL certificate coverage',
            status: matched ? 'pass' : 'warn',
            message: matched
              ? `Certificate covers public URL host (${publicHost})`
              : `Certificate SANs do not cover server.public_url host (${publicHost})`,
            ...(matched
              ? {}
              : {
                  remediation:
                    'Issue a TLS certificate whose SAN covers server.public_url (normal only when a proxy or tunnel terminates TLS).',
                }),
          });
        }
      } catch {}
    }

    if (config?.lanUrl) {
      try {
        const lanHosts = [];
        if (config.lanUrl === 'auto') {
          const { detectLanOrigins } = require('../server/origins');
          const all = [...detectLanOrigins(config)];
          const nonLoopback = all.filter(o => !/^https:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|$)/.test(o));
          for (const origin of nonLoopback.length ? nonLoopback : all) {
            const h = new URL(origin).hostname.replace(/^\[(.*)\]$/, '$1');
            if (h) lanHosts.push(h);
          }
        } else {
          const h = new URL(config.lanUrl).hostname.replace(/^\[(.*)\]$/, '$1');
          if (h) lanHosts.push(h);
        }
        if (lanHosts.length) {
          const uncovered = lanHosts.filter(h => !(net.isIP(h) ? cert.checkIP(h) : cert.checkHost(h)));
          checks.push({
            category: 'TLS / Certificates',
            name: 'LAN URL certificate coverage',
            status: uncovered.length ? 'warn' : 'pass',
            message: uncovered.length
              ? `Certificate SANs do not cover server.lan_url host(s): ${uncovered.join(', ')}`
              : `Certificate covers LAN URL host(s): ${lanHosts.join(', ')}`,
            ...(uncovered.length
              ? {
                  remediation:
                    config.lanUrl === 'auto'
                      ? 'Regenerate a local certificate with LAN SANs: node scripts/new-dev-cert.js --lan'
                      : `Generate or install a certificate covering ${uncovered.join(', ')} (e.g. node scripts/new-dev-cert.js --dnsNames=localhost,${uncovered.join(',')}).`,
                }
              : {}),
          });
        }
      } catch {}
    }
  } catch (err) {
    checks.push({
      category: 'TLS / Certificates',
      name: 'Certificate validation',
      status: 'fail',
      message: `Failed to inspect TLS certificate: ${err.message}`,
    });
  }

  return checks;
}

function checkMediaTools(config) {
  /** @type {DoctorCheck[]} */
  const checks = [];
  const fallback = config.transcoding?.fallback;
  if (fallback?.enabled)
    checks.push({
      category: 'Media Tools',
      name: 'Room fallback',
      status: config.transcoding.uburoom && config.transcoding.policy !== 'disabled' ? 'pass' : 'fail',
      message: `${fallback.height}p at ${fallback.bitrate} Mbps, 30 seconds ahead, sharing existing conversion job and encoded-byte limits.`,
      remediation:
        'Fallback requires an enabled uburoom output and working FFmpeg/FFprobe; it never uses the Plex transcoder.',
    });
  const ubuplayerEnabled = config.ubuplayer !== false && config.transcoding?.ubuplayer !== false;
  if (ubuplayerEnabled) {
    const libavWrapper = path.join(__dirname, '..', 'web', 'vendor', 'libav', 'libav-uburoom.mjs');
    const ubuWorker = path.join(__dirname, '..', 'web', 'ubuplayer-worker.js');
    const assetsPresent = fs.existsSync(libavWrapper) && fs.existsSync(ubuWorker);
    checks.push({
      category: 'Media Tools',
      name: 'UbuPlayer client playback',
      status: assetsPresent ? 'pass' : 'warn',
      message: assetsPresent
        ? 'Enabled (transcoding.ubuplayer: true); worker and libav.js assets present.'
        : 'Enabled (transcoding.ubuplayer: true), but UbuPlayer worker or libav.js vendor assets are missing.',
      remediation: assetsPresent
        ? undefined
        : 'Restore web/ubuplayer-worker.js and web/vendor/libav/* or set transcoding.ubuplayer: false.',
    });
  } else {
    checks.push({
      category: 'Media Tools',
      name: 'UbuPlayer client playback',
      status: 'pass',
      message: 'Disabled by operator policy (transcoding.ubuplayer: false); unsupported formats convert on the server.',
    });
  }
  const ffmpeg = config.ffmpegPath || findBundledTool('ffmpeg') || findOnPath('ffmpeg');
  const ffprobe =
    config.ffprobePath || findBundledTool('ffprobe') || findOnPath('ffprobe') || findSiblingTool(ffmpeg, 'ffprobe');

  // FFmpeg check
  if (!ffmpeg) {
    checks.push({
      category: 'Media Tools',
      name: 'FFmpeg binary',
      status: 'warn',
      message: 'FFmpeg was not found on PATH or in tools.ffmpeg.',
      remediation:
        'Install FFmpeg (https://ffmpeg.org) and add to PATH or configure tools.ffmpeg in config.yaml for video conversion, PGS subtitles, and AV1 streaming.',
    });
  } else {
    try {
      const verOutput = cp.execFileSync(ffmpeg, ['-version'], {
        timeout: 4000,
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const firstLine = verOutput.split(/\r?\n/)[0] || 'FFmpeg';
      checks.push({
        category: 'Media Tools',
        name: 'FFmpeg binary',
        status: 'pass',
        message: `${firstLine} (${ffmpeg})`,
      });

      // Codecs / Encoders probe for configured WebM conversion
      if (config.transcoding?.uburoom && config.transcoding?.policy !== 'disabled') {
        try {
          const encodersOutput = cp.execFileSync(ffmpeg, ['-encoders'], {
            timeout: 4000,
            encoding: 'utf8',
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'ignore'],
          });
          const hasToken = token => new RegExp(`(?<!\\S)${token}(?!\\S)`).test(encodersOutput);
          const formatProbes = {
            av1: {
              label: 'AV1',
              sw: () => hasToken('libsvtav1'),
              hw: () => hasToken('av1_qsv') || hasToken('av1_nvenc') || hasToken('av1_amf') || hasToken('av1_vaapi'),
            },
            vp9: {
              label: 'VP9',
              sw: () => hasToken('libvpx-vp9'),
              hw: () => hasToken('vp9_qsv') || hasToken('vp9_vaapi'),
            },
            vp8: {
              label: 'VP8',
              sw: () => hasToken('libvpx'),
              hw: () => hasToken('vp8_vaapi'),
            },
          };
          const configuredFormats = config.transcoding.formats?.length ? config.transcoding.formats : ['av1'];
          const encoderChoice = config.transcoding.encoder || 'auto';
          const hardwareOnly = encoderChoice === 'hardware' || encoderChoice === 'qsv' || encoderChoice === 'nvenc';
          const softwareOnly = encoderChoice === 'software';
          const availableLabels = [];
          const missingLabels = [];
          for (const fmt of configuredFormats) {
            const probe = formatProbes[fmt];
            if (!probe) continue;
            const ok = softwareOnly ? probe.sw() : hardwareOnly ? probe.hw() : probe.sw() || probe.hw();
            if (ok) availableLabels.push(probe.label);
            else missingLabels.push(probe.label);
          }
          const hasOpus = hasToken('libopus');
          if (!hasOpus) missingLabels.push('Opus (libopus)');
          const hasQsv = hasToken('av1_qsv') || hasToken('vp9_qsv');
          const hasNvenc = hasToken('av1_nvenc');
          const hasAmf = hasToken('av1_amf');
          const hasVaapi = hasToken('av1_vaapi') || hasToken('vp9_vaapi') || hasToken('vp8_vaapi');
          if (config.transcoding?.hardwareDecode !== false) {
            const accels = cp.execFileSync(ffmpeg, ['-hide_banner', '-hwaccels'], {
              timeout: 4000,
              encoding: 'utf8',
              windowsHide: true,
              stdio: ['ignore', 'pipe', 'ignore'],
            });
            const found = ['cuda', 'd3d11va', 'vaapi', 'videotoolbox'].filter(name =>
              new RegExp(`^${name}$`, 'm').test(accels.replace(/\r/g, '')),
            );
            checks.push({
              category: 'Media Tools',
              name: 'Hardware decode',
              status: found.length ? 'pass' : 'warn',
              message: found.length
                ? `FFmpeg offers ${found.join(', ')}. uburoom uses the CPU when a source or device fails.`
                : 'FFmpeg offers no supported decode acceleration; conversion uses the CPU.',
              ...(found.length
                ? {}
                : {
                    remediation:
                      'Use an FFmpeg build with hardware acceleration, or set transcoding.hardware_decode to false.',
                  }),
            });
          }

          const hw = [
            hasQsv ? 'Intel QSV' : '',
            hasNvenc ? 'NVIDIA NVENC' : '',
            hasAmf ? 'AMD AMF' : '',
            hasVaapi ? 'VA-API' : '',
          ]
            .filter(Boolean)
            .join(', ');

          if (missingLabels.length === 0) {
            checks.push({
              category: 'Media Tools',
              name: 'Required encoders',
              status: 'pass',
              message: `Configured WebM encoders (${[...availableLabels, 'Opus'].join(', ')}) available.${hw ? ` Hardware acceleration: ${hw}.` : ' (Software encoding available)'}`,
            });
          } else {
            checks.push({
              category: 'Media Tools',
              name: 'Required encoders',
              status: 'warn',
              message: `Missing configured WebM encoders: ${missingLabels.join(', ')}.`,
              remediation:
                'Use a full FFmpeg build with libsvtav1, libvpx-vp9, libvpx, and libopus (or hardware WebM encoders), or adjust transcoding.formats.',
            });
          }
        } catch {}
      }
      try {
        const filtersOutput = cp.execFileSync(ffmpeg, ['-hide_banner', '-filters'], {
          timeout: 4000,
          encoding: 'utf8',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const hasFilter = name => new RegExp('^\\s*\\S+\\s+' + name + '\\s', 'm').test(filtersOutput);
        const hasZscale = hasFilter('zscale');
        const hasLibplacebo = hasFilter('libplacebo');
        let hasLibplaceboDovi = false;
        if (hasLibplacebo) {
          try {
            const placeboHelp = cp.execFileSync(ffmpeg, ['-hide_banner', '-h', 'filter=libplacebo'], {
              timeout: 4000,
              encoding: 'utf8',
              windowsHide: true,
              stdio: ['ignore', 'pipe', 'ignore'],
            });
            hasLibplaceboDovi =
              /apply_dolbyvision/.test(placeboHelp) &&
              /tonemapping/.test(placeboHelp) &&
              /peak_detect/.test(placeboHelp);
          } catch {}
        }
        const missingHdr = [];
        if (!hasLibplacebo) missingHdr.push('libplacebo (Dolby Vision Profile 5 server conversion)');
        else if (!hasLibplaceboDovi)
          missingHdr.push('libplacebo apply_dolbyvision support (Dolby Vision Profile 5 server conversion)');
        if (!hasZscale) missingHdr.push('zscale (CPU HDR tonemapping & local HDR thumbnails)');
        checks.push({
          category: 'Media Tools',
          name: 'HDR & Dolby Vision filters',
          status: missingHdr.length === 0 ? 'pass' : 'warn',
          message:
            missingHdr.length === 0
              ? 'libplacebo (apply_dolbyvision, tonemapping, peak_detect) and zscale available.'
              : `Missing FFmpeg HDR filter support: ${missingHdr.join('; ')}.`,
          ...(missingHdr.length
            ? {
                remediation:
                  'Use an FFmpeg 8.1+ GPL build with libplacebo (shaderc/glslang) and zimg (zscale) enabled.',
              }
            : {}),
        });
      } catch {}
    } catch (err) {
      checks.push({
        category: 'Media Tools',
        name: 'FFmpeg binary execution',
        status: 'fail',
        message: `FFmpeg failed to execute: ${err.message}`,
        remediation: 'Check executable permissions for FFmpeg.',
      });
    }
  }

  // FFprobe check
  if (!ffprobe) {
    checks.push({
      category: 'Media Tools',
      name: 'FFprobe binary',
      status: config.uploads?.enabled ? 'fail' : 'warn',
      message: config.uploads?.enabled
        ? 'FFprobe was not found on PATH or in tools.ffprobe, and room file uploads require it to verify uploaded videos.'
        : 'FFprobe was not found on PATH or in tools.ffprobe.',
      remediation: 'Install FFprobe alongside FFmpeg to enable media stream inspection and room upload verification.',
    });
  } else {
    try {
      const probeOutput = cp.execFileSync(ffprobe, ['-version'], {
        timeout: 4000,
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const firstLine = probeOutput.split(/\r?\n/)[0] || 'FFprobe';
      checks.push({
        category: 'Media Tools',
        name: 'FFprobe binary',
        status: 'pass',
        message: `${firstLine} (${ffprobe})`,
      });
    } catch (err) {
      checks.push({
        category: 'Media Tools',
        name: 'FFprobe binary execution',
        status: 'warn',
        message: `FFprobe failed to execute: ${err.message}`,
      });
    }
  }

  const { YtDlpManager } = require('../server/ytdlp-manager');
  const dataDirectory = config.dataDirectory || (config.accountFile ? path.dirname(config.accountFile) : undefined);
  const ytdlpManager = new YtDlpManager({ dataDirectory, overridePath: config.ytDlpPath });
  const ytResolved = ytdlpManager.resolve();
  const ytSource =
    ytResolved.source === 'override'
      ? 'override'
      : ytResolved.source === 'managed'
        ? 'managed'
        : ytResolved.source === 'path'
          ? 'PATH'
          : 'not found';
  const needsYtDlp = (config.sources || []).some(
    s => (s.type === 'youtube' && s.delivery !== 'embed') || (s.type === 'uploads' && s.webLinks?.enabled),
  );
  const hardYtDlpRequired =
    ytResolved.overrideConfigured ||
    (config.sources || []).some(
      s => (s.type === 'youtube' && s.delivery === 'ytdlp') || (s.type === 'uploads' && s.webLinks?.enabled),
    );
  if (ytResolved.ok && ytResolved.path) {
    try {
      const ytOut = cp.execFileSync(ytResolved.path, ['--version'], {
        timeout: 4000,
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const ver = ytOut.split(/\r?\n/)[0]?.trim() || 'yt-dlp';
      checks.push({
        category: 'Media Tools',
        name: 'yt-dlp binary',
        status: 'pass',
        message: `yt-dlp ${ver} (${ytSource}: ${ytResolved.path})${ytResolved.rollbackAvailable ? ' (rollback ready)' : ''}`,
      });
    } catch (err) {
      checks.push({
        category: 'Media Tools',
        name: 'yt-dlp binary',
        status: hardYtDlpRequired ? 'fail' : 'warn',
        message: `yt-dlp (${ytSource}: ${ytResolved.path}) failed to execute: ${err.message}`,
      });
    }
  } else if (needsYtDlp || ytResolved.overrideConfigured) {
    checks.push({
      category: 'Media Tools',
      name: 'yt-dlp binary',
      status: hardYtDlpRequired ? 'fail' : 'warn',
      message: ytResolved.error || 'yt-dlp was not found on PATH or in managed storage.',
      remediation: 'Install managed yt-dlp in Server Settings, install on PATH, or set tools.yt_dlp.',
    });
  } else {
    checks.push({
      category: 'Media Tools',
      name: 'yt-dlp binary',
      status: 'pass',
      message: 'yt-dlp not found; not required by current sources',
    });
  }

  return checks;
}

async function discordRestGet(botToken, route, fetcher = fetch) {
  const res = await fetcher('https://discord.com/api/v10' + route, {
    headers: { Authorization: 'Bot ' + botToken },
    signal: AbortSignal.timeout(2500),
    redirect: 'error',
  });
  if (!res.ok) throw Object.assign(new Error(`Discord HTTP ${res.status}`), { status: res.status });
  return res.json();
}

function hasDiscordPermissions(rawPerms, required) {
  const { PermissionsBitField } = require('discord.js');
  const bits = new PermissionsBitField(BigInt(rawPerms || '0'));
  if (bits.has(PermissionsBitField.Flags.Administrator)) return [];
  return required.filter(([, flag]) => !bits.has(flag)).map(([label]) => label);
}

async function checkProviderConnectivity(config, options = {}) {
  /** @type {DoctorCheck[]} */
  const checks = [];
  const { ChannelType, PermissionFlagsBits } = require('discord.js');
  const { guildPolicy, hasAnyDestination } = require('../server/discord-policy');
  const guildDefaults = config.discordGuildDefaults || {};
  const excluded = new Set(config.discordExcludedGuildIds || []);
  const configuredGuilds = Object.keys(guildDefaults);
  const fetchDiscord =
    options.fetchDiscord || (config.botToken && config.botToken.length >= 20 ? discordRestGet : undefined);

  if (config.shareChannelId) {
    checks.push({
      category: 'Providers',
      name: 'Discord room publishing',
      status: 'warn',
      message: 'Explicit room publishing is configured; channel access is checked when Share opens or a post updates.',
      remediation:
        'Give the bot View Channel, Send Messages, Embed Links and Read Message History in discord.share_channel_id; optional event scheduling also needs Create Events at server level.',
    });
  }

  for (const guildId of configuredGuilds) {
    if (excluded.has(guildId)) {
      checks.push({
        category: 'Providers',
        name: `Discord destination (${guildId})`,
        status: 'warn',
        message: `Server ${guildId} is listed in both discord.excluded_guild_ids and discord.guild_defaults. Exclusions always win, so no destinations are offered there.`,
        remediation: `Remove ${guildId} from discord.excluded_guild_ids or remove its entry from discord.guild_defaults.`,
      });
    }
  }

  const anyExternal =
    Boolean(config.shareChannelId) ||
    configuredGuilds.some(guildId => !excluded.has(guildId) && guildDefaults[guildId]?.externalEvents);
  if (anyExternal && config.publicUrl) {
    const sampleLong = config.publicUrl + '/join/aaaaaa-bbbbbb';
    const sampleShort = config.publicUrl + '/j/aaaaaa-bbbbbb';
    if (sampleShort.length > 100) {
      checks.push({
        category: 'Providers',
        name: 'Discord External event invite length',
        status: 'warn',
        message: `Short room invite URL (${sampleShort.length} chars) exceeds Discord's 100-character External event location limit.`,
        remediation: 'Use a shorter server.public_url origin or publish Voice events instead.',
      });
    } else if (sampleLong.length > 100) {
      checks.push({
        category: 'Providers',
        name: 'Discord External event invite length',
        status: 'pass',
        message: `External event locations will use short /j/<code> links (${sampleShort.length}/100 chars).`,
      });
    }
  }

  if (hasAnyDestination(config) && !config.botToken) {
    checks.push({
      category: 'Providers',
      name: 'Discord publishing destinations',
      status: 'warn',
      message:
        'Discord destinations are configured without discord.bot_token. Local watch-night scheduling remains available.',
      remediation: 'Set discord.bot_token to enable Discord publishing, or clear configured destinations.',
    });
  }

  // Discord bot config presence
  if (config.botToken) {
    if (config.botToken.length < 20) {
      checks.push({
        category: 'Providers',
        name: 'Discord bot token',
        status: 'warn',
        message: 'discord.bot_token appears too short or invalid.',
        remediation: 'Check bot token generated in Discord Developer Portal.',
      });
    } else {
      checks.push({
        category: 'Providers',
        name: 'Discord bot token',
        status: 'pass',
        message: 'Discord bot credentials configured',
      });
    }
  }

  if (fetchDiscord && (configuredGuilds.length > 0 || config.shareChannelId)) {
    try {
      const me = await fetchDiscord(config.botToken, '/users/@me');
      const inspectGuilds = new Set(configuredGuilds.filter(id => !excluded.has(id)));
      let legacyShareGuildId;
      if (config.shareChannelId) {
        try {
          const shareChannel = await fetchDiscord(config.botToken, `/channels/${config.shareChannelId}`);
          if (shareChannel?.guild_id) {
            legacyShareGuildId = shareChannel.guild_id;
            if (!excluded.has(legacyShareGuildId)) inspectGuilds.add(legacyShareGuildId);
          } else {
            checks.push({
              category: 'Providers',
              name: `Discord channel (${config.shareChannelId})`,
              status: 'warn',
              message: 'discord.share_channel_id is missing or is not a server text channel.',
              remediation: 'Update discord.share_channel_id to a valid server text channel ID.',
            });
          }
        } catch (err) {
          checks.push({
            category: 'Providers',
            name: `Discord channel (${config.shareChannelId})`,
            status: 'warn',
            message: `Could not verify discord.share_channel_id (${err.message}). Local scheduling remains available.`,
            remediation: 'Verify the bot is in that server and can View Channel in discord.share_channel_id.',
          });
        }
      }
      for (const guildId of inspectGuilds) {
        const policy = guildPolicy(config, guildId, { legacyShareGuildId });
        if (!policy.configured) continue;
        let guild, channels, member, roles;
        try {
          [guild, channels, member, roles] = await Promise.all([
            fetchDiscord(config.botToken, `/guilds/${guildId}`),
            fetchDiscord(config.botToken, `/guilds/${guildId}/channels`),
            fetchDiscord(config.botToken, `/guilds/${guildId}/members/${me.id}`),
            fetchDiscord(config.botToken, `/guilds/${guildId}/roles`),
          ]);
        } catch (err) {
          checks.push({
            category: 'Providers',
            name: `Discord destination (${guildId})`,
            status: 'warn',
            message: `Could not inspect Discord server ${guildId} (${err.message}). Local scheduling remains available.`,
            remediation: 'Verify the bot has joined this server and Discord is reachable.',
          });
          continue;
        }
        const roleMap = new Map((roles || []).map(r => [r.id, BigInt(r.permissions || '0')]));
        let baseBits = roleMap.get(guildId) || 0n;
        for (const rId of member?.roles || []) baseBits |= roleMap.get(rId) || 0n;
        const { PermissionsBitField } = require('discord.js');
        const effectiveFor = ch => {
          let bits = baseBits;
          if ((bits & PermissionsBitField.Flags.Administrator) === PermissionsBitField.Flags.Administrator) return bits;
          const overwrites = ch?.permission_overwrites || [];
          const everyone = overwrites.find(o => o.id === guildId);
          if (everyone) bits = (bits & ~BigInt(everyone.deny || '0')) | BigInt(everyone.allow || '0');
          let allow = 0n;
          let deny = 0n;
          for (const rId of member?.roles || []) {
            const ow = overwrites.find(o => o.id === rId);
            if (ow) {
              allow |= BigInt(ow.allow || '0');
              deny |= BigInt(ow.deny || '0');
            }
          }
          bits = (bits & ~deny) | allow;
          const userOw = overwrites.find(o => o.id === me.id);
          if (userOw) bits = (bits & ~BigInt(userOw.deny || '0')) | BigInt(userOw.allow || '0');
          return bits;
        };
        const problems = [];
        const byId = new Map((channels || []).map(c => [c.id, c]));
        if (policy.externalEvents) {
          const missing = hasDiscordPermissions(baseBits, [['Create Events', PermissionFlagsBits.CreateEvents]]);
          if (missing.length) problems.push(`Server lacks ${missing.join(', ')} for External events`);
        }
        for (const cid of policy.textChannels) {
          const ch = byId.get(cid);
          if (!ch) problems.push(`Text channel ${cid} is missing from ${guild?.name || guildId}`);
          else if (ch.type !== ChannelType.GuildText) problems.push(`Channel ${ch.name || cid} is not a text channel`);
          else {
            const missing = hasDiscordPermissions(effectiveFor(ch), [
              ['View Channel', PermissionFlagsBits.ViewChannel],
              ['Send Messages', PermissionFlagsBits.SendMessages],
              ['Embed Links', PermissionFlagsBits.EmbedLinks],
              ['Read Message History', PermissionFlagsBits.ReadMessageHistory],
            ]);
            if (missing.length) problems.push(`Text channel #${ch.name || cid} lacks ${missing.join(', ')}`);
          }
        }
        for (const cid of policy.voiceChannels) {
          const ch = byId.get(cid);
          if (!ch) problems.push(`Voice channel ${cid} is missing from ${guild?.name || guildId}`);
          else if (ch.type !== ChannelType.GuildVoice)
            problems.push(`Channel ${ch.name || cid} must be an ordinary voice channel (Stage channels are excluded)`);
          else {
            const missing = hasDiscordPermissions(effectiveFor(ch), [
              ['View Channel', PermissionFlagsBits.ViewChannel],
              ['Connect', PermissionFlagsBits.Connect],
              ['Create Events', PermissionFlagsBits.CreateEvents],
            ]);
            if (missing.length) problems.push(`Voice channel ${ch.name || cid} lacks ${missing.join(', ')}`);
          }
        }
        checks.push({
          category: 'Providers',
          name: `Discord destination (${guild?.name || guildId})`,
          status: problems.length ? 'warn' : 'pass',
          message: problems.length
            ? problems.join('; ') + '.'
            : `Verified ${policy.textChannels.length} text and ${policy.voiceChannels.length} voice destination(s)${policy.externalEvents ? ' plus External events' : ''}.`,
          ...(problems.length
            ? {
                remediation:
                  'Grant the missing Discord permissions or remove stale/unsupported channels in Server settings -> Access.',
              }
            : {}),
        });
      }
    } catch (err) {
      checks.push({
        category: 'Providers',
        name: 'Discord destination verification',
        status: 'warn',
        message: `Discord API unreachable (${err.message}). Local watch-night scheduling remains available.`,
        remediation: 'Check network connectivity and discord.bot_token, then rerun doctor.',
      });
    }
  }

  checks.push({
    category: 'Providers',
    name: 'Discord Rich Presence',
    status: 'pass',
    message:
      config.discordRichPresence === false
        ? 'Disabled by configuration (discord.rich_presence: false).'
        : config.clientId
          ? 'Allowed for opted-in Discord Activity viewers.'
          : 'Enabled in configuration (inactive until discord.client_id is configured).',
  });

  return checks;
}

function checkGuestPasses(config) {
  /** @type {DoctorCheck[]} */
  const checks = [];
  const guests = config.guests;
  if (!guests?.enabled) return checks;
  const trusted = config.trustedMembers || { discord: [], plex: [], discordRoles: [], identities: [] };
  const anyTrusted =
    trusted.discord.length + trusted.plex.length + trusted.discordRoles.length + (trusted.identities?.length || 0) > 0;
  checks.push({
    category: 'Access',
    name: 'Guests',
    status: 'pass',
    message: `Guests allowed (${guests.defaultAllow !== false ? 'on' : 'off'} by default in new rooms); hosts at ${guests.issuers} tier and above can change them, up to ${guests.maxPerRoom} per room for ${guests.sessionHours} hours each`,
  });
  if (guests.issuers === 'trusted' && !anyTrusted)
    checks.push({
      category: 'Access',
      name: 'Guest issuers',
      status: 'warn',
      message:
        'guests.issuers is trusted but no trusted members are listed, so only admins and the operator can turn on guests.',
      remediation:
        'Add rooms.trusted_identities, rooms.trusted_discord_ids, rooms.trusted_plex_ids or rooms.trusted_discord_role_ids.',
    });
  return checks;
}

/** The entry rules that let people in, and a sign-in a rule needs but cannot offer. */
function checkAccess(config) {
  const access = config.accessPolicy;
  if (!access) return [];
  const rules = [
    access.discordServer && 'Discord server members',
    access.sourceMembers?.length && 'members of ' + access.sourceMembers.join(', '),
    access.password && 'the server password',
    access.accounts && 'local accounts',
  ].filter(Boolean);
  const checks = [
    {
      category: 'Access',
      name: 'Entry rules',
      status: 'pass',
      message: 'Let in: ' + rules.join('; ') + (config.guests?.enabled ? '; room invites' : ''),
    },
  ];
  if (access.discordServer && !(config.clientId && config.clientSecret && config.ownerId && config.botToken))
    checks.push({
      category: 'Access',
      name: 'Discord sign-in',
      status: 'warn',
      message: 'access.discord_server is on, but Discord sign-in is not configured, so nobody can use it.',
      remediation: 'Set the Discord bot token, client ID, client secret and owner ID, or turn the rule off.',
    });
  return checks;
}

function checkEvents(config) {
  const minimum = config.events?.schedulers || 'trusted';
  const trusted = config.trustedMembers || { discord: [], plex: [], discordRoles: [], identities: [] };
  const anyTrusted =
    trusted.discord.length + trusted.plex.length + trusted.discordRoles.length + (trusted.identities?.length || 0) > 0;
  const who =
    minimum === 'trusted' && !anyTrusted
      ? 'admins and the operator (no trusted members are listed)'
      : `${minimum} tier and above`;
  return [
    {
      category: 'Access',
      name: 'Event scheduling',
      status: 'pass',
      message: `Room hosts at ${who} can schedule watch nights`,
    },
  ];
}

/** With Original off, every video converts; a provider-only setup needs a source that has a transcoder. */
function checkConversionRoute(config) {
  const { anyTranscoder } = require('../server/sources');
  const transcoding = config.transcoding;
  if (
    !config.sources?.length ||
    !transcoding?.qualities ||
    transcoding.qualities.some(quality => quality.id === 'direct') ||
    transcoding.outputs.some(output => output !== 'provider') ||
    anyTranscoder(config.sources)
  )
    return [];
  return [
    {
      category: 'Sources',
      name: 'Conversion route',
      status: 'fail',
      message: 'Original is off and transcoding.outputs names only provider, but no media source has a transcoder.',
      remediation: 'Add av1, vp9 or vp8 to transcoding.outputs, or set transcoding.allow_original: true.',
    },
  ];
}

/** Every media source's own checks, through its type's module (server/sources/). */
async function checkSources(config) {
  /** @type {DoctorCheck[]} */
  const checks = [];
  const sources = config.sources || [];
  if (!sources.length)
    return [
      {
        category: 'Sources',
        name: 'Media source',
        status: 'warn',
        message: 'No media source is configured, so the library will be empty.',
        remediation: 'Add a plex, jellyfin or folders entry under sources: in config.yaml.',
      },
    ];
  const { checkSources: check } = require('../server/sources');
  const { YtDlpManager } = require('../server/ytdlp-manager');
  const ffmpeg = config.ffmpegPath || findBundledTool('ffmpeg') || findOnPath('ffmpeg');
  const ffprobe =
    config.ffprobePath || findBundledTool('ffprobe') || findOnPath('ffprobe') || findSiblingTool(ffmpeg, 'ffprobe');
  const dataDirectory = config.dataDirectory || (config.accountFile ? path.dirname(config.accountFile) : undefined);
  const ytdlpManager = new YtDlpManager({ dataDirectory, overridePath: config.ytDlpPath });
  const tools = { ffmpeg, ffprobe, ytdlpManager };
  checks.push(...checkConversionRoute(config), ...(await check(sources, tools)));
  return checks;
}

async function runDoctor(options = {}) {
  const args = options.args || process.argv.slice(2);
  const jsonMode = args.includes('--json');
  const selectedFile = configPath(args);
  /** @type {DoctorCheck[]} */
  const allChecks = [];

  // 1. Runtime
  allChecks.push(...(await checkRuntime()));

  // 2. Configuration
  const { checks: configChecks, config } = checkConfiguration(selectedFile);
  allChecks.push(...configChecks);

  // 3. Dependent checks (only if config is valid)
  if (config) {
    allChecks.push(...(await checkPortAvailability(config.host, config.port)));
    allChecks.push(...checkStorageAndKey(config));
    allChecks.push(...checkTlsCertificates(config));
    allChecks.push(...checkMediaTools(config));
    allChecks.push(...(await checkSources(config)));
    allChecks.push(...checkAccess(config));
    allChecks.push(...checkGuestPasses(config));
    allChecks.push(...checkEvents(config));
    allChecks.push(...(await checkProviderConnectivity(config)));
  }

  const passCount = allChecks.filter(c => c.status === 'pass').length;
  const warnCount = allChecks.filter(c => c.status === 'warn').length;
  const failCount = allChecks.filter(c => c.status === 'fail').length;

  const { version, buildLabel, commit } = readBuildIdentity();

  if (jsonMode) {
    const summary = {
      timestamp: new Date().toISOString(),
      version,
      build: buildLabel,
      ...(commit ? { commit } : {}),
      ok: failCount === 0,
      passed: passCount,
      warnings: warnCount,
      failures: failCount,
      summary: { passed: passCount, warnings: warnCount, failures: failCount },
      checks: allChecks,
    };
    if (!options.silent) console.log(JSON.stringify(summary, null, 2));
    return summary;
  }

  // Terminal human-readable output
  console.log(color.bold(`\nuburoom doctor ${buildLabel} — Installation Diagnostics`));
  console.log(color.dim(`Target configuration: ${selectedFile}\n`));

  let currentCategory = '';
  for (const check of allChecks) {
    if (check.category !== currentCategory) {
      currentCategory = check.category;
      console.log(color.bold(`\n${currentCategory}:`));
    }
    console.log(`  ${formatStatus(check.status)} ${check.name}: ${check.message}`);
    if (check.remediation && check.status !== 'pass') {
      console.log(`         ${color.dim('-> Remediation:')} ${check.remediation}`);
    }
  }

  console.log(color.bold('\n------------------------------------------------------------'));
  const summaryLine = `Result: ${passCount} passed, ${warnCount} warning${warnCount === 1 ? '' : 's'}, ${failCount} failure${failCount === 1 ? '' : 's'}.`;
  if (failCount > 0) {
    console.log(color.red(color.bold(summaryLine)));
    console.log(color.red('Issues detected. Address the failures above before starting uburoom.\n'));
  } else if (warnCount > 0) {
    console.log(color.yellow(color.bold(summaryLine)));
    console.log(color.green('Ready to run (review warnings above if applicable).\n'));
  } else {
    console.log(color.green(color.bold(summaryLine)));
    console.log(color.green('All systems operational! Installation is ready.\n'));
  }

  return { ok: failCount === 0, passed: passCount, warnings: warnCount, failures: failCount, checks: allChecks };
}

if (require.main === module) {
  runDoctor()
    .then(res => {
      if (!res.ok) process.exitCode = 1;
    })
    .catch(err => {
      console.error('Doctor CLI error:', err);
      process.exit(1);
    });
}

module.exports = {
  runDoctor,
  readBuildIdentity,
  checkRuntime,
  checkConfiguration,
  checkPortAvailability,
  checkStorageAndKey,
  checkTlsCertificates,
  checkMediaTools,
  checkProviderConnectivity,
  checkSources,
  checkConversionRoute,
  checkAccess,
};
