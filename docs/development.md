# Development

For maintainer releases, see the [release runbook](releases.md#release-runbook) for Windows packaging, Docker publication, and verification.

Use a local checkout, Node 22.13.0+ and the committed lockfile. Ordinary development needs no frontend build step.

## Direct file transport

uburoom and WatchNight share [the room coordinator](../shared/direct-room.mjs), [WebRTC transport](../shared/direct-file.mjs) and [temporary block cache](../shared/direct-cache.mjs). In uburoom, live room sockets carry signaling. Only the browsers exchange file bytes.

The embedding app must obtain explicit consent per file, authorize both live sockets for the room, forward only targeted host-candidate offers and answers, and revoke shares immediately when sharing stops or viewers leave. Each peer connection can carry multiple authorized files from the same sender: playback demand reads preempt active lookahead and bounded 1-at-a-time queue preloading. Received 256 KiB blocks are kept in bounded RAM and origin-private IndexedDB (never Downloads), tracked by exact unique bytes, scoped to the room session and file identity, and purged on revocation, removal or room leave. Treat network addresses and authorized file access as disclosed to connected peers.

## Local setup

```sh
npm ci
# Generate development TLS certificates (cross-platform Node or PowerShell):
node scripts/new-dev-cert.js
# Or on Windows PowerShell: .\scripts\new-dev-cert.ps1 -DnsNames @('localhost')
node scripts/watch-demo.js --accounts
```

The certificate script refuses to overwrite an existing keypair. Demo accounts/media are disposable and do not load production credentials. Normal startup uses private YAML; see [self-hosting](self-hosting.md). Keep generated artifacts, state and secrets out of Git.

## Local demo

Requires Node **22.13.0+** and npm. In PowerShell:

```powershell
npm ci
.\scripts\new-dev-cert.ps1 -DnsNames @('localhost')
node scripts/watch-demo.js --accounts
```

Open `https://localhost:6768/watch?demo=host` and `https://localhost:6768/watch?demo=guest` in separate browsers or profiles. Accept the local development certificate exception, create or join a room, and try shared playback controls. The demo uses disposable accounts and synthetic media, with no Plex or Discord credentials.

## Browser client

The watch page is one ES module graph from `web/watch.js` (`web/package.json` marks `web/` as modules; the server and tests `require` the ones they share). The entry builds the page bootstrap, the scheduler (`web/watch/scheduler.js`, one 250 ms tick for all periodic work), the time base (`web/watch/time.js`: room clock, monotonic and wall time and timers; use the mapped room clock for playback deadlines and monotonic time for elapsed intervals. Account and watch-night displays may read local wall time directly) and mounts each module in `web/watch/` with `mount(host, deps)`. A module returns the functions other modules call through `deps`; state that more than one module needs lives in `web/watch/store.js`, by area. `shared/` modules are imported directly from `/shared/…`. `theme.js` and `watch-layout.js` stay classic scripts because they run before first paint. `tests/helpers/watch-module.js` mounts one module in Node with stand-in elements, for existing logic tests. Keep new state decisions in pure functions. Verify focus, drafts, scrolling and playback with the room UI and library runners in Chrome and Firefox.

Styles live in `web/styles/`, one stylesheet per component, each named after and owned by the module that mounts the component, inside cascade layers declared in `tokens.css`: `vendor` (OverlayScrollbars and its theme), `tokens`, `base`, `components`, `layout`, `exceptions`. Style by class; IDs are script hooks (a few rules that win by ID specificity still use them). Overrides that must beat every component go in `exceptions.css`, not `!important`. The phone layout has one breakpoint (`web/watch/breakpoints.js`): `web/watch/layout.js` keeps the result in the store and mirrors it to `body[data-layout]`, which stylesheets and scripts both read (it stays `phone` while fullscreen lasts). Popovers, the player settings menu, the timeline tooltip and the viewer card are placed by script, which measures and sets only `--x`/`--y` (and the menu's `--menu-height`); the stylesheet applies them. CSS anchor positioning can replace that measuring once it is dependable in Firefox. Pages other than the watch page load `styles/all.css`.

### First paint and startup

Both uburoom and WatchNight use [watch-startup.js](../web/watch-startup.js). Each page creates one coordinator. The initial HTML and early layout script reserve space and select the route before modules run. The coordinator adopts an expected room, then hands that attempt to the join that renders the first snapshot. The shell, room, first queue pages and Media can become usable independently. A room can play while artwork is still loading.

For a new component, register work on the region whose layout depends on it. Use `region.wait(key, promise)` with a promise that includes rendering the result or handling its error. For event-driven work, acquire `const release = region.hold(key)` before starting and release it on completion or abort. A newer registration under the same key supersedes an older one. Keep the component's own abort and identity checks before writing data to the DOM.

If the component can appear independently, start a region with `deps.startup.begin(name)`. Call `region.ready()` once the essential state or its error view is rendered. Optional work can have a bounded wait and one final preparation pass, as in Media. Cancel the attempt on navigation. Only initial reads participate. A background refresh should update existing nodes and preserve focus and scrolling. Use `startup.whenReady()` for consumers that need the whole initial view. Never wait on that promise from a participating region.

## Installable app and offline

Each server indexes the actual files under `web/` and `shared/` once. The public allowlist still applies. The offline manifest and HTTP validators use the same content digests. Restart after editing files so a running build never mixes revisions.

Docker and the Windows standalone packager run `node server/http/prepare-static.js` in the staged application after installing dependencies. It writes gzip and Brotli variants under `static-variants/`, outside the public directories. A missing or damaged variant falls back to the source checkout path. The server checks the validator first, then shares asynchronous compression work for the requested encoding, with at most two jobs running at once. Raw files and encoded responses share a 32 MiB byte budget per instance. The budget excludes in-flight jobs and metadata. Personal watch pages, API responses and media streams bypass this store.

`server/http/app-shell.js` serves the web app manifest and the service worker (`/service-worker.js`: the build line it prepends, then `web/service-worker.js`). The worker keeps a fixed list of files: every web/ and shared/ file the watch page can load (UbuPlayer, its worker and worklet, libav and the subtitle vendor files included) and the offline shell (`/offline`, the watch page with no one's data in it). Nothing outside that list is touched, so API, sign-in, socket and media (Range) responses are never stored. The cache name is the app version and a hash of the commit and every source file, so any change to the code replaces the whole set; a new worker takes over at once and deletes older caches. Watch pages carry the build name in `Uburoom-Build`; a page from a newer server than the worker loads its files from the network until the update lands. Pages load from the network first and get the offline shell only when the server can't be reached (or a proxy answers 502–504).

The catalog seen while browsing is kept in IndexedDB by `web/watch/offline-catalog.js` (library reads and pictures, one account at a time, 64 MB with least-recently-used cleanup; cleared on sign-out, lost admission or another account signing in). A request always goes to the server first. Only an HTTP request that can't reach the server counts as offline; a room connection that is still opening does not.

Service workers need a secure context the browser trusts, so the self-signed demo certificate won't do. For rendered checks, put a small plain-HTTP proxy on `http://localhost` (a secure context) in front of the demo, and drive it with `scripts/lib/playback-browser.js`; stopping the proxy stands in for an unreachable server. The demo resets its accounts when restarted, so sign in again after a restart.

## Tests

Follow the [lean testing rules](../AGENTS.md#testing). Extend existing meaningful scenarios; do not recreate retired tests referenced in old logs.

| Need | Command |
| --- | --- |
| Format / check formatting | `npm run format` / `npm run format:check` |
| Lint (unused bindings, undeclared globals) | `npm run lint` |
| Type check (`// @ts-check` files in `server/` and `shared/`, no emit) | `npm run typecheck` |
| All of the above plus the Node suite | `npm run check` |
| Focused regression | `node --test tests/<relevant-file>.test.js` |
| Installation diagnostics / doctor | `npm run doctor` / `node scripts/doctor.js` |
| Node suite | `npm test` |
| Full pass/fail/skip output | `npm run test:full` |
| Decoded video/audio baseline | `npm run test:playback` |
| Playback switching, opt-in (about 5 minutes a browser; fails cases above the gapless bar, which ordinary reload switches do not yet meet) | `npm run test:playback -- --switching=on` (set `CHROMIUM_BINARY` and `FIREFOX_BINARY` to copies to avoid applying a pending browser update) |
| Download a movie, reopen offline, seek and reconnect in Chrome and Firefox | `node scripts/room-upload-smoke.js --offline` |
| Two-viewer seek during upload and again after verification | `npm run smoke:uploads -- --arriving-seek` (append `--firefox` for Firefox) |
| Drop upload speed after seek release and check coordinated recovery | `npm run smoke:uploads -- --rate-drop` (append `--firefox` for Firefox) |
| Converter with real FFmpeg (CPU, about 30 s) | `npm run test:ffmpeg` |
| QSV AV1 on a compatible GPU (PowerShell, opt in for this invocation) | `$env:UBUROOM_TEST_QSV='1'` then `node --test --test-name-pattern=QSV tests/ffmpeg/converter.test.js` then `Remove-Item Env:\UBUROOM_TEST_QSV` |
| NVENC AV1 on a compatible GPU (PowerShell, opt in for this invocation) | `$env:UBUROOM_TEST_NVENC='1'` then `node --test --test-name-pattern=NVENC tests/ffmpeg/converter.test.js` then `Remove-Item Env:\UBUROOM_TEST_NVENC` |
| UI smoke before a deploy (Chrome and Firefox) | `npm run smoke` (`node scripts/smoke.js`; `-- --browsers=chrome` for one browser, `-- --sequential` for one runner at a time with live output) |
| Room lifecycle/permissions and queue controls | `node scripts/room-ui-smoke.js --browsers=chrome,firefox` |
| Quick first playback and same-tab reconnect in Chrome and Firefox | `node scripts/room-ui-smoke.js --playback-only` |
| Library browsing | `node scripts/plex-library-smoke.js` (Chrome and Firefox; `--browsers=` to choose) |

`tests/room-scenarios.test.js` replays controlled-clock multi-viewer room scenarios (`tests/helpers/room-scenarios/`) against a real fixture server over real sockets. Only `protocol.js` there knows the wire format.

## Windows installer smoke

From a clean Windows 11 VM, sign in to the desktop as a standard user and open a regular PowerShell window in the checkout. Have Edge and the already-built installer available in the VM. The smoke uses Node and its dependencies from the installed payload.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows-installer-smoke.ps1 -Installer 'C:\path\uburoom-0.7.0-g1be174d-setup.exe' -ExpectedSha256 3a8598265c4873b020ebec0e7873a4e99d957bccb32cc0ac5e5e908eab007f72 -ExpectedCommit 1be174d639b9da06709056047065e6c45d56d688
```

The command returns exit code 0 for pass and 1 for a failed check. It prints the evidence directory and writes a new run under `%LOCALAPPDATA%\uburoom-smoke-evidence` by default. Use `-EvidenceDirectory` to choose the parent directory. Each run saves `result.json`, the installer log, the installed build manifest, setup screenshots and playback evidence. After a failure, use the result’s stage, the installer log or the browser failure screenshot and text to locate the failing step. Use a fresh profile or revert your VM snapshot for a new install run.

The smoke uses the packaged launcher’s configuration to start the installed server. The wizard uses a disposable local account and a folder of bundled media. The test picks **This computer only** and runs headless Edge with a disposable browser profile for loopback HTTPS. To expose the **Sync test video** card, it temporarily adds the fixture operator to `rooms.admin_identities` and turns on uburoom’s room Admin mode. The command restores the generated config and stops the fixture server on exit. The Windows account remains a standard user throughout.

In VirtualBox VMs where multi-vCPU clock drift triggers a Node/libuv clock assertion, pin the guest PowerShell/Node process to 1 vCPU while keeping `msedge.exe` and `ffmpeg.exe` on all vCPUs so initial video buffering does not trip the room readiness gate. When testing an in-place installer upgrade over a running tray, wait for `update-recovery.json` and `update-owner.lock` to clear before polling `/health` (Inno Setup launches `update-windows.js bootstrap` asynchronously), and capture fixture stderr.

Run the [Edge history check](testing.md#manual-edge-backforward-check) separately.

## Evidence folder

Scripts that write screenshots, generated media or reports put them outside the repository, in `../uburoom-evidence/artifacts/` (set `UBUROOM_EVIDENCE` to use another folder; see `scripts/lib/evidence.js`). The transcode benchmark lives beside it in `../uburoom-evidence/transcode-benchmark/` with its own README and tests; it reads this checkout's code and configuration.

## Rendered checks

Run on request; not part of `npm test` or a pass/fail gate. Fixture accounts and media only.

| Need | Command |
| --- | --- |
| Screenshot set: fixed surfaces × dark/light × 390/820/1360 px, Chrome and Firefox, into `ui-capture/<date>-<revision>/` in the evidence folder | `npm run ui:capture` (`-- --browsers=chrome --surfaces=lobby,gallery --out=<folder>`) |
| Shared-control gallery from the shipped helpers and stylesheets | `/__dev/gallery` on a demo server (`node scripts/watch-demo.js --accounts`); 404 otherwise |

Captures switch theme through the appearance toggle and freeze motion, overlay scrollbars, the invite URL and room times in the capture context only; `manifest.json` lists what is hidden.

Use both Chrome and Firefox for relevant browser checks. TLS, browser binaries and FFmpeg/FFprobe may be required. Missing prerequisites or unexpected skips are not a clean pass. Fixtures establish isolated behavior, not real Plex/Activity/device support.

## Targeted media tools

Use `scripts/playback-recovery.js` (`--case=grant` or `--case=viewer-disconnect`) only for its corresponding investigation. `npm run build:player` rebuilds vendored player/subtitle bundles.

**Kept diagnostics.** With `diagnostics.enabled` (on by default), the server writes one JSON Lines file per local day to `diagnostics/` in the data folder. Each line is a server log line at info or above (`source: "server"`) or a viewer's player row (`source: "viewer"`, with room, viewer name and title). A server row tagged `EventLoop` records when a 50 ms timer runs at least 100 ms late. `delayMs` is the excess wait measured with the monotonic clock. The timestamp marks recovery. Compare it with viewer stalls across rooms. CPU contention and system sleep can also delay the timer. Players upload every 30 seconds and on page close through `POST /api/watch/diagnostics`, outside the room command path. `shared/playback-diagnostics.mjs` holds the one field allowlist that the browser and server both apply, so player rows never carry links, sign-in details or error text. `diagnostics.keep_days` and `diagnostics.max_mb` bound the folder; the oldest days go first, and today's file stops growing at the limit. Player settings → Technical details → Copy diagnostic report gives the same rows for one viewer when a server is not keeping them. A host's report also has `sync-spread` rows (the room's viewer spread, at most one a minute), and the server logs a `Sync` line with the spread every 10 minutes of samples and when the video changes.

The upload response’s `kept` count acknowledges rows the recorder accepted before its asynchronous disk flush. When a batch needs room, the recorder removes the oldest eligible archives until the batch fits. It preserves the current day and the daily file that the batch will extend.

**Running FFmpeg by hand.** To test or time a conversion outside the server, start from the arguments `server/av1.js` builds (capture them from `AV1` with a stub executor) rather than retyping them:

- Put `-t` after `-i`, on every output. Before `-i`, with D3D11VA decode, libplacebo and `av1_qsv`, FFmpeg can stall indefinitely with no error. After `-i`, a single `-t` limits only the first output; with several outputs the rest run to the end of the source.
- An output `-to` does not bound reading for a sparse subtitle stream: FFmpeg demuxes every stream until that stream's next packet after the end. An input `-to` with `-copyts` did not stop reading at all. Bound subtitle reads by an all-stream ffprobe `-read_intervals` inspection, as `server/subtitle-resources.js` does.
- Keep `-pix_fmt nv12 -flags +global_header` for `av1_qsv` into WebM, as `encoderArgs` does.
- One conversion process can serve several qualities of the same source. Video goes through the segment muxer (`-f segment -segment_time 6 -reset_timestamps 1`) with `-force_key_frames expr:gte(t,n_forced*6)` and either `-forced_idr 1` for `av1_qsv` or `-forced-idr 1` for `av1_nvenc`, so every 6-second segment starts with a key frame and carries its own codec header. A segment is complete once the next one opens. The same process copies the chosen audio streams out as Matroska on stdout (`-c:a copy -output_ts_offset <seek + container start time>`), and one decoder per audio choice turns that into 48 kHz stereo floats in memory, so the source is read once. Each chunk then gets its own short Opus encode from its window of those samples, streamed from stdout (live Opus needs no seekable file). The decoder pads with silence where the copy has no sound yet. A seek copies sound from the keyframe before the seek point, so the process's first chunk takes decoded sound only when the copy began at least 0.5 s before its lead (read from the copy's first Matroska blocks), or at the file's start. Otherwise that chunk, silence, and any chunk the process stopped before supplying still read the source in a process of their own. To time a run by hand, add `-t` after each video output's `-map`.
- NVENC needs the hyphenated option. With the underscore, 24 fps AV1 can cut on the 180-frame GOP every 7.5 seconds. The opt-in test decodes each segment on its own at 24, 24000/1001 and 30 fps and checks burned cues through a seek and a text-window restart.
- For AV1 burns of one embedded text track on QSV or NVENC, FFprobe inspects packets across all streams, including a 15-second lookback. FFmpeg extracts timed ASS through the last expected event. This adds an inspection read for dense text but bounds sparse reads. A verified empty window can skip the overlay. A failed read or missing cue must fail the request. Each 30-second run decodes and tone maps once, renders text at each output size, then splits for bitrate and audio choices. External and bitmap subtitles keep separate runs.
- Cap each test process with a timeout, so a stalled run cannot hold the GPU for the runs after it.
- Expected noise, not failures: ffprobe prints `Error parsing Opus packet header` for every converted chunk's audio, and Intel's runtime prints `TEELIB … SendIOCTL` lines when QSV sessions start together.
- Found on Windows with an Intel Arc A380 (driver 32.0.101.6647, FFmpeg build of July 2025): D3D11-to-Vulkan and Vulkan-to-QSV frame mapping are not implemented, and Vulkan decode fails to start for 10-bit HEVC, so HDR frames cross to libplacebo through system memory. `av1_qsv` rejects QVBR; `-b:v` equal to `-maxrate` selects CBR, and a lower `-b:v` selects VBR. `vpp_qsv` tonemapping crushes shadows, while its scaling matches libplacebo (SSIM 0.99). Recheck these after a driver or FFmpeg update. With driver 32.0.101.9175 and FFmpeg 9.0.2, Vulkan HEVC decode crashes instead, and the driver has no Vulkan video encode, so `av1_vulkan` cannot open.
- Found on Windows with an RTX 4090 (FFmpeg 2024-08 and 9.0.2): CUDA frames cannot be mapped or copied into Vulkan, but Vulkan decode works. The NVENC HDR route decodes on Vulkan, tonemaps with libplacebo, copies to CUDA (`hwupload=derive_device=cuda`), scales smaller qualities with `scale_cuda` and gives NVENC the CUDA frames: five qualities ran at 10.5x real time, against 7x through CUDA decode and system memory, with the same picture (SSIM 0.995). When Vulkan setup fails, FFmpeg decodes on the CPU without an error, so the route watches for `Failed setup for format vulkan` and steps down. From FFmpeg 8, encoders negotiate colour tags: GPU frames still tagged BT.2020 cannot reach an encoder told `-colorspace bt709`, which is why every HDR route ends in libplacebo's BT.709 output.
- Converted sound must join without a click. Each chunk's sound is its own Opus encode, starting `AUDIO_LEAD` early, and the player keeps it from exactly its boundary (Chrome and Firefox trim audio to the append window sample-exactly; a 2 ms early margin overlapped the previous chunk and clicked). Matroska stores audio packet times in whole milliseconds, so separately seeking processes placed samples up to a millisecond apart. Each process snaps its first decoded frame onto the stream's frame grid, anchored at the stream's first packet (from the probe's first half second), counts samples from there and pads or trims to the chunk's sample (`PAD`), so every process, the run's decoder included, lays sound on one timeline. Grids: AAC 1024, AC-3 1536, E-AC-3 256, MP3 576, MP2 1152, DTS 256 (512 at 96 kHz); a grid only needs every frame to be a whole number of steps and half a step wider than the timestamp error. Decoders drop encoder delay from the first packet they decode, after a seek as well as at the start (AC-3 and E-AC-3 1280 of 1536 samples, MP3 47 of 1152), so for these codecs the first frame's end is snapped, not its start. FLAC and PCM snap their first frame's start on its own size, when the probe's packets are all of one size. TrueHD's access units are 40 samples, but its sound starts at a major sync, so its grid is the major sync interval (Blu-ray: 128 units, 5120 samples, after a first interval of any length; FFmpeg's encoder: 16), counted in units from the first packet rather than from the second sync's rounded time. FFmpeg's TrueHD decoder makes one frame too many when it opens: at the stream's start it delays everything by one access unit, and after a seek it comes from the cluster's first packet, 50 ms ahead of the first major sync on a UHD remux, so counting samples across the gap misplaced everything. The commands drop that frame and anything before the first frame at the stream's start or on the grid (`aselect`). The AC-3 and E-AC-3 decoders dither from a generator seeded when they open, so they run with `-cons_noisegen 1`; FFmpeg's AAC decoder fills noise-substituted bands from its own generator, leaving differences around 1e-5 (-100 dB) between processes. `asetpts` truncates its result, so the expression rounds it. Checked offline against one continuous decode, for chunk reads at every boundary and runs from several seeks: maximum difference 0 (AAC: placement exact, with its noise difference) on DTS (`sync-tone.mkv`), DTS-HD MA with a 0.042 s start time, AC-3 and E-AC-3 with `initial_padding`, AAC in Matroska and in MP4 with an edit list, MP3, TrueHD (synthetic and a UHD Blu-ray remux), FLAC and PCM, and sound starting 1.5 s and 7.5 s after the picture. Not snapped, so a join between processes can still be off by up to a millisecond: Vorbis, Opus, ALAC and other codecs without a grid; TrueHD with uneven major syncs or several access units per packet; FLAC and PCM with packets of several sizes. AAC-LD and ELD (480 or 512-sample frames) do not fit AAC's grid and are not handled. A stream whose first packet is later than the probe's first half second is snapped on a grid from zero (codecs with a fixed grid) or not at all (TrueHD, FLAC, PCM). The copy's times must add back both the seek point and the file's start time; leaving out a 0.042 s start time put DTS-HD MA four frames early. One continuous Opus stream cut into WebM segments does not work: browsers treat every segment as a new stream, reset the decoder and drop the encoder delay again. Check with a steady tone, not speech or music.

For UI work, consult the relevant [design guide](design-guide.md) sections and [approved screen behavior](ui-behavior.md) before changing an established interaction. Record results and limitations in [testing](testing.md); historical scripts/counts are not current instructions. Real-provider tests and production changes require separate authorization.

## P1/P2/P13 live two-viewer continuity check

Run only with owner-approved test media, consenting accounts and a known installed revision. This is a **manual real-provider acceptance procedure**, not an automated smoke runner or a replacement for isolated fixture tests. Do not restart or reconfigure production, change another account's Plex state or revoke provider access as a test without separate explicit authorization.

**Record before testing:** installed commit SHA; Node/Plex versions; exact Chrome and Firefox or Discord versions and hardware-acceleration settings; separate Plex viewer account identities (use anonymized labels in published notes); host/device/network; media/container/codecs; quality and direct/proxy/local route for each viewer. Use the existing browser playback diagnostics export, a wall-clock incident log and read-only Plex transcode/process observations. Never upload URLs, tokens, cookies or personal watch history.

1. **Clean baseline (P1/P2, aim for two hours):** Open one saved room on two real viewers with the same title and known-good 720p/4Mbps delivery. Observe uninterrupted picture, dialogue, caption expectations, clock/presentation behavior, dropped frames, unexplained stream replacement, memory/process growth and individual stalls. Do not inject failures during this baseline; report each browser separately, including recording gaps.
2. **Continuity exercise (P1/P2, separate short run):** With both viewers playing, have only viewer B select a different offered quality. Verify A continues normally and B resumes at the shared position with their own tracks. Have B leave/rejoin. If testing a host departure, assign an authorized surviving host first; otherwise the documented host-presence pause is expected. Inspect read-only Plex sessions before and after the final viewer leaves; unrelated jobs must remain untouched.
3. **Queue exercise (P13):** Queue three short authorized items as distinct occurrences. Let A reach its natural end, observe one cancellable ten-second countdown and exactly one next item starting for both viewers. During the next countdown, cancel it once and confirm the queue/current item are not consumed. Resume or explicitly choose the next video under normal room permissions; confirm the final natural end clears active playback and owned resources. Do not interpret an explicit endpoint seek as watched-time credit.
4. **Retained-state exercise (P13):** Pause partway through an item, close the room using its supported UI, then reopen with authorized viewers. Confirm saved item, position and queue order, plus fresh admission/readiness rather than resurrected live streams or consent. A process restart/crash test is **not** part of this procedure without separate restart approval.
5. **Failure and cleanup (P1/P2/P13):** In an isolated test environment only, repeat a brief single-viewer connection loss while the other remains online. Check that the healthy viewer is not interrupted, the returning viewer gets a fresh authorized stream, and final departure releases only owned Plex/FFmpeg work. Avoid altering live Plex credentials, deleting media or disrupting unrelated jobs.

**Pass/fail reporting:** For each stage record A (source/code review), B (isolated regression), C (actual provider/device), D (human picture/audio acceptance) separately. Report deviations, timestamps, client-specific diagnostics, expected-versus-actual room/queue state, Plex output count and cleanup; a missing diagnostic trace is **not verified**, not a pass. Put dated, scoped outcomes and open items in [testing](testing.md), not this procedure. If the clean baseline stalls, keep that as an observed event and examine network/browser/Plex data before assigning root cause.
