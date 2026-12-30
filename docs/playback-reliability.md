# Playback reliability and content coverage

Technical specification for playback delivery, synchronization, and recovery. [Roadmap](../ROADMAP.md) owns priorities; [testing](testing.md) owns results. Scope support to measured configurations.

## Playback decisions

A playback attempt includes edition/version/file, item timeline, video/color/cadence, selected audio/subtitles, container/transport, client support, network and server capacity.

1. Resolve current media authority and eligible source. Never silently replace an alternate cut; substitute encodes only when timing-compatible.
2. Treat codec/MSE/MediaCapabilities hints as candidates, not decode proof. Negotiation is therefore the delivery plan plus observed decode evidence and bounded fallback; clients do not pre-report capabilities. In Discord Activity environments (particularly with client hardware acceleration disabled), H.264 and HEVC decoders fail (emitting decoder `kUnsupportedConfig` / media error 4 or advancing clock without video frames) despite positive `canPlayType`, MSE, MediaCapabilities, or WebCodecs hints. Uburoom therefore negotiates candidate WebM formats (AV1 default, VP9/VP8 candidates) and requires verified decoded frame presentation before committing.
3. Prefer compatible direct output, then remux/audio-only conversion, then full conversion/burn-in. One delivery plan chooses the route and records why in diagnostics.
4. Validate actual Plex output and requested track/quality ceilings.
5. Confirm decoded picture; verify intended audio/captions independently.
6. Recover through bounded candidates while preserving position, pause intent and personal choices. Fence superseded work by attempt/stream generation.

