# Player, media and offline use

[All screen behavior](ui-behavior.md) · [Design guide](design-guide.md) · [Playback reliability](playback-reliability.md)

## Shared playback and room controls

- **Focus.** Clicking Fullscreen, Theater or Notifications returns focus to the player. Keyboard activation stays on the button. Letter shortcuts work on transport buttons and sliders. Space activates focused buttons and arrows adjust sliders. Preserve keys in text fields, dialogs and menus.
- **Shortcuts.** On desktop hover or keyboard focus show supported keys beside the action, above the timeline. Separate shortcuts from accessible names.
- **Timeline.** Show pending commands as busy without losing focus. Bind each drag to its original occurrence, room and connection. Cancel on new media or lost seek permission.
- **Controls.** Hide idle overlays. Moving the mouse restores faded touch controls. Keep controls visible during interaction. Offer the hover Play/Pause overlay only when actionable. Mute, Captions, Picture-in-Picture and Theater keep action labels and report `aria-pressed`. Mute overrides earlier volume changes. Unmute restores the last chosen level.
- **Desktop fullscreen.** Hide controls and pointer during idle playback except over chrome or with an open menu or drawer. Keep them visible while paused.
- **Drawer.** Menu opens a solid right column with Room, Queue and Media tabs at every size. It’s the only route to those panels in Discord Activity. Use one header row with Watch nights and Server settings icons. Only Activity’s Open in Browser may wrap.
  - Fit the whole picture, captions, title, transport, prompts and ending beside the drawer immediately. Allow 40% width (360–640px). Drop Notifications, Picture-in-Picture, Theater and volume slider when short of space. Leave a strip with Close on upright phones.
  - Keep playback controls usable. Close via picture, Escape or Close.

### Queue and countdown

