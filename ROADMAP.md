# uburoom roadmap

An independent host should be able to install, operate and upgrade uburoom while preserving accounts, credentials and saved rooms. See the [product contract](SPEC.md) for current behavior, [testing](docs/testing.md) for evidence and open checks, and [release notes](docs/releases.md#upgrade-notes-for-v0131) for v0.13.1 changes.

## Priorities

1. **Administration and recovery (P14/P11).** Make access decisions clear and recovery reliable across installations.
2. **Playback continuity (P1/P2/P13).** Keep each viewer playing through quality changes, disconnects and queue transitions.
3. **Plex reporting (P4).** Preserve viewer identity and separate activity from personal watch state. Viewer-address forwarding stays deferred because of remote stream limits. See the [reporting investigation](docs/archive/plex-reporting-investigation.md).
4. **Release verification.** Meet the [release gates](#release-gates) before expanding support claims.

### Approved self-hosting work

The [eight decisions and acceptance criteria](docs/archive/self-hosting-implementation.md) cover sharing, the first room and restore (1–3), upgrades and Docker (4–5), networking (6), direct Plex delivery (7) and Doctor (8). Two product gaps remain especially important.

- **P2/P14.** Bring [advanced Plex delivery controls](docs/ui-administration.md#media-sources) to Server settings. Show the requested route, actual delivery and fallback for each viewer.
- **P11/P14.** Have Doctor explain effective paths, reachability and pending restarts. Distinguish saved settings from what the running server loaded. Report unknowns when offline.

## M1 — Verified self-hosted release

### Release gates

Run the [automated release checks](docs/releases.md#what-runs) for each candidate. Revisit the following checks when the affected behavior or support claim changes. Keep live and human acceptance separate from automated fixture results.

- Specify browser, Activity, codec and delivery combinations. Verify decoded picture, sound, captions, sync and recovery.
- Rehearse installation and diagnostics on an independent host and origin with fresh provider applications. Verify admission, revocation and media authorization in the browser and Activity. Direct Plex delivery requires a dedicated non-owner account.
- Test a populated upgrade for each claimed path, including forward migrations, backup, restore and rollback with the original encryption key and account UUIDs. Publish the supported versions and operator steps.
- Review source, history and artifacts for private material, licenses and corresponding source. Publication requires explicit approval.

<a name="verification-routing-for-m1"></a>

### Phase map

Phase IDs stay stable. M1-P11 includes the former M1-P8 transport work and M2-P7/P8 diagnostics and packaging. Track [remaining checks by phase](docs/testing.md#outstanding-m1-verification-register) in testing.

| ID | Scope |
| --- | --- |
| M1-P1 | Playback endurance, independent recovery and room fallback |
| M1-P2 | [Delivery and conversion](docs/playback-reliability.md), including open work on source inventory and automatic quality |
| M1-P3 | Audio and caption fidelity |
| M1-P4 | [Plex activity and watch state](docs/accounts-and-access.md#plex-activity-and-viewer-attribution) |
| M1-P5 | [Synchronization](docs/sync-core.md) |
| M1-P6 | Frame pacing and drift correction |
| M1-P7 | [Interface](docs/ui-behavior.md), accessibility and further modularization where needed |
| M1-P9 | Subtitle extraction, rendering and fallback |
| M1-P10 | Room terminology |
| M1-P11 | Storage, migrations, [protocol](docs/wire-protocol.md), diagnostics and [packaging](docs/releases.md) |
| M1-P12 | Sync quality and host diagnostics |
| M1-P13 | [Rooms, queues](docs/rooms-and-queues.md) and [recovery](docs/archive/room-recovery-investigation.md) |
| M1-P14 | [Accounts, access](docs/accounts-and-access.md) and [configuration](docs/self-hosting.md) |

## M2 — Optional capabilities

See [verification status](docs/testing.md#outstanding-m2-capability-register) before claiming support. New scope needs a separate decision.

| ID | Scope |
| --- | --- |
| M2-P1 | HDR and Dolby Vision |
| M2-P2 | Picture-in-Picture |
| M2-P3 | [Invites and guests](docs/accounts-and-access.md#room-invites-and-guests) |
| M2-P4 | [Folders and Jellyfin](docs/media-sources.md) |
| M2-P5 | YouTube links, playlists, caching and embeds |
| M2-P6 | Dialogue and Night audio modes |
| M2-P9 | [Watch nights](docs/self-hosting.md#watch-nights), Mystery, [Discord posts](docs/self-hosting.md#publish-rooms-to-discord), events, Activity and Rich Presence |
| M2-P10 | Native companions using the [room protocol](docs/wire-protocol.md), expiring handoffs and `delivery=local` |

Emby remains future scope. Managed hosting and Live TV/DVR need separate feasibility reviews.

<a name="document-ownership-and-maintenance"></a>

See [documentation upkeep](AGENTS.md#documentation-upkeep) and [evidence rules](docs/testing.md#maintenance) when updating these priorities.
