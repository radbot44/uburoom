# Player, media and offline use

[All screen behavior](ui-behavior.md) · [Design guide](design-guide.md) · [Playback reliability](playback-reliability.md)

## Shared playback and room controls

- Clicking Fullscreen, Theater or Notifications returns focus to the player. Keyboard activation keeps focus on the button. Player letter shortcuts remain available on transport buttons and sliders. Space activates a focused button, arrow keys adjust a focused slider, and text entry, dialogs and menus keep their own keys.
- While a room command is pending, the timeline shows a busy state and keeps keyboard focus. A drag applies only to the video occurrence, room and connection where it began. A new title or loss of seek permission cancels the gesture. Moving the mouse after touch controls fade reveals the controls again.
- A later Mute takes precedence over earlier volume changes. Unmute uses the last level the viewer chose.
- The inline player clears idle controls over the picture and keeps them available while using the controls.

- **Keyboard shortcuts** appear beside the current action on desktop hover and keyboard focus, above the timeline. Show keys only for supported actions and keep the control's accessible name and shortcut separate.
- **Center overlay:** toggles play and pause on hover for people who may manage playback, and is hidden whenever it would do nothing.
- **Personal toggles:** Mute, Captions, Picture-in-Picture and Theater report their state with `aria-pressed` and keep action labels.
- **Desktop fullscreen idle:** with the mouse at rest during playback, controls and pointer hide; they stay while paused, over player chrome, or with a menu or drawer open.
- **Fullscreen drawer:** Menu opens it on the right, on a solid background. It exists mainly for the Discord Activity, where it is the only way to the room, queue and media, and people keep it open while they watch.
  - It is one column with the Room, Queue and Media tabs at every size. Its header stays on one row, with Watch nights and Server settings as icons; only the Activity's Open in Browser may take a second row.
  - The whole picture fits beside the drawer, with its subtitles, title, controls, prompts and end screen. It resizes in one step, without an animation. The drawer takes 40% of the window, between 360 and 640px, so the picture keeps the larger share. Where space is short, Notifications, Picture-in-Picture, Theater and the volume slider step aside. On an upright phone the drawer leaves only a strip with Close.
  - The player's controls work while it is open. Pressing the picture, Escape or Close shuts it.

### Queue and countdown

- The queue and player use the same playback permissions and countdown. Queue names the next visible title during the countdown and while waiting for a manual start. While waiting for viewers, both offer Pause.
- If Now Playing arrives before its new queue page, hide the old ranking until it catches up. Compare queue entry IDs so two copies of one film can still play in sequence.
- Queue estimates include the intermission before each automatic start. Cancellation identifies the person who stopped the countdown and leaves the next title ready for a manual start. Activity distinguishes skips, completions and automatic starts, and shows who turned Auto-play on or off.
- The player has a keyboard shortcut in the Tab order that opens Queue and focuses its first upcoming entry. Keyboard focus follows the same entry through local and remote reorders. In Media, the position link keeps its focus ring through queue refreshes while the occurrence survives. Play next reveals the promoted entry beneath Now Playing. A timed Undo shows the keyboard shortcut, remains available over a poll and restores focus to the edited entry when possible. Activity records moves and reversals.
- During a reorder, the queue tries to keep the action under a stationary mouse in place. If a different target takes its place, the first click is refused and the viewer is asked to point again.

### Viewers and phone controls

- **Phone transport:** the bar keeps Play, Previous, Next, Subtitles, Volume, Player settings and Fullscreen. Notifications and Picture-in-Picture move into a Player group in Player settings, shown only in the phone layout and mirroring the bar controls. Theater is not offered. In the lobby the bar also shows the settings gear, whose dialog then holds only the Notifications switch.
- **Phone volume:** the speaker button alone, its icon showing the level. Tapping opens a vertical slider with mute at the bottom, closing after a few seconds idle once keyboard focus leaves it, on outside tap and on Escape. Browsers that ignore page-set volume (iOS Safari) never show a slider; the button mutes directly.
- **iPhone fullscreen:** uses native video fullscreen with system controls; text subtitles become native captions and other formats need Burn-in.
- The live viewer list counts connected people. The viewer info card says who is currently running playback. Activity identifies automatic handoffs separately from someone choosing Play or Pause. Settings retains room assignments and marks absent people as Away.
- Sync details separate the latest offset, the rolling score and the room’s play state. A warning retained after a clean reading shows its age. Viewers without access to health details see no invented counts. Between titles, the roster hides sync readings.
- When room contact is stale, the connection warning stays above the prompt, shared queue actions and readiness replies disable, and time estimates pause. The viewer can still hide the prompt.
- On an inline phone player, polls, readiness checks and breaks sit below the picture. In tall portrait fullscreen layouts, place them above a widescreen picture when space allows. During a poll, a pending readiness check offers **Show**. The poll scroll hint tracks the last visible choice. Reopening a poll from Activity brings the choices into view.
- Touching the picture to reveal controls does not also activate a control underneath. The fullscreen ending screen includes an exit. Exiting fullscreen or rotating the phone keeps the current queue position where possible. Selecting Queue again brings its entries into view.

