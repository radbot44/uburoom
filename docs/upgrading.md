# Backups and upgrades

Before changing versions, check the [target release notes](https://github.com/radbot44/uburoom/releases). Keep the previous build and a matched backup you can restore with it.

## Choose the upgrade path

**Check the build as well as the version.** The [v0.12.0 release](https://github.com/radbot44/uburoom/releases/tag/v0.12.0) uses SQLite schema 22. This development checkout still reports package version `0.12.0` and requires **schema 25**. Keep the Git commit with any development backup. Ordinary startup and ZIP restore require a matching schema.

| Starting point | Path |
| --- | --- |
| v0.12.0 (schema 22), or a checkout on schema 22–24 | Back up and use the target build’s updater. For code already updated in place, use `migrate` below. |
| 0.9.0 through 0.11.0 (schemas 20 and 21) | Back up, install v0.12.0 first and finish its first startup. Verify the saved room and account, then take another backup before continuing. |
| An older ZIP | Restore with the matching version first, then follow the path above. |
| Prereleases before 0.9.0 | Keep the matching code and state together. Use a fresh installation for this series. |

Keep a matched backup for each step. Before the new server takes ownership of the database, use the update runner’s recovery. After that, reverting across a schema change requires restoring the backup with its matching version and discards later changes.

## Retaining state

As the server operator, open **Server settings → System & backup → Back up this server**, then confirm **Download backup archive**. On v0.8.0 the first button is labeled **Download backup**. You can do this while uburoom is running. Store the ZIP somewhere private with a copy you can reach if the host computer fails.

The archive includes your settings, a consistent snapshot of the accounts and rooms database, the **original credential encryption key**, and certificate files from the server's `data/certs/` folder. Back up your media, uploaded library files, and any certificates or other files stored at custom paths separately. Anyone who can read the ZIP can read your private server credentials.

### Include saved uploads

The offline tool below is available in this checkout. On v0.12.0, make a [stopped manual backup](#back-up-by-hand) including the configured upload directory. Use the tools from the build that owns the database.

Stop uburoom first. Choose a new folder on private storage outside the installation and media directories. Its parent must exist. Allow enough space for saved videos and subtitles. From the application directory, run the following commands.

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
| From source or with custom paths | The active `config.yaml`, data directory, TLS certificate and private key, and the file selected by `storage.credential_key_file`. See the defaults below. |

Follow custom paths even on Windows or Docker. Copy the entire stopped database set, including its matching `-wal` file if present. Keep filesystem permissions private. Copying a running database can miss committed changes. Use the [built-in backup](#retaining-state) for a consistent snapshot while running.

#### Default key locations

`storage.data_directory` defaults to `data` beside the selected YAML. Keep the **original credential key** outside the project. If `storage.credential_key_file` is blank, use the path for the account running uburoom.

| OS | Credential key path |
| --- | --- |
| Windows | `%LOCALAPPDATA%/uburoom/credentials.key` |
| Linux | `$XDG_DATA_HOME/uburoom/credentials.key` (normally `~/.local/share/uburoom/credentials.key`) |
| macOS | `~/Library/Application Support/uburoom/credentials.key` |

## Install the update

Open **Server settings → System & backup → Check for updates** to see the installed version and the latest stable release. Review the release notes and update when your rooms are empty. Keep a private backup ZIP somewhere you can reach if the host fails.

Managed Git and Compose updates require a **newer published release** with an update manifest. To follow a development branch, use the in-place procedure below. The updater keeps a verified recovery copy beside the active config and carries the database, settings and original credential key forward.

| Installation | Update |
| --- | --- |
| Windows installer | Choose **Install update** when offered. For the first upgrade from an older installer, run the new Setup over your installation using the same OS account. With the standard config path, Setup starts migrations after copying the new version. |
| Windows portable ZIP | Choose **Install update** when offered in a tray-managed installation. For the first upgrade from an older portable ZIP, follow the steps below. |
| Docker Compose | With Node.js 22.13 or newer and the Compose CLI, download `uburoom-update.js` from the target release. Run `node uburoom-update.js compose X.Y.Z` in the existing project. Keep the original mounts. Use one literal published image tag, no `build:` and at most one standard override. Pass `--file path/to/compose.yml` for a different filename. |
| Git checkout | Stop uburoom through your process manager and run `node scripts/update-host.js git X.Y.Z` in a clean checkout. Pass `--config path/to/config.yaml` for a custom config. Start through your usual process manager, then run `node scripts/update-host.js git-finish`. |
| Code updated in place (development branch or source download) | Stop uburoom, update the code and run `npm ci --omit=dev`, then `node scripts/update-host.js migrate`. Add `--config path/to/config.yaml` for a custom config. The command backs up and migrates state if needed. Start uburoom as usual to finish the update. |

For the first portable upgrade, extract the new ZIP next to the old installation. From the extracted bundle's target version directory, run `runtime\node\node.exe app\scripts\update-windows.js X.Y.Z "C:\path\to\old\config\config.yaml" --installation "C:\path\to\old"` as the same Windows user. Use the existing config path and installation folder. The updater switches versions in that folder and keeps your configuration where it is. Subsequent updates can start from Server settings when the tray is running.

For the first Git upgrade from a release without `scripts/update-host.js`, run the target release's `uburoom-update.js` with the same arguments from that checkout. Source-build Docker installations can use the [Docker update instructions](docker.md#update-or-switch-an-existing-installation) and the target release's migration instructions.

A configuration with `transcoding.allow_original: false` and conversion turned off (`transcoding.policy: disabled` or `transcoding.outputs: []`) is now refused, because nothing it offers could play. Offer Original or allow conversion before updating.

Sign in, reopen a saved room, and play something before putting the server back into use. If setup appears unexpectedly, stop and check the config path. If startup reports an incompatible database, keep the backup intact and check the upgrade path above.

## Restore on another computer

Use **Back up this server** on the old computer. The ZIP includes the original key. The Windows portable folder alone usually leaves it behind in the [operator’s profile](#default-key-locations).

1. Start a clean installation with a [matching database schema](#choose-the-upgrade-path). The config, database, key and included certificate paths must all be unused. For Docker, keep both writable mounts (`/config` and `/var/lib/uburoom`).
2. The printed setup link submits the code automatically. If you see **Your account**, select **Back → Restore from a backup**. If you opened `/setup` yourself, enter the code and choose **Restore from a backup** instead of **Continue**.
3. Select the backup ZIP and choose **Restore and start**. uburoom checks archive hashes, database integrity, schema and the encryption key before writing.
4. Copy media, saved uploads and external certificates to their configured locations. Check paths and the public address before inviting anyone. Sign in with your existing account, open a saved room and play a video before retiring the old server.

For a manual backup, restore the matched files to their configured locations with uburoom stopped, then start it and perform the same checks.

## Rollback

For an interrupted managed Windows update, open the tray through its usual shortcut to run recovery. If you started a first portable upgrade from an extracted ZIP, run `runtime\node\node.exe app\scripts\update-windows.js recover --installation "C:\path\to\old"` from that ZIP's version directory. For Compose, run `node uburoom-update.js compose recover` from the same project, with the same `--file` if used. For code you updated yourself and migrated with `migrate`, if the new version has not started yet, run `node scripts/update-host.js migrate-recover` (with the same `--config`), then return the code to the previous version before starting it. For Git, stop uburoom through your process manager, run `node scripts/update-host.js git-recover` in the checkout, and start through your process manager. If you used the downloaded script for the Git update, use it for recovery too.

Stop the newer server and keep its files separately. If the previous version cannot use the current database, restore the previous version **and its matching pre-upgrade backup** together. For a ZIP, [restore on a clean installation](#restore-on-another-computer) of the previous version. Check the destination paths first. The default Windows key is shared by installations under the same Windows user, and an absolute path in the archived settings still points to that location. Preserve the existing files if setup reports an occupied destination. For a manual backup, restore the matched files to their configured paths while the server is stopped.

After startup, sign in with an existing account and check the saved settings, room, queue and playback position. A matched restore returns accounts, rooms, permissions and sign-in state to the moment of backup. Review later access changes, including revoked accounts and sign-outs, before inviting viewers back.

## Current storage contract

The [migration steps](../server/database.js) run in one transaction and preserve queue rows. The v0.12.0 release handles the older audit index and queue table changes. This checkout applies the following steps.

| Schema | Change |
| --- | --- |
| 23 | The single room becomes the default room, retaining its queue, history and invite. |
| 24 | An unchanged default name of “Room” becomes “Main room”. Existing separate rooms wait for their creator’s choice in **Saved queues → Tidy up old rooms**. |
| 25 | Watch nights get independent lineups. A separate room’s waiting queue moves to its next scheduled night whose end is still ahead. The queue stays in place in the default room, in rooms with an active night or any pending entry with an upload state, and where there is no qualifying night. |

The [config migration](../server/update-state.js) preserves modern settings and only rewrites explicit legacy values. `rooms.single_room: true` becomes `default_room: true` and `creators: nobody`. An explicit `false` preserves the lobby first. Old leader settings become `default_room_leader`. Omitted settings stay omitted, so the new defaults apply even to older databases. The default room is on, members can create rooms and recovery lasts 60 seconds. To keep the lobby first, set `rooms.default_room: false` in the new config and allow room creation.

Review migration notices and comments at the top of `config.yaml`.

- Settings that required the `trusted` tier now require `admins`. The updater removes `rooms.trusted_*` lists and names anyone who lost standing. Adding someone to `rooms.admin_*` also grants access to Admin mode.
- `discord.share_channel_id` is removed. If the channel was absent from `discord.guild_defaults`, the update names it so you can add it under **Server settings → Access & Discord**.
- Local operator identities use `local:<subject>`. Older `uburoom:<subject>` entries fail validation.

Config rewrites read Discord server IDs in `discord.guild_defaults` as text, preserving every digit even for unquoted keys. If an earlier update rounded a server ID, check it against your pre-update backup before correcting it.

For historical recovery only, `v0.8.0` uses schema 15 and needs its matching backup and code. See the [source rehearsal](archive/testing-log.md#v080-source-upgrade-and-rollback-rehearsal).

Startup and archive restore check database compatibility. Never reset a database or generate another key to work around a startup error.

One SQLite connection uses WAL, `synchronous=NORMAL` and foreign keys. Writes commit before success is reported. A process crash preserves acknowledged writes, but sudden power loss can lose recent commits. Graceful shutdown checkpoints with `wal_checkpoint(TRUNCATE)`.

Before startup writes, uburoom checks all stored credential and OAuth envelopes with the selected key, including expired logins. An encrypted key canary detects a replacement even after credentials are removed. On an older database without a canary, existing encrypted records must validate first. An empty database without either has no proof of a previous key. On failure, restore the original key and matched database.

An instance lock beside the database (`accounts.sqlite.lock` by default) prevents a second server from opening it. The filesystem must support atomic hard links. A `.lock.recovery` guard protects each claim. Graceful shutdown releases the lock. Startup can recover a dead PID on the same host. Unknown owners, a different host or container, a possibly live PID or an interrupted guard block startup.

Keep the 45-second Compose stop grace period. Avoid a fixed hostname across containers sharing a volume because PIDs belong to separate namespaces. After an interrupted stop or container replacement, confirm **no instance uses the database** before removing only stale `.lock` or `.lock.recovery` records. Exclude these records from restores. Preserve the database, WAL, config and original key.

For restore verification evidence, see [testing](testing.md).
