# Default room plan

Approved direction, December 8, 2026. **Not built yet.** Until it ships, [self-hosting](self-hosting.md) and [rooms and queues](rooms-and-queues.md) describe what the server actually does.
## Why

Rooms do two jobs: hosting several watch parties at once, which is rare, and keeping saved queues, such as one for a show. Neither should stand between someone and watching a video. Other watch-party products have no room concept, and people opening uburoom shouldn't have to learn one first.

`rooms.single_room` tried to solve this with a server-wide mode. It hid parts of multi-room one control at a time, so failures dropped people into multi-room screens with no way out. This plan replaces the mode with one model that covers both kinds of server.

## The model

A server can have a **default room**. It is an ordinary room with three differences: it always exists, it never closes, and it can be reset but not deleted. Everything else, including its queue, settings and invite, works like any other room.

Two settings describe every server, `rooms.default_room` and `rooms.creators`:

| Default room | Who can create rooms | Result |
| --- | --- | --- |
| On | Nobody | One shared room and one queue |
| On | Members | Most people land in one room, and more can be made when wanted |
| Off | Members | The lobby is the front door |
| Off | Nobody | Refused at startup: no room, and no way to make one |

Creation takes the same tier names as other server settings, `members`, `trusted`, `admins` and `operator`, plus `nobody`, which also applies in Admin mode.

New installations use On and Members. Both settings live in Server settings and apply after a restart.

Turning the default room off makes it an ordinary saved room with its queue and history. Turning it on again takes back the same room.

## Landing

- **Default room on:** with no other active room, you go straight into the default room. Otherwise you get the room chooser. `/` is where you land, and the address bar then shows `/room/<slug>` like any room.
- **Default room off:** you get the lobby, unless you followed a direct link.
- The server decides before it sends the page, so the page never shows one screen and then swaps to another.

An active room is one with viewers that the person is allowed to see.

## Being in and out of a room

- **Leave** is always available. It takes you out of the room without closing it, and you can keep browsing Media.
- **Being removed** works the same way, plus a notification that stays until dismissed. Removed people can come back.
- **Out of the default room** shows Rejoin. **Out of any other room** shows the lobby, which lists the default room.
- **Arriving or reloading** always puts you back in by the landing rule. Having left isn't remembered across reloads, because remembering it would bring back a flash of the wrong screen.
- **A room that won't open** says so on the stage and offers Try again.

## The default room when nobody is there

It never freezes or hides. When the last person leaves, the video pauses and keeps its position. Whoever arrives next sees it there, and playback controls follow the room's permissions.

## Permissions people see

Room settings lead with one choice, **Who can control playback? Everyone / Hosts**, with the full permission table under Advanced. Everyone means playback and queue control, including for guests when guests are allowed, but not kicking or settings. The default room starts on Everyone. Present viewers take over live control while the room leader is away, and the leader gets it back on return.

A later phase simplifies the named groups. Server tiers and room roles stay separate in the code, because who can get in, who runs a room and who runs the server are different questions. What changes is how many names people have to learn.

## Other approved behavior

- **Absent leader:** a leader who has never signed in isn't listed. After that, they appear under their real name.
- **Default room settings:** no Keep when empty, Close room or Transfer. Viewer limit, Mystery lineup, Permissions, Playback and Reset stay. A full room gets a clear screen.
- **Invite:** shown only when guests are allowed. Otherwise there is a plain way to copy the server's link.
- **Upcoming watch nights:** shown in the room as well as the lobby. The scheduler defaults to this room, and New room appears only for people who can create rooms.
- **Naming:** the default room can be renamed like any other room.

## Upgrades

| Server today | After the update |
| --- | --- |
| `rooms.single_room: true` | Default room on, nobody can create rooms, and its room becomes the default room |
| `rooms.single_room: false` or unset | Default room off, so nothing changes until the operator turns it on |

The config rewrite ships in the update runner's config migrations (`server/update-state.js`) and is documented in [upgrading](upgrading.md) and the release notes. `rooms.single_room` is then removed.

## How it gets built

1. **Server model and settings.** The default room is created at startup and recorded once. Reading the room list only reads, and its leader resolves once and is remembered, so a media-source outage can't block entry. `rooms.default_room` and `rooms.creators` replace `rooms.single_room`, with their config and database migrations, because the model can't be built on the old setting.
2. **Entry.** One explicit page state in both configurations (signed out, entering, in a room, out of a room). The server chooses the first screen. Per-button mode checks are removed rather than added to.
3. **Leave, removal and failure.** One out-of-room state shared by all three.
4. **Lifetime.** The last person leaving pauses the room and keeps its position. Empty rooms stopped hiding from people during their reconnect grace, for every room, when entry was built.
5. **Settings and permissions.** The two settings in Server settings, the Everyone / Hosts choice and the room settings cleanup.
6. **Upcoming and scheduling.**
7. **Removing what's left of single room mode.** The server's and page's remaining `singleRoom` flags, which entry replaces.
8. **Naming cleanup.** Simplifying the permission groups, as its own change with its own config migration.

Browser smoke coverage runs with the default room on and off, so neither path can drift unnoticed. Discord Activity entry is checked early, because it starts the page differently from a browser.
