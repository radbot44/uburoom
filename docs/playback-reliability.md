# Playback reliability and content coverage

[Roadmap](../ROADMAP.md) tracks priorities and [testing](testing.md) records evidence. Limit support claims to measured configurations.

## Playback decisions

1. Check the viewer’s current access to the source, edition and file. Substitute encodes only on a matching timeline. Never replace an alternate cut silently or try other credentials after a denial.
2. Use [join preferences](wire-protocol.md#requests), client capabilities, selected tracks, color, cadence, network and capacity to [plan delivery](../server/delivery-plan.js). Prefer compatible direct output, then remux or audio conversion, then full conversion or burn-in. Explain the choice in diagnostics.
3. Check actual Plex output against track choices and quality ceilings. If no offer fits a saved preference, explain the closest available option, play it and keep the preference. Refuse an unavailable new choice.
4. Verify decoded frames, intended audio and captions separately. A capability hint or advancing clock can hide a decoder failure, especially in Activity. Distinguish network, decoding, availability, capacity and authorization failures.
5. Limit retries and fallback candidates, including supported WebM outputs (AV1, VP9 or VP8). Preserve position, pause intent and personal choices. Ignore superseded attempts and streams.

A companion with a verified local copy can use `delivery=local` for readiness, sync and observation. Otherwise use an authorized `mediaUrl` or `directHls`. See [direct Plex delivery](#direct-plex-delivery-hls-and-direct-file).

## UbuPlayer timing and completion

Each open owns its worker replies, track choices and reads. A seek supersedes reads for the previous position. A denial of access to the active source still goes through grant recovery. An old source cannot fail its replacement.

The audio output clock drives playback while it has sound to render. Leading silence preserves the time of the first sample. Silent video and the picture after audio drains advance on a monotonic clock. Temporary audio starvation still reports a stall. Reading the final packet alone cannot finish a movie. The decoder must release any reordered pictures, the renderer must present the last picture, and the active sound output must drain. A paused preview cannot finish the movie.

The player reports completion locally. The shared controller holds a finished picture near the room's end while the host decides how to advance. A seek away or an explicit replay releases that hold. The server still verifies watch progress separately.

Worker draws report media time and submission time separately from main-thread callback receipt. A submission establishes progress while the renderer is healthy. Only callbacks with a display deadline contribute presentation error to synchronization. Without one, the controller uses position feedback. A lost graphics context or device clears readiness and frame evidence and triggers local player failure, including during a paused preview.

Replacing an audio processor releases its buffers and ports and ends its render calls. The shared audio context remains available to other players. While paused, changes to the buffer or clock can still request a refill. Unchanged paused state requires no periodic progress message.

During linear playback, embedded captions travel with the video demux pass. A seek or track change may need a separate pass to recover a cue already in progress. Picture and audio refill take priority. The caption reader measures coverage using interleaved media packets so an interval without captions cannot make it read to the next distant cue.

## Screen wake lock

The canvas-based UbuPlayer requests the browser's screen wake lock during actual video playback when its document is visible and the video is audible, in Document Picture-in-Picture, or sufficiently visible (at least 75% of the canvas and 20% of the viewport). It retains the lock through seeks and transient buffering, releases it on pause, ending, source replacement, destruction, or loss of eligibility, and requests it again when eligibility returns. The lease belongs to the canvas's current document, including after moving it to or from Picture-in-Picture. An embedding application can opt out with `screenWakeLock: false`. Native video remains governed by the browser.

The Screen Wake Lock API is best-effort: browser support, permissions policy (including embedded Activities), and operating-system power policy can deny or revoke it without affecting playback. No hidden video or system power setting is used to force the display awake.

## Optional room fallback

With `transcoding.fallback.enabled`, one local output per room can warm up during playback and the Auto-play countdown. It follows seeks, idles on pause, releases on video change, closure or an empty room and yields capacity to viewer requests. It needs authorized bytes even if the Plex transcoder fails.

[Live buffer and stall evidence](../shared/sync/quality.mjs) controls prefetch, switchover and bounded return attempts. Healthy viewers fetch no fallback chunks. A join or reconnect can use fallback while the selected output prepares. Ignore interrupted observations, seeks, pauses and historical stalls.

Keep separate per-viewer grants for normal and fallback resources. Both require current admission, media, selection, liveness and a bounded source window. Keep personal preferences and browser captions. Explain any temporary switch to default audio. Exclude Burn-in, local-file and native deliveries.

## Shared playback timing

The server owns the timeline. Its [room connection](wire-protocol.md) pushes changes, periodically refreshes snapshots and handles clock exchanges independently. Derive the playing target from snapshot position and elapsed server time. Pause freezes position. Reject old revisions and expired commands. Never replay stale controls.

Group playback waits for decoder readiness, then schedules release with a bounded round-trip allowance (400–1,000 ms). A cold start also keeps a 1.75 s minimum countdown that overlaps decoding. Seeking requires fresh readiness at the new position and preserves any remaining cold countdown without restarting it. Pressing Play when all waiting tabs already have their frames uses only the round-trip allowance, as does ordinary pause/resume. A single viewing tab skips group leads. Count viewing tabs separately even when they share an account. After readiness timeout, the host chooses Start with ready viewers, Wait or Cancel.

The [upload index](../shared/upload-index.mjs) can identify playable stretches even when earlier bytes are missing. The [server](../server/room/ingest-hold.js) holds everyone two seconds before a gap or at a seek into missing data, regardless of buffering settings. Resume through readiness when the current transfer can stay ahead, unless manually paused.

- Room uploads prioritize the requested stretch. Sequential sources restrict seeks to received data. A read can wait at a gap with the conversion watchdog suspended. Stopping the transfer fails waiting reads. A buffer containing all available data counts as healthy.
- Copy video only with verified segment boundaries and usable decode timestamps. Otherwise an audio change can also require video conversion.
- For indexed H.264/AAC YouTube downloads, use the shorter of the arrived audio and video timelines. Original uses exact HLS byte ranges. Conversion reads the same tracks through the bridge. Retain them for current and late viewers. Serve the merged cache on subsequent loads. Unsupported inputs can wait for the file, and Auto can fall back to embedding on initial failure.

Buffering normally recovers locally. With **Pause for everyone**, an accepted playing-to-buffering transition freezes the room. Already-playing tabs report fresh readiness at that position and resume together. After timeout the host may continue with ready viewers or cancel. Manual pause takes precedence. Late joins, disconnects and terminal errors cannot trigger a pause.

The [sync core](sync-core.md#sharedsynctimingmjs) combines time-smoothed presentation and position errors for speed correction. Hard seeks and Occasional jumps use position error. Without clock confidence, suspend drift correction and preserve playback intent.

After a hard seek, check advancing frames near the target before repeating the seek. Losing the clock after a scheduled start does not stop buffered playback. New starts still need a valid clock. Local settings cannot extend a disconnected viewer’s grace period or refresh a room snapshot.

For HLS VOD, retain the [verified segment-zero offset](../web/watch/hls-handoff.js) across eviction. Use the movie timeline for display and sync and media timestamps for seeking and buffering. Ignore incomplete, live or implausible anchors.

Measure presented-frame skew, cadence, correction rate and dropped frames separately. Frame callbacks estimate compositor timing. Count sparse samples and exclusions, and verify [physical display and sound timing](testing.md#outstanding-m1-verification-register) independently.

## Buffering and recovery

- [Membership rechecks](accounts-and-access.md#authorization-contract) run alongside playback. Revocation and relinking invalidate cached and in-flight credential work. Same-tab reconnect can preserve choices briefly but needs fresh authorization, epochs, grants and decoded readiness. Consent never transfers across leave, close, tabs or changed media.
- [HLS recovery](../web/watch/recovery.js) defers a dead Plex session’s replacement while enough playable buffer remains. Cancel replacement only when the same fragment buffers on the same client and playback can continue. After a fatal network failure require connectivity, a recent room snapshot and a valid clock. Request a fresh snapshot on a quiet connection. Failed refreshes share the finite retry budget.
- A new seek supersedes obsolete retries and speculation. A changed viewer, room or stream invalidates pending recovery. Keep playable data on speculative failure. Recover paused viewers at the shared position without disturbing others.
- [Local WebM](../web/watch-av1.js) uses actual audio and video ranges. Refill missing chunks within their source windows and discard incomplete pairs or cancelled output. Compatible changes switch at chunk boundaries. See [quality swaps](#quality-swaps).
- [Managed buffer targets](../shared/playback-policy.mjs) shrink under bitrate, segment or quota pressure. Encoded-byte targets exclude total memory use and native browser caching.

## Operation and durability boundaries

Cancellation reaches provider calls, queue waits and preparation until the request settles. Shared work has a separate lifetime. Losing one viewer cannot cancel another’s preparation. Retry slow room publication separately from lobby discovery. Neither slow publication nor superseded work proves disconnection.

- **Queue writes.** Use short transactions on the single SQLite connection. Keep room, checkpoint and queue revisions independent, one current occurrence, contiguous upcoming ranks and canonical memberships. After waits recheck authority, revisions, epochs, occurrence and media and stream generations. [Transitions](../server/room/queue-transitions.js) commit outcome, successor and bookmark together. A failed transition cannot consume an item. Acknowledge edits and Close after their own commits. Unrelated writes cannot block static or media responses.
- **Completion.** [Natural endings](../server/playback-end.js) require recent decoded progress in the current generation (two seconds or half the duration, whichever is less). Require an ended report near the tail or corroborate a fully buffered terminal stall after the room timeline ends. An authorized seek to the endpoint needs no new readiness there and adds no watch credit. Accepted completion survives viewer cancellation or disconnect. Mark completion when unloading after the durable queue write. An aborted write leaves completion retryable.
- **Auto-play.** Bind the countdown to its controller, room epoch and next item. Changing the next item restarts the countdown. Cancel it on pause, seek, lost authority, changed epoch, closure, empty room or empty queue. Adding a title at the ending screen still respects Auto-play.
- **Reconnect.** During grace retain the room mailbox and reservations, even when empty. [Saved queue edits](../server/watch-rooms.js) need no live streams. A changed current occurrence survives Close and restart. Prepare and reauthorize it before replacing the retained selection on host return. Failure preserves reservations for retry. Success starts paused and drops obsolete reservations and track choices.
- **Reset and deletion.** Check permission and revision, clear reservations, cancel scheduled Discord events and wait for cleanup before deletion. Default room reset requires the creator or active Admin. Clear playback, viewers, guests, queue, history, nights, invites, blocks and host grants. Disable guests, replace the invite and restore configured hosts. Keep the room UUID, accounts and key.
- **Shutdown.** Checkpoint outside the sync tick. [Final removal](../server/watch.js) captures the occurrence before detaching and saves after earlier checkpoints. Close clears restart participation and play intent. Shutdown preserves both. Deferred saves cannot revive detached rooms. [Cancel uncommitted work](../server/room/effects.js) and release resources even if saving fails. The media drain has a shared 35-second deadline. Report timeouts and still attempt provider, reporting and database closure.

Publish complete folder scans without losing concurrent additions. Check access to metadata, artwork and files. Bulk additions apply exclusions before probing, count playable items and recheck eligibility and queue revision on commit. Share probes per file revision and Jellyfin availability reads within a source and library. Each viewer cancels independently. Provider failure leaves availability unknown. Page [queue and history](wire-protocol.md) separately and bound catalog expansion.

### Runtime degradation warnings

[Playback monitoring](../shared/playback-policy.mjs) distinguishes stalls from sustained frame drops. Discard frame evidence across pauses, seeks, visibility changes, stream replacement, counter resets and sampling gaps. [Warn once per episode](../web/watch/player.js) and require sustained healthy samples before rearming. Deliberate dismissal survives quality and stream replacement for the current viewing session and occurrence. **Lower quality** is a viewer action with a cooldown. It cannot pause or seek the room.

Use MediaCapabilities only as diagnostic context with complete declared metadata. Never infer direct-file metadata from presets or change playback on a prediction. Keep exports bounded and free of media identifiers and credentials. Distinguish network, stall, frame, quota and append errors. HLS.js may recover native quota exceptions internally, so measure actual quota pressure and continuity before changing buffer targets.

## Native speed and volume changes

The room controls speed. On the browser audio graph, [the worklet](../web/native-audio-worklet.js) smooths isolated clicks near a speed or volume change. At 48 kHz it adds 3 ms of latency. Pitch preservation stays with the browser. Mute and unmute are immediate.

A paused stereo source can join a running context. Leave external routing, native surround and UbuPlayer processing alone. If the filter fails to load or stops working, use ordinary playback.

## Audio and subtitle completeness

| Area | Contract / remaining evidence |
| --- | --- |
| Track identity | Source IDs plus language/role flags; do not carry unrelated numeric IDs across titles |
| Switching | Replace only the requesting viewer at shared position/pause; preserve or truthfully fail intended tracks |
| Plex preference capture | Serialize part selection, confirm decision, capture output, restore prior preference without overwriting an observed newer choice |
| Restoration limitation | Final check/restore are separate requests and can race external Plex apps; same-identity concurrent viewers need real checks |
| Text | Authorized bounded extraction/fetch and native cues; embedded text loads in windows; retain timing/positioning, reject arbitrary HTML |
| Styled/bitmap | Lazy JASSUB ASS/SSA and libbitsub PGS/VobSub are implemented; preserve authored fonts/layout and explicit burn-in fallback |
| Local conversion | Personal browser captions stay with each viewer. A burned output is shared only for matching selections. For AV1, QSV and NVENC can share source decoding and subtitle extraction for the same embedded text track near the same position, with a separate render per resolution. Different tracks and clean video stay separate. External image subtitles fall to the next output |
| Fidelity | Verify language, downmix/channel order/clipping, fonts/signs/karaoke, PGS/VobSub, forced/SDH, CJK/RTL and A/V/caption alignment |
| Lifecycle | Cancel obsolete loads, prevent double captions, dispose workers/resources, recover visibly through seek/quality changes |

[Subtitle extraction](../server/subtitle-resources.js) inspects packets across streams within bounded windows. Interleaved media can prove a quiet interval. Failed or empty inspection cannot. Filtering to sparse captions alone can force a read to the next distant cue.

- For PGS, verify packet count, sizes and timestamps against the container origin. Trim keyframe preroll. For text, require a matching cue for every inspected packet in the window, allowing timestamp rounding.
- Bound concurrent work, time, output, metadata and cached windows. Preserve active consumers during eviction. Stop shared work at last release or loss of access. Cancel obsolete jobs on media or authorization changes.
- [Browser PGS playback](../web/watch-subtitles.js) budgets encoded data separately from decoded WASM and GPU memory. Replay in order without duplicates. Keep the active parser through overlapping cues when windows cannot fit together. Retry missing bitmap initialization with a longer lookback, then report failure and offer Plex burn-in where available.

The browser saves audio language, subtitle choice and subtitle mode. It stores subtitle timing locally by media and track ID and restores it for browser-rendered captions. See [preferences](../web/watch/preferences.js).

Full multichannel, lossless and Atmos guarantees remain open. See [renderer attribution](third-party.md#subtitle-bundles-wasm-provenance-and-fallback-font) and [testing](testing.md) for verification scope.

## Shared conversions

The [media pipeline](../server/media-pipeline.js) shares work only for compatible output in the same room and media generation. Match the source revision, quality, audio, burned subtitles, color, timing and decoder fallback. Each viewer needs independent authorization throughout playback. Browser captions stay personal. A producer credential cannot authorize a consumer.

- **Capacity.** Charge preparation, conversion and fallback to the [shared limits](../server/transcoding-policy.js). Count shared buffers once in the [cache budget](../server/cache-budget.js). Prioritize the current position over speculative work. Release on the last reference and invalidate work on loss of producer access.
- **Copied video.** [Remux](../server/remux.js) can derive MP4 boundaries from verified sample tables. Fall back to FFprobe on uncertain timing or layout. Apply storage backpressure. If the revision changes during indexed copying, stop and prepare the replacement separately.
- **HLS.** Bind each opaque proxy handle to its exact playlist target, including query, for the prepared stream’s lifetime. Recheck access on lookup. With a slow first segment, the original viewer keeps the private output. [Pooled viewers](../server/hls-pool.js) wait on one encoder until a bounded retryable failure. Keep direct and proxy delivery separate.
- **WebM.** [Conversion batches](../server/av1.js) can encode matching pictures once for different audio tracks. Keep audio samples and leases independent. A persistent [Opus encoder](../server/opus-encoder.js) counts against process limits. Each chunk keeps its own initialization, timing and end trimming. Use separate encoders when reuse is unavailable. Verify sound coverage after seeks and read missing audio separately.
- **Hardware.** QSV and NVENC can scale clean, explicitly tagged limited-range BT.709 frames on the GPU for AV1. Windows QSV can share an upload after tone mapping eligible HDR10. Keep Dolby Vision and subtitle burns on their own paths. Retry ordinary input analysis before changing hardware routes on startup failure. Preserve software fallback when permitted.
- **Source reads.** [Range reuse](../server/conversion-reads.js) requires the same lease and contiguous coverage. Recheck authorization, bounds and revision. Reopen missing bytes on stalled transfers. Discard incompatible state on seek, release or failure. Cached reads yield to output chunks.

**ASS burn-in.** Reuse complete sidecars, verified extractions and [prepared windows](../server/burn-windows.js) only with matching provider, principal, source revision, room, path, stream and clock. Background preparation yields to foreground work and never selects a viewer’s track. Playback need not wait for full-track extraction.

Only [packet metadata](../server/ass-inventory.js) can cross rooms, and only on a strong matching revision. [Indexed reads](../server/ass-index.js) still require authorized bytes, complete coverage and matching packet timing, sizes and checksums. Keep speculative pictures private until an independent demux confirms the header and all active events in order, including crossing cues, layers and overrides. Recheck grant and revision before release. On disagreement discard unverified output and retry from the first unreleased chunk with ordinary demux. Seeks and release cancel obsolete work.

## Content fidelity and playback UX

Preserve source cadence, VFR/interlacing handling, aspect ratio, anamorphic pixels, rotation and color. HDR10/HLG/Dolby Vision need distinct verified paths; HDR expansion is future scope, not implied by SDR success.

Chapter navigation and intro and credits skips use the source's chapters and markers when available. Split-file timelines, version selection and extras remain broader Plex work. Follow [rooms and queues](rooms-and-queues.md) for advancement and [Plex activity and viewer attribution](accounts-and-access.md#plex-activity-and-viewer-attribution) for personal reporting.

## Verification corpus and failure scenarios

Use licensed/generated media with known frames, audio and captions. Select representative cases for the claimed scope rather than an exhaustive permutation suite.

| Dimension | Cases |
| --- | --- |
| Source | Relevant codecs/containers, frame rates, timestamp offsets, missing/damaged metadata, split parts and selected tracks |
| Load | Bitrate peaks, weak decoder, multiple shared/distinct outputs and capacity exhaustion |
| Lifecycle | Startup, pause/resume, late join, seeks, replacement, natural ending, replay, queue cancellation and cleanup |
| Failure | Delay/loss, expiry/restart, 403/404/429/5xx, credential revocation, disconnect, sleep/background and Activity transitions |

Chrome/Firefox fixture coverage is distinct from real Safari/iOS/Android, Discord desktop/web/mobile, hardware and physical output. Record exact versions and acceleration state. Test actual Activity SDK/proxy/CSP/URLs/grant renewal; hardware-acceleration prompts can restart Discord and are user actions.

Measure first frame/audio, stall duration, seek recovery, drift/cadence, track fidelity, encoding headroom and cleanup. Proposed warm direct/remux startup/seek p95 3s/2s and cold conversion 8s/5s are calibration targets, not guarantees. Require scoped two-hour endurance without unexplained interruptions/resource growth before claiming sustained support.

References: [clock filtering](https://www.rfc-editor.org/rfc/rfc5905.html), [media synchronization](https://www.rfc-editor.org/rfc/rfc7272.html), [frame callbacks](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback), [Plex API](https://developer.plex.tv/pms/), [Discord development](https://docs.discord.com/developers/activities/development-guides/local-development).

## Late audio

Some films start their audio well after their video, so opening HLS segments declare audio but hold none. The player would build no audio track from them and fail when audio arrives. The browser adds silent 48 kHz stereo AAC to those segments, up to the first real audio, and leaves the video untouched. This relies on Plex's stereo AAC output and an audio track declared in each segment; anything else keeps the existing recovery and fallback.

## Quality swaps

Personal quality, track and route changes leave room controls available. A rejected HLS startup check preserves the previous stream, grant and preferences. A slow first segment alone can still indicate a cold conversion. When leaving a local file, keep it playing until its replacement succeeds.

- [Buffered changes](../web/watch/delivery.js) play the current buffer while a hidden player prepares the replacement at the moving room position. Seek, pause or title change cancels the wait. If the new stream is too slow, switch before the old buffer runs out. A failed or timed-out wait can restore the previous quality by preparing it again and notifying the viewer. Immediate swaps, including those on phones and in Activity, have no such return.
- From a buffered native Original to HLS with matching timeline and audio, align the silent replacement by video timestamp, promote its picture and fade between audio outputs. Keep controls, captions and frame callbacks on the active player. Never reroute live native sound. Use ordinary reload if alignment fails or the presentation mode or audio path prevents promotion.
- [Compatible HLS changes](../web/watch/hls-handoff.js) anchor on segment zero and switch audio and video at their measured timestamps on a buffered boundary. For quality changes confirm both timestamps before switching. Discard old selections behind the playhead so a backward seek uses the new one. Incompatible streams, insufficient buffer or missed deadlines can cause a short gap during reload.

## Direct Plex delivery (HLS and direct file)

Plex streams Original files and HLS directly to each browser while uburoom coordinates access and playback. [Verification](#verification) covers both routes.

### Transport boundaries

| Path | Media bytes | uburoom responsibility |
| --- | --- | --- |
| Direct file | Plex → browser | Access, temporary delegation, bounded observations |
| Direct HLS | Plex → browser, including timestamp anchor | Output preparation/lifecycle, retained initial playlist, viewer descriptor |
| Proxy HLS | Plex → uburoom → browser | Authorized rewriting/proxy and bounded anchor cache |
| Local AV1/VP9/VP8 | Plex → uburoom encoder → browser | Authorized source, conversion and delivery |

`proxy` is default; `auto` prefers direct and permits proxy recovery. Direct-only delivery without proxy recovery is unsupported. Activity and native-HLS-only clients retain proxy HLS.

### Preparation and sharing

For a committed room change, a fresh Plex file check may also supply the item to that preparation's viewers. This requires the same provider, principal, access generation, library scope, selector, edition, part and original revision. A prior browsing result cannot supply a playback item. Each viewer chooses tracks and obtains access independently.

- Copied-picture HLS shares a source/audio producer only within its room/media generation. Each viewer lease tracks its own segment cursor; the producer retains at most 64 segments, including a pinned segment-zero timestamp anchor. Outstanding requests keep their segments until opened, and response bodies read from those open file handles so eviction cannot invalidate an in-flight read. A replacement run promptly rejects skipped requests for retry.
- Select direct intent **before** pool acquisition or cache warm-up. Direct preparation must never fetch video or audio bytes, including speculative probes. Metadata, playback decisions, track selection, keepalive/stop, and bounded playlist text are control traffic.
- Keep separate direct and proxy pools. Share only matching room, media, source, quality, audio, and burn outputs under independent viewer authority and existing capacity reservations.
- Capture the initial playlist while selected Plex track preferences are locked; do not restart negotiation after restoring preferences.
- Issue each viewer a temporary delegation derived from the dedicated non-owner `direct_token`, with a pinned HTTPS origin and output session ID. Never fall back to owner or viewer credentials.
- The retained initial playlist uses absolute Plex resources. Nested playlists and segments are restricted to the pinned `/video/:/transcode/universal/session/<id>/` layout; reject foreign origins, redirects, and uncontrolled query parameters. Do not forward uburoom cookies.
- Keep temporary credentials out of shared producer objects, room state, persistence, and diagnostics. Delegation retains upstream account scope and cannot enforce immediate room revocation; see [operator implications](self-hosting.md#delivery).

### Timestamp and recovery contract

The browser reads segment zero directly from Plex to establish source-to-media timestamp mapping before joining the room position. Equal playback clocks do not prove equal pictures; nearby-anchor replacement requires picture-level evidence across discontinuities.

Direct failures replace only the affected viewer's route, preserving position, pause intent, quality, and tracks. Retire superseded work and keep other viewers running. Unsupported decoding is a separate decision; proxying identical bytes cannot fix decoder rejection.

[Direct HLS loads](../shared/playback-policy.mjs) allow a single attempt per manifest, playlist or fragment with five seconds for the first byte and eight seconds overall. LAN viewers use authenticated Plex LAN-origin discovery or an explicit override. External viewers use the public origin. See [configuration](self-hosting.md#delivery).

### Verification

Instrument the server boundary: successful direct playback must decode with **zero server video/audio requests**, including failed warm-up or range probes. Record control traffic and deliberate proxy recovery separately. Check credential, origin, and session fencing, revocation after awaits, cancellation, capacity, and last-reference cleanup. Browser verification requires decoded picture and audio through late/paused joins, seeks, track/quality replacement, and CORS/auth failures.
