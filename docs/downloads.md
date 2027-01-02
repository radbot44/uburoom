# Downloads

You can save a video for offline playback if the operator allows downloads for that library. Guests using a room invite can watch but can’t download.

## Save and play a video

1. In **Media**, open a movie or episode and select **Download**. Choose an original or a converted copy if both are available.
2. Choose where to save it if prompted. Open **Downloads** in Media to pause or resume the transfer.
3. Once the download finishes, select **Play** in Downloads to watch offline. In a room, the player uses a matching copy automatically. To switch back, choose **Player settings → Playback → Playback source → Use room stream**.

Clearing site data deletes copies in browser storage. Signing out or losing access also clears browser-managed downloads. Files you saved to a folder stay on disk. [Return to the viewing guide](watching.md)

## Configuration

Configure `downloads:` in `config.yaml` or use [Server settings → Downloads](ui-administration.md#downloads). Downloads are off by default.

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Allow downloads. |
| `allow_original` | `true` | Whole original files. They keep working when transcoding is disabled. |
| `allow_converted` | `true` | Converted Matroska copies. They follow `transcoding:` (policy, outputs, encoder, qualities). With conversion disabled or no uburoom format in `transcoding.outputs`, they are off and `npm run doctor` says why. |
| `libraries` | left out | Left out: every library of every source. Otherwise source id → `true` (every library), `false` (none) or a list of that source's library ids; a source left out offers none. Removing a source in Server settings removes its entry. |
| `max_copies_per_person` | `3` | Prepared copies one person may have queued, preparing or ready at once. A failed copy does not count. |
| `max_upload_mbps` | `0` | Server-wide cap on download serving; `0` is no cap. |
| `keep_hours` | `72` | A prepared copy is deleted this long after its last use, never while a download of it is running. |
| `max_total_gb` | `100` | Disk budget for prepared copies. Copies nobody holds go first, least recently used first. |
| `directory` | `''` | Blank: `<data_directory>/downloads`. |

Converted copies share `transcoding.max_jobs` with playback and wait for a free job with no viewer waiting. Each active transfer counts against `server.max_connections`.

## Developer reference

[Code](#code) · [API](#api) · [Client protocol](#client-protocol) · [Browser controls](ui-player.md#browser-downloads) · [Tests](#tests)

### Code

- **Source capability** (`server/media-provider.js`) — A scope's `download(id)` provides a `DownloadSource` with media and library IDs, file metadata, a version that changes with the bytes, a `fetch` flag for originals that must be stored first, and `read()` for a single range. Plex, Jellyfin, folders, the saved Uploads library and server-cached YouTube videos support it. Embedded YouTube playback alone does not. The pipeline never reads source settings.
- **Grants** (`server/admission/downloads.js`): the only code that decides who may download what: `downloads:` settings, the library allowlist, and the person's admission. Checked when issued, on every request, again after awaited provider work, and every minute during a long download. Revoked with the person's access (`revokeAccountSessions`) or on their own; revoking ends open downloads. Grants are in memory: after a restart the client asks again.
- **Prepared-file store** (`server/downloads/store.js`): one folder, one JSON manifest per copy. A copy is shared by everyone who asks for the same settings of the same file version. A restart starts an unfinished copy again as a new attempt.
- **Converted copies** (`server/downloads/convert.js`): one FFmpeg process per copy reading the source through the pipeline's loopback bridge (the provider's credential never reaches FFmpeg), writing Matroska with `-reserve_index_space` so the Cues land at the front. Picture size and bitrate come from the room quality ladder (tone-mapped to SDR like room conversion); audio is Opus at the source's channel count (up to 7.1) or kept as it is; subtitles are copied (embedded or the source's external files), with fonts for styled ones.
- **Fetched originals**: a source whose bytes cannot be read again later (YouTube's evicting cache, future remote media) has its file fetched into the store and served from there, like a copy.
- **Serving** (`server/downloads/serve.js`, `index.js`): Range, `If-Range`, `If-Match`, `HEAD`, `Content-Disposition`, the shared upload cap and the connection budget.

### API

All routes need a signed-in, admitted person; writes need the usual CSRF token. Every answer about a download carries its media identity `{serverId, mediaId}`, the same pair a room queues.

| Route | Request and result |
|---|---|
| `GET /api/downloads/options?server=&media=` | What may be downloaded: original (name, size) and converted (qualities, audio and subtitle tracks), each with a reason when not. |
| `POST /api/downloads` | Send `server`, `media` and `kind` (`original` or `converted`). Conversion options include `quality`, `audio` (up to 8 track IDs), `subtitles` (up to 16 IDs) and `keepAudio`. Returns the download status (`201`) or `429` with `limit: 'copies'` when the personal copy limit is reached. |
| `GET /api/downloads` | This person's downloads and how many copies they hold. |
| `GET /api/downloads/:id` | One download's status. |
| `DELETE /api/downloads/:id` | Stop it and release this person's hold, even after grant expiry or restart. Other viewers keep their holds. A finished copy stays available for reuse until eviction or expiry. |
| `GET`/`HEAD /api/downloads/:id/file` | The bytes. |

A download can be `queued` (waiting for a conversion job), `preparing` (being written: `written` bytes on disk, `estimatedTotal`, `bytesPerSecond`, `encodeSpeed`, `progress`), `ready` (`size`, `etag`, `sha256`) or `failed` (`reason`).

### Client protocol

The browser store, runner and worker live in `web/download-*.js`. The room and offline player use `web/watch/downloads.js`, `downloads-ui.js` and `offline-player.js`.

- After **local removal** of a prepared copy, the browser sends `DELETE` for the grant. Offline, it saves the pending release in place of the download record and retries as the same account on reconnect, reload or before another request. Signing out, switching accounts or clearing site data discards pending releases. In that case the server may count the copy until it expires.
- The server stores a hash of each holder's latest grant ID in the prepared-file manifest. The hash permits release only. For older manifests, the browser includes the copy's ETag in `X-Download-ETag`. Tabs or devices using the same account can share a grant. Releasing that grant can stop another transfer using it. Other accounts have independent holds.
- **Originals**: `ETag` is derived from the source's version. Resume with `Range` and `If-Range: <etag>`; a changed file answers `200` with the whole new file. `If-Match` refuses a changed file with `412` instead.
- **Room playback** (`delivery=local`) uses a saved original only when its size and ETag match the current file. A partial read stays bound to one download, even if another download of the same title appears. A complete converted copy may play when its `originalTag` matches the room's original. Only originals can supply partial reads. If the source version is unknown or the viewer chooses **Use room stream**, playback uses the room stream. Existing downloads remain playable offline.
- **A copy while it is written**: `Range` reads bytes already written (`206`, `Content-Range: bytes a-b/*`); a range past them is `416` with `Retry-After`. A `GET` with no `Range` follows the file as it grows and ends when it is finished (or the connection is cut if the encode fails). The ETag is weak (`W/"c-<id>-<attempt>"`) while written and strong with the same value once ready, so a resume across the finish still matches. A restart or retry is a new attempt with a new ETag: start over.
- **Finishing**: when a copy is ready, its status gives `mutablePrefix`: the bytes before the first Cluster, which FFmpeg rewrites when it finishes (header, durations, Cues). Fetch `0..mutablePrefix-1` again, then check the whole file against `size` and `sha256`. Everything after it is written once.
- **Errors** answer JSON `{error}` with the status code; nothing is served for a revoked grant (`404`), a disallowed library (`403`), a full disk budget (`507`, the copy fails with that reason) or a spent connection budget (`503`).

### Tests

`tests/downloads.test.js` (settings, grants and revocation, ranges and conditions, connection and job accounting, upload cap, per-person cap, original resume and ETag change, fetched originals, failed encodes, store restart and expiry, Server settings round-trip) and `tests/ffmpeg/downloads.test.js` (a real converted copy downloaded while it is encoded, resumed and verified).
