# Releases and versioning

Follow the [release runbook](#release-runbook) and [release gates](../ROADMAP.md#release-gates). Build Windows and [Docker](#docker-image) from the same application commit. Follow the [evidence rules](testing.md#maintenance) for all results. Hosts follow [backups and upgrades](upgrading.md).

## Upgrade notes for v0.13.1

- First-run setup allows extra time for Windows folder permissions, certificate checks and server startup. The schema and configuration are unchanged from the v0.13.0 tag.
- The [direct upgrade baseline](upgrading.md#choose-the-upgrade-path) is v0.12.0 (schema 22). Older supported releases must upgrade through v0.12.0. Back up at each step. v0.13.1 requires **schema 25**.
- Server settings → System & backup shows media usage and a read-only cleanup preview. The [offline backup tool](upgrading.md#include-saved-uploads) pairs the state ZIP with saved videos and subtitles.
- The update removes the `trusted` tier and `discord.share_channel_id`. Review the [migration notices](upgrading.md#current-storage-contract) for people and channels that need a decision. Assigning an admin also grants access to Admin mode.
- The single room becomes the default room. Explicit `rooms.single_room: false` keeps the lobby first. Omitted settings stay omitted and follow the new defaults. To open the lobby first, set `rooms.default_room: false` and allow room creation.
- Room links are shorter. The default room is the server’s own address, the lobby is `/lobby` and other rooms are `/<name>`. Older `/room/<name>` links redirect. The server address now opens the default room even when people are in another room.
- New separate rooms are temporary unless **Keep this room** is on. Unfinished videos preserve them for seven days. Existing rooms wait for their creator’s choice under **Saved queues → Tidy up old rooms**. Idle cleanup of kept rooms defaults to off. Explicit `rooms.inactive_days` values still apply. New rooms take their creator’s name. A default room still named “Room” becomes “Main room”.
- Each watch night has its own lineup below the queue. The update moves a separate room’s waiting queue to its next scheduled night unless a night is active or a pending entry has an upload state. The default room keeps its queue. Add titles to its existing nights from the ⋯ menu. A missed night with videos keeps its room until a host handles the lineup.
- Use separate directories for original libraries, uploads, prepared downloads and the active YouTube cache. Overlap can now block startup or update planning. Review any paths named in the error before moving data. Keep saved uploads with their source ID and back them up separately.
- Startup only removes marked, generated job directories from web import and YouTube staging areas. Unmarked leftovers from interrupted older jobs may need manual review with the server stopped.

## Authority and version identity

- `package.json` is the source of truth for the **application** version. Keep the root `package-lock.json` in sync when that version changes. Diagnostic output, UI, startup messages, and distribution metadata should derive their version from this value, not hardcoded copies.
- [Build identity](../server/build-identity.js) includes the Git commit when available, for example `v0.13.1 (gabcdef0)`. A modified checkout adds `-dirty`. Include the built commit in distributed build metadata when `.git` is absent.
- An untagged build is not a published release, even if its package version has no prerelease suffix. Release tags use `vMAJOR.MINOR.PATCH` (or `vMAJOR.MINOR.PATCH-rc.N` for explicitly published release candidates) and must point to the exact tested source revision.
- Application versions are **not** database schema versions, configuration format versions, or wire-protocol versions. Maintain and validate those contracts independently; a version number by itself does not guarantee upgrade compatibility.
- Ordinary commits, merges, agent tasks, and deployment to a private server **never** bump the application version automatically. Only the owner can authorize a version bump, release candidate, tag, or publication. A requested documentation change does not authorize publishing a release.

## Choosing a version

Use [Semantic Versioning](https://semver.org/), with explicit pre-1.0 conventions:

| Change | Version rule |
| --- | --- |
| Ordinary development, tests, refactors, or docs | No automatic application version bump; identify the commit |
| Bug-fix release with no intended compatibility break | Increment PATCH (`0.6.0` → `0.6.1`) |
| Feature release before 1.0 | Increment MINOR (`0.6.0` → `0.7.0`) |
| Required operator migration, changed rollback requirements, or another compatibility break before 1.0 | Increment MINOR and document the migration and recovery steps |
| Breaking change at or after 1.0 | Increment MAJOR |
| Backward-compatible feature at or after 1.0 | Increment MINOR |

The direct upgrade baseline lives in `server/update-baseline.json`. The release manifest takes the minimum application version from this file and the migration planner uses its minimum schema. Keep intermediate release instructions in [upgrading](upgrading.md) when retiring earlier steps. The first supported self-hosted release was `0.9.0`. Earlier prereleases have no supported forward migration to `0.9.0`. A transparent schema change follows the version rule for the feature or fix it serves, provided normal upgrade and rollback remain compatible. Before `1.0.0`, rehearse a populated upgrade from a supported public release and recovery from an interrupted or failed upgrade.

During preparation, an owner may choose `X.Y.Z-dev` as the next development version and `X.Y.Z-rc.1`, `rc.2`, etc. for frozen release candidates. The next `-dev` version is a planning choice, not something agents calculate and write automatically. The Git commit distinguishes development builds sharing the same package version. Prereleases are not stable releases.

## Release runbook

From a clean, pushed `main` with tags and an authenticated GitHub CLI, run **one** of these commands. Substitute the owner-approved stable version.

| Goal | Command |
| --- | --- |
| Preview checks, including local changes, without dispatching | `npm run release -- 0.13.2 --dry-run` |
| Rehearse all checks without publishing | `npm run release -- --rehearse` |
| Publish after the selected checks pass | `npm run release -- 0.13.2` |
| Publish only after every check passes | `npm run release -- 0.13.2 --full` |

Alternatively open **Actions → Release → Run workflow** on `main`. Supply highlights or operator instructions in **notes** when the commit summaries need context. Only select **publish** with explicit owner authorization for the version, public commit, tag, Docker image and GitHub Latest. With publishing off, a blank version previews the next patch. Neither a normal push nor a tag starts publication.

Before authorizing publication, review the changes since GitHub Latest. Include required migration, recovery and protocol instructions in the owning guides. Review sensitive files, attribution, licenses, Windows and Debian FFmpeg security updates, and any [new support claims](../ROADMAP.md#release-gates). Update screenshots when the user steps change.

### What runs

The [workflow](../.github/workflows/release.yml) creates one unpublished commit with the package, lockfile and Compose version pins. Jobs restore that same commit. The [planner](../scripts/release/plan.js) compares the original tree to GitHub Latest, including removed paths. It ignores unpublished drafts when selecting the previous version.

| Changes | Checks |
| --- | --- |
| Every candidate | Formatting, lint, types, unit tests, guide links, Chrome and Firefox smoke tests, uploads, Windows installer and ZIP build, fresh portable setup and decoded playback in Edge, Docker, source archives, populated upgrades and update discovery |
| Storage, config, identity, backup, updater or container | Also test the oldest direct upgrade from v0.12.0 and run the Windows VM |
| Setup, installer, tray, packaging or startup | Clean Windows VM install, previous installer and portable upgrades, sign-in and rollback. Setup changes also exercise delayed Check and Finish and a lost response in Edge |
| Player, media or sync | Extended FFmpeg tests |
| Pipeline, dependencies or full run | All of the above |

Routine upgrades start from both GitHub Latest and the launch version **v0.13.1**, once if identical. Check account UUIDs, original key, encrypted credentials, TLS, settings, room, queue order, bookmark, sign-in, backup, interrupted migration, repeat migration and matched restore. The [direct upgrade floor](upgrading.md#choose-the-upgrade-path) remains v0.12.0. Restoring an old build requires its matched backup.

### Windows VM and weekly rehearsal

For a required VM check, start the command on the Windows host and keep the terminal open. It downloads the candidate from your own run, restores the disposable guest and returns a commit status tied to the run and Windows artifact. The local report stays under `releases/`. Reconnect with `npm run release -- --vm RUN_ID` at the original commit. Your GitHub CLI account needs workflow dispatch, artifact read and commit status write access.

The [VM script](../scripts/release/windows.ps1) needs PowerShell 7.4+, VirtualBox and a powered-off `uburoom-rc2-clean` guest with snapshot `clean-smoke-ready`. Use a clean Windows 11 standard-user desktop, Edge, Guest Additions and a Startup command that waits for the `uburoom-smoke` share and runs its `guest-entry.ps1`. The script restores the snapshot between tests. For interactive diagnosis see [Windows installer smoke](development.md#windows-installer-smoke).

Every Sunday at 05:17 UTC the workflow rehearses all hosted checks without publishing. To include VirtualBox unattended, configure an isolated, trusted Windows runner with Git Bash, GitHub CLI and that guest, label it `uburoom-release-vm` and set the Actions variable `UBUROOM_VM_RUNNER=true`. Keep personal machines off the public runner pool. Without this runner, weekly summaries show the VM omission. Manual runs requiring a VM must use the Windows command or select **local_vm** and connect with `--vm RUN_ID` from that host.

### Publication and recovery

Only the publication job has write access. Allow Actions to write repository contents and the linked GHCR package. The job rechecks the tested bytes, main revision, Latest and version availability. It pushes the version commit and annotated tag together, uploads missing files to a draft, verifies their hashes, publishes and checks the image, then makes the release Latest. Run `git pull --ff-only` before starting more work on local main.

- Read the Actions summary and generated notes. The attached `verification.json` records the commit, upgrade sources, schema, job outcomes, image digest and file hashes. After publication the workflow downloads the public assets again and checks the tag, Latest feed, updater and website links.
- If a job fails, use **Re-run failed jobs** on the same run while its artifacts are available. For a failed local VM check, reconnect to the rerun. A failed public check can be retried independently after publication.
- Before tagging, a changed main requires a fresh run. After tagging, resume only with the identical commit and tested artifacts. Never move a tag or overwrite an image or mismatched download. If the tested bytes cannot be recovered or a fix is needed, leave incomplete downloads in draft and request a new version.

## Docker image

The [Linux job](../scripts/release/docker.js) builds the versioned Linux amd64 image from a Git archive, pins the resolved Node base digest and records the installed Debian packages and corresponding sources. It pulls from a temporary registry and checks Compose startup, recreation, populated upgrades, rollback and the separate key volume. The release includes the Compose files and Docker source archive.

Publication copies the tested manifest and layers to GHCR with the same digest. An anonymous pull must match the digest, version and commit before GitHub Latest changes. Host instructions are in [Docker](docker.md).

## Windows installer and SignPath Foundation OSS signing

The release workflow builds three Windows assets on GitHub-hosted `windows-latest` runners:

1. `uburoom-<slot>-setup.exe` — per-user Inno Setup installer compiled from `installer/uburoom.iss` (installs to `%LOCALAPPDATA%\Programs\uburoom` with `PrivilegesRequired=lowest`, preserves `config\` and `%LOCALAPPDATA%\uburoom\credentials.key`).
2. `uburoom-<slot>-win-x64.zip` — portable standalone bundle containing `uburoom-tray.exe`, `start-uburoom.bat`, `doctor.bat`, and the versioned slot (`versions/<slot>/`).
3. `uburoom-gpl-source-<slot>.zip` — GPLv3 Corresponding Source archive for uburoom and its bundled Node.js/FFmpeg binaries.

The draft also includes `uburoom-update.json` with the release commit and minimum supported version, and the standalone `uburoom-update.js` command for Compose and older Git checkouts. Update discovery uses GitHub's asset digests for the manifest and Windows downloads. Verify the Compose image identifies the same commit before offering that path in release notes.

Local builds can also compile the installer when Inno Setup 6 (`ISCC.exe`) is installed:

```powershell
node scripts/package-standalone.js --installer
```

### Enabling SignPath Foundation OSS signing

**The Windows binaries are unsigned.** Keep the SmartScreen warning until signing is approved, configured and verified. Add these steps only after SignPath approves the project and can verify build origin. Keep signing keys out of the repository and GitHub Secrets.

1. Sign the first-party tray executable before compiling the installer. Replace the staged tray and rebuild the portable ZIP with that same signed file. Leave Node.js and FFmpeg binaries unchanged.
2. Sign the compiled installer and its embedded uninstaller before drafting the release. Verify signatures with `Get-AuthenticodeSignature` on the downloaded installer, portable and installed tray executables and installed uninstaller before publication.
