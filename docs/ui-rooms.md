# Rooms, queues and watch nights

[All screen behavior](ui-behavior.md) · [Design guide](design-guide.md) · [Using a room](rooms-and-queues.md)

[Entry and sign-in](ui-administration.md#entry) · [Lobby](#lobby) · [Viewers](#viewers) · [Room tools](#activity-hub-and-room-tools) · [Queue](#queue) · [Watch nights](#watch-nights) · [Playback](ui-player.md#shared-playback-and-room-controls)

## Header and phone layout

Owner-approved 2026-12-10.

- **Header:** the wordmark, then Watch nights (in a room), Server settings and the account button last. All three are gray and evenly spaced, so a pink watch night reminder stands out. Server settings shows its name on wide screens and only its icon on phones and in narrow windows. The account button holds the person's name on every layout and opens the Account window. Signed out, it is absent.
- **Account window:** opens with this browser's own settings, above the account: the **Light theme** switch and, when the browser offers it, **Install app**. They work while the account below is still loading. The header has no theme switch on any layout.
- **Phones** use one header row with a smaller wordmark. The name gives way first.
  - The tab names its panel, so Watch nights, Queue and Media show no heading of their own. A room shows its name without the icon.
  - Schedule sits under the nights list with Saved queues and Separate room (New room without a default room) where available.
  - The tabs stay under the video. The [fullscreen drawer](ui-player.md) follows the same rules on phones, where Open in Browser may take a second row.
- **Account providers:** `Connect <Provider>` when unlinked, `Sign in to <Provider>` when awaiting credentials, Reconnect when connected (including Discord, Plex, and linkable Jellyfin sources for entry or personal watch-state sync). Unlink is separate and disabled when removing it would leave no usable sign-in.

### Keyboard and player layout

- In forced colors, the selected Room, Queue or Media tab uses the system highlight and an underline. The focus outline remains separate from selection.
- Press `?` outside text entry, menus and dialogs to open Keyboard shortcuts. Escape or Close returns focus to the previous control. The list reflects the host’s key bindings.

On phones with captions, a small inline player leaves the middle of the paused image clear. Playback remains available in the transport. A touch wakes the fullscreen controls even after the mouse timer has expired. A poll waits off the video while the volume slider is open and remains available in Activity. With inline captions enabled the phone slider opens horizontally along the controls, leaving the caption and seek bar clear.

In short landscape windows the inline player fits the 16∶9 picture and transport below the measured header. The room keeps its usual page scroll. Theater mode, fullscreen and Picture-in-Picture retain their own sizing.

## Lobby

Owner-approved 2026-12-10, with the film-first feature and plain room names approved 2026-12-30. The lobby keeps the player's 16:9 frame and features one thing, like a video would.

- **What leads** follows `shared/lobby-feature.mjs` on first paint and later updates. After leaving the default room, that room leads. Otherwise prefer a live watch night, then the open room with the most viewers. With no open room, feature the next watch night. With neither, show the uburoom mark, “Nothing on yet” and New room where allowed.
- **An open room:** "Open now", the film with its year, then "Main room · 24 minutes in · 3 viewers" ("Just started" in the first minute), and **Join** as the one primary action. The lobby gives the number of viewers, never their names. A reason for being out of the default room sits above it.
- **A night:** "Next watch night", its title, when it starts and its first titles, **See lineup**, and Open room now for its hosts.
- **The night after** runs along the bottom as a strip with See lineup, or Join when its room is open. Beside an open room it is "Next watch night" in pink, so a night coming up is always plain to see.
- **Artwork:** the night's own cover, else the title's wide background art, else its poster blurred. A Mystery to this viewer, or a title without pictures, stays black. The stage is dark in both themes.
- **Corner:** Saved queues, Separate room and Notifications. Without a default room, Separate room reads New room. Another open room adds "1 more room", which opens the [rooms menu](#rooms-menu). The narrow phone stage shows the feature and the strip only; those buttons sit under Watch nights there. Fullscreen and the Activity add Menu, for the drawer.

## Rooms menu

Owner-approved 2026-12-30. Most servers use one room at a time, so other rooms and saved queues stay one step away from the room's name.

- **Opening:** the room name in the Room panel, and "N more rooms" in the lobby. The name is plain text when there is nowhere else to go, and always for room guests.
- **Contents:** open rooms, the default room first, each with what is playing and its viewers; the current one reads "You’re here". Then **Saved queues** with its counts and **Start a separate room**. A locked room can't be pressed.
- **Refreshing** updates rows in place, so focus stays on the row someone is on.
- **An empty room's stage** says what this viewer can do. Someone who can choose or queue videos sees "Choose something to watch". Otherwise it reads "Nothing is playing yet" with "Suggest a video for this room." or, for watch-only viewers, "Hosts choose what plays here." The text follows permission changes. Beside Browse media is Copy link, or Invite where the room has only an invite.
- Inside a Discord Activity without an explicit room query parameter, **Activity chooser** lets members pick when multiple live or showtime rooms match their guild.

## Start a separate room

- Name is filled in and selected: "Alex’s room", then "Alex’s room 2". Clearing it, or leaving it alone, uses the same name. **Who can find it** is Everyone here or Invite only.
- **Keep this room** starts off. Room settings has the same switch and confirms before switching it off. Show the [temporary room limits and exceptions](rooms-and-queues.md#keeping-a-room-for-next-time).
- Viewer controls and the rest are under More options, which edits the room before it starts. What it changes shows in the short form.
- A video picked from the lobby starts once the room opens. Open rooms are listed underneath to join instead.
- The Start a separate room footer keeps More options on the left, then Cancel and Start room, in keyboard order. More options shows its icon alone in the narrowest footers, then text alone, then both as space allows. The primary label stays visible.
- Reserve the height of the longest hint for **Start a separate room** and visibility at the current width. The creation footer keeps a bounded error area and compact More options button on narrow phones.

## Saved queues

- **Unfinished** comes from rooms nobody kept: the film first, the time left, the room and "Goes away in 5 days", with Keep and Resume.
- **For watch nights** appears only when a room is waiting for one. **Kept** leads with the room's name and "Next: *title*". Its menu has Settings and Delete; delete always asks. Room settings opened from here comes back here.
- Open temporary rooms without a watch night appear in the rooms menu. A Mystery lineup is named only for people who may see it.
- With `rooms.inactive_days` set, the Kept line gives the number of days instead of promising to keep rooms for good.
- **Tidy up old rooms** covers rooms from before the retention change. It opens the first time Saved queues finds any. **Not now** leaves a line at the top instead.
  - Previously kept rooms start ticked. In Admin mode, rooms other people started come last under **Other people’s rooms**, with who started them, and start ticked too.
  - The confirmation button counts the affected rooms ("Keep 2, delete 3"). Nothing is deleted before confirmation. Rooms that are open or have an upcoming watch night are always kept.

## Viewers

Open the sync indicator to inspect the full viewer name, role and status before managing a viewer. Long names wrap in the details card.

### Roster and sync

- **Viewer count.** The room header shows `N/M` beside the room title only when two or fewer places are left. Clicking it opens Room settings → Viewers, which always shows the count.
- **5×2 roster.** Use 2 columns of up to 5 rows. For 1–5 viewers, column 1 stays at half the card width, except on phones, where names use the full width. Fill column 2 for 6–10 viewers. At 11+, show 9 viewers and a `+N more` button in the 10th slot. Expand to show everyone, with a borderless muted `Show less` toggle below.
- **Your row** in the Room panel comes first, with your name in bold. Screen readers also hear “(you)”.
- **Viewer info cards:** sync badges in the roster are buttons opening an anchored viewer info card (interactive in fullscreen; closing it leaves the drawer open). The card shows name, role, playback status, sync score and level, confidence, a plain-language explanation, freshness and per-device breakdown, plus authorized Host/Viewer role and Kick actions when opened from the Room panel, and dismisses on Escape, outside click or close.
- **Health alerts:** a viewer's sync icon becomes `alert-triangle` while they have an issue (warning, or danger for a player error), held briefly after it clears. On desktop the short issue label uses the empty second column for up to five viewers. At six viewers, in a narrow panel, on phones or during direct transfers, the icon alone opens the same details. Their card adds an issue line and host-only details. Issues and limits are defined once in sync core.
- **Lost contact.** When a clock request times out with no room traffic, mark sync data unavailable, show a connection warning and block live commands. Show the buffered player’s current position until the clock returns. On other devices, six seconds of silence from that tab makes its last sync reading stale until a fresh report arrives. Keep the existing heartbeat, reconnection and buffered playback rules.
- **Room sync:** people who can change room settings can open it from the Tools menu (`graph` icon, with the live spread summary in its tooltip).
  - The dialog defaults to five minutes of room spread and can show one minute, fifteen minutes, all viewer offsets, or one tab. Inspect time shows how many players reported reliable timing at that point. Freeze holds the current view while inspecting it.
  - Missing timing appears as gaps and buffering or reconnects appear beside the affected viewer. The graph uses the current video's in-memory reports and leaves out screen and speaker delay. Other viewers cannot open it.

### Room links and sharing

- **Room access.** The room header marks a public default room, another public room, or a private room. Share names the room and audience, replaces rotated links and drops the old QR immediately. The invite field takes a code or a same-server join URL.
- **One public room card** (owner-approved December 30, 2026). Invite previews, the Discord room post and a night's Discord event all describe a room from the same card: the night's name (otherwise the room's), the title with its year, when it started, and the lineup.
  - The picture is the night's own cover, then the title's backdrop, then its poster, then the uburoom cover.
  - Mystery shows “Mystery title”, or a count and runtime for a lineup, until each occurrence starts, whoever shares the link. Buttons are **Watch in Discord** and **Watch in browser**. Leave out any that does not apply.
- **Invite link previews.** Only a room guests can enter without signing in shows its night, title, lineup or picture.
  - A planned night leads with its start time, shows its first title's picture even once the room is open (never under Mystery), and offers **See lineup** and **View event**. A night or room named after its only title says it once, with the year.
  - Rooms that need a sign-in show the room name, “Sign in to join.” and a **Sign in** button. A blocked, unknown or replaced invite gets a gray card asking for a new link.
  - Discord gets its own card with live times; other apps get the same facts as plain text, with a fixed time in the night's zone.
- **Room post.** Between titles it says what is up next. Once the room closes it turns gray, drops its buttons and says when it ended and what was watched. It never names a Mystery title that did not start.
- **Share dialog:** hosts choosing to publish to Discord pick from an authorized channel `<select>` (preserving their selection across refreshes). When already published to a different channel, the primary button changes to **Move post** and shows any pending Discord publication/retry status cleanly.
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

- **Ready check** — People with playback control can start a check from Tools. The stage asks “Ready to play?” and the roster shows an answer icon beside each name. Ready and Need a moment answer for the viewer.
  - People with playback control get a separate group with Play for everyone and Cancel. During a break, I’m back and Resume for everyone follow the same distinction. Answering the check never starts playback.
  - Tools and Activity can reopen the same check after Hide. Activity records when a video change ends the check. A check expires after 120 seconds or clears on Play. Decoder readiness, recovery and playback consent remain independent and take precedence.
- The stage can tell someone who can choose how playback continues that a blocking viewer is preparing video or lining up playback. The live status shows a reason for a single blocker. After the wait times out, the readiness card shows known reasons beside the people still waiting. A viewer without a current reason uses the generic waiting text. Stage readiness cards take precedence over toasts.
- **Playback timeout** — Start with ready viewers, Wait 15 seconds and Cancel remain visible together on a 320 px phone. A long list of preparation reasons scrolls independently so a status update leaves the controls in place.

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

- **Header** keeps the title, “N up next”, Upload (when available) and Auto-play on one row. The count excludes history and disappears when empty. Activating the count scrolls to the first upcoming video, focuses it and highlights it for two seconds without starting playback. Keep the count as plain text while the list is refreshing or hidden by Mystery mode.
- **One layout:** a single scrolling list of history, Now Playing and Upcoming; no card view or layout selector. It shows four and a half rows, never more than leaves the whole Queue panel inside the window, and uses the overlay scrollbar where a mouse or trackpad can use it.
- **Rows:** in the dark theme rows sit on a darkened blur of their artwork; in the light theme they use ordinary surfaces with the Now Playing tint and no artwork. The label line (Now playing, Next, the rank or outcome) and the caption line (Paused, Up in …, History) are one line of text each; the row's 32px buttons sit centred on those lines without making them taller.
- **Desktop queue controls** use 14px titles. A mouse hover or keyboard focus anywhere in a row reveals its move and remove buttons. Touch devices keep them visible. Playback controls and suggestion actions stay visible.
- In Now playing, upcoming and history rows, a clipped title or episode label gets a separate **Show full title** button. Tap it or activate it with the keyboard to read the full text. Escape dismisses the popover. The title itself still opens the library where available.
- **Footer** shows available actions only. Shuffle stays on the left and Clear history and Clear queue share the same row on the right, including on phones. Load more upcoming gets a separate row.
- **Finish time** below the list uses the viewer’s local time. Count the current video’s remaining time and, with Auto-play on, the remaining queued runtimes and countdowns. While paused, qualify the estimate with “if played now”. Hover, focus or tap the estimate to see the remaining time and number of videos included. Omit estimates for Mystery viewers, unknown durations or incomplete lineups.

### Editing the queue

- **Play next** appears before Move earlier for queue editors starting at the third upcoming video. In Media details it appears when there are upcoming videos and the viewer can add and reorder them.
  - It moves the first queued copy of that library item, adds a new one only if absent, and hides when the video is already next. It leaves the current video, Auto-play setting and relative order of the other entries unchanged.
  - For five seconds, Undo restores the previous position or removes the newly added occurrence. A subsequent queue change cancels the offer.
- **Shuffle:** Keep the current video playing. Offer the editor five seconds to undo the shuffle using the existing queue notification. Restore the exact previous order, including repeated titles. A later queue change cancels the offer.
- **Clear queue and Clear history** show how many entries will be removed across all pages and name the action on the confirmation button. Omit the count when Mystery mode hides history. If the queue changes while the prompt is open, require a fresh confirmation.
- **Media suggestions (queue)** sit between Now Playing and Upcoming as one collapsed row (`bulb` icon, "N suggestions", chevron). Hide the row when empty. Never use a header badge or popup.
  - The row heads a plain grey box without an outline or accent tint. Expand it to show queue-style rows ranked by agreement then age, captioned "Suggested by Name +N".
  - Put the agree toggle (`bulb` with the count, filled while you agree) and Dismiss on top, Add to queue and Play now below. Keep actions without permission visible but disabled, as on queue rows.

### Undo and current video

- **Undo queue edits.** The editor has five seconds from server confirmation to reverse the latest live edit, even if the lists are still refreshing.
  - A thin orange line shrinks along the notification’s bottom edge unless reduced motion is on. Hover or focus pauses the countdown for up to 55 seconds total from confirmation. Tab from a moved entry reaches Undo, then Dismiss, then the queue.
  - Ctrl+Z and ⌘Z perform the same action as Undo. Preserve native text editing, dialogs and menus. Hiding notifications keeps the shortcut active for the remaining time. Dismiss, a new queue revision, permission loss or a room change cancels the offer. If Undo fails and the queue is unchanged, show the error and offer another five seconds.
  - Cover additions, moves, Play next, Shuffle, removals and clearing upcoming or history. Undo a batch by removing only its upcoming entries. Restore a removed current video paused at its previous position. Never restart transfers or sharing grants. Exclude playback commands and changes involving unfinished server uploads.

- **Top-aligned Now Playing:** Now Playing parks at the top of the timeline viewport so upcoming items stay immediately visible beneath it while playback history remains scrollable above without adding blank centering runway; short queues shrink-wrap naturally.
- **Now Playing always shows.** It sticks to the top edge when the list scrolls down past it and the bottom edge when scrolling up into history. While stuck it casts a shadow over the rows beneath.
  - Clicking the row outside its buttons, title and poster scrolls it to the top with what plays next below. Home on the focused list does the same. There is no Jump to Now Playing button.
- **Now Playing:** keeps the primary-accent outline. Its progress and elapsed time follow the transport playhead between room updates.

## Watch nights

A watch night is a time and a lineup in one saved room (owner-approved 2026-12-30). Its videos wait in that room's queue as a pink group at the bottom, apart from what people add in the meantime, and never play until a host starts the night.

- **Entry points.** The Watch nights list has Schedule in its heading in the lobby (under the list on phones) and in the header popover. In Tools, **Schedule in this room** selects the current room.
  - Movie, episode, show or season details offer Schedule after the queue and suggest actions. This opens the planner with that title. A show or season adds every episode.
  - Show these actions only to eligible schedulers (server tier, plus hosting for the room button). Hide them for guests and anyone else without permission.
- **Watch nights in a room (owner-approved 2026-12-10).** The Room panel holds viewers and room controls only. Watch nights opens the lobby list in a popover from the header before the account button. In fullscreen and the Activity, the header sits in the drawer.
  - Schedulers can open the list before the first night exists. The button names the next night to act on. The Queue strip shows the one already playing.
  - For the next night today, show Today or Tonight with the time in pink, then “Starting now” or “Open now” if its room is open. Otherwise show “Watch nights”. Phones show only the calendar icon, in pink for a night today; the list gives its time.
  - The phone header keeps an icon-sized slot for the calendar. Reminders appearing, starting or expiring leave the account control in place.
  - Selecting a title expands the guest-filtered lineup in place without switching rooms or entering Edit. An open room offers Join separately.

### Scheduling and editing

**Planner (owner-approved 2026-12-30).** On desktop the panel comes in at the top of the column beside Media, and Room (Watch nights in the lobby) and Queue slide down in a quarter of a second, or at once with reduced motion. Closing it slides them back. Queue stays usable, apart from its Browse media button, since a poster’s + adds to the night. The column stays beside Media and scrolls by itself when the window is too short for all three. Keep the panel at one size and [controls in place](design-guide.md#control-states) as choices change. In one column, fullscreen and the Activity, dock the panel at the bottom with Media scrolling above. On the smallest phones the film shrinks first. Keep the room, time and posting destination readable, leaving Media nearly half the screen. Closing the panel discards the draft. Opening it, or pressing Schedule again while it is open, gives it a brief pink glow, as Browse media gives Media an orange one. On desktop both also scroll down until Media starts at the top of the window, level with the room panel. If the page is too short for that, it gets just enough empty space below Media, which keeps its own height. With a video on, the page only moves if none of Media shows.

- **Titles come from Media.** Every poster has a dark button with a pink + to add it to the night, filled pink on hover. A selected poster has a pink ring and a filled check to remove it. Keep search, libraries, sorting and pages available. Hide the queue, suggest and play buttons on posters.
  - A show or season can be added whole. Choose up to 20 titles at once. The panel shows their pictures. Selecting a picture removes it, even the last one.
  - Selecting Schedule again while a draft is open keeps the draft. The panel can’t be closed while saving.
- **Name** follows the first title until someone writes their own. A name alone can be scheduled, with titles to come later. The empty poster slot reads "Pick a movie" and the empty field "Name the night", so each label sits on what it describes. An edit icon follows the last letter and hides while the name is being typed; clicking it selects the name.
- **Room:** a list in the heading. A night belongs to the Main room, or the room it was planned from. **New room, everyone** and **New room, invite only** make one for it, set up further in its own settings. A night cannot change rooms later.
- **Keep titles secret** makes it a Mystery night, and swaps a name that still follows the first title for "Mystery night". An empty name then means "Mystery night" too, never the film. When on, the button fills and its lock becomes a check. On the smallest screens, where the word has no room, the lock stays beside the check.
- **When** shows a time list with 15-minute − and + buttons, then Now, Tonight or Today, the next two days and Later for a date picker. Default to 8:00 PM, or a quarter-hour about an hour ahead once that is later. The button reads Tonight for an evening time or in the evening, otherwise Today. The line below shows time until start and estimated end. Before 4 AM, times still count toward the previous evening for Tonight. On another night use “Early Friday”. This cutoff labels days and does not end playback. Reject local times skipped or repeated by a clock change.
- **Now** (owner-approved 2026-12-30) is never the default. The clock reads "Now", + advances to the next quarter-hour and Schedule becomes **Start**, which needs a title.
  - If the room already exists, enter it before saving. If something is playing, ask the same question as Start watch night. Canceling saves and posts nothing.
  - Save the night, start its Discord event and post once instead of twice, then enter the night’s room, opening it if needed. With nothing on, the first video loads and waits. Show "Press Play when everyone’s here."
  - If the first video can’t load, the night is still on and the message says why. If the start fails after saving, the night stays in the queue with its own Start button.
- **Tell Discord** uses one switch for an event, a post now and a post when it starts. The line under it names both destinations and their Discord servers when there is more than one. **Channels** changes them.
  - Both lists, here and in the edit form, have a heading for each server with its channels under it. Voice channels come before "No channel, just a link", an event that links to the room. The label above a list names the chosen server.
  - The post follows the event to another server until someone chooses its channel. If that server has none, nothing is posted. Remember the last choice on this browser.
  - With nowhere to post, explain what the person can do. They may need to connect a Discord account or join a server this uburoom posts to. The owner and admins can also set up channels or fix bot permissions.
  - Members see only servers their Discord account belongs to. The owner and admins see every allowed server, with "(you’re not in this server)" where applicable.
- **Schedule** saves the room, the lineup and the night together or not at all, and a retry returns the night it already made. The night appears at the end of the Queue; phones switch to it. **Add videos** on a night opens the same panel as **Add titles**.

#### Editing a planned night

- **Edit watch night:** a dialog with everything about a planned night except its titles: Name, When, Description, Discord event, Post in, Post now, Post when it starts, Cover, Mystery night, Length ("From the lineup", or 15 minutes to 12 hours) and Time zone. Only the night's curators (creator, assigned hosts, Admin mode) see a Mystery night's titles.
- **Cover:** "The first title’s picture", or "The uburoom picture, so nothing is given away" on a Mystery night, with **Upload image**. A chosen image is cropped to Discord's 2.5:1 shape in the browser, uploads at once and shows its preview with Change image and Remove. Save waits for an upload in progress.
- **Feedback:** scheduling and saving show a loading popover, then any error popover, on their button. On success the confirmation gives the date and time at the control that opened it.

### Lobby and lounge

- **Watch nights list** takes the Room panel’s place in the lobby and the lounge. Use the heading **Watch nights** and the phone tab Nights.
  - Show the next three events the person can see, following room visibility. More expands the rest in place. When empty, a compact centered row reads "No watch nights planned yet."
  - Each row has a date tile (weekday over date, the next night's filled with pink), the title and a compact people-icon interested count pill beside it when posted to Discord. A room created for its night says the shared name once.
  - Show "Tonight · 9:00 PM · room · First Title, +N (or Mystery night) · #voice-channel". From two days out, the tile says which day and the row gives the time alone.
- **Night actions** in the lobby join the open room or show its lounge. Hosts’ ⋯ menu offers **Edit**, **Manage lineup**, **Open room**, **Copy invite** and **Cancel night** where applicable. Open carries the selected night’s key and version. Confirm cancellation because it removes the lineup too. If the night changed, explain and leave it intact. Anchor feedback to the menu button, or Schedule after the canceled row disappears.
- Watch night cancellation names the night and offers **Keep night** and **Cancel night**. Enter defaults to keeping the night. A linked or pending Discord event carries a notice that cancellation will also be requested there. Failed or ended posts omit that notice.
- **Live list:** the list arrives with the lobby's own updates; it reads again only when a night starts or ends, on reconnect and when the lobby comes back into view.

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
