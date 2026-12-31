# uburoom roadmap

This roadmap tracks priorities and unfinished work on the development branch. See the [product contract](SPEC.md), [verification dashboard](docs/testing.md) and [unreleased upgrade notes](docs/releases.md#unreleased-upgrade-notes) for behavior, evidence and version differences. Phase IDs stay stable. M1-P11 covers the former M1-P8 transport work and M2-P7/P8 diagnostics and packaging.

## Priorities

1. **Administration and recovery (P14/P11)** — Verify admission, revocation, installation and matched recovery with independent operators and real providers.
2. **Playback continuity (P1/P2/P13)** — Check real multi-viewer delivery, independent recovery, natural endings, queue transitions and cleanup on a named browser and provider combination.
3. **Plex reporting (P4)** — Follow the accepted Tautulli baseline with continuity, deliberate stop and seek, natural completion and opt-in watch-state checks. Viewer-address forwarding stays deferred because of remote stream limits.
4. **Release verification** — Complete the checks below before expanding support claims.

### Approved self-hosting work

The [eight decisions](docs/self-hosting-implementation.md) retain their original numbers and acceptance criteria.

| Decisions | Progress and next check | Phases |
| --- | --- | --- |
| 1–3 · Sharing, first room, restore | Setup and settings show who gets access to which libraries. Verify the current first-room experience on a second device and have a host follow the move instructions. | P7/P13/P14 |
| 4–5 · Upgrades and Docker | Windows, portable, source and Linux amd64 Compose paths have release-specific rehearsals. Repeat populated upgrade and recovery checks for each target, including any [intermediate version](docs/upgrading.md#choose-the-upgrade-path). | P11/P14 |
| 6–8 · Networking, direct Plex, Doctor | Verify each advertised route, actual per-viewer delivery and fallback, and whether diagnostics explain effective paths, reachability and pending restarts. | P2/P11/P14 |

## M1 — Verified self-hosted release

**Outcome** — An independent host can install, operate and upgrade uburoom while preserving accounts, credentials and saved rooms. These checks apply to each release and each supported configuration.

### Release gates

- Specify browser, Activity, codec and delivery combinations. Verify decoded picture, sound, captions, sync and recovery.
- Rehearse installation and diagnostics on an independent host and origin with fresh provider applications. Verify admission, revocation and media authorization in the browser and Activity. Direct Plex delivery requires a dedicated non-owner account.
- Test a populated upgrade for each claimed path, including forward migrations, backup, restore and rollback with the original encryption key and account UUIDs. Publish the supported versions and operator steps.
- Review source, history and artifacts for private material, licenses and corresponding source. Publication requires explicit approval.

### Verification routing for M1

[Testing](docs/testing.md) distinguishes source review, isolated execution, real integration and human acceptance. Record evidence and outstanding checks there. Follow [project rules](AGENTS.md) for approval boundaries.

### Phase map

| ID | Implemented on this branch | Remaining work |
| --- | --- | --- |
| M1-P1 · Endurance | Independent recovery, bounded diagnostics, runtime warnings, saved player choices and optional room fallback | Firefox 4K and Activity endurance, unload cause, long-run resource accounting and real fallback load |
| M1-P2 · Delivery | [Delivery selection](docs/playback-reliability.md), direct file and HLS, remux, shared conversion, proxy recovery, Plex session cleanup and Video check | Multi-viewer 4K conversion, cross-account and device coverage, source inventory, automatic quality and live Plex checks |
| M1-P3 · Fidelity | Personal audio and captions, join-time preferences and initial subtitle preparation | Track switching and restoration, downmix, cadence and A/V/caption alignment |
| M1-P4 · Plex reporting | [Per-viewer reporting](docs/accounts-and-access.md#plex-activity-and-viewer-attribution), reconnect continuity, personal watch-state opt-in, chapters and edition navigation | Live continuity checks in [Priorities](#priorities). See the [reporting investigation](docs/archive/plex-reporting-investigation.md) for earlier failures. |
| M1-P5 · Synchronization | [Shared clock, timeline, readiness and drift control](docs/sync-core.md) | Measure physical and WAN skew against the 50 ms p95 and 100 ms p99 targets |
| M1-P6 · Frame pacing | Filtered proportional correction and opt-in Occasional jumps | Assess smoothness alongside measured skew |
| M1-P7 · Interface | [Room, queue, media and player controls](docs/ui-behavior.md), readiness, diagnostics and settings | Current journeys, accessibility, mobile and Activity acceptance, further modularization where needed |
| M1-P9 · Subtitles | ASS/SSA, PGS and VobSub rendering, progressive extraction, error reporting and burn-in fallback | Retest the large-title PGS failure, real MKV seeks and timing, authored content, Activity and mobile resources |
| M1-P10 · Terminology | Room terminology across web, Activity and the protocol | Final packaging review |
| M1-P11 · Architecture | SQLite repositories, migrations, serialized room commands, [versioned state updates](docs/wire-protocol.md), bounded tools, Doctor and [Docker](docs/docker.md) | Independent deployment, proxy and resource limits, recovery under failure |
| M1-P12 · Telemetry | Sync quality, host-only health warnings, offset spread and buffering notices | Device accuracy, readability and guest acceptance |
| M1-P13 · Rooms and queues | [Main room, temporary and kept rooms, saved queues](docs/rooms-and-queues.md), suggestions, autoplay, ending state, snapshots and bounded preparation cleanup | Retention under load, real Plex and Activity transitions, [recovery](docs/archive/room-recovery-investigation.md) and user acceptance |
| M1-P14 · Configuration and accounts | [Operator-only settings](docs/accounts-and-access.md), validated YAML, links and revocation, Admin mode, room creation rules and host assignment | Real provider admission, revocation, handoff and independent operator recovery |

## M2 — Optional capabilities

Several capabilities already have implementations. The remaining checks below apply to those implementations. New scope needs a separate decision.

| ID | Capability | Remaining work |
| --- | --- | --- |
| M2-P1 | HDR and Dolby Vision classification, passthrough and tone mapping | Verify real media and displays |
| M2-P2 | Document Picture-in-Picture with subtitles and native video fallback | Physical desktop and browser acceptance |
| M2-P3 | [Room invites and guests](docs/accounts-and-access.md#room-invites-and-guests) | Live sign-in, Discord links and human acceptance |
| M2-P4 | [Local folders and Jellyfin](docs/media-sources.md) | Real multi-viewer playback, tracks and conversion. Emby remains future scope. |
| M2-P5 | Shared YouTube links and playlists, cached playback and embeds | Live extraction, embed restrictions, buffering and synchronization |
| M2-P6 | Dialogue and Night audio modes | Listening checks on stereo and discrete outputs |
| M2-P9 | [Watch nights](docs/self-hosting.md#watch-nights), Mystery lineups, [Discord posts](docs/self-hosting.md#publish-rooms-to-discord), events, Activity routing and optional Rich Presence | Live guild, Voice and External event lifecycle, invite previews, Activity and phone acceptance |
| M2-P10 | Native companion integration via the [current room protocol](docs/wire-protocol.md), expiring handoff tokens and `delivery=local` | Verify a real client against the matching server, including local-file recovery |

Managed hosting and Live TV/DVR need separate feasibility reviews.

## Document ownership and maintenance

Update the relevant row here when priorities or remaining work change. Keep run details in the [verification log](docs/archive/testing-log.md), commands in [development](docs/development.md), operator steps in [self-hosting](docs/self-hosting.md) and [upgrading](docs/upgrading.md), and approved design decisions in the [design guide](docs/design-guide.md) and [screen behavior](docs/ui-behavior.md).
