# Backups and upgrades

Before changing versions, read the [release notes](https://github.com/radbot44/uburoom/releases) for the version you're installing. Check whether it can open your existing database and whether you need to change any settings. Keep the previous version and a backup you can restore with it.

## Choose the upgrade path

Direct upgrades to this checkout start at **0.12.0 (SQLite schema 22)**.

| Starting point | Path |
| --- | --- |
| 0.12.0 or schema 22 | Back up, then run this version's updater. |
| 0.9.0 through 0.11.0 (schemas 20 and 21) | Back up, install [0.12.0](https://github.com/radbot44/uburoom/releases/tag/v0.12.0) first and finish its first startup. Verify the saved room and account, then take another backup before continuing. |
| An older ZIP | Restore with the matching version first. A ZIP restore requires a matching schema. |
| Prereleases before 0.9.0 | Keep the matching code and state together. Use a fresh installation for this series. |

Keep a separate matched backup at each step. Before the candidate starts, use the update runner's recovery. After startup, reverting across a schema change requires restoring the backup with its matching version, which discards later changes.

## Retaining state

As the server operator, open **Server settings → System & backup → Back up this server**, then confirm **Download backup archive**. On v0.8.0 the first button is labeled **Download backup**. You can do this while uburoom is running. Store the ZIP somewhere private with a copy you can reach if the host computer fails.

The archive includes your settings, a consistent snapshot of the accounts and rooms database, the **original credential encryption key**, and certificate files from the server's `data/certs/` folder. Back up your media, uploaded library files, and any certificates or other files stored at custom paths separately. Anyone who can read the ZIP can read your private server credentials.

### Include saved uploads

Stop uburoom first. From the application directory, choose a new folder on private storage outside the installation and its media directories. Its parent must already exist. Allow enough space for all saved videos and subtitles.

```sh
node scripts/backup-saved.js create /backups/watch-1 --config /watch/config.yaml
node scripts/backup-saved.js verify /backups/watch-1 --config /watch/config.yaml
```

The command takes the database lock, checks the server ZIP and copies only ready saved uploads and their recorded subtitles. Files are hashed individually, so media bytes do not count against the ZIP size limit. Keep `state.zip`, `saved.json` and all copied files together. The receipt is written last. An interrupted run can leave a partial folder containing credentials. Keep it private and retry into a new folder. Checksums detect corruption. Keep a separate trusted copy to protect against tampering.

To restore, use matching code on a stopped, clean installation. Check the archived paths first. Relative paths resolve beside the new configuration, and absolute paths still refer to their original locations. The configured key, database, config and managed `source-<id>` destination must be unused.

```sh
node scripts/backup-saved.js restore /backups/watch-1 --config /new-watch/config.yaml
```

Restore verifies the snapshot and media before writing, rechecks each copy and publishes the configuration last. Start the server and check saved playback. A browser ZIP alone cannot restore these videos. Back up original libraries and custom certificate paths separately. Room-only uploads, prepared downloads, jobs and caches are excluded.

### Back up by hand

If your version has no Backup tab or the server cannot start, stop uburoom and copy the following together. Keep the original files in place until you've verified the copy.

| Installation | What to copy with the server stopped |
| --- | --- |
| Windows installer or portable ZIP | The installation's `config/` folder and `%LOCALAPPDATA%\uburoom\credentials.key` for the Windows user who runs uburoom. |
| Docker Compose | Both persistent mounts for `/config` and `/var/lib/uburoom` (the project's `uburoom_config` and `uburoom_secrets` Docker volumes, or host folders `config/` and `secrets/` when using bind mounts). |
| From source or with custom paths | The active `config.yaml`, data directory, TLS certificate and private key, and the file selected by `storage.credential_key_file`. See the [default key locations](self-hosting.md#backups-and-upgrades). |

Follow custom paths even on Windows or Docker. Copy the entire stopped database set, including its matching `-wal` file if present. Keep filesystem permissions private. An ordinary copy of a running database can miss committed changes. The built-in backup takes a consistent SQLite snapshot.

## Install the update

Open **Server settings → System & backup → Check for updates** to see the installed version and the latest stable release. Review the release notes and update when your rooms are empty. Keep a private backup ZIP somewhere you can reach if the host fails.

Direct managed updates to this checkout start at `0.12.0` and require a target release with an update manifest. The updater keeps a verified recovery copy beside the active config file and carries your database, settings, and original credential key forward. Before the new version serves requests, recovery can restore the matching pre-update state. After that point, restoring the backup discards later changes.

| Installation | Update |
| --- | --- |
| Windows installer | Choose **Install update** when offered. For the first upgrade from an older installer, run the new Setup over your installation using the same OS account. With the standard config path, Setup starts migrations after copying the new version. |
| Windows portable ZIP | Choose **Install update** when offered in a tray-managed installation. For the first upgrade from an older portable ZIP, follow the steps below. |
| Docker Compose | Download `uburoom-update.js` from the target release and run `node uburoom-update.js compose X.Y.Z` in the existing Compose project. Keep the current Compose file and its mounts. In a 0.9.0 project, this preserves `./config:/config` and `./secrets:/var/lib/uburoom`. It needs Node.js 22.13 or newer and the Compose CLI. Pass `--file path/to/compose.yml` for a different filename. |
| Git checkout | Stop uburoom through your process manager and run `node scripts/update-host.js git X.Y.Z` in a clean checkout. Pass `--config path/to/config.yaml` for a custom config. Start through your usual process manager, then run `node scripts/update-host.js git-finish`. |
| Code you update yourself (a checkout that follows a branch, or a source download) | Stop uburoom, update the code and run `npm ci --omit=dev`, then run `node scripts/update-host.js migrate` (add `--config path/to/config.yaml` for a custom config). It keeps a verified recovery copy, then migrates the database and settings if this version needs it, or says there is nothing to migrate. Start uburoom as usual; its first start finishes the update. |

For the first portable upgrade, extract the new ZIP next to the old installation. From the extracted bundle's target version directory, run `runtime\node\node.exe app\scripts\update-windows.js X.Y.Z "C:\path\to\old\config\config.yaml" --installation "C:\path\to\old"` as the same Windows user. Use the existing config path and installation folder. The updater switches versions in that folder and keeps your configuration where it is. Subsequent updates can start from Server settings when the tray is running.

For the first Git upgrade from a release without `scripts/update-host.js`, run the target release's `uburoom-update.js` with the same arguments from that checkout. Source-build Docker installations can use the [Docker update instructions](docker.md#update-or-switch-an-existing-installation) and the target release's migration instructions.

A configuration with `transcoding.allow_original: false` and conversion turned off (`transcoding.policy: disabled` or `transcoding.outputs: []`) is now refused, because nothing it offers could play. Offer Original or allow conversion before updating.

Sign in, reopen a saved room, and play something before putting the server back into use. If first-run setup appears unexpectedly, stop and check the configuration path. Startup never migrates on its own: an outdated database stops it with the command to run (`node scripts/update-host.js migrate` for code you updated yourself). If startup reports an incompatible database, follow the target release’s migration instructions with the backup intact.

## Restore on another computer

Before moving a Windows portable installation, use **Back up this server** on the old computer. The portable folder holds the configuration and database. Windows keeps the original key under the server operator's Windows profile by default, at `%LOCALAPPDATA%\uburoom\credentials.key`. The backup ZIP carries the key along with the database.

On a clean installation of a compatible version, open the first-run setup link, enter the setup code, and choose **Restore from a backup**. Select the backup ZIP and choose **Restore and start**. Restore verifies the archive hashes, database integrity, schema version, and encryption key before writing. It requires unused destination paths for the config, database, key and included certificates.

Copy media, uploaded library files and external certificates to the locations in the restored settings. For Docker, keep the two writable mounts for `/config` and `/var/lib/uburoom`. Check the configured paths and public address before handing out new invites. If you backed up by hand, restore the matched files to their configured locations with the server stopped. Sign in to your existing account, open a saved room and play something before retiring the original server.

## Rollback

For an interrupted managed Windows update, open the tray through its usual shortcut to run recovery. If you started a first portable upgrade from an extracted ZIP, run `runtime\node\node.exe app\scripts\update-windows.js recover --installation "C:\path\to\old"` from that ZIP's version directory. For Compose, run `node uburoom-update.js compose recover` from the same project, with the same `--file` if used. For code you updated yourself and migrated with `migrate`, if the new version has not started yet, run `node scripts/update-host.js migrate-recover` (with the same `--config`), then return the code to the previous version before starting it. For Git, stop uburoom through your process manager, run `node scripts/update-host.js git-recover` in the checkout, and start through your process manager. If you used the downloaded script for the Git update, use it for recovery too.

Stop the newer server and keep its files separately. If the previous version cannot use the current database, restore the previous version **and its matching pre-upgrade backup** together. For a ZIP, use first-run setup on a clean installation of the previous version and choose **Restore from a backup**. Check the destination paths first. The default Windows key is shared by installations under the same Windows user, and an absolute path in the archived settings still points to that location. Preserve the existing files if setup reports an occupied destination. For a manual backup, restore the matched files to their configured paths while the server is stopped.

After startup, sign in with an existing account and check the saved settings, room, queue and playback position. A matched restore returns accounts, rooms, permissions and sign-in state to the moment of backup. Review later access changes, including revoked accounts and sign-outs, before inviting viewers back.

## Current storage contract

This checkout expects SQLite schema **25**. The 0.12.0 release handles the older audit index and queue table migrations. Schema 23 records the single room as the default room, keeping its queue, history and invite. Schema 24 marks the rooms that already exist, so none of them expires until its creator chooses in **Saved queues → Tidy up old rooms**, and renames a default room still called "Room" to "Main room". All steps run in one transaction and keep every queue row. Schema 25 gives each watch night its own lineup. In a room other than the default one, the videos waiting in the queue move to its next scheduled night, since they were its lineup until now. The default room's queue stays as it is.

Room settings migrate only when the old keys are present. An explicit `single_room: true` becomes `default_room: true` and `creators: nobody`. Explicit `single_room: false` keeps the lobby first. The old leader keys become `default_room_leader`. Existing modern settings take precedence. Omitted settings stay omitted regardless of schema, so the default room is on and recovery lasts 60 seconds unless configured otherwise. Set `rooms.default_room: false` explicitly to open the lobby first.

The trusted tier is removed: settings set to `trusted`, such as `events.schedulers` and upload `allow` values, become `admins`, and `rooms.trusted_*` lists are deleted. Anyone listed there loses that standing. The update prints who they were and records them in a comment at the top of `config.yaml`, so you can move anyone who should keep it to `rooms.admin_*`, which also grants Admin mode. `discord.share_channel_id` is removed: Discord destinations live only in `discord.guild_defaults` (Server settings → Access). The update deletes the setting; if its channel is not already one of the text channels there, the update names it and records it in a comment at the top of `config.yaml`, so you can add it as a destination. Ordinary startup requires the current schema. The local `v0.8.0` tag uses schema **15** and needs a matched version and backup for recovery. Configurations that use `uburoom:<subject>` in operator identities fail validation on this checkout, which expects `local:<subject>` for local accounts. Use the release notes for packaged versions and consult the [source rehearsal](testing.md#v080-source-upgrade-and-rollback-rehearsal) for the tested revisions.

Config rewrites read Discord server IDs in `discord.guild_defaults` as text, preserving every digit even for unquoted keys. If an earlier update rounded a server ID, check it against your pre-update backup before correcting it.

Optional `tools.yt_dlp` in `config.yaml` and managed `yt-dlp` storage (`<data_directory>/tools/yt-dlp/`) are independent of existing sources; file-only `uploads` sources keep working without `yt-dlp`, and `sources[].web_links.enabled` defaults to `false`.

Startup checks an existing database before use and refuses an incompatible layout. Restoring an archive checks compatibility too. Never reset a database or generate another key to work around a startup error.

Writes use one direct SQLite connection with WAL, synchronous=NORMAL and foreign keys enabled. Short statements and transactions commit before successful responses; a storage failure must not report successful persistence. A process crash preserves acknowledged writes; sudden power loss can lose recent commits with synchronous=NORMAL. Graceful shutdown checkpoints with wal_checkpoint(TRUNCATE) before closing, returning the database to a single file.

Before startup writes, uburoom authenticates all stored credential and OAuth envelopes, including expired or context-mismatched browser logins, with the selected key. A stored encrypted key canary also detects a replacement key when no credentials remain. An installation without a canary receives one only after its existing encrypted records pass validation; an empty installation has no older ciphertext with which to prove a prior key. An authentication failure leaves login/context and retention data unchanged. Restore the original key and matched database; do not generate a replacement key to bypass the failure.

File-backed databases have a cooperative instance lock beside the canonical database path (`accounts.sqlite.lock` by default). A second uburoom instance fails before opening SQLite; read-only doctor and supported online backup access remain available. The filesystem must support atomic hard links for complete lock records. Every claim briefly holds the `.lock.recovery` guard so a second process cannot take the lock between stale removal and replacement. Graceful close removes the lock, and startup can recover a dead PID on the same host. Unknown ownership, another host/container, an apparently live or reused PID, or an interrupted `.lock.recovery` guard fails closed. PID checks apply within the current host/PID namespace (do not pin a static `hostname` across Docker containers sharing a volume, because isolated container PID namespaces could otherwise falsely match a live PID in another container). `docker-compose.yml` sets `stop_grace_period: 45s` so normal stops cleanly release `.lock`. After a container replacement or interrupted recovery, confirm that **no instance uses the database** before removing only the stale `.lock` / `.lock.recovery` records. Never remove them from a running installation. These are process ownership records, not backup state; do not copy them into a restored installation. Preserve the database, WAL, original credential key and private configuration.

For restore verification evidence, see [testing](testing.md).
