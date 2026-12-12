# Backups and upgrades

Before changing versions, read the [release notes](https://github.com/radbot44/uburoom/releases) for the version you're installing. Check whether it can open your existing database and whether you need to change any settings. Keep the previous version and a backup you can restore with it.

> **Compatibility for 0.9.0.** Upgrade support starts with the final `0.9.0` release. Earlier prereleases, including `v0.8.0`, require a fresh installation to try this series. Keep your old installation and its matched backup together. Use a separate host or isolated profile with fresh config, data, and key paths for the new installation. Restore a `v0.8.0` backup with its original version. [Tested builds and results](testing.md#v080-source-upgrade-and-rollback-rehearsal)

For the **0.10.0 update test**, install over 0.9.0 with your normal installation method. Both versions use SQLite schema 20 and config example v2zl. Back up before updating. Returning to 0.9.0 with the same state was also tested for this pair. [Upgrade rehearsal](testing.md#090-to-0100-upgrade-rehearsal)

For **0.11.0**, use the managed update or run the new Windows installer over the existing installation. The update migrates SQLite schema 20 to 21. To return to 0.9.0 or 0.10.0, restore the matched pre-update backup with that version. Keep the original credential key with the backup.

For **0.12.0**, use the managed update or the Windows installer. The update migrates SQLite to schema 22 and preserves saved rooms and queued items. To return to an earlier release after starting 0.12.0, restore that release's matched pre-update backup, including the original credential key. On Docker, GPU access is optional and can be added to the same Compose project. [Docker hardware setup](docker.md#hardware-transcoding-optional)

## Retaining state

As the server operator, open **Server settings → Backup → Back up this server**, then confirm **Download backup archive**. On v0.8.0 the first button is labeled **Download backup**. You can do this while uburoom is running. Store the ZIP somewhere private with a copy you can reach if the host computer fails.

The archive includes your settings, a consistent snapshot of the accounts and rooms database, the **original credential encryption key**, and certificate files from the server's `data/certs/` folder. Back up your media, uploaded library files, and any certificates or other files stored at custom paths separately. Anyone who can read the ZIP can read your private server credentials.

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

Managed updates start at the final `0.9.0` baseline and require a target release with an update manifest. The updater keeps a verified recovery copy beside the active config file and carries your database, settings, and original credential key forward. Before the new version serves requests, recovery can restore the matching pre-update state. After that point, restoring the backup discards later changes.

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

This checkout expects SQLite schema **23**. The update runner upgrades schema 20 from `0.9.0` and `0.10.0` by adding the audit retention index (21), and schema 21 from `0.11.0` by rebuilding the queue table so an uploaded video can be queued and played while it is still arriving (22). Schema 23 records the single room as the default room, keeping its queue, history and invite. All steps run in one transaction and keep every queue row. It also writes `rooms.recovery_seconds: 60` when absent, matching the existing default, and replaces `rooms.single_room`: a server with `single_room: true` gets `default_room: true` and `creators: nobody`, and any other pre-schema-23 server gets `default_room: false`, so it stays lobby-first until the operator turns the default room on. On schema 23 or later with no legacy room keys, omitting `rooms.default_room` keeps the startup default of true, including when `rooms.creators` is `nobody`. `single_room_leader` and `single_room_leader_plex_id` become `default_room_leader`. The trusted tier is removed: settings set to `trusted`, such as `events.schedulers` and upload `allow` values, become `admins`, and `rooms.trusted_*` lists are deleted. Anyone listed there loses that standing. The update prints who they were and records them in a comment at the top of `config.yaml`, so you can move anyone who should keep it to `rooms.admin_*`, which also grants Admin mode. `discord.share_channel_id` is removed: Discord destinations live only in `discord.guild_defaults` (Server settings → Access). The update deletes the setting; if its channel is not already one of the text channels there, the update names it and records it in a comment at the top of `config.yaml`, so you can add it as a destination. Ordinary startup requires the current schema. The local `v0.8.0` tag uses schema **15** and needs a matched version and backup for recovery. Configurations that use `uburoom:<subject>` in operator identities fail validation on this checkout, which expects `local:<subject>` for local accounts. Use the release notes for packaged versions and consult the [source rehearsal](testing.md#v080-source-upgrade-and-rollback-rehearsal) for the tested revisions.

Optional `tools.yt_dlp` in `config.yaml` and managed `yt-dlp` storage (`<data_directory>/tools/yt-dlp/`) are independent of existing sources; file-only `uploads` sources keep working without `yt-dlp`, and `sources[].web_links.enabled` defaults to `false`.

Startup checks an existing database before use and refuses an incompatible layout. Restoring an archive checks compatibility too. Never reset a database or generate another key to work around a startup error.

Writes use one direct SQLite connection with WAL, synchronous=NORMAL and foreign keys enabled. Short statements and transactions commit before successful responses; a storage failure must not report successful persistence. A process crash preserves acknowledged writes; sudden power loss can lose recent commits with synchronous=NORMAL. Graceful shutdown checkpoints with wal_checkpoint(TRUNCATE) before closing, returning the database to a single file.

Before startup writes, uburoom authenticates all stored credential and OAuth envelopes, including expired or context-mismatched browser logins, with the selected key. A stored encrypted key canary also detects a replacement key when no credentials remain. An installation without a canary receives one only after its existing encrypted records pass validation; an empty installation has no older ciphertext with which to prove a prior key. An authentication failure leaves login/context and retention data unchanged. Restore the original key and matched database; do not generate a replacement key to bypass the failure.

File-backed databases have a cooperative instance lock beside the canonical database path (`accounts.sqlite.lock` by default). A second uburoom instance fails before opening SQLite; read-only doctor and supported online backup access remain available. The filesystem must support atomic hard links for complete lock records. Graceful close removes the lock, and startup can recover a dead PID on the same host. Unknown ownership, another host/container, an apparently live or reused PID, or an interrupted `.lock.recovery` guard fails closed. PID checks apply within the current host/PID namespace (do not pin a static `hostname` across Docker containers sharing a volume, because isolated container PID namespaces could otherwise falsely match a live PID in another container). `docker-compose.yml` sets `stop_grace_period: 45s` so normal stops cleanly release `.lock`. After a container replacement or interrupted recovery, confirm that **no instance uses the database** before removing only the stale `.lock` / `.lock.recovery` records. Never remove them from a running installation. These are process ownership records, not backup state; do not copy them into a restored installation. Preserve the database, WAL, original credential key and private configuration.

For restore verification evidence, see [testing](testing.md).
