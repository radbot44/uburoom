# Verification dashboard

<a name="verification-dashboard--m1"></a>
<a name="active-verification-commands"></a>

**Release checks remain open.** This dashboard describes evidence for the development branch. The [release gates](../ROADMAP.md#release-gates) apply to the exact build and environment being shipped. For commands see [development](development.md#tests). For results on earlier builds see the [verification log](archive/testing-log.md).

## Current state

| Check | Most recent recorded evidence in this scope |
| --- | --- |
| Windows suite and browser smoke | **January 1, 2027 · B.** [v0.13.1](archive/testing-log.md#2027-01-01-v0131-release-checks) passed 1,178 tests, 32 FFmpeg tests, Chrome and Firefox smoke, and upload checks. Windows 11 build 26100.9457, slot `0.13.1-gf7631e5`, passed fresh setup and Edge playback after the [v0.13.0 timeout](archive/testing-log.md#2027-01-01-v0130-draft-and-windows-setup-failure) on slot `0.13.0-ge59c2ff` on the same build. |
| FFmpeg and sync simulation | **December 29 · B.** [32 FFmpeg tests passed](archive/testing-log.md#playback-indexing-and-room-responsiveness-december-29-2026) with no skips. The simulation met **12 of 15** targets. Both mobile pairings missed the start spread target. Mobile paired with a poor network also missed the steady-state target. |
| Rooms and watch nights | **December 30–31 · B.** [Room retention and saved queues](archive/testing-log.md#main-room-rooms-menu-and-saved-queues-december-30-2026), [separate lineups](archive/testing-log.md#watch-nights-in-the-queue-and-the-short-schedule-form-december-30-2026), scheduling races, invite routing and Mystery redaction have fixture coverage. The populated schema 22 → 25 check covered the waiting queue transfer and preservation of the default queue. |
| Packaged upgrades | **January 1, 2027 · B/C.** [v0.12.0 to v0.13.1](archive/testing-log.md#2027-01-01-v0131-release-checks) passed on the Windows installer, portable ZIP, Linux amd64 Compose, Git and source paths. Schema 22 → 25 and recovery were exercised with populated fixtures. See [supported paths](upgrading.md#choose-the-upgrade-path). |

## Verification standard for new work

| Method | Evidence | Limit |
| --- | --- | --- |
| A · Review | Source, contracts or rendered inspection | No execution implied |
| B · Isolated execution | Fixtures, browser frames, decoded audio and fault injection | Applies to the tested fixture |
| C · Integration | Named real provider, device, network or hardware | Applies to the measured configuration |
| D · Human acceptance | Recorded perceptual or usability review | Separate from numerical checks |

Follow the [recording rules](#maintenance) for each applicable method. Distinguish passed, failed, blocked and unrun checks. Unexpected skips invalidate a full-suite pass. Verify actual decoded playback, stored history and physical synchronization separately. Live integration and production changes require explicit approval.

## Outstanding M1 verification register

| Gate | Required | Remaining checks |
| --- | --- | --- |
| Release | A/B/C and D for UX | Independent installation and origin, fresh provider apps, operator restore and rollback, source/history/artifact privacy and licensing review. Verify every claimed client, codec and route. Repeat populated upgrades and rollback for each installer, portable, source and Docker path, including [intermediate releases](upgrading.md#choose-the-upgrade-path). |
| P1 · Endurance | B/C/D | Firefox 4K, Activity and multi-viewer endurance, fallback under real load, resource accounting, display wake lock and the cause of the long-session unload |
| P2 · Delivery | A/B/C | Real multi-viewer 4K conversion on Plex input, hardware and software capacity, Linux/macOS decode, cross-account access, dedicated non-owner credentials, actual per-viewer delivery and proxy fallback. [Encoder measurements](archive/testing-log.md#2026-11-18--m1-p2-local-conversion-under-load-plex-original-and-held-stream-reports-abc) used generated commands. |
| P3 · Fidelity | B/C/D | Audio language changes, stereo downmix, physical 5.1/7.1 output, cadence, A/V and caption alignment, switching and restoration |
| P4 · Reporting | C/D | The [Tautulli baseline](archive/testing-log.md#2026-11-06--m1-p4-plex-timeline-reporting-cd) has owner acceptance. Verify live identity continuity, deliberate stop and seek with shared producers, natural completion, external AV1 telemetry and opt-in watch-state isolation. |
| P5/P6 · Sync and pacing | B/C/D | Resolve the simulation misses. Measure physical and WAN skew against 50 ms p95 and 100 ms p99 and assess smoothness together. |
| P7 · UI | A/B/C/D | Browser entry with the default room on and off, [accessibility walkthrough](design-guide.md#accessibility-walkthrough) with a physical keyboard and screen reader, live two-browser playback, physical phone rotation, fullscreen, touch, Activity and owner visual acceptance. Revisit room unlock, invite and guest entry, handoff, Server settings, populated library filters and first Tab in Firefox from the [November report](accessibility-walkthrough.md). |
| P9 · Subtitles | A/B/C/D | Original large Plex title with PGS, real MKV seek timing, authored fonts, bitmap and ASS playback, Activity and mobile resource limits and corresponding source |
| P10 · Terminology | A, B/C where affected | Final web, Activity and packaged copy review |
| P11 · Architecture | A/B/C | Each advertised proxy and network route, container limits, graceful stop, interrupted updates, matched backup and rollback, original-key recovery. Check Doctor against alternate paths, missing or mismatched keys, unreachable sources, proxy errors and pending restarts with and without a running server. |
| P12 · Telemetry | A/B/C/D | Repeat device score, confidence and offset checks, review readability and accuracy with viewers including guests |
| P13 · Rooms and queues | B/C/D | Retention under load, real Plex and Activity continuation and cleanup, queue transitions, recovery and viewer acceptance. [Two-viewer recovery](archive/testing-log.md#two-viewer-recovery-and-queue-transition) used isolated media. |
| P14 · Access and administration | A/B scoped, C/D open | Real admission, revocation, handoff, provider outages, separate Discord Activity entry and exclusion checks, independent operator recovery and restart behavior |

For the [self-hosting criteria](archive/self-hosting-implementation.md), see [decisions 1–3](#approved-self-hosting-decisions-1-to-3) below and P2, P11 and P14 above for decisions 4–8.

For the P5/P6 human check, watch together for about three minutes. Pause, resume, seek, background one tab for ten seconds and return. Record perceived behavior separately from measured timing.

## Outstanding M2 capability register

| Phase | Evidence and remaining checks |
| --- | --- |
| M2-P1 · HDR | [Local AV1 and HDR measurements](archive/testing-log.md#av1-subtitle-windows-sound-and-intel-hdr-december-27-2026) cover selected encoders. Verify passthrough and tone mapping on real HDR and Dolby Vision media and displays. |
| M2-P2 · Picture-in-Picture | [Browser checks](archive/testing-log.md#document-picture-in-picture-december-26-2026) covered return, external close and fallback. Live and physical desktop acceptance remain open. |
| M2-P3 · Invites and guests | Verify provider sign-in, Discord links, public previews, caching, sign-in redirects and human acceptance of guest entry on a separate device. |
| M2-P4 · Folders and Jellyfin | [Isolated Jellyfin 12.4](archive/testing-log.md#2026-11-16--jellyfin-provider-against-a-real-jellyfin-c-isolated-at-fe3fc01) served a catalog and ranged bytes. Verify real-library multi-viewer room playback, conversion, tracks, guests and older-server compatibility. |
| M2-P5 · YouTube | [Progressive playback](archive/testing-log.md#progressive-youtube-playback) used local transfers. Verify live extraction, embeds, seeks, restrictions, buffering, synchronization and recovery. |
| M2-P6 · Dialogue and Night | Verify processing and channel mapping by listening on stereo and discrete speaker systems with the selected modes. |
| M2-P9 · Discord and watch nights | [December 10 integration](archive/testing-log.md#watch-nights-and-discord) covered desktop and phone Activity entry and the showtime card. Retest in a live guild on desktop and phone, including Activity, the planner, invite previews, event creation, edits, cancellation, covers, scheduled posts, Voice and External events, Rich Presence and [lease renewal](archive/testing-log.md#discord-activity-viewing-lease-renewal-december-22-2026) past one hour. |
| M2-P10 · Native companion | Verify a matching [protocol](wire-protocol.md) client, bearer handoff, local delivery, [local-file recovery](#local-file-recovery) and reconnect against a live server. |

Also check [downloads](downloads.md) with real sources and hardware conversion, installed offline startup and updates on desktop and phone, [managed uploads](archive/testing-log.md#managed-saved-uploads), direct sharing across networks and live [web imports](archive/testing-log.md#public-video-link-discovery-and-transfer). Keep these checks separate from synthetic browser results.

## Known failures and active limitations

- The [December 18 recovery checks](archive/testing-log.md#late-playback-unloads-and-4k-plex-subtitles-december-18-2026) addressed specific stalls. The original two-hour unload remains unexplained. A cold selection can still miss a long subtitle cue that starts before the search window.
- Hidden tabs can lose frame callbacks. A 60 fps Chrome PiP stress test reproduced an occasional stall. Firefox Escape exits fullscreen. Follow up on narrow drawer resizing and sparse high-rate frame callbacks.
- The December 10 Discord report left membership warnings and **Browse media** on Activity's Up next screen unresolved. Recheck on a current client.
- The December 30 full run recorded a reconnect timeout that passed alone. The December 31 suite passed. See the log for earlier failures and reruns.

## Approved self-hosting decisions 1 to 3

[Browser and restore checks](archive/testing-log.md#approved-self-hosting-decisions-1-to-3) covered cross-source sharing, invite changes, QR, account identity, saved rooms and the original key. The [release candidate](archive/testing-log.md#090-release-candidate) also exercised a phone on home Wi-Fi and playback through private Tailscale. Have a host review shared libraries across sources, invite a second device from the current landing screen, confirm picture and sound over the public route and follow the move instructions on a clean installation.

### v0.8.0 source upgrade and rollback rehearsal

The [December 2 rehearsal](archive/testing-log.md#v080-source-upgrade-and-rollback-rehearsal) refused a forward upgrade from schema 15 and restored the matching old build and state. Follow [upgrading](upgrading.md) for supported paths.

<a name="manual-edge-backforward-check"></a>

## Local file recovery

[Isolated reload and navigation tests](archive/testing-log.md#local-file-recovery) exercised reattachment in Chrome, Firefox and Edge. An [older installed Edge check](archive/testing-log.md#windows-installer-smoke-and-edge-history) recovered by reselecting the file. Repeat the [manual Edge picker check](development.md#manual-edge-backforward-check) on the release being evaluated.

## Maintenance

- Report exact commands, results, failures, skips and remaining checks in the work report. Leave routine passes there when they change no claim or gate.
- For routine automated releases, use the [workflow report](releases.md#publication-and-recovery) and attached `verification.json`. Keep raw VM results locally. Avoid copying hashes and job logs into the guides.
- Update the relevant row or limitation here and link a dated [verification log](archive/testing-log.md) entry when a support claim or gate changes, an integration or human assessment adds evidence, or a significant failure appears or is resolved. Record the revision, environment, method (A–D), procedure, result, failures, skips and next check. For Windows VM evidence include the Windows build and installed slot. Preserve earlier entries.
- Remove private details, including host and user names. Keep screenshots and raw traces outside the repository.

Earlier digests cover [through October 22](archive/testing-2026-10-22.md) and [October 23 through November 8](archive/testing-2026-11-08.md).