- Share playback permissions and countdown across Queue and player. Name the next visible title through countdown or manual wait. Both offer Pause while waiting for viewers. [Finish estimates](ui-rooms.md#queue-layout-and-actions) include automatic intermissions.
- On cancellation name the person and leave the next title ready for manual start. Activity distinguishes skips, completions, automatic starts and who changed Auto-play.
- If Now Playing arrives before its new page, hide stale rank. Track entry IDs so repeats stay distinct. The player’s shortcut in the Tab order opens Queue and focuses the first upcoming entry. Keep focus on surviving rows and Media position links through refresh and reorder.
- Play next reveals the promoted entry below Now Playing. [Undo](ui-rooms.md#undo-and-current-video) shows its shortcut, appears above polls and restores focus to the edit where possible. Activity records moves and reversals.
- Preserve the target under a stationary mouse during reorder. If it changes, refuse the first click and ask the viewer to point again.

### Viewers and phone controls

- **Phone transport.** Keep Play, Previous, Next, Subtitles, Volume, Player settings and Fullscreen. Move Notifications and Picture-in-Picture into a phone-only Player group mirroring the transport. Omit Theater. In the lobby offer the settings gear with Notifications alone.
- **Phone volume.** Show level on the speaker button. Tap for a vertical slider with mute below. With captions on outside fullscreen, [open horizontally along the controls](../web/styles/transport-bar.css) to clear captions and the seek bar. Close on outside tap, Escape or a few idle seconds after focus leaves. On browsers without page volume control, including iOS Safari, mute directly.
- **Phone picture.** With inline captions leave the paused center clear on small players and retain transport controls. Touch wakes fullscreen controls even after mouse timeout, without triggering the covered action. Include Exit at fullscreen ending. Preserve Queue position on rotation or exit. Reselecting Queue reveals entries.
- **iPhone fullscreen.** Use native video and system controls. Convert text to native captions. Other formats require Burn-in.
- **Prompts.** Place polls, readiness and breaks below inline phone video or above widescreen video in tall fullscreen where possible. Keep polls off video during volume adjustment and accessible in Activity. Follow the last visible choice with the scroll hint. Reopening shows choices. Offer **Show** for pending readiness during a poll.
- **[Viewers](ui-rooms.md#viewers).** Count connected people, identify who runs playback on their card and retain assignments marked Away in settings. Distinguish automatic handoffs from manual Play or Pause in Activity.
- **Sync.** Separate latest offset, rolling score and room play state. Show the age of warnings retained after recovery. Never invent restricted health counts. Hide sync between titles.
- **Stale contact.** Warn above the prompt. Block live commands, including queue edits and readiness responses. Pause estimates but allow hiding the prompt.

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

- **Sections.** Keep Playback, Subtitles and Media information navigation visible while content scrolls. Lead Playback with Video and Audio, then Playback source and applicable Activity sharing. Pair related panels on wide screens, stack on phones. Put device, file and availability details beside each control.
- **Recovery.** Restore quality, volume, subtitles and audio language on reconnect or reload. Viewers re-enter fullscreen themselves.
- **Desktop menu.** Slide choices into one panel using arrows. Back stays below scrolling choices. Final selection or Tab closes it. Omit missing chapters and quality for local files or YouTube embeds. Show chapter breaks on the timeline with title and time on hover. Restrict intro and credits skips to playback controllers.
- **Destinations.** More settings opens Playback. For tracks with adjustable timing offer Subtitle sync at the delay control in Subtitles. The Video check toast opens its check in Media information.
- **Advanced.** Only in full Playback → Video, after HDR. Collapse by default. Apply segmented choices live on UbuPlayer and save per browser. Defaults first for Tone mapping (Dynamic, Static), Debanding (Auto, On, Off), Scaling (High, Standard) and Buffer size (Auto, Large, Max).
- Explain missing tracks by their labels. Hide dependent controls. Keep speaker choices and offer Load file in Subtitles when supported even without tracks.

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

For viewers signed in to the video’s Plex or Jellyfin server, use provider-neutral switches (approved 2026-11-21). **Show what I'm watching on my media server** defaults on. **Sync my watch progress to my account** opts into resume points and watched marks. Jellyfin requires both.

**Discord Rich Presence** sits beside reporting only in an enabled Discord Activity. Apply live, default off. In public rooms show title and year, then night or room name. Before a Mystery title starts show “Mystery title” without progress even for hosts. In private rooms show only “Watching together”.

## Picture-in-Picture

- The button sits beside Theater and Fullscreen (in Player settings on phones) and answers the `P` key.
- Where Document Picture-in-Picture exists, the whole stage moves into the floating window with its controls, skip overlays and subtitle layers, and the page shows a placeholder with Return video.
- Elsewhere it falls back to native video Picture-in-Picture; with client-drawn subtitles active, a toast suggests Burn-in to keep subtitles.

## Library and ending

### Navigation and search

- **Header.** One row of Media, Back, Forward, Home, library buttons and Back to top (return to video once scrolled). No breadcrumbs. Phones use the Media tab as heading. On phone Home put search beside navigation.
- **Overflow.** Move excess libraries in order into More. Keep the current library visible. When both cannot fit, one button labelled with the current library opens all, truncating text as needed. Never use icons alone. Above ten libraries lead with Find a library.
- **Search.** On desktop give libraries and Back to top priority. Move the same search field between spare header space and its own toolbar row, preserving focus and query. Hint `/` when empty with space. Outside dialogs and text input, `/` focuses available search and selects the query.
- **Toolbar.** Follow search with Sort, direction, Filters, available Add and the view switch. Slide rows behind the header on downward scrolling and reveal on slight upward scroll. Stay visible during search focus or open Filters. Snap for reduced motion.
- **Room changes.** Preserve signed-in browsing history, page, scroll, filters and search on join, switch or leave. Refresh room progress, Continue in this room and actions in place. Guest catalogs expire with the room grant.

### Media Home and libraries

- **Media Home** leads with “Search all libraries”. Results identify the library and, with multiple servers, the server. Clearing search restores Home. Above Libraries, show nonempty rows of up to 20 tiles each.
  - **Continue in this room** shows accessible unfinished titles newest first. **Continue watching** uses the viewer’s own Plex On Deck, with wide pictures, progress and episode or time-left labels. Omit it without personal Plex access. **Recently added** mixes posters newest first across sources, including folders. New local episodes appear under their show.
  - Scroll sideways with swipe, Shift-scroll, arrow buttons or keyboard. Hide scrollbars. Edge fades and arrows signal more content, disappearing at the ends. Respect reduced motion. Refreshes preserve unchanged tiles, focus and the visible title. Open each item in its library with its normal actions.
- **Library cards** (approved 2026-11-16) follow source and library order. Keep a tinted icon at top left, with the library name and server mark and name below. Collections uses a top-right button, icon only at narrow widths. The sync test video has its own card only in Admin mode.
- **Local libraries** use the folder icon on cards and buttons. Group shows by season and episode. For movies, `parse_names` defaults on and supplies title, year and edition. Otherwise show the file name and subfolder. Offer release year where available, without genres or collections. Use nearby pictures first, then a video frame. Center a mismatched frame over a blurred, darkened copy to keep it whole (approved 2026-11-16).
- **Jellyfin libraries** use the same movie, show, season, poster, filter and sort controls as Plex for each offered library. Omit Collections.
- **Uploads and YouTube.** Place Uploads in source order on Home and in navigation. Combine both sources under one tab with a monochrome YouTube mark and All · Saved · YouTube filter. Page each independently, sort by date added or seeded shuffle and retain source identity. YouTube alone has a browse-only tab with monochrome icon.
- **Add** on Home cards and the toolbar opens [one dialog](#uploads-and-web-links) for permitted files, web links or YouTube. Only playlist previews get a separate dismissible panel.

### Titles, artwork and actions

- **Artwork.** Small missing thumbnails beside titles use a glyph. Label poster placeholders. Include series, season and episode when staging episodes for a night.
- **Details.** Dim the full-width Plex, Jellyfin or folder backdrop under text, fade its base and start poster, title and actions partway down. Use plain layout without art.
- **Logos.** Preload movie or show logo and backdrop on click or brief hover or focus. Reserve space. Show text until Plex clearLogo or Jellyfin Logo fades in with title alternative. Retain text on failure and for episodes and seasons. Cached logos appear immediately without text flash. Use soft shadow plus thin dark edge in light theme.
- **Show navigation.** Link show above season and both above episode. Restore previously visited pages, open others fresh. Add adjacent episode links (“E5”, “S2 · E1” across seasons) in header navigation style with full accessible titles. Skip Specials and omit missing neighbors. Back returns to the prior episode.
- **Progress.** Mark actionable progress (10 seconds to 92%) along poster bottoms on cards and details in primary accent. Prefer room history over personal Plex progress.
- **Actions.** One row with primary Play now, Resume at MM:SS and quiet unoutlined Add to queue and Suggest. Keep show/season additions quiet too. No replacement note. Keep Add again the same size as Add to queue. Place Play next last. Scroll multiple queue positions horizontally. Label editions and versions separately with Other editions in details.
- **Narrow layouts.** Keep Browse inline alone. Move multiple actions below titles before crowding them. Let show and season actions span the width below heading and art.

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

- **Ending.** Move the occurrence to history and unload it. Show dim art, centered Play with Auto-play countdown ring, summary, Watch again and Browse media. Play selects the queued successor separately from restart. Use the dark player palette in both themes. Grow for wrapped controls or scroll at fixed height.
- **Empty stage.** Only with no current video, history or upcoming entry. Offer Browse media and Invite where applicable.
- **Suggestions.** Cards and posters show permitted actions as a top-left bulb and top-right Add to queue. Click the bulb to suggest, agree or withdraw. Keep it lit on suggestions, widening to a count pill above one vote. Remove at zero. No separate badge. Unavailable videos retain only an existing suggestion indicator. Never highlight disabled actions on hover.

## Browser downloads

**Browser downloads** (approved 2026-11-29, placement 2026-12-10) appear after libraries on Media Home and in library navigation. Show active transfer counts or the number saved here. Offer the list when downloads are available or a saved download exists, including offline. See [download settings](ui-administration.md#downloads) for the operator controls.

- Playable movie and episode details show **Download**, **Downloading…** or **Downloaded**. Download options on Chrome/Edge ask for a folder or browser storage on first use. Offer Original or Converted copy with quality, tracks, keep original audio and subtitles.
- The storage bar shows the folder name, Allow access and Change folder as applicable on Chrome/Edge. Browser storage warns “Clearing site data deletes downloads.” Show preparation and transfer progress, Pause, Resume, Cancel, Play and Delete.
- Room playback prefers a [matching download](downloads.md#client-protocol). Offer **Use room stream** in the toast or **Allow** for folder access. Player settings → Playback → Playback source shows “Playing from your download”, quality or Original, **Use room stream** and **Choose another file…**. Explain that changing quality returns to the room stream.
- Offline Play opens a saved title directly in UbuPlayer without a check-in deadline. Sign-out or loss of admission clears browser-managed files and records. Files in a user-selected folder remain on disk.
- Changing the download folder affects future downloads. Each existing download uses its original folder for playback, resume and deletion. New downloads take an unused name. If deletion fails, the record stays visible with an error. Older folder downloads without a saved file handle and files detected as replaced offer **Remove from list**, which leaves the file on disk.

## Installable app and offline

- **Install app.** Place the quiet download button below Light theme in Account only while the browser offers installation, outside Activity and installed apps. Open the browser prompt only on click. Hide the button after installation. Name each server’s app `uburoom · <server name>` from System & backup, falling back to its address.
- **Connection loss.** Replace Search with Offline for saved time and search availability. Preserve read-only search drafts. Show previously visited Media Home, libraries, pictures and details without prefetching. Disable Play and Resume with “Needs a connection” except [downloads](#browser-downloads). Offer Retry on unseen pages.
- **Offline launch.** Open Media with the last signed-in account’s catalog and persistent Reconnect. Hide room creation. Show “Rooms need a connection” on stage and Browse saved media in Queue with an explanation. Without saved data show “uburoom needs a connection” and Retry on sign-in.
- **Recovery.** Reload when the server answers unless a download is playing. Continue playback until the viewer chooses Reconnect to reload.