## Quality and delivery

- **Original versus converted:** Original means untouched source media. When Original is selected but the output is converted, the option reads Maximum with the output codec and the badge reads `MAX`. Subtitles burned in without being chosen read "Automatic (burned in)" with a status line.
- **Automatic fallback:** keeps the viewer's selected quality in the controls and shows `Using fallback · <height>p · <Mbps> Mbps` as status with an `FB` badge. Toasts announce switching to fallback and returning. Fallback is a delivery status, not a selectable quality.
- A quality fallback exposes the server explanation through **Quality adjusted** in the Video heading.
- **Stream swaps:** a quality change keeps the current stream playing, and its last frame on screen, until the new one is ready. A failed change keeps playing the previous quality or local file. A routine room refresh leaves the refusal message in place for that stream. A new command clears it, and a playback error takes priority. A local file opens in the audio language being heard.

### Buffering and outages

- **Buffering notice:** In rooms that keep playing, people who may manage playback get a toast after a few seconds of a remote viewer's sustained buffering. It offers Pause to wait, followed by Resume playback when that viewer is ready. Dismissal suppresses repeats for that viewer until they recover. Rooms that pause together use the stage readiness status and choices.
- **Degradation warnings:** the choppy playback toast with Lower quality fires once per episode and rearms only after healthy playback. Dismissal lasts for the viewing session and survives stream replacement, resetting on new media, room or exit.
- **Outages:** a media server outage (Plex, Jellyfin or another provider) stays silent while buffered playback covers it. If anyone is affected, everyone sees one shared "Media server connection problem" toast after a short delay, clearing once nobody is. Never say "room ended" for a server or provider outage.

### Video check and diagnostics

- **Delivery line:** Media information shows both the source stream summary and how the stream reaches the viewer directly under Source ("Original file", "Original picture, converted sound", "Media server conversion", or "uburoom conversion"), while keeping the diagnostic report under Technical details.
- **Video check:** hosts get it in Player settings under Media information, listing file checks and media-server checks most serious first (or a passed status row when clean) with an icon each and Check again. A problem or warning gives one action toast per video with View. Viewers never see it.
- **Diagnostic report:** "Copy diagnostic report" in Technical details copies a recent report and confirms with a popover, downloading a file if the clipboard is blocked. When the server keeps diagnostics, the hint states for how long.

## Subtitles and audio

### Player settings

- Player settings has Playback, Subtitles and Media information sections. Lead Playback with Video and Audio, followed by Playback source and available Activity sharing controls. Pair related panels on wide screens and stack them on phones. Keep routine hints brief and show device, file and availability details beside the affected control.
- **Preference recovery:** after a reconnect or reload, quality, volume, subtitles and audio language restore from saved preferences; fullscreen is re-entered by the viewer.
- **Desktop quick settings** omit chapters when absent and quality for local files and YouTube embeds. When no subtitle track is available, Subtitles offers Load file if the viewer can load local subtitles. Subtitle sync appears for a selected track with adjustable timing.
- **Sliding menu:** desktop player settings use one sliding menu: arrows open choices in place, final choices and `Tab` close it, and Back stays below the scrolling choices. The timeline shows chapter breaks with title and time on hover. Skip intro and Skip credits appear only for people who may manage playback.
- **Full Player settings:** More settings opens Playback. Subtitle sync opens Subtitles at the delay control, and the Video check toast opens Media information at the check. Section navigation stays visible while its content scrolls. The phone lobby shows only Notifications.
- **Advanced:** a collapsed disclosure (`Advanced`) in full Player settings → Playback → Video after HDR (not in the sliding menu). Contains four segmented controls applied live on UbuPlayer and saved per browser: **Tone mapping** (`Dynamic` default / `Static`), **Debanding** (`Auto` default / `On` / `Off`), **Scaling** (`High` default / `Standard`), and **Buffer size** (`Auto` default / `Large` / `Max`).
- **Track settings** explain missing tracks beside the relevant label. Hide selectors and adjustments that depend on those tracks. Retain independent speaker preferences and supported subtitle file loading.