Distinguish network failure, unsupported decoding, missing source, overload and authorization denial. No credential substitution to bypass denial, oscillating quality or indefinite spinner. Capacity fallback must respect saved quality ceilings. A saved preference nothing fits plays the closest offer and stays saved, with a notice; a new choice nothing fits is refused. See [direct Plex delivery](#direct-plex-delivery-hls-and-direct-file) for route, delegation, and timeout details. Companion native clients (`plezy-uburoom`) playing a verified local download subscribe with `delivery=local` to participate in room readiness, clock synchronization and `observe` reporting without allocating server HLS or proxy media grants; when no local download exists, they fall back to the room's authorized `mediaUrl` or `directHls` stream.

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

When `transcoding.fallback.enabled` is on, one room-owned local output warms up to 30 seconds ahead of the current video, including an autoplay countdown. Preparation idles while paused and releases on empty rooms, media replacement and room closure. It follows the room timeline through seeks and uses the existing encoder scheduler, conversion policy and aggregate encoded-byte budget. Speculative warming yields to viewer output; limits are never increased. The source still comes through the authorized Plex file route, so this survives Plex transcoder refusals, not a loss of access to the source itself.

Healthy viewers do not fetch fallback chunks. A viewer below 8 seconds buffered prepares an approximately 18-second window; a 1.5-second continuous stall or buffer below the shared 2-second health limit can swap to it. Joins/reconnects may start there while their authorized chosen output prepares. Return probes require 20 seconds ready (or the remaining video near its end), at most one return per minute; two failed returns keep fallback for that video. These decisions are defined in `shared/sync/quality.mjs`, use current health rather than historical stalls, and ignore seeks, pauses and interrupted observations. Preparation, cache adoption and last-frame swaps share the quality-change path.

Fallback does not replace the viewer's selected quality, audio or subtitle preferences. It uses default audio with an explanatory toast if that differs; client-rendered subtitles continue. Viewers requiring Burn-in receive no fallback, so captions cannot disappear silently. Normal and fallback resources have separate per-viewer grants with the same admission, current-media, selection, liveness and bounded source-window checks. Local/native delivery never receives a fallback resource.

## Shared playback timing

The server owns the timeline. Each tab's authenticated WebSocket carries typed messages: room state is pushed when it changes, in separately versioned room, viewer and lobby lanes with a slow resync as a safety net, and clock exchanges run independently of it. See the [room connection protocol](wire-protocol.md).

Use server receive/send timestamps with monotonic RTT minus server processing. The low-delay clock filter slews refinements, expires stale mappings and resets on disconnect/clock discontinuity. Playing target is snapshot position plus elapsed estimated server time; pause freezes position. Reject old revisions and expired commands; never replay stale controls.

Group playback waits for decoder readiness, then schedules release with a bounded round-trip allowance (400–1,000 ms). A cold start also keeps a 1.75 s minimum countdown that overlaps decoding. Seeking requires fresh readiness at the new position and preserves any remaining cold countdown without restarting it. Pressing Play when all waiting tabs already have their frames uses only the round-trip allowance, as does ordinary pause/resume. A single viewing tab skips group leads. Count viewing tabs separately even when they share an account. After readiness timeout, the host chooses Start with ready viewers, Wait or Cancel.

A video still arriving has the same playable stretches for every viewer. The index maps each seek point to the first byte playing from it needs, so a stretch in the middle of the file plays on its own. The server holds the timeline 2 s before the stretch it plays in ends, or at a seek into a part not here yet, whatever the buffering setting, and releases it through the normal readiness gate once the bytes should keep ahead of playback. Only the stretch being written counts toward that rate. A room upload is steerable: the room tells the ingest where it plays or waits, and each chunk reply names the bytes the uploader sends next (that stretch's first gap, else on from the last chunk, else the earliest gap). The browser sizes its chunks to about two seconds of sending, so a seek redirects the upload within about that. Senders that download in order (web links, YouTube) refuse seeks past the arrived part instead. An MP4 movie index or Matroska cues can arrive ahead of the media bytes. Range reads serve covered bytes immediately and wait at gaps. Copying the picture during an upload requires verified segment boundaries with usable decode timestamps. If those are unavailable and the viewer needs a different audio codec, uburoom converts the video as well. A buffer that holds everything that has arrived counts as healthy. Waiting reads pause the conversion watchdog, and a stopped transfer fails open reads with the upload error.

YouTube delivery through the server can play supported indexed H.264/AAC streams while yt-dlp downloads them. Separate picture and audio tracks share the smaller arrived horizon. Original plays a finite HLS playlist with exact fragment byte ranges, and local conversion reads the same two tracks through the server bridge. The room and its late viewers keep those files until their playback ends. The merged cache file serves later loads and downloads. Unsupported streams can use the complete-file path, and Auto can fall back to embedding if initial preparation fails. Metadata extraction has a 30-second limit. A download times out after 30 seconds without byte progress.

Ongoing buffering recovers locally by default. With **Pause for everyone** enabled, the server freezes the timeline immediately on an accepted playing-to-buffering observation for the current stream. The already-playing tabs report fresh decoder readiness at the frozen position, then resume on a synchronized start. After the readiness deadline, the host can start with ready viewers or cancel the automatic resume. A manual pause takes precedence. Late joins, disconnected viewers, and terminal errors do not initiate a buffering pause. Missing clock confidence suppresses drift correction while preserving authoritative intent. Default speed correction uses a per-frame exponential moving average (alpha = 0.35) with a hybrid divergence policy (<=90 ms selects presentation error, 90-180 ms blends presentation and position, >180 ms falls back to position error); position error triggers hard seeks and opt-in Occasional jumps.

After a local hard seek in speed mode, the controller skips a repeat seek while the visible player supplies at least 250 ms of advancing frames close to the room target. It checks the frame evidence again on each decision. Ordinary seek diagnostics retain the first available frame callback and callbacks around 500 ms and one second, with the reported position, frame media time and issuing seek sequence.

A scheduled start can remain in the last room snapshot after playback has begun. If the room clock becomes unavailable, a player that already passed that start keeps playing its buffer. A new start still waits for a valid clock. Changing a local subtitle or reapplying a player setting cannot end reconnection, cancel the disconnect timer or refresh the age of the server snapshot.

For HLS VOD, a small measured delay before the first picture in segment zero can put two viewers at different frames even when their element clocks agree. The viewer retains up to 80 ms of this delay for the life of that HLS client, including after the first segment is evicted. Frame feedback, displayed time and room sync use the movie timeline. Decoder seeks and buffer operations use the corresponding media timestamps. Missing, partial, live and implausible anchors receive no adjustment.

Measure presented-frame skew, cadence, correction rate and dropped frames separately. Frame callbacks estimate compositor timing, not physical pixels/audio; sparse callbacks require explicit exclusion/coverage counts. Targets ≤50ms p95 / ≤100ms p99 remain unverified on real separated displays.

## Buffering and recovery

- Active viewers keep their clock exchanges, room, streams and commands during background [membership checks](accounts-and-access.md). A provider outage leaves the last confirmation in force until its 12-hour limit. A denial takes effect when the check finishes unless another rule admits the viewer. New logins require a positive answer.
- A dead Plex session is replaced only when under 15s of buffer remains, because replacing it discards that media. If the failed HLS segment buffers successfully on the same client and the playhead has usable media, cancel its deferred replacement. A different fragment or an obsolete client cannot prove recovery. Viewers are told only as the [design guide](design-guide.md#reuse-and-feedback) describes.
- Managed output targets 60s ahead/30s behind under a 64MiB encoded-data budget. Bitrate/segment/quota pressure reduces windows; this does not cap total browser/server RAM. Native caching remains browser-managed.
- Seek supersedes speculative work; partial audio/video pairs and late cancelled output cannot corrupt the new buffer. Preserve playable data during speculative failure.
- Keep finite transport retries, stream refresh and terminal errors. A fresh seek supersedes irrelevant retry delay. Recover paused playback to the shared position without restarting healthy viewers.
- After a fatal HLS network failure, the viewer waits for connectivity and checks that the room snapshot is at most three seconds old. On a quiet connection it explicitly requests a fresh snapshot before reloading. Failed refreshes and missing clock estimates use the same bounded retry budget. Replacing the viewer, room, stream or retry during that request prevents a stale restart.
- Same-tab reconnect may preserve personal choices briefly, but needs fresh authorization, epochs, grants and decoded readiness. Leave, close, new tab or changed media cannot inherit old consent.
- Account revocation/relink fences cached and in-flight credential work.
- Local WebM recovery trusts actual audio/video buffered ranges over its append ledger: it refills only missing chunks within a bounded retry count and bounds each append to its source window, so an out-of-order refill cannot damage the next chunk.
- A quality change between uburoom outputs of the same codec, audio and burned subtitle keeps the player: buffered chunks keep playing and the new stream takes over at a chunk boundary, dynamically scaled between 2 seconds (`MIN_SWITCH_MARGIN`) and 5 seconds (`SWITCH_MARGIN`) based on observed chunk arrival speed so the new chunk can arrive safely. Other changes reload the player.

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

Embedded PGS uses complete bounded windows (normally 15s behind / 60s ahead), with lookahead prefetch and immediate cancellation outside pending coverage. FFprobe first inspects timestamps across all streams; filtering that inspection to sparse subtitles can read far beyond a quiet interval. FFmpeg then copies only the known subtitle packet bytes, retaining source timestamps and subtracting the verified container origin. Packet timestamps and byte counts must match the inspection before coverage is accepted. Inspected intervals containing media packets but no PGS packets establish quiet coverage; empty or failed extraction does not. Compact records keep dense audio tracks within the inspection budget. Only packets for the selected stream are retained. Keyframe seeks can start FFmpeg earlier than FFprobe. Trim that extra preroll at the first inspected subtitle timestamp, then restore the same offset before validating the packet count, sizes and timestamps. HTTP byte ranges must work; neither FFmpeg limits nor a Range header alone proves efficient seeking on a particular source.

Embedded text windows use the same all-stream inspection. FFmpeg's output `-to` on a sparse text stream keeps demuxing every stream until that stream's next packet after the window, which on a 68Mbps remux read up to 733MB for a 20s window and ran past the 25s tool budget for a 60s one. FFmpeg therefore stops once a cue has arrived for every inspected packet starting inside the window (1ms rounding allowed); a missing cue fails the window instead of caching it, and an inspected interval without caption packets is quiet coverage without running FFmpeg. On that source this measured 1.7–2.2s per 20s window and 5.2–5.5s per 60s window, mostly the inspection read.

Subtitle extraction retains its two-job concurrency limit, 25s tool / 30s window budgets, and 16MiB per-window output/metadata limits. Window caches retain at most 16 entries / 16MiB per media and 128 entries globally, sharing the existing 96MiB completed-resource budget. Cache eviction releases completed bytes without invalidating active consumers; explicit media/authorization invalidation still cancels their jobs. A coalesced job ends only when its final consumer leaves or its shared media authority expires. Browser PGS keeps at most three windows within one 16MiB encoded-data budget covering retained windows, parser input, incoming assembly, replay and transfer reservations; conservative four-copy replay reservation limits retained input to 4MiB. It resets/replays chronological data and removes exact overlapping segments. When two individually valid windows cannot fit a combined replay, the browser keeps the current parser and the next encoded window within that budget. It waits for current coverage to end before replaying the new window so a caption that began before the overlap stays visible. This accounting includes the parser's encoded copy, not measured decoded WASM/GPU memory or total RAM. Missing bitmap initialization permits a bounded 60s lookback retry, followed by truthful failure and the existing explicit Plex burn-in choice. Other subtitle formats retain their existing delivery paths.

Personal browser preferences retain subtitle language/mode, not audio language or subtitle timing.

Full multichannel/lossless/Atmos guarantees and efficient audio-only conversion remain unfinished. Subtitle rendering verification and [third-party attribution](third-party.md) are tracked separately.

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

Split-file item timelines, version selection, chapters/markers/extras and broader Plex parity remain planned. Queue continuation and durable rooms are governed by [rooms and queues](rooms-and-queues.md); do not build a parallel advance path. Personal Plex reporting is documented in [Plex reporting](archive/plex-reporting-investigation.md).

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

Direct delivery makes uburoom the access and timeline coordinator while Plex streams media directly to each browser for Original files and HLS playback. See [Direct Plex verification](testing.md#direct-plex-hls).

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
- Give each viewer its own temporary delegation, pinned HTTPS origin, and output session ID. Never use another viewer's or configured owner's fallback credential to bypass rejection.
- The retained initial playlist uses absolute Plex resources. Nested playlists and segments are restricted to the pinned `/video/:/transcode/universal/session/<id>/` layout; reject foreign origins, redirects, and uncontrolled query parameters. Do not forward uburoom cookies.
- Keep temporary credentials out of shared producer objects, room state, persistence, and diagnostics. Delegation retains upstream account scope and cannot enforce immediate room revocation; see [operator implications](self-hosting.md#direct-plex-delivery).

### Timestamp and recovery contract

The browser reads segment zero directly from Plex to establish source-to-media timestamp mapping before joining the room position. Equal playback clocks do not prove equal pictures; nearby-anchor replacement requires picture-level evidence across discontinuities.

Direct failures replace only the affected viewer's route, preserving position, pause intent, quality, and tracks. Retire superseded work and keep other viewers running. Unsupported decoding is a separate decision; proxying identical bytes cannot fix decoder rejection.

Under direct HLS, manifest, playlist, and fragment loads all enforce single-attempt deadlines: a five-second first-byte deadline and an eight-second total load deadline (`maxTimeToFirstByteMs: 5000, maxLoadTimeMs: 8000, timeoutRetry: null, errorRetry: null`). LAN viewers use authenticated Plex LAN-origin discovery or an explicit override; external viewers use the public origin. See [configuration](self-hosting.md#direct-plex-delivery).

### Verification

Instrument the server boundary: successful direct playback must decode with **zero server video/audio requests**, including failed warm-up or range probes. Record control traffic and deliberate proxy recovery separately. Check credential, origin, and session fencing, revocation after awaits, cancellation, capacity, and last-reference cleanup. Browser verification requires decoded picture and audio through late/paused joins, seeks, track/quality replacement, and CORS/auth failures.
