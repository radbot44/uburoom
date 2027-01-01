# Rooms and queues

Each room has its own queue and playback position. To save a separate room’s queue, turn on **Keep this room** before closing it. Joining a friend? Start with [watching together](watching.md).

## Default room

**Main room** is the default room on a new server, and the server address opens it. If you’re alone there with nothing on and people are in another room you can join, it says where and offers **Join them**. The lobby is at `/lobby`. If there’s no default room, the server address opens the lobby. Other rooms have their own address, such as `/movie-club`.

Anyone admitted to the default room can open it without a host. **Leave** takes you to the lobby, where you can browse Media and select **Join** to return. If the room fails to open, choose **Try again**. When the last viewer leaves, playback pauses. The room keeps its position, queue, settings and invite.

The default room stays public on the server. You can rename it, but you can’t close, transfer or delete it. **Reset room** clears playback, the queue, history and scheduled nights, resets permissions and replaces the invite. See [server settings](self-hosting.md#rooms-and-retention) and [changes from single-room mode](upgrading.md#current-storage-contract).

## Start a room

Use **Main room** to watch together in the shared room. For a separate queue and invite, choose **Separate room** in the lobby (**New room** if there’s no default room). Choose who can find it and select **Start room**. If the button is missing, check [who can create rooms](self-hosting.md#rooms-and-retention).

This lobby has no default room. **Join** opens Friday night at the current position. **New room** starts a separate queue.

![Lobby showing an open screening of The General, the Join button and New room in the upper right.](images/lobby.webp)

![Start a room with a name, who can find it, and Keep this room enabled.](images/start-room.webp)

## Invite people

Select **Invite** on the empty stage or use **Share room** to copy an invite. In the default room with guests off, **Copy link** copies the server address instead. To invite friends without accounts, [allow guests on the server and in the room](self-hosting.md#room-invites-and-guests). For network invites, **Show QR code** offers the same link. If a host replaces the invite code, copy the new link. The open dialog updates automatically.

![Share Friday night shows the invite link, a Copy button and who can use the link.](images/invite.webp)

Check the message below **Copy**. If it says the link opens only on this computer, [set up a network address](remote-access.md) before sending it.

When you paste an invite into Discord or another chat, anyone with the link can see the room name, even for a private room. If guests can join without signing in, the preview also shows the watch night, what is playing or planned, and its picture. For some videos, that picture is a frame from the video. If joining needs a sign-in, the preview shows only the room name. Mystery hides each title and its picture until it starts.

A link copied from a watch night previews that night. In Discord, times appear in each reader's own time zone.

Chat apps may keep an earlier preview after you change the video, turn off guests or replace the link.

## Share a file directly

**Add a file to this room** remembers your last choice on this device. **Everyone has a copy** syncs playback without sending the file. With **Share directly**, other viewers receive it from your browser, so keep your tab open. **This room only · Temporary** uses server storage when enabled.

Open the **···** menu on a browser file to share it, pick a copy, or upload it. The room keeps playing during the upload, then reloads the same queue entry at its current position. **Save to library** saves a separate copy if you have permission. **Uploads** in the Room panel controls receiving, preloading, upload speed, and whether you help share pieces. Choosing **Watch directly** allows receiving shared files for this room visit. After refreshing you may need to select the file again.

Direct sharing requires UbuPlayer and a secure connection. Browsers use Cloudflare STUN by default to help viewers on different networks connect. Cloudflare sees your public IP address during discovery. Video travels directly between viewers, who can also see each other's IP addresses. If a network blocks direct connections, use your own copy or a server upload.

Use **Server settings → Rooms → Allow direct file sharing** to turn sharing on or off. Save and restart the server to apply the change. Operators can set `rooms.direct_stun` to a custom list of STUN URLs or `[]` to disable STUN.

## Room lifecycle

| Action | What happens |
| --- | --- |
| Create | Starts a separate, temporary room with its own invite and settings. Names can repeat. |
| Leave | Returns you to the lobby. Playback pauses when the last host leaves unless **Continue without hosts** is enabled. |
| Close room | Ends playback for everyone in a separate room. A temporary room can disappear along with its queue. See [what stays](#keeping-a-room-for-next-time). |
| Reopen | The creator, an assigned host or someone in Admin mode can reopen a retained room. Its saved video returns paused. |
| Delete | After confirmation, permanently removes a separate room, its queue, history and scheduled watch nights. The default room offers Reset instead. |
| Server restarts | Saved playback returns paused while viewers reconnect. A crash can lose the most recent progress. |

If the saved video is missing or its source is unavailable, the room keeps its place. A host can retry, choose a replacement, or remove it.

### Keeping a room for next time

Open the rooms menu from your room’s name to find **Saved queues** and **Start a separate room** when available. A closed room uses no active playback slot.

- **Kept.** Turn on **Keep this room** at creation or in Room settings, or choose **Keep** in Saved queues. Kept rooms stay until deleted unless the operator enables [inactivity cleanup](self-hosting.md#rooms-and-retention).
- **Unfinished.** A temporary room with a current video under 90% watched stays for seven days from its last use. An upcoming queue, history or suggestions alone cannot save it.
- **For watch nights.** A scheduled night keeps its room until the night ends. If it never started and still has videos, the room stays until a host reschedules, empties, moves or cancels the lineup. Moving those videos into a closed room's queue turns on **Keep this room**.
- **Tidy up old rooms** lets creators and active administrators review rooms from before schema 24. They stay until reviewed. Open rooms and rooms needed for watch nights are protected.

![Saved queues lists a room kept for a watch night, its start time and the Open button.](images/saved-queues.webp)

## Roles and permissions

The creator chooses hosts and viewer permissions and keeps ownership when someone else runs playback. [Server tiers](accounts-and-access.md#server-tiers) are separate from room roles. The default room’s configured leader appears in the roster after first sign-in.

Choose **More options → Permissions** when creating a room or **Room settings → Permissions** later. The choice applies to viewers in this room, including room guests. Viewers can’t remove people or change room settings.

| Preset | Viewer controls |
| --- | --- |
| Watch only | Hosts control playback and the queue. |
| Play & pause | Play, pause and suggest videos. |
| Playback & queue | Also seek, choose videos, edit the queue, change Auto-play and continue without a host. The default room starts here. |

Use **Advanced** for individual controls. Separate rooms start with the operator’s configured permissions, usually **Play & pause**.

![Room settings with Permissions selected, the Play & pause preset and individual controls under Advanced.](images/permissions.webp)

- **Add hosts** lets assigned hosts appoint others. It starts off. The creator or an active administrator can remove a host. Stepping down can cost you access to a closed or private room.
- **Everyone is host** gives admitted members host controls. Room guests stay viewers. Only the creator can toggle it. Explicit assignments survive and are needed to reopen a room as a host.
- **Admin mode** gives a server administrator room management while active. The creator still owns the room and can transfer a separate room to an assigned host.
- **Continue without hosts** keeps playback going after the last host leaves. Viewers keep their existing controls.

### Removing viewers

A host with permission to remove viewers can disconnect someone from the room across all their tabs. Only the room’s creator or an active administrator can remove another host. Nobody can remove the leader or use this control on themselves.

| Person removed | What happens next |
| --- | --- |
| Member in a public room | Can rejoin if they still qualify for the server. |
| Invited member in a private room | Loses the room invitation. They need a fresh invitation or the replacement room code. |
| Room guest | Their guest session ends. The current code stops working for their account and browser. |

## Queue and history

**Now playing**, **Upcoming** and **History** show what the room is watching, what comes next and what it has played. Repeated titles keep separate progress.

To reorder a title, point to its row or focus a button in it. Use **Move earlier** or **Move later**. In this example, moving the second copy of *The General* earlier would put it ahead of *The High Sign*.

![Queue with The High Sign next and an up arrow on the second upcoming video.](images/queue.webp)

- **Add** appends a video. The first addition to an empty room becomes current and starts only with Auto-play on. **Play now** switches immediately and saves the interrupted video in history.
- **Next** plays the first upcoming item. **Previous** restarts the current video once you're far enough into it, or returns to the previous item near the beginning.
- **Go back to** returns to an item in history. An unfinished video resumes at the room's saved position. A completed video starts again. Items played since then go back into Upcoming in order.
- Removing the current video lets you stop playback or advance to the next item. The discarded video stays out of history.
- Adding a show or season queues its available episodes together. You can choose whether to include specials or episodes the room already finished. Episodes released later need to be added separately.
- The room remembers its own progress. Clearing the visible history preserves the completion record used by **Unfinished by this room**. Personal watch-state reporting is a [separate viewer choice](accounts-and-access.md#plex-activity-and-viewer-attribution).
- **Suggestions** survive restarts and closing for as long as the room is retained. A suggestion disappears when its last supporter withdraws. In a closed room's watch-night lounge, viewers with permission can suggest, and the creator, assigned hosts and active administrators can accept or dismiss.
- **Mystery lineup** in Room settings hides titles from everyone except the creator, assigned hosts and active administrators. Others see a count and total runtime. A title appears when it starts playing and stays visible. Skipped, removed or unavailable unrevealed titles stay hidden, including in history, Activity, library progress, lobby cards and next-episode offers. A matching suggestion clears on reveal, after the countdown.

### Watch nights

If you can [schedule watch nights](self-hosting.md#watch-nights), choose **Schedule** under Watch nights in the lobby or **Tools → Schedule in this room**. You can also start from a title’s details in Media.

1. Check the room in the planner. It selects the current room or, if you can schedule there, the default room. New room options appear only if you can create rooms.
2. Add titles with the pink **+** in Media, up to 20 selections at a time. A show or season adds its episodes. The lineup sets the duration, up to 12 hours.
3. Choose a name and start time, then select **Schedule**. For immediate playback, add a title, choose **Now** and select **Start**.

| Plan the night | Check the order |
| --- | --- |
| ![Watch night planner with two films, the start time and the Schedule button.](images/watch-night.webp) | ![The pink lineup under Queue shows The High Sign first, followed by The General.](images/lineup.webp) |

Use **⋯ → Edit** for the description, duration, time zone, cover and Discord details. The planner rejects skipped or repeated local times during daylight-saving changes.

- Each night has a separate lineup in pink below the queue. Auto-play stops before it. Only the night’s hosts can edit it. **Keep titles secret** makes a Mystery night. Unplayed titles stay hidden even after the night ends.
- **Start watch night** in an open room puts its videos first. Choose **When this video ends** or **Right now**. Starting now puts the interrupted video back after the lineup at its saved position. The earlier queue follows. Starting a new night ends the previous one. The night gets its full duration, measured from its first video when waiting for playback. If it never starts, pick a new time, move its videos to the queue or cancel it.
- **Opening a closed room for a night** is available up to 60 minutes early. Its lounge lets hosts arrange the lineup before opening. Opening early preserves the planned end. Closing can mark only the active night complete. Optional Discord events and posts retry independently of playback. See [watch nights](self-hosting.md#watch-nights) and [the protocol](wire-protocol.md).

When a watch night is less than a day away, the waiting screen counts down. Hosts see **Open room** when they can start. Viewers join automatically when a host opens it.

![Host view of the countdown with Copy invite and Open room.](images/countdown.webp)

### Uploads in the queue

- **Still uploading** means an indexed MP4, M4V, MOV, MKV or WebM can play before upload finishes. The browser can send the index first. The server checks streams, requires at least eight seconds or the whole shorter video, and estimates whether the upload will stay ahead. Other files wait for verification.
- **Seeking past the upload** makes the uploader send that part next and fill skipped gaps later. The whole room waits for enough data, even with shared buffering off. The same applies when playback catches up. Web links and YouTube arrive in order, so seeks stay within the available part. Saving to a library and downloading require a finished upload.
- **Deleting an uploaded video** removes it from all queues, regardless of playback permissions. File deletion follows the room's host or uploader rights, or the Uploads library policy. Current entries in open and closed rooms become **interrupted**. The ending screen and Activity identify who deleted it. An upload that stops mid-playback also interrupts the video. Auto-play can advance in either case.
- Duplicate uploads to the same room or Uploads library point to the existing copy. A file already saved to Uploads cannot be uploaded again to a room.

## Autoplay

Auto-play is on by default. After a video ends, you have ten seconds to cancel before the next queued video starts. Nothing is added automatically. With an empty queue, the ending screen may offer the next episode. Playing it does not queue later episodes.

### Playback completion details

A natural ending needs current-generation decoded progress (two seconds, or half of a clip under four seconds), a fresh near-end sample and an ended signal. Reaching the duration on the clock is insufficient. An authorized seek to the endpoint also finishes the video, without decoder readiness there or extra watched-time credit.

Completion archives the occurrence, clears its bookmark and unloads the stream. A countdown survives edits that leave the next item unchanged, restarts if the next item changes and ends on cancellation, pause, seek, role or epoch change, closure, an empty room or an empty queue. Adding to an empty queue at the ending screen respects Auto-play.

With Auto-play off, Play selects the successor if authorized to choose media or play while idle. Use Restart or history replay to watch the completed item again. Transitions recheck authority after preparation and commit the outcome, successor and bookmark together. A failed transition must not consume or skip items.

## Room recovery details

See [what keeps a room](#keeping-a-room-for-next-time) and [server retention settings](self-hosting.md#rooms-and-retention). Turning **Keep this room** on counts as use for `rooms.inactive_days`. Room retention is independent of personal Plex reporting.

Previously open rooms reserve recovery slots, return paused and admit original participants with fresh authorization. Auto-resume requires prior playing intent, all expected accounts back before expiry, fresh readiness and a present authorized controller; otherwise remain paused. No old stream or countdown is restored.

An empty room within reconnect grace can be entered by anyone it admits, and it retains its command mailbox and reservations, including the default room and during lobby refresh. Playback controls require rejoining; permitted queue edits update saved state without loading streams or consuming reservations. If an edit changes the current occurrence, the saved selection survives Close or restart and replaces the retained playback snapshot when the host reconnects. Prepare and reauthorize that selection before adoption; failure preserves the reservation for retry. Adoption starts the new occurrence paused with fresh media state and clears old-media reservations and track choices. Queue edits that leave the current occurrence unchanged preserve ordinary reconnect behavior.

Deletion validates permission and room revision before clearing recovery reservations, waits for live-room cleanup, cancels any scheduled Discord watch-night events for that room, then removes the durable row.

Default room reset validates creator or active Admin authority and room revision, cancels any scheduled Discord events for the room, clears playback, live viewers/guest sessions, queue, history, invites, invite blocks, hosts, and pending host grants, turns guest access off, rerolls the invite code, and restores configured default hosts while keeping the fixed room UUID and operator/account/key identity.

Verified natural completion belongs to the room once accepted: canceling its observation request or disconnecting that viewer does not cancel completion. The completion marker is committed with unloading the finished media, after the durable queue write. An aborted pre-commit attempt leaves the loaded media eligible for a later completion.

## Persistence and concurrency

Folder scans publish complete catalogs from bounded workers, preserving entries added to the index during the scan. Playback still requires current access and file checks. Bulk additions apply exclusions before probing and can share in-flight probes for one file revision. The commit rechecks eligibility and queue revision. Capacity errors count playable additions, which may require inspecting every new file.

Jellyfin shares overlapping availability reads within one source and library scope. Each viewer can cancel independently. Provider failure leaves availability unknown until a later refresh.

Use the server’s single direct SQLite connection and short transactions. Room, checkpoint and queue revisions are independent. Keep one current occurrence, contiguous upcoming ranks and canonical memberships.

Checkpoint progress outside the sync tick and at lifecycle changes. Acknowledge durable edits and Close only after commit. Recheck the room epoch, media and stream generations, occurrence IDs and expected revisions after waits. Refresh stale work without replaying it. Media work has a 30-second default timeout. Preloads and transitions allow longer provider preparation limits, including 120 seconds with YouTube.

Final removal captures the occurrence before detaching it and saves that snapshot after earlier checkpoints. Close clears restart participation and play intent. Shutdown preserves them. Deferred saves cannot revive detached rooms. Close cancels uncommitted preparation and waits for cleanup. Detach and release resources even if the final checkpoint fails. Shutdown has one 35-second drain deadline and still attempts provider, reporting and database closure after failure. Report failure if work ignores cancellation past that deadline.

Page queue and history separately from playback snapshots. Bound catalog expansion and socket messages. Send show or season IDs for bulk adds. Check access to saved metadata and artwork.

Schema/transfer rules belong in [upgrading](upgrading.md). UI presentation belongs in [design](design-guide.md).
