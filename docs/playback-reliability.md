# Playback reliability and content coverage

[Roadmap](../ROADMAP.md) tracks priorities and [testing](testing.md) records evidence. Limit support claims to measured configurations.

## Playback decisions

A playback attempt includes edition/version/file, item timeline, video/color/cadence, selected audio/subtitles, container/transport, client support, network and server capacity.

1. Resolve current media authority and eligible source. Never silently replace an alternate cut; substitute encodes only when timing-compatible.
2. Use [join preferences](wire-protocol.md#requests) such as `codecs`, `ubuplayer` and `gpuTonemap` to choose candidates. A positive browser capability check can still lead to decoder error 4 or an advancing clock without frames, especially in Discord Activity with hardware acceleration off. Verify decoded frames and use bounded fallback, including supported WebM outputs (AV1, VP9 or VP8).
3. Prefer compatible direct output, then remux/audio-only conversion, then full conversion/burn-in. One delivery plan chooses the route and records why in diagnostics.
4. Validate actual Plex output and requested track/quality ceilings.
5. Confirm decoded picture; verify intended audio/captions independently.
6. Recover through bounded candidates while preserving position, pause intent and personal choices. Fence superseded work by attempt/stream generation.

Distinguish network failure, unsupported decoding, missing source, overload and authorization denial. Never substitute credentials to bypass denial. Respect quality ceilings during capacity fallback. If no offer fits a saved preference, notify the viewer, play the closest offer and keep the preference. Refuse an unavailable new choice.

See [direct Plex delivery](#direct-plex-delivery-hls-and-direct-file) for route and delegation rules. A companion client with a verified local copy can use `delivery=local` for readiness, sync and observation without a server media stream. Otherwise it uses an authorized `mediaUrl` or `directHls`.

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

With `transcoding.fallback.enabled`, one local output per room warms up to 30 seconds ahead, including during autoplay countdown. Preparation follows seeks, idles on pause and releases when the room empties, closes or changes video. It yields to viewer output under the shared conversion policy, scheduler and byte budget. Fallback still needs authorized source bytes. For Plex it can survive a transcoder refusal while the file remains accessible.

Healthy viewers do not fetch fallback chunks. A viewer below 8 seconds buffered prepares an approximately 18-second window; a 1.5-second continuous stall or buffer below the shared 2-second health limit can swap to it. Joins/reconnects may start there while their authorized chosen output prepares. Return probes require 20 seconds ready (or the remaining video near its end), at most one return per minute; two failed returns keep fallback for that video. These decisions are defined in `shared/sync/quality.mjs`, use current health rather than historical stalls, and ignore seeks, pauses and interrupted observations. Preparation, cache adoption and last-frame swaps share the quality-change path.

Fallback does not replace the viewer's selected quality, audio or subtitle preferences. It uses default audio with an explanatory toast if that differs; client-rendered subtitles continue. Viewers requiring Burn-in receive no fallback, so captions cannot disappear silently. Normal and fallback resources have separate per-viewer grants with the same admission, current-media, selection, liveness and bounded source-window checks. Local/native delivery never receives a fallback resource.

## Shared playback timing

The server owns the timeline. Its [room connection](wire-protocol.md) pushes changes, periodically refreshes snapshots and handles clock exchanges independently. Derive the playing target from snapshot position and elapsed server time. Pause freezes position. Reject old revisions and expired commands. Never replay stale controls.

Group playback waits for decoder readiness, then schedules release with a bounded round-trip allowance (400–1,000 ms). A cold start also keeps a 1.75 s minimum countdown that overlaps decoding. Seeking requires fresh readiness at the new position and preserves any remaining cold countdown without restarting it. Pressing Play when all waiting tabs already have their frames uses only the round-trip allowance, as does ordinary pause/resume. A single viewing tab skips group leads. Count viewing tabs separately even when they share an account. After readiness timeout, the host chooses Start with ready viewers, Wait or Cancel.

Every viewer can play the same parts of an arriving video. The index identifies the first byte each seek point needs, so a stretch in the middle can play on its own. MP4 movie indexes and Matroska cues can arrive before the media.

- **Shared timeline.** Regardless of buffering settings, the [server](../server/room/ingest-hold.js) holds the room 2 s before a gap or at a seek into missing data. Once the server expects incoming bytes to stay ahead of playback, the room resumes through the readiness gate unless manually paused. Only the stretch being written contributes to that estimate.
- **Seeking.** Each room upload reply requests the first gap in the stretch the room wants, then falls back to the next bytes after the last chunk or the earliest gap. Chunks target about two seconds of sending, so a seek can redirect the next chunk. Sequential sources (web links and YouTube) reject seeks beyond the available part.
- **Reading and conversion.** Range reads serve available bytes and wait at gaps, suspending the conversion watchdog. A stopped transfer fails pending reads with the upload error. A buffer holding all available data counts as healthy. Copying video requires verified segment boundaries and usable decode timestamps. Without them, changing the audio codec also requires video conversion.

YouTube delivery through the server can play supported indexed H.264/AAC streams while yt-dlp downloads them. Separate picture and audio tracks share the smaller arrived horizon. Original plays a finite HLS playlist with exact fragment byte ranges, and local conversion reads the same two tracks through the server bridge. The room and its late viewers keep those files until their playback ends. The merged cache file serves later loads and downloads. Unsupported streams can use the complete-file path, and Auto can fall back to embedding if initial preparation fails. Metadata extraction has a 30-second limit. A download times out after 30 seconds without byte progress.

Buffering normally recovers locally. With **Pause for everyone**, an accepted playing-to-buffering transition freezes the room. Already-playing tabs report fresh readiness at that position and resume together. After timeout the host may continue with ready viewers or cancel. Manual pause takes precedence. Late joins, disconnects and terminal errors cannot trigger a pause.

The [sync core](sync-core.md#sharedsynctimingmjs) combines time-smoothed presentation and position errors for speed correction. Hard seeks and Occasional jumps use position error. Without clock confidence, suspend drift correction and preserve playback intent.

After a local hard seek in speed mode, the controller skips a repeat seek while the visible player supplies at least 250 ms of advancing frames close to the room target. It checks the frame evidence again on each decision. Ordinary seek diagnostics retain the first available frame callback and callbacks around 500 ms and one second, with the reported position, frame media time and issuing seek sequence.

A scheduled start can remain in the last room snapshot after playback has begun. If the room clock becomes unavailable, a player that already passed that start keeps playing its buffer. A new start still waits for a valid clock. Changing a local subtitle or reapplying a player setting cannot end reconnection, cancel the disconnect timer or refresh the age of the server snapshot.

For HLS VOD, a small measured delay before the first picture in segment zero can put two viewers at different frames even when their element clocks agree. The viewer retains up to 80 ms of this delay for the life of that HLS client, including after the first segment is evicted. Frame feedback, displayed time and room sync use the movie timeline. Decoder seeks and buffer operations use the corresponding media timestamps. Missing, partial, live and implausible anchors receive no adjustment.

Measure presented-frame skew, cadence, correction rate and dropped frames separately. Frame callbacks estimate compositor timing, not physical pixels/audio; sparse callbacks require explicit exclusion/coverage counts. Targets ≤50ms p95 / ≤100ms p99 remain unverified on real separated displays.

## Buffering and recovery

- Active viewers keep their clock exchanges, room, streams and commands during background [membership checks](accounts-and-access.md). A provider outage leaves the last confirmation in force until its 12-hour limit. A denial takes effect when the check finishes unless another rule admits the viewer. New logins require a positive answer.
- A dead Plex session is replaced only when under 15s of buffer remains, because replacing it discards that media. If the failed HLS segment buffers successfully on the same client and the playhead has usable media, cancel its deferred replacement. A different fragment or an obsolete client cannot prove recovery. Viewers are told only as the [design guide](design-guide.md#which-feedback-to-use) describes.
- Managed output targets 60s ahead/30s behind under a 64MiB encoded-data budget. Bitrate/segment/quota pressure reduces windows; this does not cap total browser/server RAM. Native caching remains browser-managed.
- Seek supersedes speculative work; partial audio/video pairs and late cancelled output cannot corrupt the new buffer. Preserve playable data during speculative failure.
- Keep finite transport retries, stream refresh and terminal errors. A fresh seek supersedes irrelevant retry delay. Recover paused playback to the shared position without restarting healthy viewers.
- After a fatal HLS network failure, the viewer waits for connectivity and checks that the room snapshot is at most three seconds old. On a quiet connection it explicitly requests a fresh snapshot before reloading. Failed refreshes and missing clock estimates use the same bounded retry budget. Replacing the viewer, room, stream or retry during that request prevents a stale restart.
- Same-tab reconnect may preserve personal choices briefly, but needs fresh authorization, epochs, grants and decoded readiness. Leave, close, new tab or changed media cannot inherit old consent.
- Account revocation/relink fences cached and in-flight credential work.
- Local WebM recovery trusts actual audio/video buffered ranges over its append ledger: it refills only missing chunks within a bounded retry count and bounds each append to its source window, so an out-of-order refill cannot damage the next chunk.
- Compatible local WebM changes keep playing buffered chunks and switch at a chunk boundary. With the same codec, audio and burned subtitles, the [switch margin](../web/watch-av1.js) adapts to chunk arrival speed between two and five seconds. See [quality swaps](#quality-swaps) for HLS and other routes.

## Operation and durability boundaries

- A request owns its work only until it settles. Cancellation reaches provider calls, queue waits and preparation while it runs; timers and detached work it started do not inherit it afterwards.
- Shared work has its own lifetime and consumer count. One consumer leaving never cancels another's work, and preparation tolerates a short gap between polls so a slow start is not restarted by each one.
- Selected-room publication runs independently of lobby discovery. A slow publication retries; it does not report a lost connection. Superseded preparation is not a room failure for the viewers waiting on it.
- A response waits only for storage its own operation touched, so static and media-only responses never wait for unrelated writes. Mutations stay unacknowledged until committed. History totals are computed in the storage worker from committed rows.
- Verify real Plex manifests, backward segment availability, long pause/expiry and cleanup; synthetic VOD fixtures do not establish them.

### Runtime degradation warnings

The existing choppiness detector retains its 10-second dropped-frame and stall paths. An additional candidate path evaluates two consecutive non-overlapping windows of approximately 2 seconds after startup settling, each with at least 20 total frames, 6 dropped frames and an 8% drop ratio. These parameters are adjustable detector options, not device-validated limits. Waiting, visibility transitions, seeks, pauses, stream replacement, counter discontinuities and sampling gaps invalidate frame evidence; stalls remain a separate signal.

Reuse the existing Playback seems choppy / Lower quality toast. Warn once per continuous degradation episode and require 10 seconds of consecutive, sufficiently sampled healthy playback before rearming. Deliberate dismissal survives stream/quality replacement for the current media/viewing session; a new media occurrence, room change or session exit resets it. Quality changes are explicit viewer actions and retain their cooldown across replacement. This feedback does not issue shared pause/seek commands or change synchronization policy.

MediaCapabilities is best-effort diagnostic context only, using declared H.264 output metadata when complete. Missing profile, dimensions, bitrate or frame rate is inconclusive; direct-file metadata is not fabricated from quality presets. Unsupported, rejected, timed-out and superseded probes do not alter playback. Neither smoothness nor power-efficiency predictions alone trigger warnings or quality changes. Sanitized bounded exports distinguish runtime drops/stalls, quota exceptions, buffer-full/append errors and network failures without identifying media or credentials.

Production HLS.js retains its 256MiB buffer-size target, 30-second forward minimum, 180-second forward ceiling and 30-second back buffer. Its byte target is not a SourceBuffer memory guarantee, and it does not govern direct-file caching. Smaller byte targets require actual quota and continuity measurements before adoption.

HLS.js can recover a native quota exception internally before emitting an error event. Exported HLS errors therefore do not count every recovered append exception; zero exported quota errors is not proof of zero quota pressure. Explicit disposable browser experiments may instrument native appends to establish that distinction without changing production SourceBuffer behavior.

## Native speed and volume changes

The room controller still chooses the playback speed. When a native video uses the browser audio graph, the player tells an AudioWorklet just before changing speed or adjusting the volume during unmuted playback. For the next 75 ms it looks for an isolated discontinuity that stands out from the waveform on both sides. It smooths a short region around that discontinuity on the affected channel. At 48 kHz the processor adds a fixed 3 ms delay and passes other samples through unchanged. The browser still preserves pitch. Mute and unmute take effect immediately.

The player can attach a paused stereo source to a running audio context. It leaves existing external routing and native surround output alone. Playback can continue without the filter when the browser cannot load it, and a processor failure reconnects the ordinary audio path. UbuPlayer keeps its own audio processing.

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

Embedded PGS and text use bounded windows. Inspect timestamps across all streams with FFprobe. Filtering to sparse subtitles or using FFmpeg's output `-to` alone can force a read to the next distant cue. On one 68 Mbps remux that cost up to 733 MB for 20 seconds and exceeded the 25-second tool budget for a minute. Inspection plus bounded text extraction took 1.7–2.2 s and 5.2–5.5 s respectively.

- **PGS** normally looks 15 seconds behind and 60 seconds ahead. Prefetch the next window and cancel outside pending coverage. Keep compact records for the selected stream. Copy only known packet bytes, subtract the verified container origin and trim any extra keyframe preroll. Restore that offset before matching packet count, sizes and timestamps. Check actual HTTP range behavior on the source.
- **Text** extraction stops after a matching cue for each inspected packet starting inside the window, allowing 1 ms rounding. Missing cues fail the window.
- Media packets without selected captions establish quiet coverage. Empty or failed inspection proves nothing.

Subtitle extraction allows two concurrent jobs, 25 s per tool and 30 s per window. Window output and metadata each have a 16 MiB limit.

- The [server cache](../server/subtitle-resources.js) holds up to 16 windows or 16 MiB per track, whichever comes first. All tracks share a 128-window limit and the 96 MiB budget for completed resources. Eviction leaves active consumers alone. Shared work ends when the last consumer leaves or access to the media expires. Explicit media or authorization invalidation cancels affected jobs.
- The [browser PGS player](../web/watch-subtitles.js) fits up to three windows, parser input, incoming data, replay and transfer reservations into 16 MiB of encoded data. Reserving four copies for replay leaves at most 4 MiB of retained input. This budget excludes decoded WASM and GPU memory.
- Replay runs in time order and drops exact duplicates. If two windows fit separately but cannot replay together, the player keeps the current parser and next encoded window until current coverage ends. That preserves captions spanning the overlap. Missing bitmap initialization triggers a retry looking back up to 60 s. If it fails, the player reports the error and offers Plex burn-in where available.

The browser saves audio language, subtitle choice and subtitle mode. It stores subtitle timing locally by media and track ID and restores it for browser-rendered captions. See [preferences](../web/watch/preferences.js).

Full multichannel, lossless and Atmos guarantees remain open. See [renderer attribution](third-party.md#subtitle-bundles-wasm-provenance-and-fallback-font) and [testing](testing.md) for verification scope.

## Shared conversions

Copied-video MP4 output is assembled from incoming slices. Each complete segment waits for storage before the producer consumes more output. For a supported file with a verifiable revision, a worker can derive copy boundaries from its sample tables. Ambiguous timing, unsupported layouts and unverified inputs use the existing FFprobe path. Once an indexed copy starts, losing its revision is a playback error. A replacement file needs a new preparation.

The proxy assigns an opaque handle to each exact playlist target, including its query string. The reverse index lives only as long as the prepared stream's resource map. Looking up a handle still requires that viewer's current authorization.

Match output-affecting source, quality, audio, burned subtitles, color/timing, decoder fallback compatibility and room/media generation. Browser captions remain personal. Every consumer has its own media authority; a producer credential never authorizes a consumer.

Proxy HLS uses a bounded timestamp-anchor cache; direct HLS anchors in the browser. A slow first segment never fails a lone viewer: they keep the private output, while viewers already waiting stay on one encoder for a bounded time and then get a retryable error instead of each starting another. Local WebM output can share chunks. Release on last reference, preserve other viewers on departure/replacement and fence producer credential failure. Local WebM reserves encoded bytes against an aggregate budget, serves work near the shared position ahead of speculation, keeps a learned software fallback for that output, and kicks its pump from `timeupdate` (throttled `>= 200 ms`) plus `waiting`/`stalled` events so backgrounded muted Chromium tabs keep appending chunks when timers throttle. Client sync and readiness checks clamp slight container-vs-catalog duration shortfalls (up to `2 s`) to the decoded player duration without treating heavily truncated files as natural endings. Real cross-account behavior and hardware throughput require their own evidence.

Within one conversion batch, viewers who request the same picture and different audio tracks share one video encode. Each audio choice keeps its own samples, and releasing one viewer leaves the others running. The aggregate cache counts the shared buffers once.

QSV and NVENC can keep clean 8-bit H.264, HEVC and AV1 video on the GPU through AV1 encoding when the source explicitly signals limited-range BT.709 throughout. Each output size scales from the decoded frame. On Windows, multiple clean QSV outputs from explicitly tagged limited-range 10-bit HEVC HDR10 share a single upload after BT.2390 tone mapping. The handoff to libplacebo still uses system memory. Dolby Vision and burned subtitles retain their previous color paths. A scaling failure retries the previous hardware decode path.

An ASS burn can reuse a verified browser extraction on a zero-based clock, a complete provider-supplied ASS sidecar, or a prepared track with its original timestamps. The provider, principal, source version, room, path, resolved stream and clock must match. Sidecar entries expire after 30 seconds. Jellyfin can supply a complete embedded ASS export for a matching stream on a zero-based timeline. A failed or late export leaves ordinary playback available.

A countdown can prepare the selected track before a viewer requests a chunk. A completed upload can prepare its sole native ASS track or its unambiguous default, without selecting it for viewers. The prepared upload stays bound to that completed file in its room. On fast sources preparation can also start after the first chunk. Background extraction requires spare capacity, a known clock, and source and transfer sizes within 256 MiB. It yields to waiting work and has a 20-second deadline. Playback never waits for a full-track job. The normal subtitle cache holds at most eight full tracks in its 96 MiB budget.

For an uncached burn, the converter checks subtitle packet times against authored events in one pass, including simultaneous layers. If coverage is uncertain it falls back to separate inspection and extraction within the original deadline. Verified windows live for up to 90 seconds on the same authorized source and occupy at most 8 MiB of the 256 MiB conversion budget.

The demux pass records packet metadata for the selected track and up to three other native ASS tracks. A strong ETag permits reuse for up to two hours across authorized playbacks on the same provider and source revision. Only metadata can cross room boundaries. The inventory keeps at most 256 windows and 8,192 packet records. With weak or absent validators, at most 16 windows stay in their original room and principal scope for five minutes.

Each indexed Matroska read checks the current lease and reads fresh authorized provider ranges. Adjacent verified intervals can combine only when they cover the entire request on the same strong revision. Packet count, timing, size and checksum must agree. A missing last cue, an unsupported layout or an inconsistent response falls back to ordinary demux. The index alone cannot establish coverage. The shortcut spends at most two seconds, 66 requests and 2 MiB per lookup.

The first window normally covers up to 30 seconds. On slow sources at or above 12 Mbps a foreground hardware AV1 conversion with spare capacity can start after six verified seconds of native ASS on a zero-based clock. While the GPU converts the picture, a separate bounded pass prepares the next subtitles. Its span adapts to recent read and picture times, bitrate, demand and available memory. Longer windows wait for the penultimate chunk before reading ahead. A two-chunk fallback and already joined requests can extend the first window. Consecutive windows on fast sources up to 8 Mbps can cover 90 seconds. Overlapping events carry forward on a zero-based timeline. A changed header or ambiguous cut restores the normal lookback. A seek or release can cancel speculative work.

An urgent cold seek on a slow, high-bitrate source can start encoding while the subtitle demuxer checks the full 15-second lookback. A bounded Matroska Cues read predicts native ASS only from authorized ranges with a consistent strong ETag. The GPU can render up to two six-second chunks together. A jump within an existing stream predicts only one chunk and waits for forward demand before reading ahead. Missing or unsupported indexes and weak validators leave the ordinary demux in charge.

Each picture stays private until the source grant and revision still match and an independent demux confirms its ASS header and every active event in order, including timestamps, layers and overrides. The first chunk can play while the second is checked. The second check carries crossing lines only from the just-verified first interval, with a full lookback on an ambiguous cut. Both checks share a 20-second deadline. A disagreement discards the unverified output and retries from the first unreleased chunk on the same GPU. A departing viewer cannot lend the next request their authorization.

On stable hardware AV1 inputs with known streams, a zero origin and a consistent frame rate, the main FFmpeg process can start with a 1 MiB, one-second analysis budget. A startup failure retries ordinary analysis before changing hardware routes. Bitmap burns, split inputs, growing uploads and uncertain clocks retain ordinary analysis.

On slow sources a foreground conversion can reuse ranges already read to extract text. One contiguous window on the same lease may inherit up to 24 MiB of trailing data, plus any bytes read ahead for that window. Idle data expires after 30 seconds. Each request still checks provider access, range boundaries and revision. A reader that catches another active transfer on the same lease and strong revision can wait up to 115 ms for the next bytes, with a 2.8-second total wait budget per read. If the producer stalls or the required page disappears, the reader reopens the missing suffix. A seek, release, incompatible response or failed attempt discards reusable state. The 160 MiB aggregate limit remains inside the shared conversion budget and yields to output chunks. Seeking into suitable high-bitrate media can start one second early to prime sound. Video and subtitles keep the requested position. Missing sound coverage triggers a separate read.

Each distinct copied sound choice can retain an Opus encoder during an AV1 run. Every chunk still carries independent WebM initialization, timestamps and end trimming. Workers count against the process limit and close after ten idle seconds. If there is no spare slot or the stream layout is incompatible, the converter uses a separate encoder for each chunk.

On Windows a single on-demand helper checks memory for active conversion processes. It exits after ten idle seconds. A failed helper falls back to individual checks within the existing deadline.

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

After HLS finishes buffering a fragment, the hidden player checks readiness at the current room position. Multiple notifications in the same dispatch cause one check. A 100 ms poll still covers moving targets, failures and formats without fragment events. Replacing, promoting or dropping the hidden player cancels both the pending check and its poll.

A quality change that needs a new stream type plays out the current buffer while the new stream loads in a hidden element, which fills a memory cache the real player then reads. The swap happens once that stream has about 2.5 seconds ready at the room position, or before the buffer runs out if it is too slow. The wait covers server preparation, however long it takes. Phones and Activity keep the plain swap. Seeking, pausing or changing the video ends the wait at once.

When the server checks a replacement HLS stream for a quality or track change, an explicit HTTP refusal during startup leaves the existing stream, viewer grant and preferences in place. A slow first segment alone still allows a cold conversion to start.

If the waiting stream fails later or has nothing playable after the full 20-second wait, the viewer returns to their previous quality with a notice. The server has already released that stream by then, so it prepares it again while the buffer plays. An Original swaps in and UbuPlayer or automatic fallback handles it. Switches that cannot wait have no return.

When changing from a buffered native Original to HLS on the same timeline and audio track, the browser starts the prepared player silently. It aligns the new picture with the advancing room using the first video timestamp, then makes that player visible and fades the sound across. If both sources already use the same audio context, the mixer schedules a 48 ms crossfade 32 ms ahead. Both gain changes start and end together. This limits cancellation when the two decoders produce nearly opposite waveforms. An outgoing source on native output keeps its stepped fade so the browser never has to reroute live sound. Controls, frame callbacks and captions follow the active element. A shared seek or pause cancels preparation. If the new player cannot align within two seconds, playback uses the usual reload. Picture-in-picture, native video fullscreen and unavailable audio processing also keep the usual swap.

For compatible HLS changes, the browser can keep playing through a buffered segment boundary. The new stream starts with segment zero to establish its timestamps. Audio and video each switch at their measured start time for the chosen segment. For a new quality, the hidden player must first confirm both timestamps at that boundary. Preparation can extend to that segment within the five-second buffer target and existing deadline. After switching, the browser discards the old quality or language behind the playhead so a backward seek uses the new selection. An incompatible stream, a missed deadline or too little buffer uses the ordinary player reset, which can still leave a short gap.

Leaving a local file keeps it playing until the room's stream replaces it. If that stream cannot be prepared, the command fails and the file stays. A personal track, delivery or refresh change does not block the room's play, pause and seek.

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

Under direct HLS, manifest, playlist, and fragment loads all enforce single-attempt deadlines: a five-second first-byte deadline and an eight-second total load deadline (`maxTimeToFirstByteMs: 5000, maxLoadTimeMs: 8000, timeoutRetry: null, errorRetry: null`). LAN viewers use authenticated Plex LAN-origin discovery or an explicit override; external viewers use the public origin. See [configuration](self-hosting.md#delivery).

### Verification

Instrument the server boundary: successful direct playback must decode with **zero server video/audio requests**, including failed warm-up or range probes. Record control traffic and deliberate proxy recovery separately. Check credential, origin, and session fencing, revocation after awaits, cancellation, capacity, and last-reference cleanup. Browser verification requires decoded picture and audio through late/paused joins, seeks, track/quality replacement, and CORS/auth failures.
