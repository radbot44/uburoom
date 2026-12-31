# Rooms and queues

A room has its own invite link, queue, and place in the video. Leave when you're done watching on your device. Close the room when you want to end the watch party for everyone and come back to it later.

Use **Share room** to copy the current invite. For network addresses, **Show QR code** offers the same link. After rerolling an invite, reopen Share room for the new link. The viewer list shows who joined. Confirm picture and sound on the viewing device.

When you paste an invite into Discord or another chat, anyone with the link can see the room name, even for a private room. If guests can join without signing in, the preview also shows the watch night, what is playing or planned, and its picture. For some videos, that picture is a frame from the video. If joining needs a sign-in, the preview shows only the room name. Mystery hides each title and its picture until it starts.

A link copied from a watch night previews that night. In Discord, times appear in each reader's own time zone.

Chat apps may keep an earlier preview after you change the video, turn off guests or replace the link.

## Share a file directly

In a saved room, **Add a file** remembers your last choice on this device. **Everyone has a copy** syncs playback without sharing bytes. **Share directly** lets viewers receive the video from the room. Keep your tab open. **Upload to server** uses the server's temporary storage when enabled.

Open the **···** menu on a browser file to share it, pick a copy, or upload it. The room keeps playing during the upload, then reloads the same queue entry at its current position. **Save to library** saves a separate copy if you have permission. **Uploads** in the Room panel controls receiving, preloading, upload speed, and whether you help share pieces. Choosing **Watch directly** allows receiving shared files for this room visit. After refreshing you may need to select the file again.

Direct sharing requires UbuPlayer and a secure connection. Browsers use Cloudflare STUN by default to help viewers on different networks connect. Cloudflare sees your public IP address during discovery. Video travels directly between viewers, who can also see each other's IP addresses. If a network blocks direct connections, use your own copy or a server upload.

Use **Server Settings → Rooms → Allow direct file sharing** to turn sharing on or off. Save and restart the server to apply the change. Operators can set `rooms.direct_stun` to a custom list of STUN URLs or `[]` to disable STUN.

## Room lifecycle

| Action | What happens |
| --- | --- |
| Create | Starts a separate room with its own invite and settings. Two rooms can have the same name. |
| Leave | Takes you out of the room. If the last host leaves, playback pauses unless **Continue without host** is enabled. |
| Close | Ends playback for everyone and saves the room, queue, and current position. |
| Reopen | The creator, an assigned host, or someone in Admin mode can reopen the saved room. The saved video returns paused. |
| Delete | After confirmation, permanently removes the room, its queue and history, and its scheduled watch nights. |
| Server restarts | uburoom recovers the last saved room state. A crash can lose the most recent progress. Playback initially returns paused. |

If the saved video is missing or its source is unavailable, the room keeps its place. A host can retry, choose a replacement, or remove it.

### Keeping a room for next time

