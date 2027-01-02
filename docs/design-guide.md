# UI design guide

Use established components, styles and interactions. Follow [AGENTS.md](../AGENTS.md#authority-and-workflow) for approvals and rendered review. This guide covers shared rules and exceptions. See [approved screen behavior](ui-behavior.md) for individual features, [tokens](../web/styles/tokens.css) and [component styles](../web/styles/) for values, and `/__dev/gallery` in demo mode for shared controls in both themes.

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
- **Layout and state in CSS.** Style by class, reserve IDs for scripts and read state from store-managed attributes. The [phone and single-column breakpoints](../web/watch/breakpoints.js) are distinct. Read `body[data-layout]` for phone layout and `body[data-tabs]` for tabbed navigation. Pass positioned menu and popover coordinates as custom properties. Keep other geometry in CSS.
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
- **Accents:** the primary accent (orange) marks primary actions, active states and Now Playing. A selected tab or segment is orange text on a `--card` fill, never a solid orange fill, so it does not look like an action. Pink means a watch night and appears nowhere else except the logo (owner decision, 2026-12-31). Use `--night` and `--night-text`; `--pink` itself is for the mark. Inside anything about a night, the primary buttons, switches and picked choices are pink instead of orange (the `:is(.night-accent, …)` scope in `web/styles/events.css`).
- **Unavailable main buttons** turn gray (`--elevated` with `--muted` text at full opacity). They keep their accent only while working (`aria-busy` or `.is-busy`).

### Typography

- Body and controls use DM Sans, shipped with the app so text wraps the same on every machine (provenance in [third-party notices](third-party.md)).
- Major headings, dialog headings and sidebar panel headings use Uburoom Sans at weight 700 (via the multi-weight variable font): never faux bold, no discretionary ligatures, no Color edition.

## 3. Dialogs

Shared modal dialogs have a semantic header containing a heading, and follow one of two archetypes.

- **Small prompts and confirmations** (browser sign-in approval, account removal, room change): no close button; a footer with Cancel (quiet) on the left and the action (primary or destructive) on the right.
- **Workspaces and settings** (player settings, account, rooms, room settings): a close button at the top right that takes initial focus. A Cancel button appears only when paired with an active counterpart (Submit, Create, Save, Schedule); browsing views have no footer and close from the header.
  - Room and Player settings use a lightly tinted, outlined panel for related controls. Separate rows with fine dividers and keep each hint beside its setting. Lists and permission matrices keep their own structure.
  - The account dialog keeps Sign out in a divided footer below the scrolling body.
  - Room settings uses section tabs that wrap onto a second row at phone width so every tab stays visible.
- **Share** is a small workspace. See [room links and sharing](ui-rooms.md#room-links-and-sharing) for invite and Discord actions.

### Watch nights

Use the [watch night planner](ui-rooms.md#watch-nights) beside Media for scheduling and adding titles. Editing an event’s other details uses a dialog.

## 4. Panels and navigation

- **Section headings:** each panel heading leads with a plain `--muted` icon (`--night-text` for Watch nights, the planner and a night's lineup) with no badge background or extra padding (Room `armchair-2`, Watch nights `calendar-event`, Queue `queue-cards`, Media `clapperboard`). On phones the section tab carries the icon and name, and the panel repeats neither ([Header and phone layout](ui-rooms.md#header-and-phone-layout)). Sections are not collapsible and carry no chevron. The 20px room name takes up to two balanced lines, with the full name available on hover, and opens the [rooms menu](ui-rooms.md#rooms-menu). Keep the viewer count beside it and Share and Settings at the right.
- **Room panel:** header actions, the viewer list and the room buttons, inside a room only; in the lobby and the lounge Watch nights takes its place ([Lobby](ui-rooms.md#lobby)); no permission controls (those are in Room settings → Permissions only). An action the person cannot use is shown disabled with its reason as tooltip; actions the server does not offer at all stay hidden.
- Follow the [queue header and actions](ui-rooms.md#queue-layout-and-actions) rules when space is tight.
- **Room URLs:** the default room is the server’s own address (`/`), the lobby is `/lobby` and any other room is `/<slug>`. Slugs follow the room’s name (“Movie club” is `/movie-club`), with numeric suffixes for collisions. Names that uburoom’s own pages use or may need are reserved in [shared/addresses.mjs](../shared/addresses.mjs): a room called “Setup” is `/setup-room`. Reserve a new page’s name there. Without a default room the lobby is `/`, and `/lobby` leads to it. The default room’s own slug and older `/room/<slug>` links redirect. `/watch` redirects to the root or to the active room. An authorized room link renders straight into the room with no lobby flash; signed-out visits show sign-in and keep the destination; closed event rooms show Waiting for host. A room someone can’t see is answered like one that doesn’t exist.

## 5. States and playback

### Control states

- Disabled controls are inert and dimmed, except [unavailable main buttons](#2-controls), which use the gray treatment.
- Unavailable with a status: no background, a readable reason, focusable and `aria-disabled`.
- Available but ineffectual: normal background, dimmed icon, no hover or action.
- Loading: keep the geometry, dim the control, show the shared spinner, and prevent duplicate actions.
- Asynchronous previews track request generation and input snapshots: superseded responses are discarded without clearing drafts, duplicate requests are prevented, and confirmation checks the accepted snapshot.
- **Layout stability** (owner rule, 2026-12-30). Keep dialogs fixed in size and position. Reserve space for changing text, lists and actions. Disable inapplicable controls, scroll long lists internally and swap panes within the same frame. Explicitly expanding a row may move content below it only. On desktop and phone, compare control rectangles after each click and as feedback appears and clears. The previous center must still hit the same action. Check focus, selection, scroll and drafts during updates.
- A player or queue control disabled by the viewer’s permissions says why, in its tooltip and when tapped on a touch screen: “Only hosts can skip in this room.” when hosts may, otherwise “This room doesn’t let you skip.” Use `deniedReason`, `explainDisabled` and `bindDisabledReasons` in `web/watch/room-role.js`.
- Keep selected, focused, disabled and read-only distinct. Pending work must not disable unrelated controls. Preserve focus and scroll across updates and keep revealed content below sticky headers.
- Switch rows keep the label left and the switch right; text wraps without moving the switch, and the real state shows even when disabled.
- Segmented selectors: arrows, Home and End move focus; Enter and Space select. Tabs activate on arrow. Selection never triggers a separate destructive or transfer action.

### Player and room controls

See [playback controls](ui-player.md#shared-playback-and-room-controls), [player settings](ui-player.md#player-settings), [media](ui-player.md#library-and-ending), [queue actions](ui-rooms.md#queue) and [viewer permissions](ui-rooms.md#viewers).

## 6. Feedback

### Which feedback to use

- **Anchored popovers — default for direct actions:** feedback for something the person just did (buttons, switch pills, copying, queue additions, inline saves) is a popover tethered to the control. No toasts or inline hint lines for direct actions.
- **Toasts — global, asynchronous or actionable events:** room-wide updates (joins, leaves, reconnecting), system and playback alerts, two-line prompts with actions (video check View, Pause to wait, Lower quality), and keyboard actions with no anchor.
- **Inline status — dialogs and static forms only:** where dedicated, non-shifting space exists. Never in dynamic panels or toolbars where it displaces controls.

### Toasts

Reuse the shared toast system and its placement, dismissal, timing and keyboard behaviour. Errors stay visible when notifications are muted; uncertain status never appears verified.

- **Two-line action toasts:** message first, compact action and Dismiss second. Deliberate dismissal suppresses repeats for the session.
- **Fullscreen errors:** never open the drawer; they show as the error toast with one action, the direct fix or "Open menu". Outside fullscreen the error line stays in the menu.

### Anchored popovers

The shared popover is a single-line capsule with a status icon and a caret pointing at its trigger, placed above or below and clamped to the viewport, on a solid card surface. Success uses the success colour, loading the shared spinner, and errors the danger surface matching the error toast. It auto-dismisses after a moment or on outside click or scroll, announces politely to assistive technology, and respects reduced motion.

### Playback feedback

See [subtitle loading](ui-player.md#captions), [buffering and outages](ui-player.md#buffering-and-outages) and [Video check and diagnostics](ui-player.md#video-check-and-diagnostics).

## 7. Review and maintenance

Record shared rules and necessary exceptions here. Keep screen decisions in [approved screen behavior](ui-behavior.md), values in stylesheets and implementation history out of both.

## Accessibility walkthrough

Use Chrome and Firefox on affected screens. Include sign-in, room entry, the lobby, playback, Queue, Media and the ending screen as relevant.

1. **Keyboard.** Tab from a fresh load. Check that the skip link is visible and Enter focuses the stage. Follow focus through menus, sliders, tabs and dialogs. Test Escape and return focus. Verify focus stays visible during refreshes and below sticky headers.
2. **Screen reader.** Navigate by heading and landmark. Check the page title, heading order, navigation labels, control names, switch states, errors and live feedback. Check guest entry, Activity handoff, Server settings and populated filters when available.
3. **Reflow and touch.** Check both themes, narrow and short windows, 200% zoom and phone rotation. Look for clipped controls, page overflow and obscured prompts. Check actual hit areas against [target sizes and exceptions](#2-controls).
4. **Forced colours and reduced motion.** Check control boundaries, wordmark contrast, selection separate from focus, and that feedback remains understandable without animation.

Record [verification scope and gaps](testing.md#outstanding-m1-verification-register). Separate fixture checks from physical devices, assistive technology and human acceptance. The [November 2026 report](accessibility-walkthrough.md) covers an earlier build.
