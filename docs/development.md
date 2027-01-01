# Development

[All guides](README.md) · [Product contract](../SPEC.md) · [Contributor rules](../AGENTS.md) · [Open checks](testing.md)

Use a source checkout. The portable ZIP omits the tests and some repository files. For Windows packaging and Docker publication, see the [release runbook](releases.md#release-runbook).

## Local setup

Install Node.js 22.13.0 or newer. Run these commands from the checkout root. The browser loads the checked-in modules directly.

```sh
npm ci
node scripts/new-dev-cert.js --if-missing
```

`npm ci` installs the locked dependencies. The certificate script preserves existing keys in `certs/`. Keep state, secrets and generated artifacts out of Git. Normal server startup uses [private YAML](self-hosting.md#configuring-by-hand).

## Local demo

After [local setup](#local-setup), start the [fixture server](../scripts/watch-demo.js) with disposable accounts and simulated Plex and Discord providers. This mode needs no private configuration.

```sh
node scripts/watch-demo.js --accounts
```

1. Open `https://localhost:6768/?demo=host` and `https://localhost:6768/?demo=guest` in separate browsers or profiles. Accept the local development certificate exception for the demo.
2. Join the same room. As host, open **Account**, enable **Admin mode**, then choose **Sync test video** on the Media home screen. Pause and resume to check both players.
3. Stop with Ctrl+C. Restart after edits to `web/` or `shared/` and sign in again. The demo resets identities at shutdown.

## Refresh the guide screenshots

The README and guides use local files in [docs/images](images/). With a sibling checkout of [uburoom-site](https://github.com/radbot44/uburoom-site#refresh-the-screenshots), run its capture script with `--guides` to refresh both sets from this checkout. The site README lists the film and poster inputs. Check the WebPs against the guide text and review the two SVG diagrams separately. The Windows packager includes tracked files, so include new images with the documentation changes.

## Where to start

- **Server and shared logic.** Start at [server assembly](../server/app.js). Check the [access contract](accounts-and-access.md#authorization-contract), [room protocol](wire-protocol.md) or [sync core](sync-core.md) for the boundary you’re changing.
- **Browser.** Read [shared design rules](design-guide.md) and the relevant [approved screen behavior](ui-behavior.md), then check the [client architecture](#browser-client) and [rendered checks](#rendered-checks).
- **Media.** Start with [playback reliability](playback-reliability.md), [direct files](#direct-file-transport) or [diagnostics and FFmpeg](#targeted-media-tools).

## Tests

Follow the [testing rules](../AGENTS.md#verification-and-repository-hygiene). Start with the affected test file. Extend an existing scenario when possible. Use the full suite for broad regression or release claims. Record exact commands, failures, skips and remaining checks in [testing](testing.md). Missing prerequisites and unexpected skips leave the result unverified.

| Need | Command |
| --- | --- |
| Focused regression | `node --test tests/<relevant-file>.test.js` |
| Node suite or detailed results | `npm test` or `npm run test:full` |
| Check formatting or apply formatting | `npm run format:check` or `npm run format` |
| Lint (unused bindings, undeclared globals) | `npm run lint` |
| Type check opted-in server, shared and browser files without emitting code | `npm run typecheck` |
| Format check, lint, type check and Node suite | `npm run check` |
| Installation diagnostics / doctor | `npm run doctor` / `node scripts/doctor.js` |
| Clock and drift simulation with a synthetic network and player | `npm run sync:bench` (optional `-- --seed=42`) |

`tests/room-scenarios.test.js` replays controlled-clock multi-viewer room scenarios (`tests/helpers/room-scenarios/`) against a real fixture server over real sockets. Only `protocol.js` there knows the wire format.

### Browsers and media

Use isolated accounts and media. Have TLS, Chrome, Firefox and FFmpeg with FFprobe available as needed. Check focus, scrolling, drafts and playback in both browsers. A fixture pass establishes isolated behavior. Real providers and production changes need separate authorization.

| Need | Command |
| --- | --- |
| Room and Plex library smoke in Chrome and Firefox | `npm run smoke` (`node scripts/smoke.js`). Append `-- --browsers=chrome` for Chrome or `-- --sequential` for one runner at a time with live output. |
| Room lifecycle/permissions and queue controls | `node scripts/room-ui-smoke.js --browsers=chrome,firefox` |
| Quick first playback and same-tab reconnect in Chrome and Firefox | `node scripts/room-ui-smoke.js --playback-only` |
| Library browsing in both browsers | `node scripts/plex-library-smoke.js` (choose with `--browsers=`) |
| Decoded video/audio baseline | `npm run test:playback` |
| Playback switching, about five minutes per browser. Ordinary reload switches can fail the gapless threshold. | `npm run test:playback -- --switching=on` (set `CHROMIUM_BINARY` and `FIREFOX_BINARY` to copies to avoid applying a pending browser update) |
| Download a movie, reopen offline, seek and reconnect in Chrome and Firefox | `node scripts/room-upload-smoke.js --offline` |
| Two-viewer seek during upload and again after verification | `npm run smoke:uploads -- --arriving-seek` (append `--firefox` for Firefox) |
| Drop upload speed after seek release and check coordinated recovery | `npm run smoke:uploads -- --rate-drop` (append `--firefox` for Firefox) |
| Converter with real FFmpeg (CPU, about 30 s) | `npm run test:ffmpeg` |
| QSV AV1 on a compatible GPU (PowerShell, opt in for this invocation) | `$env:UBUROOM_TEST_QSV='1'` then `node --test --test-name-pattern=QSV tests/ffmpeg/converter.test.js` then `Remove-Item Env:\UBUROOM_TEST_QSV` |
| NVENC AV1 on a compatible GPU (PowerShell, opt in for this invocation) | `$env:UBUROOM_TEST_NVENC='1'` then `node --test --test-name-pattern=NVENC tests/ffmpeg/converter.test.js` then `Remove-Item Env:\UBUROOM_TEST_NVENC` |

## Evidence folder

Scripts write screenshots, generated media and reports to `../uburoom-evidence/artifacts/` by default. Set `UBUROOM_EVIDENCE` to override [the path](../scripts/lib/evidence.js). The separate `../uburoom-evidence/transcode-benchmark/` has its own README and tests and reads this checkout’s code and configuration.

## Rendered checks

These optional checks run separately from `npm test`. Use fixtures only.

| Need | Command |
| --- | --- |
| Dark and light screenshots at 390, 820 and 1360 px in Chrome and Firefox, under `ui-capture/<date>-<revision>/` in the evidence folder | `npm run ui:capture` (`-- --browsers=chrome --surfaces=lobby,gallery --out=<folder>`) |
| Shared controls with the shipped helpers and styles | `/__dev/gallery` on the [demo server](#local-demo) (404 otherwise) |

Captures switch theme through the appearance toggle and freeze motion, overlay scrollbars, the invite URL and room times in the capture context only; `manifest.json` lists what is hidden.

## Browser client

[The watch entry point](../web/watch.js) mounts browser ES modules with `mount(host, deps)`. Each returns functions for other modules to call through `deps`. Put shared state in `web/watch/store.js` and new decisions in pure functions. The browser loads shared modules from `/shared/…`. Only early scripts such as `theme.js` and `watch-layout.js` need to run before first paint.

[The scheduler](../web/watch/scheduler.js) ticks every 250 ms. Use [the mapped room clock](../web/watch/time.js) for playback deadlines, monotonic time for elapsed intervals and local wall time for calendar displays.

- **Styles.** Keep styles with their component in `web/styles/`. `tokens.css` declares the cascade order `vendor` (OverlayScrollbars and its theme), `tokens`, `base`, `components`, `layout`, `exceptions`. Style by class. IDs serve as script hooks, with a few legacy specificity exceptions. Put cross-component overrides in `exceptions.css`. Avoid `!important`. Other pages load `styles/all.css`.
- **Phone layout.** [Layout](../web/watch/layout.js) tracks the [single breakpoint](../web/watch/breakpoints.js) in the store and mirrors it to `body[data-layout]`. Both scripts and styles read it. The phone layout survives fullscreen rotation.
- **Positioning.** For popovers, player settings, the timeline tooltip and viewer cards, scripts measure and set `--x` and `--y` plus `--menu-height` for the menu. Styles apply them. Revisit CSS anchor positioning when it works reliably in Firefox.

### First paint and startup

Both uburoom and WatchNight use [watch-startup.js](../web/watch-startup.js). Each page creates one coordinator. The initial HTML and early layout script reserve space and select the route before modules run. The coordinator adopts an expected room, then hands that attempt to the join that renders the first snapshot. The shell, room, first queue pages and Media can become usable independently. A room can play while artwork is still loading.

For a new component, register work on the region whose layout depends on it. Use `region.wait(key, promise)` with a promise that includes rendering the result or handling its error. For event-driven work, acquire `const release = region.hold(key)` before starting and release it on completion or abort. A newer registration under the same key supersedes an older one. Keep the component's own abort and identity checks before writing data to the DOM.

If the component can appear independently, start a region with `deps.startup.begin(name)`. Call `region.ready()` once the essential state or its error view is rendered. Optional work can have a bounded wait and one final preparation pass, as in Media. Cancel the attempt on navigation. Only initial reads participate. A background refresh should update existing nodes and preserve focus and scrolling. Use `startup.whenReady()` for consumers that need the whole initial view. Never wait on that promise from a participating region.

## Installable app and offline

- **Static assets.** The server indexes `web/` and `shared/` once per process. Only allowlisted files are public. HTTP validators and the offline manifest share content digests. Restart after edits to avoid mixing revisions.
- **Compression.** Docker and the Windows packager run `node server/http/prepare-static.js` after installing dependencies in the staged app. It writes gzip and Brotli variants in `static-variants/` outside public directories. The server checks the validator first. Missing or damaged variants and source checkouts use shared asynchronous compression with at most two jobs at once. Raw and encoded responses share [32 MiB per instance](../server/http/asset-store.js), excluding active jobs and metadata. Personalized pages, APIs and streams bypass the store.
- **Offline shell.** [App shell](../server/http/app-shell.js) serves the manifest and `/service-worker.js`, prepending the build and file list to [the worker](../web/service-worker.js). The cache holds the anonymous `/offline` shell and watch assets, including UbuPlayer, its worker and worklet, libav and subtitle bundles. API, sign-in, socket and media range requests stay outside this cache.
- **Updates.** The app version and a digest of the commit, manifest and indexed shell sources identify a build. A new worker takes over immediately and deletes older app caches. Pages with a different `Uburoom-Build` fetch assets over the network during the update. Navigation tries the server first, falling back to `/offline` only for an unreachable server or HTTP 502–504.
- **Catalog.** [The catalog](../web/watch/offline-catalog.js) uses IndexedDB to keep browsed library data and artwork for one account, up to 64 MiB or 4,000 entries, evicting least recently used entries first. Sign-out, lost admission or an account switch clears it. The offline shell uses saved answers immediately. Otherwise try the server first. An opening room connection alone cannot establish that the server is unreachable.

For a rendered check, proxy the demo through `http://localhost`. The worker requires a secure context and the browser does not trust the demo certificate. Drive the page with `scripts/lib/playback-browser.js` and stop the proxy to simulate an outage.

## Direct file transport

uburoom and WatchNight share [the room coordinator](../shared/direct-room.mjs), [WebRTC transport](../shared/direct-file.mjs) and [temporary block cache](../shared/direct-cache.mjs). In uburoom, live room sockets carry signaling. Only the browsers exchange file bytes.

Obtain the sender's consent for each file. Receiving files and helping share pieces are separate choices for the room visit. Authorize both live sockets and target signaling to the intended peer. With STUN enabled, [signaling](../server/room/direct.js) accepts host and reflexive candidates. Without STUN, only host candidates are allowed. Relay candidates are always refused. Direct connections can expose IP addresses to peers.

One connection can carry several files. Playback reads take priority over lookahead and preloading the next file. Keep 256 KiB blocks in bounded RAM and origin-private IndexedDB, separate from Downloads. Count unique bytes, scope the cache to the room visit and file, and clear it on revocation, removal or departure.

## Targeted media tools

Use `scripts/playback-recovery.js` (`--case=grant` or `--case=viewer-disconnect`) only for its corresponding investigation. `npm run build:player` rebuilds vendored player/subtitle bundles.

### Playback diagnostics

With `diagnostics.enabled` (on by default), the server writes a daily JSON Lines file in the data folder’s `diagnostics/` directory, using local dates. `diagnostics.keep_days` and `diagnostics.max_mb` remove the oldest days first. Today’s file stops growing at the limit.

- **Server rows** (`source: "server"`) include logs at info level and above. An `EventLoop` row means a 50 ms timer ran at least 100 ms late. `delayMs` measures excess wait on the monotonic clock. The timestamp marks recovery. Compare it with stalls across rooms, allowing for CPU contention or system sleep.
- **Viewer rows** (`source: "viewer"`) include room, viewer name and title. Players send them every 30 seconds and on page close via `POST /api/watch/diagnostics`, outside the room command path. Both ends use [the field allowlist](../shared/playback-diagnostics.mjs) to exclude links, sign-in details and error text.
- **One viewer’s report** is available under Player settings → Technical details → Copy diagnostic report even when the server keeps no rows. Host reports include `sync-spread` at most once a minute. The server logs a `Sync` line with viewer spread every 10 minutes of samples and when the video changes.

The upload response’s `kept` count acknowledges rows the recorder accepted before its asynchronous disk flush. When a batch needs room, the recorder removes the oldest eligible archives until the batch fits. It preserves the current day and the daily file that the batch will extend.

### Running FFmpeg by hand

To test or time a conversion outside the server, capture the arguments [AV1](../server/av1.js) builds with a stub executor.

- Put `-t` after `-i`, on every output. Before `-i`, with D3D11VA decode, libplacebo and `av1_qsv`, FFmpeg can stall indefinitely with no error. After `-i`, a single `-t` limits only the first output; with several outputs the rest run to the end of the source.
- An output `-to` does not bound reading for a sparse subtitle stream: FFmpeg demuxes every stream until that stream's next packet after the end. An input `-to` with `-copyts` did not stop reading at all. Bound subtitle reads by an all-stream ffprobe `-read_intervals` inspection, as `server/subtitle-resources.js` does.
- Keep `-pix_fmt nv12 -flags +global_header` for `av1_qsv` into WebM, as `encoderArgs` does.
- A shared conversion reads the source once. Video uses six-second segments (`-f segment -segment_time 6 -reset_timestamps 1`, `-force_key_frames expr:gte(t,n_forced*6)`). Use `-forced_idr 1` for QSV and `-forced-idr 1` for NVENC. The wrong NVENC spelling can yield 7.5-second segments at 24 fps. A segment is complete when the next one opens. The opt-in test decodes each segment independently at 24, 24000/1001 and 30 fps and checks burned cues through a seek and a text-window restart.
- The same process copies selected audio as Matroska on stdout (`-c:a copy -output_ts_offset <seek + container start time>`). Each audio choice decodes to 48 kHz stereo floats in memory. For the first chunk, the copy must start at the file start or at least 0.5 s before the audio lead, as measured from the first Matroska blocks. A chunk missing that coverage uses a separate source read. See [shared conversions](playback-reliability.md#shared-conversions) for Opus worker reuse and ASS extraction.
- For AV1 subtitle burns, compare the verified picture and authored cues at each resolution. QSV and NVENC can share decoding and tone mapping for one embedded text track. Keep external and bitmap subtitles separate.
- Cap each test process with a timeout, so a stalled run cannot hold the GPU for the runs after it.
- Expected noise, not failures: ffprobe prints `Error parsing Opus packet header` for every converted chunk's audio, and Intel's runtime prints `TEELIB … SendIOCTL` lines when QSV sessions start together.
- Found on Windows with an Intel Arc A380 (driver 32.0.101.6647, FFmpeg build of July 2025): D3D11-to-Vulkan and Vulkan-to-QSV frame mapping are not implemented, and Vulkan decode fails to start for 10-bit HEVC, so HDR frames cross to libplacebo through system memory. `av1_qsv` rejects QVBR; `-b:v` equal to `-maxrate` selects CBR, and a lower `-b:v` selects VBR. `vpp_qsv` tonemapping crushes shadows, while its scaling matches libplacebo (SSIM 0.99). Recheck these after a driver or FFmpeg update. With driver 32.0.101.9175 and FFmpeg 9.0.2, Vulkan HEVC decode crashes instead, and the driver has no Vulkan video encode, so `av1_vulkan` cannot open.
- Found on Windows with an RTX 4090 (FFmpeg 2024-08 and 9.0.2): CUDA frames cannot be mapped or copied into Vulkan, but Vulkan decode works. The NVENC HDR route decodes on Vulkan, tonemaps with libplacebo, copies to CUDA (`hwupload=derive_device=cuda`), scales smaller qualities with `scale_cuda` and gives NVENC the CUDA frames: five qualities ran at 10.5x real time, against 7x through CUDA decode and system memory, with the same picture (SSIM 0.995). When Vulkan setup fails, FFmpeg decodes on the CPU without an error, so the route watches for `Failed setup for format vulkan` and steps down. From FFmpeg 8, encoders negotiate colour tags: GPU frames still tagged BT.2020 cannot reach an encoder told `-colorspace bt709`, which is why every HDR route ends in libplacebo's BT.709 output.

### Checking audio joins

Compare a steady tone across chunk boundaries with one continuous decode. Each chunk gets independent Opus audio starting `AUDIO_LEAD` early. Append from the exact boundary. In Chrome and Firefox a 2 ms overlap clicked, and simply splitting a continuous Opus stream made browsers drop encoder delay again.

Matroska rounds timestamps to milliseconds. [Frame grids](../server/media-facts.js) and [`snap` and `PAD`](../server/av1.js) align the first decoded frame, count samples and pad or trim to the chunk boundary. Round `asetpts` and add back both seek time and container start. Omitting a 0.042 s start placed DTS-HD MA four frames early.

- Fixed grids use the first packet time or zero if it falls outside the first half-second probe. Align the frame end to allow for decoder delay after seeking. Use `-cons_noisegen 1` for consistent AC-3 and E-AC-3 dither.
- FLAC and PCM need equal packet sizes. TrueHD requires evenly spaced major syncs and one access unit per packet. Discard FFmpeg's extra opening frame and samples before the first valid frame with `aselect`.
- Joins may differ by up to a millisecond without a grid, including Vorbis, Opus, ALAC, variable-size FLAC/PCM, irregular TrueHD or missing initial probe data. AAC-LD and ELD frames do not fit the AAC grid.

Offline comparisons at chunk boundaries and after seeks matched a continuous decode for DTS (`sync-tone.mkv`), DTS-HD MA, AC-3 and E-AC-3 with `initial_padding`, MP3, TrueHD (synthetic and UHD Blu-ray), FLAC, PCM and audio delayed 1.5 or 7.5 s. AAC in Matroska and MP4 with an edit list matched timing with noise around −100 dB.

## Windows installer smoke

Sign in to a clean Windows 11 VM desktop as a standard user. Open PowerShell in the checkout with Edge and the built installer available. Set `$installer` to the EXE path, `$sha256` to its expected SHA-256 digest from the release and `$commit` to the release commit. The smoke uses Node and dependencies from the installed payload.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows-installer-smoke.ps1 -Installer $installer -ExpectedSha256 $sha256 -ExpectedCommit $commit
```

The command returns exit code 0 for pass and 1 for a failed check. It prints the evidence directory and writes a new run under `%LOCALAPPDATA%\uburoom-smoke-evidence` by default. Use `-EvidenceDirectory` to choose the parent directory. Each run saves `result.json`, the installer log, the installed build manifest, setup screenshots and playback evidence. After a failure, use the result’s stage, the installer log or the browser failure screenshot and text to locate the failing step. Use a fresh profile or revert your VM snapshot for a new install run.

The smoke uses the packaged launcher’s configuration to start the installed server. The wizard uses a disposable local account and a folder of bundled media. The test picks **This computer only** and runs headless Edge with a disposable browser profile for loopback HTTPS. To expose the **Sync test video** card, it temporarily adds the fixture operator to `rooms.admin_identities` and turns on uburoom’s room Admin mode. The command restores the generated config and stops the fixture server on exit. The Windows account remains a standard user throughout.

In VirtualBox VMs where multi-vCPU clock drift triggers a Node/libuv clock assertion, pin the guest PowerShell/Node process to 1 vCPU while keeping `msedge.exe` and `ffmpeg.exe` on all vCPUs so initial video buffering does not trip the room readiness gate. When testing an in-place installer upgrade over a running tray, wait for `update-recovery.json` and `update-owner.lock` to clear before polling `/health` (Inno Setup launches `update-windows.js bootstrap` asynchronously), and capture fixture stderr.

Run the [Edge history check](testing.md#manual-edge-backforward-check) separately.

## P1/P2/P13 live two-viewer continuity check

Use owner-approved test media, consenting accounts and a known revision for this manual provider check. Production restarts, configuration changes, access revocation and changes to another account’s Plex state each require separate approval.

Record the commit, Node and Plex versions, browser or Discord versions, acceleration settings, hosts, devices and networks. Use anonymous account labels and note each viewer’s media, container, codecs, quality and route (direct, proxy or local). Keep browser playback diagnostics, a wall-clock incident log and read-only Plex process and transcode observations. Never upload URLs, tokens, cookies or personal watch history.

1. **Baseline (P1/P2, aim for two hours).** Enable **Keep this room** in a separate room. Have two viewers play the same title over known-good 720p/4 Mbps delivery without injecting failures. Record picture, dialogue, captions, clock behavior, dropped frames, stream replacements, memory and process growth, stalls and recording gaps per browser. Investigate stalls using network, browser and Plex data before assigning a cause.
2. **Continuity (P1/P2, separate short run).** Only viewer B changes quality. Confirm A continues and B resumes at the shared position with their own tracks. Have B leave and rejoin. For host departure, assign another host first or account for [Continue without hosts](rooms-and-queues.md#roles-and-permissions). Inspect Plex sessions before and after final departure. Unrelated jobs must stay untouched.
3. **Queue (P13).** With Auto-play on, queue three authorized short videos. Let the first end naturally. Expect one cancellable ten-second countdown, then one transition for both viewers. Cancel the second countdown and confirm the current item and queue stay intact. Resume or select the next item using normal permissions. Check that the final natural end clears playback and owned resources. Seeking to the end grants no watched-time credit.
4. **Retention (P13).** Pause midway through an item in the kept room. Close and reopen it through the UI. Check the saved item, position, queue order, fresh admission and readiness. No live stream or consent should carry over. Restart and crash tests need separate approval.
5. **Cleanup (P1/P2/P13, isolated environment only).** Briefly disconnect one viewer. The other should continue. Check that the returning viewer gets a newly authorized stream and final departure releases only the room’s Plex and FFmpeg work. Leave live credentials, media and unrelated jobs alone.

Report each stage under the [verification standard](testing.md#verification-standard-for-new-work). Separate review, isolated regression, provider or device checks and human picture and audio acceptance. Include timestamps, deviations, client diagnostics, expected and actual queue and room state, Plex output count and cleanup. Mark missing traces as unverified. Put dated results in the [verification log](archive/testing-log.md) and update the open checks in [testing](testing.md).