A room goes when everyone leaves. If a video is unfinished, it stays under **Saved queues** for 7 days so you can resume. Turn on **Keep this room** when starting it or in Room settings, or select **Keep** in Saved queues, to come back to its queue later. A queue on its own does not keep a room. A scheduled watch night keeps its room until it ends, or while a night that never started still has videos. Closed rooms use no active playback slot. A closed room with a watch night shows its lineup in a lounge, where its creator, assigned hosts and Admin mode can arrange it before opening the room ([watch nights](self-hosting.md#watch-nights)). A title staged first waits as the current entry without playing; it also keeps the room until it is watched.

## Roles and permissions

The room creator chooses who hosts and which controls viewers can use. By default viewers can play or pause. Hosts also get ordinary playback and queue controls. Guests always have viewer permissions, even in a room with **All hosts** enabled.

**Start a separate room** (**New room** on servers without a main room) uses the server's configured permissions. Under **More options → Permissions**, choose **Watch only**, **Play & pause** (also allows suggestions), or **Playback & queue** (also allows seeking, choosing videos, editing the queue and continuing without a host). Choosing a preset replaces the defaults for this room only. Open **More options → Permissions → Advanced** to review individual controls.

- **Add hosts** lets an assigned host appoint another host. It's off by default. The room’s creator or an active administrator can remove a host, and an assigned host can step down. Stepping down can cost you access to a closed or private room.
- **All hosts** lets admitted members in the room use host controls. Only the room’s creator can switch it on or off. Turning it off restores the individual assignments. Assign a host explicitly if they need to reopen the room later.
- **Admin mode** lets a server administrator manage a room while the mode is active. The creator still owns the room. The creator can transfer ownership to an assigned host, except on a single-room server.
- **Continue without host** lets playback continue after the last host leaves. Viewers keep their existing controls.

### Removing viewers

A host with permission to remove viewers can disconnect someone from the room across all their tabs. Only the room’s creator or an active administrator can remove another host. Nobody can remove the leader or use this control on themselves.

| Person removed | What happens next |
| --- | --- |
| Member in a public room | Can rejoin if they still qualify for the server. |
| Invited member in a private room | Loses the room invitation. They need a fresh invitation or the replacement room code. |
| Room guest | Their guest session ends. The current code stops working for their account and browser. |

## Queue and history

**Now playing** is the current video. **Upcoming** shows what the room will play next, in order. **History** lets you return to something the room played earlier. Adding the same video twice gives it two separate places in the queue, each with its own progress.

Use **Add** to put a video at the end of the queue while the current one plays. Use **Play now** to switch immediately. The interrupted video goes into history with its position saved.

- The first item added to an empty timeline becomes current and starts only if Auto-play is enabled.
- **Next** plays the first upcoming item. **Previous** restarts the current video once you're far enough into it, or returns to the previous item near the beginning.
- **Go back to** returns to an item in history. An unfinished video resumes at the room's saved position. A completed video starts again. Items played since then go back into Upcoming in order.
- Removing the current video lets you stop playback or advance to the next item. The discarded video stays out of history.
- Adding a show or season queues its available episodes together. You can choose whether to include specials or episodes the room already finished. Episodes released later need to be added separately.
- Suggestions are saved with the room: they survive closing and restarts, keep a closed room from cleanup while any are pending, and leave with the last person agreeing. Anyone the room lets suggest can suggest in its lounge while it is closed; its creator, assigned hosts and Admin mode accept or dismiss them there.
- A **Mystery lineup** hides queued titles from everyone but the room's curators (creator, assigned hosts, Admin mode). Turn it on in Room settings, or schedule a Mystery night: the night's Mystery applies while the room is open for it (either opened from Lobby/Lounge for a qualifying night, or started in an open room with **Start watch night**). Others see how many titles remain and their total runtime; each title shows once it starts playing, and stays shown. A Mystery night's title that is passed over or removed before it starts stays out of everyone else's history, and Activity calls it "Mystery title". Missing or unavailable unrevealed titles remain redacted as mystery entries. Library progress, a saved room's Lobby card and the next-episode offer also wait for the reveal. A matching suggestion stays visible through the countdown and clears when playback reveals that title. Other suggestions stay in place.
- **Watch nights in the queue**: a night's videos belong to that night, not to the queue. They wait in a pink group below it, only the night's hosts can change them, and Auto-play stops before them. **Start watch night** puts them at the front of the queue at any time, when the current video ends or right away; anything queued earlier follows. A night its host starts runs its whole length from then, however early; one waiting behind a video, or for Play, runs it from its first video. Opening the room ahead of time keeps the planned end. A night whose time passed without a start keeps its videos until a host picks a new time, moves them to the queue or cancels it.
- **Showtime, Discord events, and resilience**: Opening a closed room for a night within 60 minutes of its start (`eventKey` + `eventVersion`), or **Start watch night** in an open one, transitions its optional External or Voice Discord event, updates any configured showtime room card, and marks the room's active night. Closing the live room offers **Mark tonight’s watch night complete** (`completeEvent`) scoped only to that active night so later scheduled nights stay untouched. Discord Gateway updates and startup/background retries reconcile edits, cancellations, and moves, while Discord API outages or Voice channel departures leave local room playback and invites unaffected. Discord Activity launches resolve against verified guild membership (`activity.resolve`) after direct `?room=` links, sending entrants directly to a single matching live room, showtime lounge, chooser, or lobby.
- MP4, M4V, MOV, MKV and WebM uploads with a usable index can play before uploading finishes. If the movie index or Matroska cues are near the end, the browser sends that part first and continues from the beginning. After checking the streams, the server estimates when playback can start ("Ready in ~N min") and enables it ("Still uploading") once it has at least 8 seconds, or the whole video if shorter, and the upload should stay ahead of playback. Other files can play after full verification.
- During playback, a seek can go anywhere (owner-approved 2026-12-07). A seek into a part not uploaded yet holds the **whole room** there ("Waiting for this part of the video to arrive", with an estimate once known); the uploader's browser sends that part next, and the room starts together once it should keep ahead of playback. The upload then carries on to the end and fills in what it skipped last. Finishing the video still skips to the next queue entry. If playback catches up with the upload, the whole room holds just before the end of the arrived part ("Waiting for more of the video to arrive") and starts together again when enough has arrived, regardless of the shared buffering setting. Web links and YouTube arrive in order, so seeks there stay inside the part that has arrived. If the upload stops, the room unloads it, records it as interrupted and moves on with Auto-play. Saved promotion, listings and Downloads require a finished file.
- **Deleting an uploaded video** stops it everywhere at once. The right to delete the file (a room upload's host or uploader, or the Uploads library's delete policy) outranks each room's playback permissions: every room it is queued in drops it, and a room playing it ends it as **interrupted** where it was and shows the interstitial with who deleted it, then Auto-play counts down to the next video as after any ending. A room that is closed has its current entry interrupted the same way. The activity log records "… deleted …". This is the same ending as an upload that stopped while playing.
- The same file cannot be uploaded twice to a room, or saved twice to Uploads: a room upload is also refused when the file is already saved. The uploader is pointed to the copy already there.
- The room remembers its own progress. Clearing the visible history preserves the completion record used by **Unfinished by this room**. Personal watch-state reporting is a [separate viewer choice](accounts-and-access.md#plex-activity-and-viewer-attribution).

## Autoplay

The queue holds only what people add: there is no auto-queue, and nothing is generated or queued automatically. Autoplay only starts the next pending item. When an episode ends with nothing queued, the interstitial offers the show's next episode; starting that offer plays it without queueing anything after it.

Autoplay is on by default. You have ten seconds to cancel before the next queued video starts.

### Playback completion details

Natural ending or explicit endpoint seek immediately archives the completed occurrence to history, clears the active bookmark, unloads the stream, and presents the stage interstitial. Queue edits during a countdown preserve the running countdown if the head next item is unaffected, restart the countdown if the head next item changes, and cancel it if no next item remains. Adding to an empty queue while idle at the interstitial starts the added item immediately. Pause/seek, cancellation, role/epoch change, close or an empty room invalidate the countdown. Natural ending requires current-generation decoded sequential progress (two seconds, or half-duration for clips under four seconds), a fresh near-end sample and ended evidence. Clock-at-duration or a stale ended event alone is insufficient.

An authorized seek to or beyond the endpoint explicitly finishes the current occurrence through the same completion/autoplay flow, without requiring decoder readiness at the endpoint or adding watched-time credit. With no successor it archives the completed occurrence, unloads playback, and displays the interstitial with recent history and continuation offers. With autoplay disabled and a successor, it unloads and presents the upcoming item on the interstitial until an explicit selection or play action. Play at that completed interstitial selects the successor under video-selection permission or play/pause when idle; it does not restart the completed occurrence. Use Restart or history replay to watch it again.

Prepare the successor under current authority, recheck fences, then atomically commit old outcome, next occurrence and bookmark. Live state adopts the committed generation. Preparation/storage failure reports an error without consuming entries, skipping media or retry loops.

## Room recovery details

Empty-room retention, inactivity/capacity defaults and default room reset are defined in [self-hosting](self-hosting.md#rooms-and-retention). A temporary room with playback in progress (< 90% of duration) stays 7 days after it was last used; an upcoming [watch night](self-hosting.md#watch-nights) retains its room until it ends, or while its videos still wait after a missed start; other temporary rooms are deleted when they close, and one whose night ends or is canceled goes then. Moving a missed night's videos to a closed room's queue keeps the room. Kept rooms and the default room are not deleted. With `inactive_days` set, turning **Keep this room** on counts as using the room. Suggestions and queued items do not retain a room. Rooms from before schema 24 wait for their creator to choose in **Tidy up old rooms**. Room retention is independent of personal Plex watch-state reporting.

Previously open rooms reserve recovery slots, return paused and admit original participants with fresh authorization. Auto-resume requires prior playing intent, all expected accounts back before expiry, fresh readiness and a present authorized controller; otherwise remain paused. No old stream or countdown is restored.

An empty room within reconnect grace can be entered by anyone it admits, and it retains its command mailbox and reservations, including the default room and during lobby refresh. Playback controls require rejoining; permitted queue edits update saved state without loading streams or consuming reservations. If an edit changes the current occurrence, the saved selection survives Close or restart and replaces the retained playback snapshot when the host reconnects. Prepare and reauthorize that selection before adoption; failure preserves the reservation for retry. Adoption starts the new occurrence paused with fresh media state and clears old-media reservations and track choices. Queue edits that leave the current occurrence unchanged preserve ordinary reconnect behavior.

Deletion validates permission and room revision before clearing recovery reservations, waits for live-room cleanup, cancels any scheduled Discord watch-night events for that room, then removes the durable row.

Default room reset validates creator or active Admin authority and room revision, cancels any scheduled Discord events for the room, clears playback, live viewers/guest sessions, queue, history, invites, invite blocks, hosts, and pending host grants, turns guest access off, rerolls the invite code, and restores configured default hosts while keeping the fixed room UUID and operator/account/key identity.

Verified natural completion belongs to the room once accepted: canceling its observation request or disconnecting that viewer does not cancel completion. The completion marker is committed with unloading the finished media, after the durable queue write. An aborted pre-commit attempt leaves the loaded media eligible for a later completion.

## Persistence and concurrency

Folder scans run in bounded background workers. The server publishes a complete catalog at once and includes uploads that finished during the scan. A catalog entry still needs a current access check and file verification before playback.

For bulk additions, the queue identifies exclusions before the folder provider probes files. A matching in-flight probe can serve multiple readers of one file revision. The commit rechecks the queue revision and eligibility. If the selection exceeds capacity, the error reports the number of playable additions, so an all-new selection can still require inspection of every file.

Jellyfin shares overlapping availability reads within one configured source and library scope. Each viewer can cancel independently. A provider failure leaves availability unknown. A later refresh starts a new item-list request.

Use existing SQLite tables/mirror/writer; no separate database or persistence framework. Room, checkpoint and queue revisions are independent. Enforce one current occurrence, contiguous pending ranks and canonical memberships.

Checkpoint shared progress outside the sync tick and on lifecycle changes. Durable edits and Close acknowledge only after commit; shutdown waits for transitions. Fence awaits with live epoch, media/stream generation, occurrence IDs and expected revisions. Stale operations refresh rather than replay. In-flight room operations use a bounded 30-second abort signal to prevent stalled external dependencies from hanging the server loop.

Final removal captures the resulting occurrence at the removal cutoff, before pausing/detaching its runtime state, and serializes that allowlisted snapshot behind earlier checkpoints. Explicit Close clears restart participation/intent; server shutdown retains those existing fields. Ordinary deferred saves cannot resurrect detached rooms. Operation ownership covers preparation and cleanup independently of the durable commit receipt, so Close can cancel uncommitted work and wait for outputs to be released without creating a checkpoint cycle. Cleanup is resilient: room detachment and resource cleanup proceed even if a final checkpoint persistence step fails or errors. Shutdown uses one 35-second drain deadline (`mediaDrainMs = 35000`) and attempts provider, reporting, and database closure on failure; an operation ignoring cancellation beyond it makes shutdown fail rather than claim complete cleanup.

Page queue/history separately from frequent playback snapshots. Bound catalog expansion and socket messages; send show/season IDs rather than thousands of client entries. Protect saved metadata/artwork with current access checks.

Schema/transfer rules belong in [upgrading](upgrading.md). UI presentation belongs in [design](design-guide.md).
