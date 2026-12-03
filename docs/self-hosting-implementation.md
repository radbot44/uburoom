# Easier self-hosting — implementation handoff

The owner approved these eight decisions on December 2, 2026. The [roadmap](../ROADMAP.md#approved-self-hosting-work) tracks phase ownership. The requirements below remain the acceptance criteria for each decision.

## Closeout status · December 3, 2026

| Decision | Evidence and next action |
| --- | --- |
| 1 · Library access | Setup and settings previews passed the cross-source fixture check. Ask a host to identify who can watch which libraries from the preview before saving. |
| 2 · First room | Two browser profiles exercised room admission, invite reroll and the QR. The owner verified a home Wi-Fi invite and confirmed phone playback with sound over private Tailscale on cellular. The host showed the phone leave. The joined-without-decode observation still needs a focused check. |
| 3 · Moving a server | A clean compatible restore preserved the account, saved room, original key and encrypted fixture credential. The ZIP restore also passed in a Linux container. A recreated container decrypted the credential from the restored volumes. Human review of the portable move instructions remains open. |
| 4 · Upgrading | Published 0.9.0 is the first supported baseline. The final Windows installer passed the clean-VM check, and candidate backup and restore passed on Windows and in Linux Docker. The next release claiming upgrade compatibility must exercise the populated forward upgrade and matched rollback from 0.9.0. |
| 5 · Docker distribution | The pinned Compose file and `0.9.0` Linux amd64 image are published. Clean setup, playback, and recreation with the original key and saved room passed in the local rehearsal. An anonymous pull and manifest comparison passed against the public image. The release carries the matching source record. The first later supported upgrade needs its own rehearsal. |
| 6 · Networking | P14/P11 own route-specific guidance and proxy diagnostics. Use the second-device check from decision 2 as evidence for the network actually exercised. |
| 7 · Direct Plex delivery | P2/P14 own advanced setup, per-viewer route and fallback verification, and the authorized real-provider check. Proxy remains the default. |
| 8 · Doctor | P11/P14 own effective paths, source checks, actionable proxy failures, and the distinction between saved and running settings. |

Evidence for decisions 1–3 is in the [browser and restore checks](testing.md#approved-self-hosting-decisions-1-to-3). For decision 4, see the [source upgrade rehearsal](testing.md#v080-source-upgrade-and-rollback-rehearsal) and [current storage contract](upgrading.md#current-storage-contract).

## 1. Show who can watch which libraries · M1-P14

Keep one shared catalog. In setup, show a summary of the host's actual choices before Finish. Put enabled entry rules beside the names of the sources and libraries people can watch. For example, “Members of Family Plex can watch Kids Movies and Home Videos here, even if Plex only shares Kids Movies with them.” Include an **Edit libraries** action that returns to the current selection and preserves the rest of the draft. Give operators the same summary when changing Sources or Access, including the add-source flow that can also admit its members.

Use the current draft for a preview. Distinguish changes awaiting restart from running policy. State when a source offers all current and future libraries, and when its library names could not be loaded. Room guests can watch shared titles in their invited room. Reuse the source modules and admission rules so the summary cannot become a second access policy.

**Accept when** a host can see, before saving, that admitting a member of one Plex server also exposes a selected library from another source. Exercise explicit library selection, all libraries, an unavailable source, guest entry, and edits followed by Back or Cancel. Verify the resulting catalog with an admitted fixture viewer. [Setup](../web/setup/setup.js) · [Source settings](../web/server-settings-sources.js) · [Accounts and access](accounts-and-access.md)

## 2. Help a second viewer join and play · M1-P7 with P13 and P14

After setup signs the operator into the running app, take them directly to the lobby. The owner chose ordinary room sharing in place of a separate setup test. Use the ordinary create/open room flow and its actual invite. Show the room URL, Copy, and a locally generated QR code for that same URL. Label the intended reach of the address: this computer, home network, private Tailscale network, or public internet. For a loopback address, explain how to choose a reachable address and omit the QR code. Keep the setup code and operator sign-in link out of the QR and clipboard.

Show join and playback as separate observations. A second viewer entering the target room establishes a join. Fresh player evidence from that viewer establishes playback. Reuse room participation and playback diagnostics. A host's own playback, another tab, a successful health check, or a play command cannot establish that a second physical device played the video. Describe the viewer evidence the app actually has and reserve physical-device confirmation for the live check. Preserve invite expiry/reroll behavior, room access, and the host's choice about guests.

**Accept when** a new host can create a room immediately, optionally copy/scan the link, admit an eligible viewer, and distinguish joined, playing, and disconnected. Check denied entry, an old invite after reroll, and a joined viewer who cannot decode. Verify the flow with two isolated browser profiles, then confirm on a separate device for the supported route. [First-run setup](first-run-setup.md) · [Room behavior](rooms-and-queues.md) · [Playback evidence](playback-reliability.md)

## 3. Make backup the obvious way to move · M1-P14

Keep automatic key generation and the original key for each existing database. Surface **Back up this server** in the move and upgrade instructions and relevant operator UI. Route it to the existing confirmed backup download. At the portable download, including the website's portable option, say that the encryption key lives outside the portable folder. Direct people to the backup ZIP before they switch computers.

Explain what travels in the ZIP, what needs a separate copy (media, uploads, external certificate paths), where to restore it on first run, and why to store it privately. Keep a manual backup recipe for custom paths, older versions, and offline installations.

**Accept when** a host following the portable move instructions can restore on a clean compatible installation and sign in to their existing account, open a saved room, and use an encrypted fixture credential. Verify custom paths and both Docker mounts. Reuse the archive format and the existing refusal to overwrite an occupied restore target. [Backup implementation](../server/backup.js) · [Round-trip tests](../tests/backup.test.js) · [Backup and restore guide](upgrading.md)

## 4. Establish the supported upgrade path · M1-P11 stable-release gate

For each release, state which published version(s) can upgrade, which config/database changes matter, what to back up, and how to roll back. Put this information in the release notes before the install instructions for an incompatible upgrade. For supported baseline changes, supply a reviewed forward migration and a recovery procedure for interruption or failure. Compatible upgrades should preserve state through the normal installation method. Private pre-release layouts retain their existing support policy.

**Accept when** a rehearsal starts on a declared previous release with populated disposable data, takes a matched backup, upgrades through the documented entry point, and verifies account UUIDs, original key, linked credential, settings, room, queue, and saved position. Exercise incompatible input and rollback to the old version with its matched backup. Record starting and ending build identities, schema versions and observed outcomes. Reuse the isolated installer/container rehearsals. [Release procedure](releases.md) · [Upgrading](upgrading.md) · [Verification](testing.md)

## 5. Distribute a versioned Docker image · M1-P11

Provide an official image tagged for the tested release and a ready-to-use Compose example that pins it. Make pull and recreate the ordinary update route. Keep the Dockerfile and source-build route for custom builds. The current Compose file already places config and secrets in sibling directories. Keep that layout under one host-controlled parent and preserve the existing container destinations and permissions. Show existing hosts how to reuse their current bind mounts.

**Accept when** the pull-based example works from a clean directory without a checkout, identifies the release version and commit, runs setup, plays fixture media, and preserves state across container recreation and a supported upgrade. Inspect the image and build context for private files, verify licensing and provenance, and record the tested image digest. Exercise the build and Compose flow locally before publication. Registry publication follows the existing owner-authorized release process. [Compose](../docker-compose.yml) · [Dockerfile](../Dockerfile) · [Docker guide](docker.md) · [Release workflow](../.github/workflows/release.yml)

## 6. Make networking understandable by audience · M1-P14 with P11

Build on the existing computer, home-network, and internet choices. Show the next action for the selected route. Distinguish a private Tailscale browser link from a public HTTPS route usable by Discord. Keep HTTPS, trusted-proxy checks, and WebSocket forwarding. Group the public URL, listener, trusted proxy, and forwarding results together for advanced hosts.

**Accept when** the host can distinguish a local server response, successful proxy handoff, and a viewer reaching the room from elsewhere. For a wrong public origin, untrusted proxy, or missing HTTPS forwarding header, show the relevant setting, the safely observed address or header condition where available, and one corrective action in operator diagnostics. Preserve the limited response to an untrusted network peer. Check configuration with local fixtures and verify the claimed route from the appropriate network. [Remote access](remote-access.md) · [TLS and proxy checks](tls-and-remote-access.md) · [Setup checks](../server/setup/checks.js)

## 7. Explain and verify advanced Plex delivery · M1-P2 with P14

Keep proxy delivery as the default. Under advanced Plex source settings, explain when sending media directly from Plex can help, the dedicated non-owner account requirement, and the libraries reachable with its credential. Use the existing server-side ownership check before enabling direct delivery. Failed or unavailable verification must leave the safe delivery path usable. Reflect subsequent revocation or loss of access truthfully.

Show the actual route for the relevant viewer and playback attempt, including a switch from direct to proxy when it occurs. Reuse delivery diagnostics. Keep configured preference, chosen route and observed playback distinct. Redact tokens and signed media URLs.

**Accept when** proxy-only setup needs no extra account, an owner credential is refused for direct delivery, and a host can identify direct playback and fallback for the correct viewer in a two-viewer room. Exercise isolated Plex fixtures first. Reserve claims about real account ownership, browser reachability and playback for authorized provider checks. [Plex delivery](self-hosting.md#delivery) · [Playback reliability](playback-reliability.md)

## 8. Make Doctor explain the effective installation · M1-P11 with P14

Keep private YAML and `--config` as the configuration authority. Extend existing Doctor checks to report the selected config file, resolved data and credential-key locations, configured public URL, per-source reachability, and an actionable explanation for each failure. Preserve supported command, output and exit-code behavior. Share check logic with setup where applicable.

For restart status, reuse the running server's existing comparison with saved settings where authorized and available. An offline Doctor can inspect files but cannot establish which configuration a running process loaded. Show unknown or unavailable in that case. Report locations and check outcomes without printing passwords, key contents, provider tokens, invite secrets, or signed URLs.

**Accept when** a host can diagnose a wrong config path, missing or mismatched key, unreachable source, proxy error and saved change awaiting restart. Exercise alternate config paths, stopped-server operation, and secret-bearing fixture errors. Doctor must leave the database, keys and configuration untouched. [Doctor](../scripts/doctor.js) · [Server settings](../web/server-settings.js) · [Self-hosting](self-hosting.md)

## Verification and handback

For each increment, update its owning guide and roadmap phase after implementation. Record the revision, commands, outcome and remaining gates in [testing](testing.md). Use the existing A/B/C/D distinction for source review, isolated execution, real integrations and human acceptance. For live-updating screens, check Chrome and Firefox while a draft is edited or a control has focus. For release and migration checks, use disposable data and the exact previous build being claimed. Publication, production changes and live provider experiments retain their existing authorization requirements.
