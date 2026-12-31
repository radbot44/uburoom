# Default room plan

**Archived plan.** Approved December 8, 2026 and implemented on `main` after v0.12.0. See [default room behavior](../rooms-and-queues.md#default-room), [operator settings](../self-hosting.md#rooms-and-retention) and [upgrading](../upgrading.md) for current guidance.

## Why

The default room lets people watch together without choosing a room every time. Operators can still allow separate rooms or make the lobby the first screen. These settings replace the old `rooms.single_room` mode.

## The model

The default room is always public. It keeps its queue, settings and invite when empty. It can be renamed or reset, but never closed, transferred or deleted while it is the default.

Two settings describe every server, `rooms.default_room` and `rooms.creators`:

| Default room | Who can create rooms | Result |
| --- | --- | --- |
| On | Nobody | One shared room and one queue |
| On | Members | Most people land in one room, and more can be made when wanted |
| Off | Members | The lobby is the front door |
| Off | Nobody | Refused at startup: no room, and no way to make one |

Creation takes the same tier names as other server settings, `members`, `admins` and `operator`, plus `nobody`, which also applies in Admin mode.

New installations use On and Members. Both settings live in Server settings and apply after a restart.

Turning the default room off makes it an ordinary kept room. Turning it back on reuses that room if it still exists.

## Landing

- With a default room, people enter it unless another room they can see has viewers. In that case they get the lobby.
- Without a default room, people start in the lobby. Direct room links take precedence in either setup.
- The server chooses the first screen before sending the page. After entry the address shows `/room/<slug>`.

## Being in and out of a room

- **Leave** opens the lobby, where Media remains available. After leaving the default room, the lobby features that room with **Join**.
- [Removing a viewer](../rooms-and-queues.md#removing-viewers) ends their place in the room. A removed room guest loses the guest sign-in.
- Reloading follows the landing rule. If the default room won't open, the stage offers **Try again**.

## The default room when nobody is there

When the last viewer leaves, playback pauses and keeps its position. The next viewer can pick up there under the room’s permissions.

## Permissions people see

The default room starts with **Playback & queue**. Viewers, including room guests, can seek, choose videos, edit the queue, change Auto-play and continue without a host. They cannot remove viewers or change room settings. **Watch only**, **Play & pause** and **Advanced** are also available under **Permissions**. See [viewer controls](../ui-rooms.md#viewers).

Server tiers (Owner, Admin, Member) and room roles (Host (creator), Host, Viewer) are separate. A change of live playback controller does not transfer room ownership.

## Other approved behavior

- A configured leader appears by name after signing in for the first time.
- Room settings keep viewer limits, Mystery lineup, Permissions, Playback & queue and Reset. The default room has no visibility switch or **Keep this room** control.
- The default room offers **Copy link** for the server address unless guests are allowed, when it offers **Invite**.
- [Watch nights](../ui-rooms.md#watch-nights) appear in the lobby and the room. Their videos wait below the queue. The planner defaults to the current or default room. Only people who can create rooms see the separate room options.

## Upgrades

| Server today | After the update |
| --- | --- |
| `rooms.single_room: true` | Default room on, `creators: nobody`. The former single room becomes the default. |
| `rooms.single_room: false` | Default room off. The lobby remains the first screen. |
| `rooms.single_room` omitted | No value is written. The startup default is on. |

The [update runner](../../server/update-state.js) preserves explicit modern settings and migrates the old leader keys to `rooms.default_room_leader`. To keep the lobby first, set `rooms.default_room: false` and allow room creation.

## How it gets built

[Room setup](../../server/watch-rooms.js) runs at startup. The default room remembers its leader, so a later media-source outage cannot block entry. The server selects the landing screen, and the page shares one lobby for leaving, removal and failure. Permission presets and [tier changes](../accounts-and-access.md#server-tiers) followed separately.

Verify browser entry with the default room both on and off. Discord Activity starts differently and needs its own check. See [testing](../testing.md).
