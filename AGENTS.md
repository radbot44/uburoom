# Working on uburoom

Follow the owner's current task and the repo's approved boundaries. [README.md](README.md) introduces the product, [SPEC.md](SPEC.md) defines its contract and [ROADMAP.md](ROADMAP.md) sets priorities and release requirements. Planned work is not permission to implement unrelated features. Keep this file for durable agent rules.

## Authority and workflow

- Use isolated local fixtures and media for development. Never start another process against production credentials or data. Production restarts/configuration, DNS/Cloudflare changes, provider registration, signing, publication and public push require explicit owner authorization. Do not run migrations or live-provider/device experiments without permission.
- **For UI work**, consult the relevant [design principles](docs/design-guide.md), [approved screen behavior](docs/ui-behavior.md), actual code/styles and rendered evidence. Read the entire guide only for a broad design-system change, not a targeted bug investigation.
- Preserve established, owner-approved UI decisions. Within an authorized task, **routine fixes that restore existing behavior** may be implemented and verified without asking the owner to re-approve every step. Before changing visual direction, interaction semantics, component boundaries or an unresolved product choice, present the concrete issue, relevant alternatives and a recommendation, and obtain approval. Explicit discretion in the current task counts; silence and agent suggestions do not.
- For material new UI decisions, record the approved rule in its owning design document. Inspect affected rendered surfaces before/after where practical; do not equate fixture screenshots with human acceptance. UI approval does not grant deployment permission.

## Architecture and code

- One Node server process, with bounded media child processes and worker threads where needed. Keep SQLite writes short and measured; no unbounded database work or heavy crypto on the playback/tick loop.
- Plain JavaScript: server CommonJS, browser native modules/scripts; 2 spaces, semicolons, single quotes. Use JSDoc and `// @ts-check` for complex contracts. No runtime framework, compiled TypeScript, JSX, transpilation or minification. `tsc --noEmit` is checking; Prettier/ESLint are development tools; esbuild is for vendor bundles.
- Use Node's built-in SQLite with one direct connection to the existing database; no ORM or second database. uburoom is released: every SQLite schema change bumps `SCHEMA_VERSION` and ships a reviewed forward step in `MIGRATIONS` (`server/database.js`), and every config change that needs rewriting ships in the update runner's config migrations (`server/update-state.js`). Both run through the update procedure (`scripts/update-state.js`, installer, managed update, `scripts/update-host.js git` or `migrate` for code updated in place), never at ordinary startup. Cover each step with a populated-database test, and update [upgrading](docs/upgrading.md) and the release notes. Do not revive private pre-release import/compatibility paths.
- Minimize dependencies and abstraction. Keep the reusable timeline, clock, readiness, drift, room-role, envelope and publication core in `shared/sync/` independent of Plex, Discord, FFmpeg, TLS, YAML and SQLite; see [sync core](docs/sync-core.md). Optional Cephalopod integration is documented separately and is not a self-hosted release requirement.

## Configuration, identity and access

