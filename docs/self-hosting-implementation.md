# Easier self-hosting — acceptance criteria

The owner approved these eight decisions on December 2, 2026. The [roadmap](../ROADMAP.md#approved-self-hosting-work) assigns the work. Follow the [self-hosting guide](self-hosting.md) for setup and [upgrading](upgrading.md) for supported versions.

## Closeout status · December 3, 2026

The [browser and restore checks](testing.md#approved-self-hosting-decisions-1-to-3) cover the original setup, sharing and move flows. The landing screen has since changed to Main room. The [verification dashboard](testing.md) tracks which checks still need a real provider, a device, a current package or human review. Older upgrade results apply only to the builds tested.

## 1. Show who can watch which libraries · M1-P14

Place the draft entry rules beside the shared catalog, both before Finish and when editing Sources or Access & Discord. Show when all current and future libraries are included, when names are unavailable and which changes await restart. **Edit libraries** must preserve other choices. Reuse the source modules and admission rules.

**Accept when** a host can see that admission through one Plex server exposes selected libraries from another. Check explicit and all-library selections, unavailable sources, guest entry, Back and Cancel. Verify the catalog with an admitted fixture viewer. [Setup](../web/setup/setup.js) · [Source settings](../web/server-settings-sources.js) · [Accounts and access](accounts-and-access.md)

## 2. Help a second viewer join and play · M1-P7 with P13 and P14

Use normal room sharing after setup. A new server opens Main room. With guests off, **Copy link** copies the server address. For room invites, show the URL, Copy and a locally generated QR code for that URL. Identify the address’s reach. For a loopback link, explain how to choose a reachable address and omit the QR code. Keep setup and operator credentials out of shared links.

Distinguish a second viewer joining from fresh playback evidence for that viewer. A successful health check, play command or another tab cannot confirm playback on another physical device. Use the existing room and playback diagnostics.

**Accept when** a host can share a room, admit an eligible viewer and distinguish joined, playing and disconnected. Check denied entry, an old invite after reroll and a viewer who joins without decoding. Test with isolated browser profiles, then a separate device on the claimed route. [First-run setup](first-run-setup.md) · [Room behavior](rooms-and-queues.md) · [Playback evidence](playback-reliability.md)

## 3. Make backup the obvious way to move · M1-P14

Generate a key for a fresh install and preserve the original for an existing database. Explain that the portable folder omits the Windows key. Lead with **Back up this server** before a move or upgrade, including at the portable download.

Explain ZIP contents, separate media, upload and external certificate copies, private storage and first-run restore. Include a manual recipe for custom paths, older versions and offline servers.

**Accept when** a host following the portable move instructions can restore on a clean compatible installation and sign in to their existing account, open a saved room, and use an encrypted fixture credential. Verify custom paths and both Docker mounts. Reuse the archive format and the existing refusal to overwrite an occupied restore target. [Backup implementation](../server/backup.js) · [Round-trip tests](../tests/backup.test.js) · [Backup and restore guide](upgrading.md)

## 4. Establish the supported upgrade path · M1-P11 stable-release gate

Release notes must identify supported starting versions, config and database changes, backups and rollback before incompatible install steps. Supply a reviewed forward migration and recovery procedure. Compatible updates preserve state through the usual installation method.

**Accept when** a rehearsal starts on a declared previous release with populated disposable data, takes a matched backup, upgrades through the documented entry point, and verifies account UUIDs, original key, linked credential, settings, room, queue, and saved position. Exercise incompatible input and rollback to the old version with its matched backup. Record starting and ending build identities, schema versions and observed outcomes. Reuse the isolated installer/container rehearsals. [Release procedure](releases.md) · [Upgrading](upgrading.md) · [Verification](testing.md)

## 5. Distribute a versioned Docker image · M1-P11

Provide a versioned image and a Compose example pinned to the tested release. Preserve both persistent mounts on updates. Fresh installs use named volumes. Keep the source build and existing bind mounts supported. Use the managed updater for releases requiring migrations.

**Accept when** a clean directory without a checkout can pull the image, identify the version and commit, run setup, play fixture media and retain state across recreation and a supported upgrade. Inspect the build context and image for private material. Check licensing and record the tested digest. Rehearse locally before authorized publication. [Release Compose](../deploy/compose.yml) · [Source build](../docker-compose.yml) · [Docker guide](docker.md) · [Workflow](../.github/workflows/release.yml)

## 6. Make networking understandable by audience · M1-P14 with P11

Give a next step for this computer, the home network and each internet route. Distinguish private Tailscale browser access from public HTTPS for Discord. Keep HTTPS, trusted proxy and WebSocket checks visible to advanced hosts.

**Accept when** a host can distinguish a local response, successful proxy handoff and an external viewer reaching the room. For a wrong origin, untrusted peer or missing forwarding header, give the operator a safe observation and corrective action. Limit what the untrusted peer sees. Check fixtures first and verify each claimed network separately. [Remote access](remote-access.md) · [Proxy checks](tls-and-remote-access.md) · [Setup checks](../server/setup/checks.js)

## 7. Explain and verify advanced Plex delivery · M1-P2 with P14

[Delivery settings](self-hosting.md#delivery) currently live in YAML. The [approved advanced controls](ui-administration.md#media-sources) remain open work.

Default to proxy delivery. Explain when direct delivery helps, why a dedicated non-owner account is required and which libraries its credential reaches. Verify ownership server-side before issuing direct tokens. Keep a safe route when verification fails and report lost access accurately.

Use delivery diagnostics to show the viewer’s configured preference, actual route, any fallback and observed playback separately. Redact tokens and signed media URLs.

**Accept when** proxy-only setup needs no extra account, an owner credential is refused for direct delivery, and a host can identify direct playback and fallback for the correct viewer in a two-viewer room. Exercise isolated Plex fixtures first. Reserve claims about real account ownership, browser reachability and playback for authorized provider checks. [Plex delivery](self-hosting.md#delivery) · [Playback reliability](playback-reliability.md)

## 8. Make Doctor explain the effective installation · M1-P11 with P14

Report the selected YAML, data and key paths, public URL, per-source reachability and actionable failures. Keep existing command, output and exit-code behavior. Reuse setup checks where applicable.

Where authorized, compare running settings with saved settings. Offline Doctor cannot establish what a running process loaded. Report that as unknown. Redact passwords, keys, provider tokens, invite secrets and signed URLs.

**Accept when** a host can diagnose a wrong config path, missing or mismatched key, unreachable source, proxy error and saved change awaiting restart. Exercise alternate config paths, stopped-server operation, and secret-bearing fixture errors. Doctor must leave the database, keys and configuration untouched. [Doctor](../scripts/doctor.js) · [Server settings](../web/server-settings.js) · [Self-hosting](self-hosting.md)

## Verification and handback

Update the owning guide and roadmap phase. Record the revision, commands, outcome and remaining checks in [testing](testing.md). Distinguish source review, isolated execution, real integrations and human acceptance. Exercise live updates in Chrome and Firefox with focus or a draft active. Use disposable state and the exact prior build for upgrade checks. Publication, production changes and live experiments require owner approval.
