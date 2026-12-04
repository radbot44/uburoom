# Backups and upgrades

Before changing versions, read the [release notes](https://github.com/radbot44/uburoom/releases) for the version you're installing. Check whether it can open your existing database and whether you need to change any settings. Keep the previous version and a backup you can restore with it.

> **Compatibility for 0.9.0.** Upgrade support starts with the final `0.9.0` release. Earlier prereleases, including `v0.8.0`, require a fresh installation to try this series. Keep your old installation and its matched backup together. Use a separate host or isolated profile with fresh config, data, and key paths for the new installation. Restore a `v0.8.0` backup with its original version. [Tested builds and results](testing.md#v080-source-upgrade-and-rollback-rehearsal)

For the **0.10.0 update test**, install over 0.9.0 with your normal installation method. Both versions use SQLite schema 20 and config example v2zl. Back up before updating. Returning to 0.9.0 with the same state was also tested for this pair. [Upgrade rehearsal](testing.md#090-to-0100-upgrade-rehearsal)

## Retaining state

As the server operator, open **Server settings → Backup → Back up this server**, then confirm **Download backup archive**. On v0.8.0 the first button is labeled **Download backup**. You can do this while uburoom is running. Store the ZIP somewhere private with a copy you can reach if the host computer fails.

The archive includes your settings, a consistent snapshot of the accounts and rooms database, the **original credential encryption key**, and certificate files from the server's `data/certs/` folder. Back up your media, uploaded library files, and any certificates or other files stored at custom paths separately. Anyone who can read the ZIP can read your private server credentials.

### Back up by hand

If your version has no Backup tab or the server cannot start, stop uburoom and copy the following together. Keep the original files in place until you've verified the copy.

| Installation | What to copy with the server stopped |
| --- | --- |
| Windows installer or portable ZIP | The installation's `config/` folder and `%LOCALAPPDATA%\uburoom\credentials.key` for the Windows user who runs uburoom. |
| Docker Compose | Both host folders mounted as `/config` and `/var/lib/uburoom` (normally `config/` and `secrets/`). |
| From source or with custom paths | The active `config.yaml`, data directory, TLS certificate and private key, and the file selected by `storage.credential_key_file`. See the [default key locations](self-hosting.md#backups-and-upgrades). |

Follow custom paths even on Windows or Docker. Copy the entire stopped database set, including its matching `-wal` file if present. Keep filesystem permissions private. An ordinary copy of a running database can miss committed changes. The built-in backup takes a consistent SQLite snapshot.

## Install the update

Download a backup ZIP first. Update when your rooms are empty, using the same installation method and OS account.

| Installation | Update |
| --- | --- |
| Windows installer | Run the new installer over your existing installation. Setup asks the tray instance to quit before copying files. If it asks you to quit uburoom, choose **Quit uburoom** in the system tray and run the installer again. |
| Windows portable ZIP | Quit uburoom. Extract the new ZIP to a separate folder and copy the stopped installation’s `config/` folder into it. Launch from the new folder under the same Windows account. Keep the key at its existing location. Check custom paths, including media paths that were relative to the old installation. |
| Docker Compose | Keep the same Compose project and mounts. Change `image:` to the new version and run `docker compose up -d --pull always --no-build`. Source-build containers use the [Docker update instructions](docker.md#update-or-switch-an-existing-installation). |
| Git checkout | Stop uburoom, fetch tags, select the target tag, and run `npm ci`. Start using the same configuration file and runtime paths. |

Sign in, reopen a saved room, and play something before putting the server back into use. If first-run setup appears unexpectedly, stop and check the configuration path. If startup reports an incompatible database, follow the target release’s migration instructions with the backup intact.

## Restore on another computer

Before moving a Windows portable installation, use **Back up this server** on the old computer. The portable folder holds the configuration and database. Windows keeps the original key under the server operator's Windows profile by default, at `%LOCALAPPDATA%\uburoom\credentials.key`. The backup ZIP carries the key along with the database.

On a clean installation of a compatible version, open the first-run setup link, enter the setup code, and choose **Restore from a backup**. Select the backup ZIP and choose **Restore and start**. Restore verifies the archive hashes, database integrity, schema version, and encryption key before writing. It requires unused destination paths for the config, database, key and included certificates.

Copy media, uploaded library files and external certificates to the locations in the restored settings. For Docker, keep the two writable mounts for `/config` and `/var/lib/uburoom`. Check the configured paths and public address before handing out new invites. If you backed up by hand, restore the matched files to their configured locations with the server stopped. Sign in to your existing account, open a saved room and play something before retiring the original server.

## Rollback

Stop the newer server and keep its files separately. If the previous version cannot use the current database, restore the previous version **and its matching pre-upgrade backup** together. For a ZIP, use first-run setup on a clean installation of the previous version and choose **Restore from a backup**. Check the destination paths first. The default Windows key is shared by installations under the same Windows user, and an absolute path in the archived settings still points to that location. Preserve the existing files if setup reports an occupied destination. For a manual backup, restore the matched files to their configured paths while the server is stopped.

After startup, sign in with an existing account and check the saved settings, room, queue and playback position. A matched restore returns accounts, rooms, permissions and sign-in state to the moment of backup. Review later access changes, including revoked accounts and sign-outs, before inviting viewers back.

## Current storage contract

This checkout expects SQLite schema **20** (expanding `watch_queue_entries.uploadState` with `'fetching'` alongside `'uploading'`, `'probing'`, `'failed'`, and `'interrupted'`, all recovered cleanly to `'interrupted'` across restarts). The local `v0.8.0` tag uses schema **15**. This checkout rejects that tag's database at startup and its backup ZIP in setup. Keep the matched version and backup for recovery. An upgrade from that baseline needs a reviewed forward path before it can be supported. Configurations that use `uburoom:<subject>` in operator identities also fail validation on this checkout, which expects `local:<subject>` for local accounts. Use the release notes for packaged versions and consult the [source rehearsal](testing.md#v080-source-upgrade-and-rollback-rehearsal) for the tested revisions.

Optional `tools.yt_dlp` in `config.yaml` and managed `yt-dlp` storage (`<data_directory>/tools/yt-dlp/`) are independent of existing sources; file-only `uploads` sources keep working without `yt-dlp`, and `sources[].web_links.enabled` defaults to `false`.

Startup checks an existing database before use and refuses an incompatible layout. Restoring an archive checks compatibility too. Never reset a database or generate another key to work around a startup error.

Writes use one direct SQLite connection with WAL, synchronous=NORMAL and foreign keys enabled. Short statements and transactions commit before successful responses; a storage failure must not report successful persistence. A process crash preserves acknowledged writes; sudden power loss can lose recent commits with synchronous=NORMAL. Graceful shutdown checkpoints with wal_checkpoint(TRUNCATE) before closing, returning the database to a single file.

Before startup writes, uburoom authenticates all stored credential and OAuth envelopes, including expired or context-mismatched browser logins, with the selected key. A stored encrypted key canary also detects a replacement key when no credentials remain. An installation without a canary receives one only after its existing encrypted records pass validation; an empty installation has no older ciphertext with which to prove a prior key. An authentication failure leaves login/context and retention data unchanged. Restore the original key and matched database; do not generate a replacement key to bypass the failure.

File-backed databases have a cooperative instance lock beside the canonical database path (`accounts.sqlite.lock` by default). A second uburoom instance fails before opening SQLite; read-only doctor and supported online backup access remain available. The filesystem must support atomic hard links for complete lock records. Graceful close removes the lock, and startup can recover a dead PID on the same host. Unknown ownership, another host/container, an apparently live or reused PID, or an interrupted `.lock.recovery` guard fails closed. PID checks apply within the current host/PID namespace (do not pin a static `hostname` across Docker containers sharing a volume, because isolated container PID namespaces could otherwise falsely match a live PID in another container). `docker-compose.yml` sets `stop_grace_period: 45s` so normal stops cleanly release `.lock`. After a container replacement or interrupted recovery, confirm that **no instance uses the database** before removing only the stale `.lock` / `.lock.recovery` records. Never remove them from a running installation. These are process ownership records, not backup state; do not copy them into a restored installation. Preserve the database, WAL, original credential key and private configuration.

For restore verification evidence, see [testing](testing.md).