- Private `config.yaml` is the sole configuration authority; `--config` selects another file and relative paths resolve beside it. No `.env` or application environment overrides. Validate before opening state/providers. Keep `config.example.yaml`, `server/config.js` and `scripts/doctor.js` in sync when settings change; run `npm run doctor`. Media sources are a `sources:` list, all equal: each type is one module in `server/sources/` (`validate`, `create`, `check`), and nothing outside it reads a source's settings or checks its type.
- Preserve canonical account UUIDs and the **original credential encryption key**. Never regenerate the key for an existing database. Store keys and data outside replaceable code/container storage; see [upgrading](docs/upgrading.md). `personal/migrations/` holds historical pre-release scripts and one-off owner operations only; supported upgrades never depend on it.
- Keep identity, admission, room roles and server administration separate. `server/identity/` only proves who someone is and never reads sources. Only `server/admission/` decides entry. Any one enabled rule admits. **Everyone admitted can watch every library the operator [shares across all sources](docs/media-sources.md#configuration).** Playback uses the source's credential regardless of the viewer's own provider permissions. Respect room scope and separate download grants. Recheck authorization per operation and after awaited provider work. Activity identity checks must be server-verified and do not transfer to browser handoffs. Direct Plex delivery hands browsers tokens only from a dedicated non-owner account (`plex.direct_token`), never the owner token.
- Enforce revocation of admission; provider failure is not a grant or a denial of an admitted viewer's existing place. New admissions fail closed during an outage. Preserve fixed-owner/default-room reset rules and explicit Admin mode. Details: [accounts and access](docs/accounts-and-access.md), [rooms and queues](docs/rooms-and-queues.md), [self-hosting](docs/self-hosting.md).

## Rooms and playback

- Use **uburoom** and **room** for the product; reserve “session” for technical contexts. Do not restore retired room aliases.
- Use the one validated command engine for every room/playback mutation: check actor, room, permissions, generation and expiry. Hide inaccessible rooms; use room IDs; do not replay stale commands or restore consent from disk.
- The server owns the shared timeline, while viewers own quality, audio, subtitles and volume. Keep recovery per-viewer. Only the explicit room buffering policy may pause healthy viewers for an active stall. Preserve per-viewer access and selected tracks across preparation, conversion and recovery; count jobs against shared capacity.
- Errors must be truthful. A command ack or codec hint is not proof of decoded playback. Do not add production mock/demo fallbacks. Consult [playback reliability](docs/playback-reliability.md), [wire protocol](docs/wire-protocol.md) and [sync core](docs/sync-core.md) for changes touching those boundaries.

## Documentation upkeep

- Start with the reader's task in the [guide index](docs/README.md). Update the owning section alongside a changed contract. Add another edit only for a distinct consequence, such as new host steps, approved screen behavior, a client protocol change or migration. Internal refactors with unchanged behavior need no entry.
- Add a page only for a distinct task or audience with a clear entry point and an event that triggers updates. Link to the owning guide or code for details. Repeat short safety warnings where people act. Keep plans, investigations and run histories out of current guides.
- Refresh affected examples and [screenshots](docs/development.md#refresh-the-guide-screenshots) when steps, labels or outcomes change. Preserve attribution and coordinate links across the app, site and packaged guides. Run `node scripts/check-docs.js` after moving pages or headings.
- Report routine test results in the work summary. Follow [evidence maintenance](docs/testing.md#maintenance) for changed gates, significant results and releases.

## Verification and repository hygiene

**Versioning and releases**
- `package.json` is the application version source of truth; development builds must also identify their Git commit.
- Do not bump application versions, create release tags, or publish releases without explicit owner authorization. Ordinary commits and PR merges never trigger version bumps.
- Consult [`docs/releases.md`](docs/releases.md) for version numbering, release preparation, compatibility, and verification requirements; read it when working on these tasks, not during unrelated feature work.

**Checks**

- Write or extend **focused regression tests in the owning `.test.js` file** when a meaningful failure could recur, especially authorization, consent, credentials, durability, protocol, playback and synchronization; do not spawn a new test file per bug or feature. Never add tests for trivial markup, copy/label/class spelling, source-text matching, mock self-confirmation, brittle visual snapshots, or fake DOM/`HTMLVideoElement`/WebGL2/WebGPU/WebAudio harnesses in Node (test pure state and math directly; verify real browser behavior in a real browser). No coverage quotas or exhaustive matrices.
- Keep `tests/*.test.js` fast and free of long real-time waits; real FFmpeg encode/mux/subtitle-generation tests belong in `tests/ffmpeg/`. Do not commit one-off probes, soak/benchmark scripts, or recorded golden JSON traces. Keep `npm run smoke` lean—no multi-theme/multi-viewport screenshot loops or routine QA artifact dumps (capture screenshots on failure only)—and require a distinct high-risk boundary plus owner approval before adding a new permanent smoke runner.
- For UI fed by background updates, trace its subscriptions, resyncs and timers during review. Exercise the actual refresh path while the affected view is scrolled, a control is focused or a draft is being edited; verify that unchanged data preserves DOM identity, focus, scroll and drafts, and that changed data updates only the affected content. Initial-load screenshots alone do not verify refresh behavior. Extend an existing browser runner when this boundary needs a regression test.
- Run focused checks for affected behavior. Reserve the full suite for broad regression or release claims. Use Chrome and Firefox when rendered/browser checks matter. Report exact commands and failures/skips, distinguishing source review (A), isolated execution (B), real integration (C) and human acceptance (D). Live C requires permission.
- Do not stage, commit or publish `personal/`, secrets, config, private state, credentials or evidence. First-party code is GPL-3.0-only; preserve license, provenance and third-party notices ([third-party](docs/third-party.md)). Commands and diagnostics belong in [development](docs/development.md).
