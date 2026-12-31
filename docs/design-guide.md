# UI design guide

Use established components, styles and interactions. Follow [AGENTS.md](../AGENTS.md#authority-and-workflow) for approval thresholds and rendered review. This guide records reusable rules and exceptions. It does not restate values: sizes, colours, radii, layers and spacing live in the token file [`web/styles/tokens.css`](../web/styles/tokens.css) and the component stylesheets in [`web/styles/`](../web/styles/), and the development gallery (`/__dev/gallery`, demo mode) shows every shared control in both themes. Feature-specific approved interaction choices are collected in [screen behavior](ui-behavior.md); code and tests remain the source for implementation details.

## 1. Principles

- **Safe DOM creation:** Build markup and icons with `createElement`, `createElementNS` and `textContent`. Never use `innerHTML`, `outerHTML` or `insertAdjacentHTML`. Icons come from the repository's own icon set and keep their accessible attributes.
- **Icons:** General UI glyphs in `shared/icons-data.mjs` are Ubu house-style monochrome filled silhouettes (`viewBox="0 0 24 24"`, `fill="currentColor"`, `fill-rule="evenodd"`) authored from exact symmetrical line and circular-arc primitives (`M`, `H`, `V`, `L`, `A`) with bold negative-space interior channels legible down to `16px`, `(12, 12)`-centered spinners, and a single-sided upper-right knockout trench on `-off` slashes. The sync indicators retain unused Wi-Fi arcs at 32% opacity. Only `oomark` and third-party brand marks (`brand-youtube`, provider icons) remain stroked exceptions.
- **People vocabulary:** People in a room are **Viewers** (roster heading, the Room settings section, counts and removal messages); **Hosts** is the role. The non-host role is labelled Viewer in permission tables. Never use "Participants", "Roomies" or "People" for people in a room.
- **Terse copy:** Leave access-policy, server-audience and room-lifecycle explanations out of forms. Prefer short action labels and truthful status or error text. Explain implementation only when it helps someone take a concrete action.
- **Motion:** Respect reduced motion. Hover and press change colour or surface, never scale or position.
- **Focus:** One focus ring everywhere, drawn by the shared focus style; never remove it without a replacement.
- **Labels:** Text labels may wrap to two lines; compact labels stay on one. Adapt labels to the available width while keeping their accessible names.
- **Themes:** Dark and light themes both carry full contrast; never rely on colour alone. High-contrast and forced-colours modes preserve control boundaries, active selection, switch states, and brand legibility without relying on background fill alone. The watch page opts out of third-party dark-mode extensions so they cannot recolour subtitles, player controls or the palette.
- **Windows icon:** The installer, Start Menu shortcuts, and tray use the off-white and pink uburoom mark on a circular dark-theme background (`#101217`) with transparent corners. The [Windows icon source](../assets/branding/uburoom-icon-windows.svg) defines the artwork. The SVG and ICO favicons use the same circular artwork. The installed web app uses the same artwork (`web/assets/app-icon-192.png` and `-512.png`), plus a full-bleed maskable variant with the mark inside the safe zone ([maskable source](../assets/branding/uburoom-icon-maskable.svg), `web/assets/app-icon-maskable-512.png`).
- **Tokens only:** Stylesheets use tokens, never literal font sizes, radii, layers, colours or pixel spacing. A new value is added to the token file first. Spacing, radius and alpha tokens are named by value; consolidating near-duplicates is a separate owner decision.
- **Type scale:** Text uses the scale steps only; a size between two steps takes the larger. Exceptions: viewer-chosen subtitle size, the player quality badge and the handoff code.
- **Layout and state in CSS:** Components style by class, keep IDs as scripting hooks, and read state from data attributes the store sets. The phone layout is one breakpoint, defined in `web/watch/breakpoints.js` and exposed as `body[data-layout]`. Positioned menus and popovers receive coordinates as custom properties; script never writes other geometry.
- **Cascade:** Stylesheets sit in the layers vendor, tokens, base, components, layout, exceptions. Overrides go in the exceptions layer, never through `!important`.

## 2. Controls

| Intent | Control |
| --- | --- |
| Action | Button |
| Live boolean setting | Switch |
| Pending form choice | Native checkbox |
| Short value selection | Segmented selector |
| Change panel | Tabs |
| Long or dynamic choices, and mobile video settings | Native dropdown |
| Permission | Allowed/Denied thumbs |
| Mute, Captions, Theater | Pressed icon button |

Keep action, selection, navigation and status distinct. Reuse established exceptions, such as the compact Admin and privacy controls, rather than forcing every boolean into a switch.

- **Switch pill:** the compact switch for toolbars where a full switch row does not fit, made by the one shared helper (`switchPill()`). State shows in the switch alone; hover changes the surface; disabled dims the whole pill and gives the reason as tooltip; read-only shows the switch at full strength without hover; focus rings the whole pill.
- **Targets:** every interactive control is at least the shared minimum target size, and sign-in actions use the larger entry size. Approved exceptions: the viewer sync badge in the roster; the compact account-bar identity, Admin mode, library filter chip and toast action controls; and inline titles and row action buttons on queue timeline rows. Range sliders keep their slim visual track inside a full-height hit area.
- **Shared classes:** primary, quiet, icon, destructive and title-bar buttons; the standard control, switch row, form checkbox, dialog footer and panel header. Use these instead of recreating their sizing in feature CSS; the gallery shows each.
- **Accents:** the primary accent (orange) marks primary actions, active states and Now Playing. Pink means a watch night and appears nowhere else except the logo (owner decision, 2026-12-31). Use `--night` and `--night-text`; `--pink` itself is for the mark. Inside anything about a night, the primary buttons, switches and picked choices are pink instead of orange (the `:is(.night-accent, …)` scope in `web/styles/events.css`).
- **Unavailable main buttons** turn gray (`--elevated` with `--muted` text at full opacity). They keep their accent only while working (`aria-busy` or `.is-busy`).

### Typography

- Body and controls use DM Sans, shipped with the app so text wraps the same on every machine (provenance in [third-party notices](third-party.md)).
- Major headings, dialog headings and sidebar panel headings use Uburoom Sans at weight 700 (via the multi-weight variable font): never faux bold, no discretionary ligatures, no Color edition.

## 3. Dialogs

Shared modal dialogs have a semantic header containing a heading, and follow one of two archetypes.

- **Small prompts and confirmations** (browser sign-in approval, account removal, room change): no close button; a footer with Cancel (quiet) on the left and the action (primary or destructive) on the right.
- **Workspaces and settings** (player settings, account, rooms, room settings): a close button at the top right that takes initial focus. A Cancel button appears only when paired with an active counterpart (Submit, Create, Save, Schedule); browsing views have no footer and close from the header.
  - Room and Player settings use a lightly tinted, outlined panel for related controls. Separate rows with fine dividers and keep each hint beside its setting. Lists and permission matrices keep their own structure.
  - Player settings has Playback, Subtitles and Media information sections. Lead Playback with Video and Audio, followed by Playback source and available Activity sharing controls. Pair related panels on wide screens and stack them on phones. Keep routine hints brief and show device, file and availability details beside the affected control.
  - The account dialog keeps Sign out in a divided footer below the scrolling body.
  - Start a separate room keeps More options on the left of its footer, Cancel and Start room on the right.
  - Room settings uses section tabs that wrap onto a second row at phone width so every tab stays visible.
- **Share:** a small-width workspace covering the invite and the Discord room post only (scheduling has its own dialog). The invite bar has a read-only link without the scheme (clicking copies the full link), a labelled Copy action, native Share when supported by the browser or Activity, and a one-line access hint stating whether guests or server members can join. The Discord preview shows the channel, the post card and its status (a room open for a night that is on Discord previews that event instead); unpublished rooms offer Publish now, published rooms View Discord post and Remove post.

### Watch nights

See [approved screen behavior](ui-behavior.md#watch-nights) for this feature's accepted interactions and states.

## 4. Panels and navigation

- **Section headings:** each panel heading leads with a plain `--muted` icon (`--night-text` for Watch nights, the planner and a night's lineup) with no badge background or extra padding (Room `armchair-2`, Watch nights `calendar-event`, Queue `queue-cards`, Media `clapperboard`). On phones the section tab carries the icon and name, and the panel repeats neither ([Header and phone layout](ui-behavior.md#header-and-phone-layout)). Sections are not collapsible and carry no chevron. The 20px room name takes up to two balanced lines, with the full name available on hover, and opens the [rooms menu](ui-behavior.md#rooms-menu). Keep the viewer count beside it and Share and Settings at the right.
- **Room panel:** header actions, the viewer list and the room buttons, inside a room only; in the lobby and the lounge Watch nights takes its place ([Lobby](ui-behavior.md#lobby)); no permission controls (those are in Room settings → Permissions only). An action the person cannot use is shown disabled with its reason as tooltip; actions the server does not offer at all stay hidden.
- **Queue header:** keep Upload and the labelled Auto-play switch together at the right. On desktop, show "N up next" beside Queue or tuck it under the heading when the actions leave too little space. On phones the tab supplies the heading.
- **Room URLs:** rooms use path slugs (`/room/<slug>`). Slugs follow the room’s name ("Main room" is `/room/main-room`), with numeric suffixes for collisions. The root is where people land: the server sends them into the default room or to the lobby, and the address then shows `/room/<slug>` like any room. `/watch` redirects to the root or to the active room. An authorized room link renders straight into the room with no lobby flash; signed-out visits show sign-in and keep the destination; closed event rooms show Waiting for host.

## 5. States and playback

### Control states

- Disabled: the whole control dimmed and inert.
- Unavailable with a status: no background, a readable reason, focusable and `aria-disabled`.
- Available but ineffectual: normal background, dimmed icon, no hover or action.
- Loading: keep the geometry, dim the control, show the shared spinner, and prevent duplicate actions.
- Asynchronous previews track request generation and input snapshots: superseded responses are discarded without clearing drafts, duplicate requests are prevented, and confirmation checks the accepted snapshot.
- **Keep things where they are (owner rule, 2026-12-30).** A click on a control must not move the other controls, resize the window it is in or re-centre it. Give a dialog one size for as long as it is open. Hold space for text, lists and buttons that come and go; put extra options in the same frame as another pane; let long lists scroll inside their own area; and disable a control that doesn't apply yet instead of adding it later. Content the person asked to unfold, such as a row in a list, may push what is below it, never what is above. Check it by comparing every control's position before and after each click, at desktop and phone sizes.
- Keep selected, focused, disabled and read-only distinct. Pending work must not disable unrelated controls. Preserve focus and scroll across updates and keep revealed content below sticky headers.
- Switch rows keep the label left and the switch right; text wraps without moving the switch, and the real state shows even when disabled.
- Segmented selectors: arrows, Home and End move focus; Enter and Space select. Tabs activate on arrow. Selection never triggers a separate destructive or transfer action.

### Player

- **Keyboard shortcuts** appear beside the current action on desktop hover and keyboard focus, above the timeline. Show keys only for supported actions and keep the control's accessible name and shortcut separate.

- **Center overlay:** toggles play and pause on hover for people who may manage playback, and is hidden whenever it would do nothing.
- **Personal toggles:** Mute, Captions, Picture-in-Picture and Theater report their state with `aria-pressed` and keep action labels.
- **Desktop fullscreen idle:** with the mouse at rest during playback, controls and pointer hide; they stay while paused, over player chrome, or with a menu or drawer open.
- **Phone transport:** the bar keeps Play, Previous, Next, Subtitles, Volume, Player settings and Fullscreen. Notifications and Picture-in-Picture move into a Player group in Player settings, shown only in the phone layout and mirroring the bar controls. Theater is not offered. In the lobby the bar also shows the settings gear, whose dialog then holds only the Notifications switch.
- **Phone volume:** the speaker button alone, its icon showing the level. Tapping opens a vertical slider with mute at the bottom, closing after a few seconds idle once keyboard focus leaves it, on outside tap and on Escape. Browsers that ignore page-set volume (iOS Safari) never show a slider; the button mutes directly.
- **iPhone fullscreen:** uses native video fullscreen with system controls; text subtitles become native captions and other formats need Burn-in.
- **Discord Rich Presence:** a live Switch in Player settings beside Plex reporting, shown only inside a Discord Activity when enabled by server config, and off by default. Public rooms show the title with its year, then the night or room name. A Mystery title that has not started shows as "Mystery title" without progress, even for the host. Private rooms show only "Watching together".

### Quality and delivery

See [approved screen behavior](ui-behavior.md#quality-and-delivery) for this feature's accepted interactions and states.

### Subtitles and audio

See [approved screen behavior](ui-behavior.md#subtitles-and-audio) for this feature's accepted interactions and states.

### Picture-in-Picture

See [approved screen behavior](ui-behavior.md#picture-in-picture) for this feature's accepted interactions and states.

### Queue

See [approved screen behavior](ui-behavior.md#queue) for this feature's accepted interactions and states.

### Viewers

See [approved screen behavior](ui-behavior.md#viewers) for this feature's accepted interactions and states.

### Library and ending

See [approved screen behavior](ui-behavior.md#library-and-ending) for this feature's accepted interactions and states.

## 6. Feedback

### Which feedback to use

- **Anchored popovers — default for direct actions:** feedback for something the person just did (buttons, switch pills, copying, queue additions, inline saves) is a popover tethered to the control. No toasts or inline hint lines for direct actions.
- **Toasts — global, asynchronous or actionable events:** room-wide updates (joins, leaves, reconnecting), system and playback alerts, two-line prompts with actions (video check View, Pause to wait, Lower quality), and keyboard actions with no anchor.
- **Inline status — dialogs and static forms only:** where dedicated, non-shifting space exists. Never in dynamic panels or toolbars where it displaces controls.

### Toasts

Reuse the shared toast system and its placement, dismissal, timing and keyboard behaviour. Errors stay visible when notifications are muted; uncertain status never appears verified.

- **Two-line action toasts:** message first, compact action and Dismiss second. Deliberate dismissal suppresses repeats for the session.
- **Fullscreen errors:** never open the drawer; they show as the error toast with one action, the direct fix or "Open menu". Outside fullscreen the error line stays in the menu.
- **Preference recovery:** after a reconnect or reload, quality, volume, subtitles and audio language restore from saved preferences; fullscreen is re-entered by the viewer.

### Anchored popovers

The shared popover is a single-line capsule with a status icon and a caret pointing at its trigger, placed above or below and clamped to the viewport, on a solid card surface. Success uses the success colour, loading the shared spinner, and errors the danger surface matching the error toast. It auto-dismisses after a moment or on outside click or scroll, announces politely to assistive technology, and respects reduced motion.

### Subtitle loading

Loading and catch-up show a delayed spinner over the subtitle button, without a toast, and the button stays usable so subtitles can be turned off. A failed or unauthorized window never clears its error as if covered; subtitle recovery stays independent of video playback.

### Buffering and outages

- **Buffering notice:** In rooms that keep playing, people who may manage playback get a toast after a few seconds of a remote viewer's sustained buffering. It offers Pause to wait, followed by Resume playback when that viewer is ready. Dismissal suppresses repeats for that viewer until they recover. Rooms that pause together use the stage readiness status and choices.
- **Degradation warnings:** the choppy playback toast with Lower quality fires once per episode and rearms only after healthy playback. Dismissal lasts for the viewing session and survives stream replacement, resetting on new media, room or exit.
- **Outages:** a media server outage (Plex, Jellyfin or another provider) stays silent while buffered playback covers it. If anyone is affected, everyone sees one shared "Media server connection problem" toast after a short delay, clearing once nobody is. Never say "room ended" for a server or provider outage.

### Video check and diagnostics

- **Delivery line:** Media information shows both the source stream summary and how the stream reaches the viewer directly under Source ("Original file", "Original picture, converted sound", "Media server conversion", or "uburoom conversion"), while keeping the diagnostic report under Technical details.
- **Video check:** hosts get it in Player settings under Media information, listing file checks and media-server checks most serious first (or a passed status row when clean) with an icon each and Check again. A problem or warning gives one action toast per video with View. Viewers never see it.
- **Diagnostic report:** "Copy diagnostic report" in Technical details copies a recent report and confirms with a popover, downloading a file if the clipboard is blocked. When the server keeps diagnostics, the hint states for how long.

## 7. Review and maintenance

Inspect affected controls in both themes, narrow layouts, 200% zoom and keyboard use. Automated checks and screenshots do not replace owner acceptance.

Add a rule here only when it guides future design or records a necessary exception. Do not restate values or selectors that a stylesheet already holds, and do not append feature labels, roster layouts, scoring formulas, preference inventories, timings or refactoring history owned by an established system.
