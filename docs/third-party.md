# Licensing and attribution

First-party source code is **GPL-3.0-only** (Copyright © 2026 radbot44); preserve [LICENSE](../LICENSE). Third-party components retain their own licenses and notices.

## Guide illustrations

The screenshots show four Buster Keaton films in a local example room. The films and their period advertising are public domain in the United States. The artwork comes from the posters for [One Week (1920)](https://commons.wikimedia.org/wiki/File:Buster_keaton_one_week_poster.jpg), [Cops (1922)](https://commons.wikimedia.org/wiki/File:Cops_1922_poster.jpg) and [The General (1926)](https://commons.wikimedia.org/wiki/File:The_General_(1926)_-_Movie_Poster_2.png), and an advertisement for [The High Sign (1921)](https://commons.wikimedia.org/wiki/File:The_High_Sign_in_Motion_Picture_News.jpg) in *Motion Picture News*. The player settings example uses a short excerpt with a silent 5.1 track and a sample caption. No film files are bundled with the guides.

## Dependency and vendor inventory

| Component | Version | License | Scope / location |
| --- | --- | --- | --- |
| @discord/embedded-app-sdk | 2.5.0 | MIT | Build dependency bundled in `web/vendor/discord-sdk.js` |
| discord.js | 14.27.0 | Apache-2.0 | Server runtime (`package-lock.json`) |
| hls.js | 1.7.3 | Apache-2.0 | Browser HLS playback; notice in `web/vendor/THIRD_PARTY_NOTICES.txt` |
| OverlayScrollbars | 2.17.0 | MIT | `web/vendor/overlayscrollbars/`; notice in `web/vendor/THIRD_PARTY_NOTICES.txt` |
| jassub | 2.5.21 | LGPL-2.1-or-later AND (FTL OR GPL-2.0-or-later) AND MIT AND MIT-Modern-Variant AND ISC AND NTP AND Zlib AND BSL-1.0 | `web/vendor/subtitles/jassub*` |
| libbitsub | 1.13.0 | MIT | `web/vendor/subtitles/libbitsub*` |
| libav.js (`uburoom` variant, FFmpeg 9.0.2 + zlib 1.3.2 + emfiberthreads 1.3) | 6.11.9.0.2 | LGPL-2.1-or-later AND 0BSD AND Zlib | `web/vendor/libav/libav*`; notice in `web/vendor/libav/THIRD_PARTY_NOTICES.txt` |
| Liberation Sans Bold (`default.woff2`) | 2.5.21 bundle | OFL-1.1 | `web/vendor/subtitles/default.woff2`; full text in `web/vendor/licenses/OFL-1.1.txt` |
| qrcode-generator | 2.0.4 | MIT | Server runtime for room invite QR codes. Package pinned in `package-lock.json`. [License notice](../web/vendor/licenses/qrcode-generator-MIT.txt). |
| ws | 8.23.1 | MIT | Server WebSocket runtime (`package-lock.json`) |
| yaml | 2.9.1 | ISC | Server configuration parser (`package-lock.json`) |
| esbuild | 0.28.2 | MIT | Development-only vendor bundler |

`@discord/embedded-app-sdk` also embeds `eventemitter3`, `zod`, `big-integer`, `uuid`, `decimal.js-light`, `lodash.transform` and `tslib`. [Player vendor notices](../web/vendor/THIRD_PARTY_NOTICES.txt) preserve embedded-source comments, `hls.js` Dailymotion/Brightcove attribution, `OverlayScrollbars` and `Tabler Icons`; [Apache-2.0](../web/vendor/licenses/Apache-2.0.txt) is retained in full.

The SDK carries its own Zod code, so npm overrides cannot patch the browser copy. To mitigate [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), the [Activity wrapper](../scripts/discord-activity.mjs) drops oversized frame and close payloads before validation. The [limits](../scripts/discord-payload.mjs) apply after the browser receives the message. When upgrading the pinned SDK, check its embedded Zod and verify both dispatch paths before rebuilding with `node scripts/build-player-vendor.js`.

In source-only checkouts, FFmpeg and FFprobe are operator-supplied external system binaries, not bundled or distributed by uburoom. Docker configurations (`Dockerfile`, `docker-compose.yml`) are distributed as source build definitions.

## Windows x64 standalone bundle provenance and Corresponding Source

The [standalone dependency manifest](../scripts/standalone-dependencies.json) pins the exact release tags, archive URLs and SHA-256 digests. [The packager](../scripts/package-standalone.js) installs the verified runtimes under `versions/<slot>/runtime/`:

- **Node.js `v22.23.5` (win-x64)** ships with its MIT `LICENSE`.
- **FFmpeg `n9.1-12-g79619c55e3` (`win64-gpl-9.1`)** comes from `FFmpeg-Builds/FFmpeg-Builds`. [The verifier](../scripts/verify-ffmpeg.js) checks the build (`--enable-gpl --enable-version3`, no `--enable-nonfree`). The bundle includes `LICENSE.txt` and `THIRD_PARTY_NOTICES.txt`.

Upstream prunes older autobuilds. The packager caches verified archives under `releases/vendor-archive/binaries/` and preserves Corresponding Source under `releases/vendor-archive/sources/` and `releases/uburoom-corresponding-source-*.zip`. This includes the matching FFmpeg commit, build recipes, patches and statically linked library sources, Node.js source provenance and tracked uburoom source.

## Subtitle bundles, WASM provenance and fallback font

`scripts/build-subtitle-vendor.js` bundles `jassub 2.5.21` and `libbitsub 1.13.0` from locked npm artifacts into `web/vendor/subtitles/` and generates [subtitle notices](../web/vendor/subtitles/THIRD_PARTY_NOTICES.txt):

- **JASSUB (`jassub.js`, `jassub-worker.js`, `jassub-worker.wasm`, `jassub-worker-modern.wasm`):** Built from locked npm artifact `https://registry.npmjs.org/jassub/-/jassub-2.5.21.tgz` (`sha512-ejG8oNWOV9iYLEAjPbYnZmjeCFwfuw67SWzJntWqQVPDqUtDVkt88ntSKNmqnRi9Yqbry0XmCb1YiTCiM9IQHQ==`), corresponding to upstream revision [`816f1dc536e9bface9bef82f7c214690b81aaee3`](https://github.com/ThaUnknown/jassub/tree/816f1dc536e9bface9bef82f7c214690b81aaee3) and mirrored for Corresponding Source availability at [`radbot44/jassub`](https://github.com/radbot44/jassub/tree/816f1dc536e9bface9bef82f7c214690b81aaee3). Statically linked WASM C/C++ library notices (`libass`, `FreeType`, `FriBidi`, `HarfBuzz`, `Brotli`, `Highway`) are retained in [`web/vendor/licenses/JASSUB-components.txt`](../web/vendor/licenses/JASSUB-components.txt). Transitive JS helpers by the same upstream author (`abslink 1.3.1` under Apache-2.0, `lfa-ponyfill 1.1.1` under MIT, `throughput 1.0.2` under MIT) have their `package.json` SPDX declarations and lockfile provenance recorded in `web/vendor/licenses/`.
- **libbitsub (`libbitsub-renderer.js`, `libbitsub.js`, `libbitsub_bg.wasm`):** Built from locked npm artifact `https://registry.npmjs.org/libbitsub/-/libbitsub-1.13.0.tgz` (`sha512-b1UWpSObYeyBiYF6JuUDXmmtE1/yCecLbu+DlnNYajcBCquL044oG42iqGmaAdjFPYrwo9CscffUGB3BG/Fo3Q==`) under the MIT License (Copyright © 2026 Jaruwit Jaiya; Copyright © 2024 David Schulte and Libpgs contributors; [`https://github.com/altqx/libbitsub`](https://github.com/altqx/libbitsub)).
- **Fallback font (`web/vendor/subtitles/default.woff2`):** Unmodified **Liberation Sans Bold** distributed by JASSUB as the default `liberation sans` fallback font under the **SIL Open Font License 1.1** (Copyright © 2010 Google Corporation, Red Hat, Inc., and Ascender Corp.). Full license text is retained in [`web/vendor/licenses/OFL-1.1.txt`](../web/vendor/licenses/OFL-1.1.txt) and `web/vendor/subtitles/THIRD_PARTY_NOTICES.txt`.
- **uburoom integration modifications:** `scripts/build-subtitle-vendor.js` bounds JASSUB worker disposal to 1 second, selects JASSUB transparent Canvas2D composition, and adapts `libbitsub` asset URLs, layout-box measurement, initialization readiness (`whenReady()`) and forced manual repaints. PGS pending-render cleanup also removes the exact completed promise before rejecting an obsolete generation, preventing repeated stale repaint callbacks during window reset/replay. All modifications are produced reproducibly from `scripts/build-subtitle-vendor.js`.

## Browser container demuxer and audio decoder (`web/vendor/libav/`)

`scripts/build-libav-vendor.sh` compiles the custom single-threaded `uburoom` WebAssembly variant of [`Yahweasel/libav.js`](https://github.com/Yahweasel/libav.js) (commit `2baa971a01bdea4545c1c7e4d42855a33d5b8cc2`, 0BSD wrapper) against [FFmpeg 9.0.2](https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz) (**LGPL-2.1-or-later**, without `--enable-gpl` or `--enable-nonfree`), [zlib 1.3.2](https://www.zlib.net/fossils/zlib-1.3.2.tar.gz) (**Zlib**), and [`emfiberthreads` 1.3](https://github.com/Yahweasel/emfiberthreads/releases/tag/v1.3) (**0BSD**) into `web/vendor/libav/`:

- `libav-uburoom.mjs` (SHA-256 `ae717959bb375ffbde6910d78f7cb88142154ddcc7eb38820894c5b0d0c2002f`)
- `libav-6.11.9.0.2-uburoom.wasm.mjs` (SHA-256 `27e7a05cf6b00962e6d0d34b38d2a97aceba3e71f4734b68b4f60a90aeb04d6c`)
- `libav-6.11.9.0.2-uburoom.wasm.wasm` (SHA-256 `d4d9a7b65af23d0325a9fc59291376c8c97693d9540e2f3aef084810bab8436d`)

Full copyright and license texts are retained in [`web/vendor/libav/THIRD_PARTY_NOTICES.txt`](../web/vendor/libav/THIRD_PARTY_NOTICES.txt), and the exact FFmpeg configure flags and Emscripten build commands are preserved in [`scripts/build-libav-vendor.sh`](../scripts/build-libav-vendor.sh).

## Artwork, branding, typography and synthetic media

| Asset | Source and license terms |
| --- | --- |
| **DM Sans font** (`web/assets/fonts/DMSans-Variable.woff2`, `DMSans-Variable-Italic.woff2`) | Lossless WOFF2 conversions (`fontTools.ttLib.woff2.compress`) of the official **DM Sans 4.004** variable TrueType fonts from [`googlefonts/dm-fonts`](https://github.com/googlefonts/dm-fonts/tree/d0520ba03bd780f5dccb3024854463d44f699b78/Sans/fonts/variable) (commit `d0520ba03bd780f5dccb3024854463d44f699b78`; `DMSans[opsz,wght].ttf` SHA-256 `8cd08d97e89c24d0aa92edd2f0f4c8ee6195eee9b7c9f154865a58b02f0c1c0d`, `DMSans-Italic[opsz,wght].ttf` SHA-256 `22259c0cc8237221b80f44c76ba8d36e6bce3cda72779f5b2773643d499720ae`). Copyright © 2014 The DM Sans Project Authors, licensed under **SIL Open Font License 1.1 (OFL-1.1)**; licence text in [`web/assets/fonts/DMSans-OFL.txt`](../web/assets/fonts/DMSans-OFL.txt) (upstream `Sans/OFL.txt`, SHA-256 `9af36190332437f5ecd09974de43c1f7c77a310a996cdd8ceb25628b458840e1`). File SHA-256: `DMSans-Variable.woff2` `40c3837c53c103a38fbce7faaa590b76edd61a8ede14672eb1e2f7eab0e0c6a4` (88,820 bytes); `DMSans-Variable-Italic.woff2` `a6e3a6c8cc9f20797b6b159e817147c620ad91e2d89f0c4f40025b9f16a40ce0` (111,984 bytes). Served by the app itself; no CDN. |
| **Uburoom Sans font** (`web/assets/fonts/UburoomSans-Variable.woff2`) | Original first-party typeface (Copyright © 2026 radbot44, with Reserved Font Name "Uburoom Sans" and "Uburoom"), licensed under **SIL Open Font License 1.1 (OFL-1.1)**; full text in [`web/assets/fonts/OFL.txt`](../web/assets/fonts/OFL.txt). |
| **uburoom wordmarks, custom letterforms, `oomark` and house-style UI icons** (`assets/branding/*`, `shared/icons-data.mjs`) | Original first-party vector and raster artwork — including all monochrome filled UI silhouettes in `shared/icons-data.mjs` (Copyright © 2026 radbot44), dual-licensed under **GPL-3.0-only OR CC-BY-4.0**. Brand vector sources are retained in `assets/branding/*.svg`. |
| **Tabler `brand-youtube` outline icon** (`shared/icons-data.mjs`) | `brand-youtube` outline SVG from [Tabler Icons](https://github.com/tabler/tabler-icons) (MIT, Copyright © 2020–2026 Paweł Kuna); notice retained in `web/vendor/THIRD_PARTY_NOTICES.txt`. |
| **Discord symbol** (`shared/icons-data.mjs`) | Unmodified [official asset](https://cdn.prod.website-files.com/6257adef93867e50d84d30e2/66e3d7f4ef6498ac018f2c55_Symbol.svg), retrieved 2026-10-18; used strictly for Discord sign-in/Activity identification under [Discord brand guidelines](https://discord.com/branding). Excluded from GPL/CC licenses. |
| **Plex icon** (`web/assets/plex-icon.png`) | Unmodified 600×600 favicon from [official portal](https://brand.plex.tv/) (`frontify/accounts/9a/58813/favicons/ce/58857/be5042f43a60cad2dc92024389bd5720-1571820507.png`), retrieved 2026-10-18; used strictly for Plex sign-in/integration identification under [Plex trademark guidelines](https://www.plex.tv/about/privacy-legal/plex-trademarks-and-guidelines/). Excluded from GPL/CC licenses. |
| **Jellyfin icon** (`web/assets/jellyfin-icon.svg`) | Unmodified `branding/SVG/icon-transparent.svg` from [jellyfin/jellyfin-ux](https://github.com/jellyfin/jellyfin-ux) at commit `9e27258e873f64edaa9c5955e753978975ed5589`, retrieved 2026-11-16, licence block retained; Copyright the Jellyfin contributors, licensed [CC-BY-SA-4.0](https://creativecommons.org/licenses/by-sa/4.0/). Used to identify Jellyfin libraries. Excluded from GPL/CC-BY licenses of first-party work. |
| **YouTube icon** (`web/assets/youtube-icon.svg`) | Unmodified official full-color YouTube play icon (`#FF0000` rounded rectangle with white triangle) from [YouTube Brand Resources](https://www.youtube.com/howyoutubeworks/resources/brand-resources/); used strictly for YouTube integration identification under YouTube brand guidelines. Excluded from GPL/CC licenses of first-party work. |
| **Synthetic demo media** (`assets/demo/*`) | First-party procedural FFmpeg `testsrc2` patterns, 440 Hz sine audio and the first-party `uburoom-wordmark-brand.png` overlay generated by `scripts/build-demo-media.js` ([details](../assets/demo/README.md)). Contains no third-party footage, music or fonts. |

### Brand and trademark policy (GPL-3.0 §7(e))

All original `uburoom` wordmarks, custom letterforms, `oomark` icons and first-party house-style UI icons in `assets/branding/` and `shared/icons-data.mjs` are dual-licensed under **GPL-3.0-only** and **Creative Commons Attribution 4.0 International (CC-BY-4.0)**, and `Uburoom Sans` (`web/assets/fonts/UburoomSans-Variable.woff2`) is licensed under **SIL Open Font License 1.1 (OFL-1.1)**, so community members and users may freely use, remix and share the artwork and font for any creative, personal or self-hosted purpose.

Per **GPL-3.0 Section 7(e)** (and the OFL-1.1 Reserved Font Name provision), these copyright licenses do not grant trademark permissions to misrepresent origin: modified forks, commercial redistributions or third-party hosted services may not use the **uburoom** name or logos in a manner that implies official endorsement or confuses users into believing a modified or third-party service is the official `uburoom` project.