### Captions

- Loading and catch-up show a delayed spinner over the subtitle button, without a toast, and the button stays usable so subtitles can be turned off. A failed or unauthorized window never clears its error as if covered; subtitle recovery stays independent of video playback.
- A loaded subtitle file stays available for that video when the viewer turns captions off. C and the CC button restore the last available choice. The selected track, button state and displayed captions follow the same choice across refreshes.
- **Naming:** the rendering option is **Burn-in**; help and error text never names a provider.
- **Appearance:** text subtitles draw in their own layer, default to the outline style labelled Shadow, scale with the player (Small, Medium, Large), stay on the visible picture unless set to "On player", remain when controls hide, and lift only when controls would cover them. ASS and bitmap subtitles keep their authored placement. Settings offer a live sample preview, colour presets, a hex input, a swatch, a background style selector (Off, Background, Shadow) and a brightness slider.
- **Subtitle sync:** Player settings provides `−0.5 s`, a numeric input (`±30 s`, `0.1 s` step), `+0.5 s` and `Reset`, saved client-side per media item and track, with a "Subtitle sync" link from the desktop player settings menu. Keyboard adjustments (`G`, `H`, `\`) show a single coalesced toast; **Burn-in** disables the offset controls while preserving the saved non-burn offset.

### Audio

- While the previous audio track is playing, the player menu and full settings show both languages. The checkmark identifies the requested track. The status clears when playback reaches the new audio or the switch is canceled. Focus and scroll position stay in place.
- **Audio mode:** Normal, Dialogue or Night, with hints; entirely in the browser, affecting no one else.
- **Speakers:** Auto or Stereo, in full Player settings after Audio mode (not in the sliding menu, like HDR). Auto plays 5.1 and 7.1 tracks on every speaker the device reports, and the hint names the device's layout once known; Stereo mixes them down to two. Stereo tracks stay stereo either way. Changing it applies at once on UbuPlayer and is saved per browser.

## Activity sharing

Player settings → Activity sharing shows two switches to viewers with their own sign-in on the video's media server (Plex or Jellyfin), worded for any server (owner-approved 2026-11-21): **Show what I'm watching on my media server** (on by default) and **Sync my watch progress to my account** (opt-in; resume points and watched marks). Jellyfin has no activity-only mode: it reports only while both are on.

- **Discord Rich Presence:** a live Switch in Player settings beside Plex reporting, shown only inside a Discord Activity when enabled by server config, and off by default. Public rooms show the title with its year, then the night or room name. A Mystery title that has not started shows as "Mystery title" without progress, even for the host. Private rooms show only "Watching together".

## Picture-in-Picture

- The button sits beside Theater and Fullscreen (in Player settings on phones) and answers the `P` key.
- Where Document Picture-in-Picture exists, the whole stage moves into the floating window with its controls, skip overlays and subtitle layers, and the page shows a placeholder with Return video.
- Elsewhere it falls back to native video Picture-in-Picture; with client-drawn subtitles active, a toast suggests Burn-in to keep subtitles.

## Library and ending

### Navigation and search

- **Media header:** one row: the Media heading, Back, Forward, Home and the library buttons, with Back to top at the end only once Media has scrolled past its top (it returns to the video).
  - Libraries that do not fit go, in order, into a "More" menu at the end of the row; the current library always stays on the row. When even it and More do not fit, one button naming the current library (truncating if it must) opens the menu with every library. Past ten libraries the menu starts with a "Find a library" box. Library buttons never shrink to icons.
  - Phones show no heading, because the tab names the panel; on Media Home, which has no library buttons, the search bar shares the navigation's row there. There are no breadcrumbs: the current library button, the page heading and Back, Forward and Home already say where you are and move between pages.
- On desktop, fit library buttons and Back to top first. Search uses spare header space when available and returns to the toolbar when space is tight. Keep the same field, query and keyboard focus across layout changes. Show a small `/` hint in the empty field when space allows. Pressing `/` focuses Media search and selects the query when search is available, outside dialogs and text entry.
- **Media tools:** search on its own row, then Sort, direction, Filters and, where available, Add, with the view switch at the end. While browsing down the catalog these rows slide up behind the header and scrolling up a little brings them back; they stay while search is focused or Filters is open, and snap instead of sliding with reduced motion.
- **Browsing while changing rooms:** joining, switching or leaving keeps the signed-in viewer’s Media page, scroll position, filters, search and browsing history. Room progress, Continue in this room and room actions update in place. A guest’s catalog is available for the lifetime of their room grant.

### Media Home and libraries

- **Media Home** leads with “Search all libraries”. Results identify the library and, with multiple servers, the server. Clearing search restores Home. Above Libraries, show nonempty rows of up to 20 tiles each.
  - **Continue in this room** shows accessible unfinished titles newest first. **Continue watching** uses the viewer’s own Plex On Deck, with wide pictures, progress and episode or time-left labels. Omit it without personal Plex access. **Recently added** mixes posters newest first across sources, including folders. New local episodes appear under their show.
  - Scroll sideways with swipe, Shift-scroll, arrow buttons or keyboard. Hide scrollbars. Edge fades and arrows signal more content, disappearing at the ends. Respect reduced motion. Refreshes preserve unchanged tiles, focus and the visible title. Open each item in its library with its normal actions.
- **Library cards** (approved 2026-11-16) follow source and library order. Keep a tinted icon at top left, with the library name and server mark and name below. Collections uses a top-right button, icon only at narrow widths. The sync test video has its own card only in Admin mode.
- **Local libraries** use the folder icon on cards and buttons. Group shows by season and episode. For movies, `parse_names` defaults on and supplies title, year and edition. Otherwise show the file name and subfolder. Offer release year where available, without genres or collections. Use nearby pictures first, then a video frame. Center a mismatched frame over a blurred, darkened copy to keep it whole (approved 2026-11-16).
- **Jellyfin libraries** use the same movie, show, season, poster, filter and sort controls as Plex for each offered library. Omit Collections.
- **Saved Uploads & YouTube (Unified Browse):** a configured Uploads library appears in source order on Media Home and in library navigation. When both Uploads and YouTube are enabled, they combine into one library tab showing a subtle monochrome `currentColor` YouTube mark (`.library-choice-badge`) and an **All · Saved · YouTube** segmented filter (with independent per-source scroll pagination and `addedAt` / seeded-random sorting), preserving each item's real `serverId` for playback and details.
  - When only YouTube is enabled, Media shows a browse-only YouTube tab (monochrome `youtube` icon).
- A corner **Add** button on Media Home cards (`[data-home-upload]`) and the library toolbar **Add** control open the single unified intake dialog whenever the viewer can upload files, fetch web links, or add YouTube links—there is no duplicate paste form in Media (only a dismissible preview panel when opening a YouTube playlist preview).

### Titles, artwork and actions

- Small missing-art thumbnails beside a title use just a glyph. Keep identifying text on poster placeholders. When staging episodes for a watch night, include series, season and episode even if the episode has a title.
- **Details backdrop** spans the top of the page, dimmed under the text and faded at the bottom. Start the poster, title and actions partway down it. Plex, Jellyfin and local folders can supply backgrounds. Use a plain layout without art.
- **Title logos:** a movie or show whose media server has a title logo (Plex clearLogo, Jellyfin Logo) crossfades it in over the text title once it loads, in the space reserved for it so nothing moves, with the title as its text alternative; the text shows until then and when the logo fails.
  - A details page's logo and backdrop load ahead of other pictures, starting on click, or when a mouse pointer or keyboard focus rests on the title for a moment. One already fetched shows at once, with no text first and no fade; only one that arrives while the page is open fades in. Episodes and seasons keep their text title. Logos carry a soft shadow, plus a thin dark edge in the light theme so white logos stay legible.
- **Show and season line:** an episode's details page names its show and season above its title ("Show · Season 1"), and a season's page names its show, each a link there. A show or season already passed on the way returns as it was left; otherwise it opens fresh, as when the episode was opened from the queue.
  - At the end of an episode's line, previous and next episode buttons (the header's navigation button style, labelled "E5", or "S2 · E1" across a season boundary, with the full title as their name) open the episodes either side in the show, Specials left out; the first and last episodes show only the one that exists, and Back returns to the episode before.
- **Narrow Media rows** — Place multiple actions below the title when they would squeeze it out of the row. Keep a single Browse action inline. On narrow show and season pages let actions span the full width below the heading and artwork.
- **Watched progress:** cards and details artwork show a primary-accent progress bar along the bottom of the poster when progress is actionable (between 10 seconds and 92%), preferring the room's history over personal Plex progress.
  - In details, Play now (primary), Resume at MM:SS, Add to queue and Suggest (quiet, no outline) share one row; a show or season's Add show/season to queue is a quiet button too (wrapping only when it is too narrow), with no note about replacing the current video. Editions and versions appear separately labelled, with an Other editions section in details.
- Media details keep Add to queue and Add again the same size. Multiple queue positions share a horizontally scrollable line. Play next follows the other actions.

### Uploads and web links

- **File destination.** “This room only · Temporary” shows the expiry. “Save to” names the destination once and shows the server-wide audience. The file chooser says whether it shares or saves the file.
- **Add video or link** handles files, web links and YouTube, switching to link-only mode on YouTube-only servers. Keep the destination, title draft and focus across background updates. Offer **This room only · Temporary** when available. Put “Drop a video file anywhere” above **Choose video file**.
  - With the picker closed, dropping a single video opens a draft and keeps playback running until confirmation. A drop on a writable library selects it. Replacing the draft retains destination and title edits. There is no pre-upload queue checkbox.
  - **Multiple files** (approved 2026-12-07) can be chosen or dropped in the open picker without a staged draft. List them immediately under **Uploaded to this room** or **Your uploads**. Send one at a time in selection order. Waiting rows offer **Add to queue** (“Queued once it starts”) and Cancel. The current transfer shows progress, Add to queue or In queue, Play now when playable, and Cancel. Keep the same row on completion. Show a 16:9 image when available.
  - Reject oversized files and insufficient space by name on selection. Check for repeats before sending and again on the server using size and three 1 MB samples. For files already uploading, in the room or in Uploads, show a failed row with Play now or Add to queue for the existing copy and Dismiss.
  - Keep the picker and existing videos usable during uploads. Close via X, Escape or the backdrop. Continue transfers in the tab, warn before unloading and show percentage and waiting count on the queue’s Upload button.
  - **Local playback** prefers the uploaded file in this tab when UbuPlayer can play it. Display “Playing the file you uploaded” in Player settings and a toast with **Use room stream**. Fall back to the room stream when needed.
  - **Delete** remains available on finished rows even while queued or playing. Confirm the irreversible action and explain who loses playback or queue entries. Confirm cancellation of another person’s transfer with **Cancel upload**.
  - **Links** are classified before submission. For YouTube, hide retention controls and offer Play now for a single video with `chooseMedia`, Add to queue or Suggest, and Preview playlist or Open in YouTube. Keep YouTube out of Uploads. Preserve WebVTT sidecars from supported links.

#### Playback during transfer

- **Pending rows** show Uploading, Fetching or Checking. Disable Play now until playable. Indexed uploads can show “Ready in ~N min”, then duration and “Still uploading”. Dim missing timeline ranges with “Not here yet” on hover. For [seek and hold behavior](rooms-and-queues.md#uploads-in-the-queue) (approved 2026-12-07), show “Waiting for more of the video to arrive” with available time or “Waiting for this part of the video to arrive” with an estimate. For web links, restrict seeking to received data and show how much has arrived.
- Separate waiting for a pending upload from the Auto-play countdown. **Skip to next** jumps to the next ready item. **Save to Uploads** for a temporary video confirms file name and shared visibility, focusing Cancel first.

#### Saved uploads and deletion

- **Saved uploads and folders** — An Uploads library offers **Add** to eligible members. Its details page shows attribution and offers **Delete upload** with confirmation when the deletion policy permits it. Folder libraries are read-only. Even if an older installation recorded an upload at the same path, the current file receives no uploader, custom upload title or delete button. The deletion warning focuses Cancel. A held key cannot answer it. Update the warning in place if the upload starts playing in the room.
- Deleting an upload clears its detail page and cached actions.

### Ending and suggestions

- **Ending interstitial:** when a video ends, the occurrence completes to history and unloads, and the ending screen takes the stage with dimmed artwork, a center play button (with a countdown ring during autoplay), a short summary, Watch again and Browse media. The plain empty stage appears only with no current video, history or upcoming item, offering Browse media alongside Invite when the room has an invite link. Play there selects the queued successor; restart stays a separate action. Keep the controls and countdown on the dark player palette in both themes. Allow the stage to grow for wrapped controls, with scrolling when its height is fixed.
- **Media suggestions (library):** in cards and posters views everyone who can suggest gets a top-left `bulb` button, alongside top-right Add to queue for people who can add directly. A suggested video's bulb stays lit without hovering and, once more than one person agrees, widens from a circle into a pill showing the count; an unavailable title offers neither button (its bulb still shows if it was suggested), and disabled buttons never take the hover highlight; clicking it suggests, agrees or stops agreeing, and the last person to stop removes the suggestion. There is no "Suggested" badge.

## Browser downloads

**Browser downloads** (approved 2026-11-29, placement 2026-12-10) appear after libraries on Media Home and in library navigation. Show active transfer counts or the number saved here. Offer the list when downloads are available or a saved download exists, including offline. See [download settings](ui-administration.md#downloads) for the operator controls.

- Playable movie and episode details show **Download**, **Downloading…** or **Downloaded**. Download options on Chrome/Edge ask for a folder or browser storage on first use. Offer Original or Converted copy with quality, tracks, keep original audio and subtitles.
- The storage bar shows the folder name, Allow access and Change folder as applicable on Chrome/Edge. Browser storage warns “Clearing site data deletes downloads.” Show preparation and transfer progress, Pause, Resume, Cancel, Play and Delete.
- Room playback prefers a [matching download](downloads.md#client-protocol). Offer **Use room stream** in the toast, or **Allow** for folder access. Player settings → Playback → Source reads “Playing from your download” with its quality or Original, **Use room stream** and **Choose another file…**. Quality explains that choosing it switches back to the room stream.
- Offline Play opens a saved title directly in UbuPlayer without a check-in deadline. Sign-out or loss of admission clears browser-managed files and records. Files in a user-selected folder remain on disk.
- Changing the download folder affects future downloads. Each existing download uses its original folder for playback, resume and deletion. New downloads take an unused name. If deletion fails, the record stays visible with an error. Older folder downloads without a saved file handle and files detected as replaced offer **Remove from list**, which leaves the file on disk.

## Installable app and offline

- **Install app:** a quiet "Install app" button (`download` icon) at the top of the Account window, under the theme switch. It shows only after the browser offers installing (Chrome and Edge; Firefox has none), never in the installed app or the Discord Activity, and goes once installed. It never prompts on its own; clicking it opens the browser's own install dialog. Each server is its own app, named `uburoom · <server name>` (Server settings → System & backup → Server name, `server.name`), or `uburoom · <address>` when no name is set.
- **Offline status** uses the Search slot while browsing a saved catalog after a connection failure. Select Offline for the saved timestamp and search availability. A cold offline start opens Media with a permanent status line for Reconnect. Queue explains that a connection is needed and offers **Browse saved media**.
- **Saved catalog:** offline, Media Home, libraries, pictures and details already seen on this device stay browsable as usual. Play and Resume are disabled and read "Needs a connection"; search is unavailable while offline and a draft in the read-only field survives a temporary outage; a page never opened online says "Needs a connection" with Retry. Downloaded titles keep **Play** enabled and open directly in UbuPlayer with no server connection. Nothing is prefetched.
- **Offline start:** when the app is opened without a connection, the page shows the last signed-in account's saved catalog. The stage reads "Rooms need a connection" and room creation is hidden. With nothing saved, the sign-in card reads "uburoom needs a connection" with Retry. When the server answers, the page reloads automatically unless the viewer has opened a download in the player. In that case playback continues and the offline line offers **Reconnect**. Choosing it reloads the app.
