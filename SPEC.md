# uburoom product specification

uburoom is a self-hosted watch party for browsers and Discord Activity. A host can offer Plex, Jellyfin, local folders, YouTube and managed uploads. Discord integration is optional. One Node process serves the web app, room connections, authentication, catalog and media APIs. SQLite stores accounts, rooms, queues and viewing history.

This contract describes the checkout. See the [roadmap](ROADMAP.md) for priorities, [testing](docs/testing.md) for measured support and [release notes](docs/releases.md) for changes since the last tag.

## Watch rooms

New installations open the public **Main room** by default. If another visible room has viewers, visitors can choose a room. Turning off `rooms.default_room` makes the lobby the starting point. Direct links still target the requested room. The default room can be reset but never closes while enabled. [Default room rules](docs/rooms-and-queues.md#default-room)

`rooms.creators` controls who can start separate rooms. A creator can assign hosts. Live playback control can pass to another viewer without granting a permanent role. Admin mode grants explicit room overrides. Only verified server operators manage server settings.

Rooms have individual invites (`/join/<code>`). A member can use one to enter a private room. When the server and room both allow guests, an invite can also admit someone to that room alone, without host privileges. **Everyone admitted can watch every shared library** through the source's credential. Check access before and after asynchronous catalog or media work.

Separate rooms are temporary by default. A queue alone does not keep a room. **Keep this room**, an unfinished video and a watch night have different retention rules. A night's lineup waits below the regular queue until a host starts it. Saved rooms retain roles, permissions, bookmarks, queues and history. After restart, automatic resumption requires earlier play intent, the expected viewers returning within the recovery window, fresh readiness and an authorized controller. Never restore live viewers, consent or streams from disk. See [rooms and queues](docs/rooms-and-queues.md).

Keep account UUIDs stable across verified links and merges. Preserve the original credential key and protect device, browser and provider credentials. Keep local history separate from provider reporting. Eligible linked Plex accounts default to activity reporting. Personal Plex and Jellyfin watch-state writes require viewer opt-in and source permission. See [accounts and access](docs/accounts-and-access.md).

## Watch-room commands & synchronization

The [room connection](docs/wire-protocol.md) uses an authenticated WebSocket at `/watch-socket`. One command engine checks the actor, target, permissions, current room and media generation, and command expiry. Reject ambiguous, stale and unauthorized actions. An acknowledgement confirms a command's outcome. Playback needs decoded evidence.

The server owns the timeline, scheduled actions and readiness gates. Viewers estimate server time and correct drift using filtered presentation samples and proportional speed changes. Keep late joins and recovery local to the viewer. Only the room buffering policy may pause healthy viewers for one viewer’s stall. If an upload has yet to reach the shared position, the room waits for the missing media. See [sync core](docs/sync-core.md).

Playback should start smoothly, preload while paused, retain bounded rewind data, show actual buffered ranges and recover from seeks and delivery failures. Respect bitrate and memory limits. Preserve each viewer's quality, audio, subtitles and volume choices across delivery changes. Verify picture, sound, captions and timing on the claimed clients. See [playback reliability](docs/playback-reliability.md).

## Boundaries

Keep the service in one repository and the reusable core in `shared/sync/` independent of providers and storage. Keep codec probes in development diagnostics. Native companions can use the same protocol, expiring handoff tokens and `delivery=local` without changing timeline authority. Companion clients and managed hosting remain optional.

Ship reviewed migrations through the [update procedure](docs/upgrading.md). Preserve identities, keys and a matched rollback path for supported releases. Check [third-party provenance](docs/third-party.md), distribution contents and installation evidence before publication.
