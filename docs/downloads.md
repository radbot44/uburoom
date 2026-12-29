# Downloads

Downloads let admitted viewers take media with them for offline viewing and local room playback (`delivery=local`). The server side is source-agnostic: any source that implements the download capability offers downloads with no change to the pipeline. The browser client (`web/download-store.js`, `web/download-runner.js`, `web/download-worker.js`, `web/watch/downloads.js`, `web/watch/downloads-ui.js`, `web/watch/offline-player.js`) implements resumable downloads, folder/OPFS storage, automatic local room playback, and standalone offline playback.

## Configuration

`downloads:` in `config.yaml`, and Server settings → Downloads (docs/ui-behavior.md). Off by default.

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Downloads at all. |
| `allow_original` | `true` | Whole original files. They keep working when transcoding is disabled. |
| `allow_converted` | `true` | Converted Matroska copies. They follow `transcoding:` (policy, outputs, encoder, qualities). With conversion disabled or no uburoom format in `transcoding.outputs`, they are off and `npm run doctor` says why. |
| `libraries` | left out | Left out: every library of every source. Otherwise source id → `true` (every library), `false` (none) or a list of that source's library ids; a source left out offers none. Removing a source in Server settings removes its entry. |
| `max_copies_per_person` | `3` | Prepared copies one person may have queued, preparing or ready at once. A failed copy does not count. |
| `max_upload_mbps` | `0` | Server-wide cap on download serving; `0` is no cap. |
| `keep_hours` | `72` | A prepared copy is deleted this long after its last use, never while a download of it is running. |
| `max_total_gb` | `100` | Disk budget for prepared copies. Copies nobody holds go first, least recently used first. |
| `directory` | `''` | Blank: `<data_directory>/downloads`. |

There are no separate per-viewer limits or job pool. A converted copy being encoded is a conversion job: it counts against `transcoding.max_jobs` and takes a job only when one is free and no viewer is waiting, so live room playback always goes first. Each download being served counts against `server.max_connections`, the same budget room connections use.

## Code

- **Source capability** (`server/media-provider.js` `download`, `DownloadSource`): a scope's `download(id)` answers the original file of a movie or episode: the media id, its library (as the module's `libraries()` names it), title, file name, size, a `version` that changes whenever the bytes may have, whether the bytes must be `fetch`ed into the store first, and `read()` honouring one `Range`. Plex, Jellyfin, folders and YouTube implement it in their own modules; nothing in `server/downloads/` reads a source's settings or checks its type.
- **Grants** (`server/admission/downloads.js`): the only code that decides who may download what: `downloads:` settings, the library allowlist, and the person's admission. Checked when issued, on every request, again after awaited provider work, and every minute during a long download. Revoked with the person's access (`revokeAccountSessions`) or on their own; revoking ends open downloads. Room-invite guests cannot download. Grants are in memory: after a restart the client asks again.
- **Prepared-file store** (`server/downloads/store.js`): one folder, one JSON manifest per copy. A copy is shared by everyone who asks for the same settings of the same file version. A restart starts an unfinished copy again as a new attempt.
- **Converted copies** (`server/downloads/convert.js`): one FFmpeg process per copy reading the source through the pipeline's loopback bridge (the provider's credential never reaches FFmpeg), writing Matroska with `-reserve_index_space` so the Cues land at the front. Picture size and bitrate come from the room quality ladder (tone-mapped to SDR like room conversion); audio is Opus at the source's channel count (up to 7.1) or kept as it is; subtitles are copied (embedded or the source's external files), with fonts for styled ones.
- **Fetched originals**: a source whose bytes cannot be read again later (YouTube's evicting cache, future remote media) has its file fetched into the store and served from there, like a copy.
- **Serving** (`server/downloads/serve.js`, `index.js`): Range, `If-Range`, `If-Match`, `HEAD`, `Content-Disposition`, the shared upload cap and the connection budget.

## API

All routes need a signed-in, admitted person; writes need the usual CSRF token. Every answer about a download carries its media identity `{serverId, mediaId}`, the same pair a room queues.

| Route | |
|---|---|
| `GET /api/downloads/options?server=&media=` | What may be downloaded: original (name, size) and converted (qualities, audio and subtitle tracks), each with a reason when not. |
| `POST /api/downloads` | `{server, media, kind: 'original'|'converted', quality?, audio?: [ids], subtitles?: [ids], keepAudio?}` → the download's status (201). `429` with `limit: 'copies'` past `max_copies_per_person`. |
| `GET /api/downloads` | This person's downloads and how many copies they hold. |
| `GET /api/downloads/:id` | One download's status. |
| `DELETE /api/downloads/:id` | Stop it and release this person's hold, even after grant expiry or restart. Other viewers keep their holds. A finished copy stays available for reuse until eviction or expiry. |
| `GET`/`HEAD /api/downloads/:id/file` | The bytes. |

Status is truthful: `queued` (waiting for a conversion job), `preparing` (being written: `written` bytes on disk, `estimatedTotal`, `bytesPerSecond`, `encodeSpeed`, `progress`), `ready` (`size`, `etag`, `sha256`), `failed` (`reason`).

## Client protocol

- After **local removal** of a prepared copy, the browser sends `DELETE` for the grant. Offline, it saves the pending release in place of the download record and retries as the same account on reconnect, reload or before another request. Signing out, switching accounts or clearing site data discards pending releases. In that case the server may count the copy until it expires.
- The server stores a hash of each holder's latest grant ID in the prepared-file manifest. The hash permits release only. For older manifests, the browser includes the copy's ETag in `X-Download-ETag`. Tabs or devices using the same account can share a grant. Releasing that grant can stop another transfer using it. Other accounts have independent holds.
- **Originals**: `ETag` is derived from the source's version. Resume with `Range` and `If-Range: <etag>`; a changed file answers `200` with the whole new file. `If-Match` refuses a changed file with `412` instead.
- **Room playback** uses a saved original only when its size and ETag match the current file. A partial read stays bound to one download, even if another download of the same title appears. A complete converted copy may play when its `originalTag` matches the room's original. Only originals can supply partial reads. If the source version is unknown or the viewer chooses **Use room stream**, playback uses the room stream. Existing downloads remain playable offline.
- **A copy while it is written**: `Range` reads bytes already written (`206`, `Content-Range: bytes a-b/*`); a range past them is `416` with `Retry-After`. A `GET` with no `Range` follows the file as it grows and ends when it is finished (or the connection is cut if the encode fails). The ETag is weak (`W/"c-<id>-<attempt>"`) while written and strong with the same value once ready, so a resume across the finish still matches. A restart or retry is a new attempt with a new ETag: start over.
- **Finishing**: when a copy is ready, its status gives `mutablePrefix`: the bytes before the first Cluster, which FFmpeg rewrites when it finishes (header, durations, Cues). Fetch `0..mutablePrefix-1` again, then check the whole file against `size` and `sha256`. Everything after it is written once.
- **Errors** answer JSON `{error}` with the status code; nothing is served for a revoked grant (`404`), a disallowed library (`403`), a full disk budget (`507`, the copy fails with that reason) or a spent connection budget (`503`).

## Tests

`tests/downloads.test.js` (settings, grants and revocation, ranges and conditions, connection and job accounting, upload cap, per-person cap, original resume and ETag change, fetched originals, failed encodes, store restart and expiry, Server settings round-trip) and `tests/ffmpeg/downloads.test.js` (a real converted copy downloaded while it is encoded, resumed and verified).
