# Rooms, queues and watch nights

[All screen behavior](ui-behavior.md) · [Design guide](design-guide.md) · [Using a room](rooms-and-queues.md)

[Entry and sign-in](ui-administration.md#entry) · [Lobby](#lobby) · [Viewers](#viewers) · [Room tools](#activity-hub-and-room-tools) · [Queue](#queue) · [Watch nights](#watch-nights) · [Playback](ui-player.md#shared-playback-and-room-controls)

## Header and phone layout

Owner-approved 2026-12-10.

- **Header.** After the wordmark, space three gray controls evenly so pink reminders stand out. Show Watch nights inside rooms, [Server settings](ui-administration.md#server-settings) for operators (icon only on narrow screens), then the signed-in viewer’s name opening Account.
- **Account.** Keep this browser’s Light theme switch and [Install app](ui-player.md#installable-app-and-offline) above account details, usable during loading. No theme switch in the header. Linked providers, including eligible Jellyfin sources, use Reconnect. Show Connect for an unlinked provider and Sign in to that provider when awaiting credentials. Disable the separate Unlink action if it would remove the last usable sign-in.
- **Phones.** Use one header row, a smaller wordmark and truncate the name first. Tabs below the video replace Watch nights, Queue and Media headings. Keep the room name without its icon. Put Schedule, Saved queues and Separate room (New room without a default room) below the nights list where available. Apply the same rules to the [fullscreen drawer](ui-player.md#shared-playback-and-room-controls).

### Keyboard and player layout

- In forced colors, the selected Room, Queue or Media tab uses the system highlight and an underline. The focus outline remains separate from selection.
- Press `?` outside text entry, menus and dialogs to open Keyboard shortcuts. Escape or Close returns focus to the previous control. The list reflects the host’s key bindings.

In short landscape windows fit the inline 16∶9 picture and transport below the measured header. Keep normal page scrolling. Theater, fullscreen and Picture-in-Picture retain their own sizing. See [phone controls and captions](ui-player.md#viewers-and-phone-controls).

## Lobby

Use one feature in the player’s dark 16∶9 frame in both themes (approved 2026-12-10, film-first layout and plain names approved 2026-12-30).

- **Priority.** Follow [lobby selection](../shared/lobby-feature.mjs) on load and refresh. After leaving the default room, lead with it and the reason above it. Otherwise prefer a live night, the busiest open room, then the next night. With none, show the mark, “Nothing on yet” and New room where allowed.
- **Open now.** Show film, year, “Main room · 24 minutes in · 3 viewers” (“Just started” in minute one) and **Join** as sole primary action. Omit viewer names.
- **Next watch night.** Show title, time, first titles, See lineup and Open room now for hosts. The following night gets a bottom strip with See lineup or Join if open. Alongside an open room, label the strip “Next watch night” in pink.
- **Art.** Prefer the night’s cover, then backdrop, then blurred poster. Keep hidden Mystery titles and missing art black.
- **Corner.** Saved queues, Separate room (New room without a default room), Notifications and [N more rooms](#rooms-menu) if available. On narrow phones move these below Watch nights. Fullscreen and Activity add Menu for the drawer.

## Rooms menu

Owner-approved 2026-12-30.

- Open from the room name or “N more rooms” in the lobby. Use plain text for room guests or when there’s no other destination.
- Show open rooms, default first, with current titles and viewers. Mark “You’re here”, disable locked rooms and refresh rows in place to preserve focus. Follow with Saved queues and counts, then Start a separate room.
- **Empty stage.** Follow current permissions. Show “Choose something to watch” for viewers who can choose or queue. Otherwise show “Nothing is playing yet” with “Suggest a video for this room.” or “Hosts choose what plays here.” Pair Browse media with Copy link or, for invite-only links, Invite.
- With multiple live or showtime guild matches and no explicit room query, Discord Activity offers the Activity chooser.

## Start a separate room

- Select the suggested name (“Alex’s room”, “Alex’s room 2”). Clearing it restores that default. **Who can find it** offers Everyone here or Invite only.
- **Keep this room** defaults off. Room settings confirms before turning it off. Explain [temporary room limits and exceptions](rooms-and-queues.md#keeping-a-room-for-next-time).
- **More options** edits viewer controls and other settings before creation. Reflect changes in the short form. Reserve room for the longest creation and visibility hints at the current width.
- Keep the footer’s keyboard order **More options**, **Cancel**, **Start room**. As space grows, show More options as icon, then text, then both. Preserve the primary label and bound error height.
- A lobby video starts when the room opens. List open rooms below as alternatives.

## Saved queues

- **Unfinished** comes from rooms nobody kept: the film first, the time left, the room and "Goes away in 5 days", with Keep and Resume.
- **For watch nights** appears only when a room is waiting for one. **Kept** leads with the room's name and "Next: *title*". Its menu has Settings and Delete; delete always asks. Room settings opened from here comes back here.
- Open temporary rooms without a watch night appear in the rooms menu. A Mystery lineup is named only for people who may see it.
- With `rooms.inactive_days` set, the Kept line gives the number of days instead of promising to keep rooms for good.
- **Tidy up old rooms** covers rooms from before the retention change. It opens the first time Saved queues finds any. **Not now** leaves a line at the top instead.
  - Previously kept rooms start ticked. In Admin mode, rooms other people started come last under **Other people’s rooms**, with who started them, and start ticked too.
  - The confirmation button counts the affected rooms ("Keep 2, delete 3"). Nothing is deleted before confirmation. Rooms that are open or have an upcoming watch night are always kept.

## Viewers

### Roster and sync

- **Occupancy.** Show `N/M` beside the room title with two or fewer places left. Click the count to open Room settings → Viewers, where it always appears.
- **Roster.** Fill two columns of five in order. At five or fewer, use half width except on phones. With 11 or more viewers, slot ten becomes “+N more”. Expand to everyone with a muted borderless Show less below. Your row comes first, bold with “(you)” for screen readers.
- **Sync badges** open anchored cards with wrapped full name, role, playback, sync score and level, confidence, explanation, freshness and device detail. From Room, offer authorized Host/Viewer and Kick actions. Keep cards interactive in fullscreen. Escape, outside click or Close dismisses only the card.
- **Health.** Show `alert-triangle` during issues and briefly after recovery. Use warning by default and danger for player errors. Use an empty second column for a short issue label only on wide desktop outside direct transfers. The card adds an issue line and host-only details. Follow [sync core](sync-core.md) for thresholds.
- **Lost contact.** A clock timeout without room traffic invalidates sync. [Warn and block live commands](ui-player.md#viewers-and-phone-controls), displaying buffered position until clock recovery. Elsewhere, six seconds of tab silence marks its reading stale until a fresh report. Preserve heartbeat, reconnect and buffered playback.
- **Room sync** in Tools requires room settings permission. Use `graph` with live spread in its tooltip. Default to five minutes of spread. Offer one or fifteen minutes, all offsets or one tab. Inspect time counts reliable players. Freeze holds the view. Mark gaps, buffering and reconnects per viewer. Use in-memory reports for this video, excluding screen and speaker delay.

### Room links and sharing

- **Access.** The header distinguishes public default, other public and private rooms. Accept a code or same-server join URL. Share names the room and audience, gives a one-line access hint and replaces rotated links and removes stale QR codes immediately. Omit the scheme from the read-only link but copy the full URL. Offer Copy and native Share where supported.
- **Public card** (approved 2026-12-30). Invite previews, Discord posts and events share the night or room name, film and year, start and lineup. Prefer night cover, backdrop, poster, then uburoom cover. Offer applicable Watch in Discord and Watch in browser buttons. Until each Mystery occurrence starts, use “Mystery title” or lineup count and runtime regardless of who shared.
- **Invite previews.** Only guest entry without sign-in may expose night, film, lineup or art. Lead planned nights with start time and first title art even in open rooms, except Mystery. Offer See lineup and View event. If a room or night takes its only film’s name, show it once with the year. Use live times for Discord and plain text in the night’s zone elsewhere.
  - If sign-in is required show room name, “Sign in to join.” and Sign in. Blocked, unknown or replaced links get a gray card requesting a fresh link.
- **Discord.** Preview channel, card and status or the active night’s event. Hosts select an authorized channel. Preserve it across refreshes. Offer Publish now, then View Discord post and Remove post. Changing channel offers Move post. Show pending and retry status.
  - Between titles show what’s next. At close turn the post gray, remove buttons and show end time and watched titles. Never name unstarted Mystery titles.
- **Direct file sharing:** During sharing, use the available row width for up to five viewers so each name, transfer rates and sync quality fit. Keep upload and download in stable slots with SVG directions and a check for local completion.
  - **Uploads** sits beside Tools and opens an anchored panel of immediate switches and an upload limit. Receiving requires consent for the room visit. Helping share is a separate choice.
  - Keep file actions in the queue, not on the ending screen. A codec rejection stays inside the video stage with the local-copy action and does not restart on background updates.

### Permissions and room settings

- **Room settings** keeps a stable header with the room name and active Admin mode. General shows field-level Save actions and folds timestamps into Room details. Viewers leads with occupancy, sharing and the roster, then host search and a host-only Invites panel with the Share link bar, invite rotation and guest controls. Permissions keeps role headings visible while scrolling. Room actions groups closing, transfer and permanent deletion for separate rooms or reset for the default room, with consequences.
- A room save failure raises a dismissible error toast. Room settings carries a warning until the error clears. Repeat snapshots do not repeat the notification.
- Add host shows suggestions and search guidance beside the field in a scrollable popup. Escape dismisses results and keeps the query. Invite stays in place.
- **Viewer controls:** Room settings, and More options for a room not started yet, show **Watch only**, **Play & pause** (including suggestions) and **Playback & queue** (including Auto-play and continuing without a host). The default room starts on Playback & queue. Only hosts can remove viewers and change other room settings in these presets. Show the matching preset without modifying server defaults. Identify custom permissions explicitly and open Advanced in Permissions for custom settings.
- **Default room settings:** no Keep this room, Visibility, Close room or Transfer. Viewer limit, Mystery lineup, Permissions, Playback and Reset stay. Someone assigned in configuration isn't listed in the room until they have signed in. Share copies the server's link unless guests are allowed, when it offers the invite.
- **Playback & queue** holds Auto-play and **When someone buffers**. Select the effective policy, **Keep playing** or **Pause for everyone**. During a shared pause, show readiness and choices on the stage.
- **Roles and guests:** the host badge uses ordinary text colour for contrast in both themes; the room’s creator, shown as Host (creator), keeps the accent. Unverified guests show their name in italics with `user-question` and the label "Guest (name not verified)". Guests are never offered Make host, and the Account dialog offers them no Connect buttons.
- **Removed from a room:** the person leaves the room and gets a persistent "You were removed from the room" notification, in every room. They land in the lobby; out of the default room it leads with that room, the reason and Join. Nothing puts them back until they ask, and a reload stays in the lobby.
- Room management confirmations name the action. A transfer identifies the room and recipient and explains the creator’s remaining host role. Closing returns viewers to the lobby. The prompt mentions saving progress, subject to [room retention](rooms-and-queues.md#keeping-a-room-for-next-time), and offers to complete only the active watch night.

### Readiness

- **Ready check.** Playback controllers start it in Tools. Ask “Ready to play?” on stage and show answers in the roster. Ready and Need a moment answer personally. Controllers get separate Play for everyone and Cancel actions. During breaks distinguish I’m back from Resume for everyone. Answers never start playback.
- Hide allows reopening from Tools or Activity. Record video changes ending checks in Activity. Expire after 120 seconds or on Play. Decoder readiness, recovery and consent remain independent and take priority.
- **Playback wait.** Show controllers a single blocker’s known reason, such as preparing or lining up playback. At timeout show reasons per viewer with a generic fallback. Stage cards outrank toasts. Keep Start with ready viewers, Wait 15 seconds and Cancel together even at 320 px. Scroll reasons separately.

## Activity hub and room tools

- **Tools** (`tools` icon and chevron, highlighted in primary accent while open) sits beside Activity in the room bar. Hide the button when the viewer has no tools. Its popover menu lists Schedule in this room, Break or ready check (`users-check`), Announce, Poll and Room sync (`graph`). Keep text labels beside the icons inside the menu at every width.
- **Activity hub.** Inside a room, Activity (`wood` icon with an attention badge) and Tools (`tools` icon) sit on the left of a single row with Leave on the right. Switch to icons when the panel is too narrow for the available buttons, keeping labels longer when Tools is hidden. The badge never changes the row width.
  - The Activity dialog shows active cards above the filters and history. The history uses the shared OverlayScrollbars theme. When someone scrolls away from the latest entries, the header counts new entries. Preserve the reading position and keyboard focus.
  - In fullscreen, Activity and Tools stay inside the drawer. The fullscreen menu button (`#drawer-open`) displays a badge dot for unread or unanswered live items.
- **Stage card precedence:** At most one activity card shows on the stage. System readiness and recovery always come first. The stage normally shows Break, Poll, Ready check, Announcement, or ordinary toasts in that order. Choosing a card in Activity opens that card for the viewer. Hiding it returns the stage to its normal order.
- **Announcements:** Announce (`speakerphone` icon) opens a plain-text stage banner composer (`<= 140` chars, optional pin, 10 s per-actor rate limit, ignores "Hide notifications"), gated by the `announce` capability (host default). The banner's X hides it for that viewer, who can reopen an active announcement from Activity. Use the available stage width for the banner. If the message is too tall, scroll its contents while keeping the X visible.
- **Breaks:** Merged with the ready check in one tool, **Break or ready check** (`playPause` capability), because a break ends with one. Once started, name each for what it is: Activity, notifications and Tools (End break, Cancel ready check). The dialog offers **Ask now** (default) or **Break first** (5/10/15/custom min + **Auto-resume** toggle, off by default). Auto-resume only fires after the timer ends, all present viewers are ready, a visible 3 s countdown completes, and host presence rules are satisfied.

- **Polls** require `runPolls` (host default). Any admitted viewer or guest can vote once per account and change that vote until close.
  - **Choices.** Use text or media options. Quick-fill from suggestions or the queue, or choose "Poll these" on suggestions. Typing in the last blank row adds a text option in place and opens the next blank row up to the six-option limit.
  - **Voting.** The stage card shows each option’s vote count. Hover or keyboard focus shows public voter names in a tooltip. Show the number of choices and indicate when the list scrolls. Keep actions outside the scrolling choices. On narrow players two choices share a row.
  - **Changing a vote.** A compact button shows the confirmed selection and reopens the poll. Reopening it from Activity also shows the choices.
  - **Results.** Media polls offer **Add to queue** (default), **Play now**, or **Just show results**. Recheck queue and playback permissions at close. **Host picks** and **Random** control tie-breaking. When the host must choose after a vote-free close, say **No votes · Host picks**.

## Queue

- **No auto-queue.** The queue holds only what people add.
- **Outside a room** keep Queue visible with "The queue lives in a room", "Join the main room to see what’s next." (use the default room’s own name once renamed, or "Join or start a room…" without one), Browse media and no room buttons.
- **Empty queue.** Inside a room, show "The queue is empty", "Add movies and episodes to play in order." and Browse media. Viewers who can only suggest or watch see the same sentence as the empty stage instead. Desktop viewers who can drop a file also see "Drop a video anywhere on the page." Dropping opens the review step.
- **First title.** In an empty live room the queue action reads **Add and play** with Auto-play on and **Add paused** with it off. A closed room uses **Add to lineup**. The live queue names any upcoming watch night affected by a skip or edit. People who can only suggest see Suggest on the title instead of Play now.
- **Now playing in Media** marks the current title in the library. The primary button returns focus to the player and keeps the room’s position. Keep the progress bar and hide the redundant Resume action. Match the server and media ID together.
- **Already queued** shows the upcoming positions beside the runtime. Each position opens Queue, loads any missing pages, focuses its own row and highlights it for two seconds. Positions follow reorders, including Shuffle and Undo. Add to queue becomes Add again for intentional repeats. Never reveal a hidden Mystery lineup.
- **Opening a queued video in Media.** The title and poster both open its page. The title is the keyboard and screen reader route, so the poster adds no extra stop.
  - Load details from the video’s own server regardless of the current library, including for Now Playing and Next. Leave the page empty until details arrive. Avoid a title-only placeholder.
  - Then select its library button for Plex and local titles, and for Jellyfin when the item’s library can be found.

### Queue layout and actions

- **Header.** Keep Upload (when available) and the labelled Auto-play switch together at the right. On desktop put “N up next” beside Queue, [below it when space is tight](../web/styles/layout.css). On phones the tab supplies the heading. Exclude history and hide an empty count. Activating it scrolls to and focuses the first upcoming video and highlights it for two seconds without playing. Use plain text during refresh or Mystery concealment.
- **Timeline.** One scrolling list of history, Now Playing and Upcoming, up to four and a half rows within the window. Use an overlay scrollbar for fine pointers.
- **Rows.** Use darkened blurred artwork in dark theme and plain surfaces with Now Playing tint in light. Keep label and caption to one line each, centering 32px actions without increasing height. Desktop titles use 14px. Reveal move and remove on row hover or focus. Keep them visible on touch, and playback and suggestion actions visible everywhere.
- **Clipped labels.** Offer Show full title separately for clipped titles and episodes throughout. Support touch and keyboard, with Escape to dismiss. The title still opens Media where available.
- **Footer** shows available actions only. Shuffle stays on the left and Clear history and Clear queue share the same row on the right, including on phones. Load more upcoming gets a separate row.
- **Finish time** below the list uses the viewer’s local time. Count the current video’s remaining time and, with Auto-play on, the remaining queued runtimes and countdowns. While paused, qualify the estimate with “if played now”. Hover, focus or tap the estimate to see the remaining time and number of videos included. Omit estimates for Mystery viewers, unknown durations or incomplete lineups.

### Editing the queue

- **Play next** precedes Move earlier from the third upcoming row for editors. In Media require upcoming entries and add and reorder permission. Hide it for the next title. Move the first queued copy or add one, preserving current playback, Auto-play and other entries’ order.
- **Shuffle** leaves playback alone. [Undo](#undo-and-current-video) restores exact order including repeats. For Play next restore the original position or remove the new occurrence.
- **Clear queue and Clear history** show how many entries will be removed across all pages and name the action on the confirmation button. Omit the count when Mystery mode hides history. If the queue changes while the prompt is open, require a fresh confirmation.
- **Media suggestions (queue)** sit between Now Playing and Upcoming as one collapsed row (`bulb` icon, "N suggestions", chevron). Hide the row when empty. Never use a header badge or popup.
  - The row heads a plain grey box without an outline or accent tint. Expand it to show queue-style rows ranked by agreement then age, captioned "Suggested by Name +N".
  - Put the agree toggle (`bulb` with the count, filled while you agree) and Dismiss on top, Add to queue and Play now below. Keep actions without permission visible but disabled, as on queue rows.

### Undo and current video

- **Undo queue edits.** The editor has five seconds from server confirmation to reverse the latest live edit, even if the lists are still refreshing.
  - A thin orange line shrinks along the notification’s bottom edge unless reduced motion is on. Hover or focus pauses the countdown for up to 55 seconds total from confirmation. Tab from a moved entry reaches Undo, then Dismiss, then the queue.
  - Ctrl+Z and ⌘Z perform the same action as Undo. Preserve native text editing, dialogs and menus. Hiding notifications keeps the shortcut active for the remaining time. Dismiss, a new queue revision, permission loss or a room change cancels the offer. If Undo fails and the queue is unchanged, show the error and offer another five seconds.
  - Cover additions, moves, Play next, Shuffle, removals and clearing upcoming or history. Undo a batch by removing only its upcoming entries. Restore a removed current video paused at its previous position. Never restart transfers or sharing grants. Exclude playback commands and changes involving unfinished server uploads.

- **Now Playing** starts at the top with upcoming below and history scrollable above. Shrink short lists to fit. Stick to the nearer edge when scrolled out, casting a shadow. Clicking outside row controls, title and poster or pressing Home on the list restores top alignment. Omit a separate Jump button. Keep the primary outline and update progress and elapsed time from the transport playhead.

## Watch nights

Each watch night pairs a time and lineup in one saved room (approved 2026-12-30). [Queue groups](#starting-a-watch-night) wait for a host to start them.

- **Schedule** is for eligible schedulers only, excluding guests. Offer it in the lobby list heading (below on phones), header popover and Media details after queue and suggestion actions. Preselect the movie, episode or every episode of a show or season. Tools → Schedule in this room requires hosting and selects that room.
- **In a room** (approved 2026-12-10), keep nights out of the Room panel. The header popover opens the lobby list, even when empty for schedulers. In fullscreen and Activity the header sits in the drawer. The queue strip shows the active night.
- Label the next actionable night today in pink with Today or Tonight and time, then “Starting now” or “Open now” for an open room. Otherwise show “Watch nights”. On phones reserve one calendar icon slot, pink today, with time in the list. Keep Account in place as reminders change.
- Selecting a title expands its filtered lineup in place without switching rooms or editing. Offer Join separately for open rooms.

### Scheduling and editing

**Planner** (approved 2026-12-30)

- **Desktop.** Slide Room (Watch nights in the lobby) and Queue down over 250 ms to fit the planner above, reversing on close. Skip motion when requested. Keep this column beside Media, independently scrollable with [stable controls](design-guide.md#control-states) and fixed panel size. Queue stays usable except Browse media.
- **Single column, fullscreen and Activity.** Dock below scrolling Media. On small phones shrink the picture first. Preserve room, time and posting destination and nearly half the screen for Media.
- **Opening.** Give the planner a brief pink glow when Schedule is pressed, even on repeat. Browse media gives Media an orange glow. Both align desktop Media and Room at the window top, adding only necessary space below Media without resizing it. During video scroll only when Media is entirely hidden. Schedule again keeps the draft. Closing discards it and is disabled while saving.
- **Titles.** Replace poster actions with a pink + on dark, filled pink on hover. Show a pink ring and filled check to deselect. Keep search, library, sort and paging controls. Pick up to 20 titles at once, including whole seasons or shows. Press a panel picture to remove it, even the last.
- **Name.** Follow the first title until edited. Allow scheduling by name alone. Use “Pick a movie” on the empty poster and “Name the night” in the field. The trailing edit icon selects the name and hides during typing.
- **Room.** The header list defaults to Main room or the originating room. “New room, everyone” and “New room, invite only” create rooms with their own settings. The choice is final after scheduling.
- **Keep titles secret** replaces automatic or blank names with “Mystery night”. Fill the active button, swapping lock for check. Keep both icons when the label cannot fit.
- **When.** Offer a time list, ±15-minute steps, Now, Tonight or Today, next two days and Later date picker. Default to 8 PM or a later quarter-hour about an hour ahead. Show time to start and estimated end. Use Tonight for evening selections or in the evening. Before 4 AM count toward the previous evening, using “Early Friday” for another night. This affects labels only. Reject skipped or repeated local times.
- **Now** (owner-approved 2026-12-30) is never the default. The clock reads "Now", + advances to the next quarter-hour and Schedule becomes **Start**, which needs a title.
  - If the room already exists, enter it before saving. If something is playing, ask the same question as Start watch night. Canceling saves and posts nothing.
  - Save the night, start its Discord event and post once instead of twice, then enter the night’s room, opening it if needed. With nothing on, the first video loads and waits. Show "Press Play when everyone’s here."
  - If the first video can’t load, the night is still on and the message says why. If the start fails after saving, the night stays in the queue with its own Start button.
- **Tell Discord** enables an event and posts now and at start. Show both destinations and, for multiple servers, their servers. **Channels** edits them. Group both lists by server here and in Edit, naming the selection’s server above. Put voice before “No channel, just a link”.
  - Follow event server for posts until a channel is explicitly chosen. Skip posts without a channel. Remember the browser’s choice.
  - Members see joined servers only. Owners and admins see all allowed servers with “(you’re not in this server)” where needed. For missing destinations suggest linking Discord, joining an eligible server or, for owners and admins, configuring channels or bot permissions.
- **Schedule** saves room, lineup and night atomically. A retry returns the existing night. Append to Queue and switch phones there. **Add videos** opens the planner as **Add titles**.

#### Editing a planned night

- **Edit watch night:** a dialog with everything about a planned night except its titles: Name, When, Description, Discord event, Post in, Post now, Post when it starts, Cover, Mystery night, Length ("From the lineup", or 15 minutes to 12 hours) and Time zone. Only the night's curators (creator, assigned hosts, Admin mode) see a Mystery night's titles.
- **Cover:** "The first title’s picture", or "The uburoom picture, so nothing is given away" on a Mystery night, with **Upload image**. A chosen image is cropped to Discord's 2.5:1 shape in the browser, uploads at once and shows its preview with Change image and Remove. Save waits for an upload in progress.
- **Feedback:** scheduling and saving show a loading popover, then any error popover, on their button. On success the confirmation gives the date and time at the control that opened it.

### Lobby and lounge

- **Watch nights** replaces Room in lobby and lounge (Nights tab on phones). Show three visible events with More expanding the rest. Center “No watch nights planned yet.” when empty.
- **Rows.** Show weekday above date, next tile filled pink, title and a compact people-icon pill for Discord interest when posted. Avoid repeating a shared room and night name. Show “Tonight · 9:00 PM · room · First Title, +N (or Mystery night) · #voice-channel”. From two days out let the tile supply the day.
- **Actions.** Join an open room or visit the lounge. Hosts’ ⋯ offers applicable Edit, Manage lineup, Open room (include night key and version), Copy invite and Cancel night. Anchor feedback to ⋯ or Schedule after removal.
- **Cancellation.** Name the night and warn that its lineup goes too. Offer Keep night (Enter) and Cancel night. Mention Discord cancellation for linked or pending events only. Explain conflicts and leave changed nights intact.
- **Updates.** Follow lobby updates. Reread only on night start or end, reconnect or return to view.

- **Lounge** uses the lobby layout for a closed room with a watch night. Its stage shows the local date and time, then the night’s name or countdown within a day, “Starting now” at the start and “Waiting for host”. With several qualifying nights, preserve the host's selection across updates and offer opening without starting a night.
  - The Queue panel shows the lineup and runtime. Open that tab first on phones. Use the same nearest-minute duration as search and show seconds below a minute. Hosts see “Open the room when everyone’s ready”, **Open room** and **Copy invite** on the stage. They can add media, move or remove titles, and stage one first. Mark it **Up first**.
  - Changes reach everyone waiting. When a host opens the room, waiting viewers join. Back to lobby leaves. **Manage lineup** asks before leaving another live room, with **Stay here** as the safe choice. Calendar previews keep playback in place. The lounge takes no live room slot and starts no conversion. Rooms never open automatically.
- **Lounge suggestions** sit below the lineup with attribution and Agree for people who may suggest. Hosts can add to the lineup or dismiss. Suggestions last as long as their [room is retained](rooms-and-queues.md#keeping-a-room-for-next-time).

#### Mystery and live previews

- **Mystery lineup** collapses hidden titles into one dashed card with count, runtime and “Each shows when it starts”. Send no hidden titles, posters or media IDs.
  - Curators see the lineup marked “Mystery for guests”. After the countdown, a title shows when it plays and stays visible after pauses and seeks. Use “Mystery title” elsewhere, including the ending card and Activity. Suggesting a hidden title must not disclose it is queued.
  - The room switch is separate from a night’s Mystery setting. Unplayed secret titles remain hidden when a night ends or another begins.
- The expanded Watch nights preview follows the room’s current title, queue edits and Mystery reveals. For guests, it names the current film only after playback starts and counts the remaining hidden titles. Activity uses the same reveal decision for each occurrence, even if the same film appears twice. When two edits conflict, the editor sees the new order before retrying.

### Starting a watch night

- **Nights in the queue (owner-approved 2026-12-30):** each night of the room is a pink group under the queue, headed by its time ("Tomorrow 8:00 PM"), its name and a ⋯ menu, with its videos below. Anything people add goes above and plays first. The nearest night is open; later ones are one line each with their video count, opening in place. An empty queue reads "Nothing queued before this night / Add anything. It plays first." An empty night offers Add videos.
  - **Nothing is refused.** When the queue would still be playing at the start, the group says "Your queue may run until about 8:25".
  - **Auto-play stops at the pink.** When the queue runs out before a night today or tomorrow, the stage reads "Tomorrow 8:00 PM / Silent Saturday is next / Add something to keep watching tonight." with Browse media.
  - **A night never starts by itself.** Hosts get **Start watch night** in the group on the day and in ⋯ before it; phones put it across the bottom of the group. Once its time has passed the heading reads "Planned for 8:00 PM", and an idle stage shows the name with **Start watch night** and **Add something first** for hosts, or "Waiting for a host to start it."
  - **Starting over a video** asks **When this video ends** (default, with remaining time) or **Right now**. The latter puts the interrupted video back after the lineup at its saved position. The previous queue follows. The stage's viewer line starts with the night's name. A night that waits for its first video gets its full duration from that start.
  - **Edit lineup** in the queue offers move, remove, Add videos and Done to the night's hosts. Other viewers see only the permitted lineup, or the Mystery card.
  - **A night that never started** stays while it has videos, reading “Was planned for Sat 8:00 PM”. It leaves the Watch nights list. Hosts can **Pick a new time** or **Move to queue**.
- **Closing a room with a night on** adds an optional **Mark tonight’s watch night complete** checkbox for that night only.
