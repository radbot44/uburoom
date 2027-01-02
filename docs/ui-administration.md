# Setup, administration and sign-in

[All screen behavior](ui-behavior.md) · [Design guide](design-guide.md) · [Operator guide](self-hosting.md)

## First-run setup

The owner accepted the [wizard](first-run-setup.md#wizard-steps) on 2026-11-21. Show the wordmark, step and applicable Back and Next actions on each card.

1. **Set up uburoom.** Use one large code field, Continue and [Restore from a backup](upgrading.md#restore-on-another-computer). The terminal link clears the code from the address bar before submitting it. Report wrong codes. The tenth failure prints a fresh link and code.
2. **Your account.** Offer Plex sign-in (pop-up with Open Plex again and Cancel while waiting) or local creation (Username, Password, “At least 10 characters.”). On success show name, “Signed in with Plex” or “Local account”, and Change.
3. **Media sources.** List in Media order with icon, name, sharing summary, Edit and Remove. Allow drag reordering across multiple sources, libraries and folders. When empty show “Add at least one to continue.” Open [source flows](#media-sources) in place. Reuse Plex sign-in. Disable added built-ins. Allow removal without confirmation before setup is saved.
4. **Who can get in?** Pair checkboxes with hints. Lock the operator’s rule on with “Your account gets in this way.” Discord shows redirect, credentials, bot invitation and joined servers. Start all checked, preserve exclusions across refresh and show potential access counts above 500 members.
5. **Where will people watch?** Offer My home network, The internet and This computer only. On narrow screens stack choices with a two-column grid for internet routes. Preserve route and address draft through layout changes.
6. **Check and finish.** Show details and a check or cross per check. Offer Check again after failure. Report a short local encode and allow software or unverified encoder choices. Prompt Discord operators to replace the earlier OAuth2 redirect with the final one. Finish setup reads “Finishing…” through writing and startup.

### Sharing summary and first invitation

**Who can watch what** (2026-12-02) pairs entry rules with libraries. Expand on Check and finish and offer a disclosure in Access & Discord. Preserve drafts through Edit libraries, focus and scroll as names load. Flag pending restarts. Distinguish membership from playback evidence.

**Ready** prompts the operator to finish signing in and open the default room or create one. Computer-only addresses explain how to reach other devices after restart and omit QR. Share room offers invite and optional QR. With guests off the default room offers Copy link.

## Server settings

Server settings opens from the header (`adjustments-horizontal` beside Account) for operators in a normal browser. Admin mode is a separate switch in Account. While active, `shield-check` replaces the account button’s `user` icon. Use wrapping tabs for the eight sections on phones. Use a left rail on desktop and in short landscape windows at least 561 px wide and at most 500 px tall.

Keep the footer compact so there’s room to edit unsaved changes. It names sections with unsaved changes and offers **Discard**, **Save** and, when available, **Save & restart**. Discard restores saved values in place. After saving, show “Restart to apply saved changes” and **Restart uburoom** when available. Hide the idle footer.

Narrow conversion controls stack their options. The server and room permission tables keep Host and Viewer headings visible while scrolling, with room for the focused button below the headings.

- **Rooms** covers the default room, room creation, limits, direct sharing and host/viewer permissions. Include **Suggest media** for both roles and block viewer management rights. Show temporary upload limits unless the Uploads source manages them, then offer **Open Sources**.
- **Access & Discord** shows [entry rules](media-sources.md#admission), a write-only server password of at least eight characters, the Discord exclusion list with the same large-server warning as setup, and independent host directory search. Require a way in and warn if the operator’s sign-in loses coverage. Discord text and voice destinations have separate searchable lists, bulk selection of usable filtered channels and inline defaults.
- **Sources** shows yt-dlp outside the editor. Dragged rows track the pointer. Adding Plex or Jellyfin offers to allow that server’s members to sign in.
- **Accounts** links back to Access when local accounts are off in saved or running settings.

### Network

- **Where people watch** mirrors [setup](#first-run-setup). The internet adds Tailscale, Cloudflare Tunnel, Caddy / proxy or Direct HTTPS and the public address. Reserve one area for all choices. Lock container ports.
- Follow [Tailscale status](../web/tailscale-status.js) for setup guidance and Funnel activation. Fill the detected address unless edited. Place buttons above text and reserve the longest status height.
- [Network settings](../server/network-settings.js) expands one choice into `server.*`. Preserve hand-written details while place and route remain unchanged. Generate needed direct certificates without overwriting user certificates. Reject busy ports before saving.
- Confirm restarts only when others would be interrupted. Link the new address, explain any certificate warning and navigate when reachable. Restore the prior address and restart on listen failure or after 15 minutes without operator sign-in there.

### System & backup

Keep backup prominent when moving or upgrading. **Move or upgrade this server** leads the section. It includes **Back up this server** with a **Download backup archive** confirmation. See [backup coverage](upgrading.md#retaining-state). This section also contains Server name and manual restart.

- **Check for updates** shows the installed version, latest stable release, and release notes. A supported tray-managed Windows installation can confirm **Install update** and see whether the new version starts. Compose and Git show the host command when the release supports it. The check runs on demand and leaves other settings and drafts in place.
- **Media storage** reads the running stores on entry and on Refresh. Review cleanup expands a read-only list of generated names, sizes and eligibility reasons. Keep backup coverage beside saved uploads and leave settings drafts and focus intact while refreshing. Unrecognized entries are counted separately.

## Media sources

The owner accepted the Sources panel on 2026-11-21 and updated it on 2026-11-28 for reordering, live folder paths and shorter hints. Use the Accounts section’s styles.

- **Server settings → Sources:** a section between Downloads and Accounts. Changes save immediately to `config.yaml` and surface through the dialog footer's single restart control. The panel can load independently of the saved settings form.
- **List** shows each source in config order with its mark, name or ID, library count or folder path and a compact Pending pill if different from the running config. Let long source names and paths wrap. Reserve a warning action for failed checks. Checks leave Edit, Remove and later rows in place. Name removed sources below until restart. Use `grip-vertical` handles to reorder multiple entries. Offer **Add Plex**, **Add Jellyfin**, **Add a folder**, **Enable YouTube** and **Enable Uploads & web links**.
- **YouTube and Uploads** open with one plain sentence and only the usual choices: name and storage limit, plus who can upload and web links for Uploads. Everything else is under **Advanced options**, which opens by itself when a field inside needs attention. Setup shows the same fields. Uploads uses the Upload icon. Use the standard source Save and restart flow.

### Editing and removal

Escape keeps a modified source editor open. Switching sections keeps the draft. Closing Server settings asks before discarding it. Cancel in the editor discards that edit. Clean and reverted forms dismiss directly.

- **Edit** a server inline. Show Name (ID as placeholder), the address and “Libraries to offer” checkboxes with item counts and `grip-vertical` drag handles to control Media order. Offer Cancel and Save source.
- **Edit a folders source** shows Name and one box per library with its name, Movies/Shows selector and folder list. Allow reordering libraries and folders with drag handles when there are several. Disable removal of the last library or folder with an explanatory tooltip. Add a folder and Add a library open the live browser with a path field, dynamic list, Back and Use this folder. Name new libraries after their first folder and default to Movies. Apply edits only with **Save source**. Folder libraries are read-only. Saved uploads use the Uploads source.
- **Remove** shows an inline bordered “Remove Name?” confirmation with Cancel and a danger Remove. Explain that the libraries disappear after restart. History and resume positions remain keyed to the [source identity](media-sources.md#configuration).
- **Operator sign-in at risk:** the confirmation for a Jellyfin sign-in source warns when removing it could cut off a configured operator. Verify another sign-in opens Server settings before removing the source. After saving, the panel identifies the private recovery backup.

### Adding a source

At widths up to 500 px the setup wizard puts configured source actions on a separate line below the name and library or folder details.

- **Add Plex** opens plex.tv in a pop-up after Sign in with Plex. The panel waits with “Open it again” if the window was blocked or closed. Show “Signed in as name. Choose a server.” with a radio and address for each server. Disable unreachable servers with “uburoom can’t reach this server from this computer”. Offer “Enter an address instead” with Test. Selecting a server shows Name (server name as placeholder), the address and libraries, all selected, then Add server.
- **Add Jellyfin** lists servers found on the network as radios. Offer “Enter an address instead” and Next. “Sign in to Server” has Username and Password, plus Use Quick Connect instead when available (show a large code and wait for approval). Then show the “Offer the libraries of” user dropdown, Name, libraries and Add server.
- **Add a folder** shows a live path field and a bordered folder list with Up one level first and drives at the top on Windows. Offer Name (folder name as placeholder), Movies or Shows and Add folder.
- **While waiting** for a sign-in, every control but Cancel is disabled. Cancel ends the wait. Each step's error shows on the panel's error line.

The approved design places direct Plex delivery in advanced source settings with account validation and per-viewer route feedback. The current [delivery settings](self-hosting.md#delivery) are configured in YAML.

## Downloads

On 2026-11-29 the owner chose a separate Downloads tab between Transcoding and Sources, with per-source library checkboxes. Save it with the other settings for a restart.

Lead with “Converted copies use the Transcoding settings and count against its shared conversion jobs.” Show the remaining controls only with **Allow downloads** on.

- **Original files** and **Converted copies** are checkboxes. If the Transcoding draft disables conversion or offers no uburoom format, disable Converted copies and explain why. Say that original files still work.
- **Limits and storage.** Use a grid for Copies per person, Upload cap (Mbps), Keep copies (hours), Disk budget (GB) and Folder (placeholder “Blank: downloads in the data folder”). Show “0 for unlimited” beside Upload cap.
- **Libraries.** Disable **Every library** while “Reading libraries…” is visible. Checking it omits the library setting. Unchecking it initially selects all offered libraries. Group their checkboxes in one bordered box per source. Show a single checkbox for a source without individual libraries, such as YouTube.

See [browser downloads](ui-player.md#browser-downloads) for saving and playing copies.

## Local accounts

**Server settings → Accounts** follows Sources. Explain that actions apply immediately even when saved settings cannot load.

- **Add account** takes Username and an optional Display name (“Same as username”). Duplicate usernames return focus and an inline error to Username without shifting the accounts below.
- Each row shows name, username and status. Show Active, Waiting for password with link expiry, No password yet or Disabled. Offer New link and Disable for enabled accounts, Enable for disabled accounts. On narrow screens keep the full identity visible above the actions.

### One-time password links

- After **Add account** or **New link**, show the link once in a bordered box below the form. Use `Send this link to Name. It works once, until <time>. It won’t be shown again.` Include a selected read-only field and Copy link. Closing the dialog forgets the link.
- For a one-time link pointing to loopback, tell the operator to use it on this computer. To invite someone on another device, change the address under **Network**, restart uburoom and choose **New link** in Accounts. On phones the Copy link button sits below the link.
- With Accounts open, completing setup withdraws the link without clearing the next username draft.
- The **set-password page** (`/account/password`) uses the handoff card. Show “Set your password” (“Choose a new password” for recovery), “For Name (username).”, New password, Confirm password, “At least 10 characters.” and Set password. Open uburoom signed in. A used or expired link shows only its message and Back to uburoom.
- Following a corrected password link in the same tab starts a fresh check. The form clears the previous account and passwords and ignores late responses from the old link.

### Sign-in and linked identities

- The [sign-in form](../web/account-sign-in.js) uses the entry form style with Username, Password and Sign in. The entry page controls its visibility. Show one error line (“Wrong username or password” or the rate-limit message).
- **Your account** shows the local username and marks the sign-in used for this session when known. Show a pending account merge before additional sign-in actions and suppress the competing Connect action for that provider.

## Entry

This layout was chosen on 2026-11-21 under the owner’s delegated discretion. Show one equal-size provider-style button per enabled way in (`access:`), in this order, followed by the invite-code row.

1. Sign in with Discord (`discord_server`)
2. Sign in with Plex (a member rule naming a Plex source)
3. Sign in with Jellyfin (one per Jellyfin member source)
4. Sign in with a local account (`accounts`, `user` icon)
5. Enter the server password (`password`, `lock` icon)

### Forms and feedback

- **Title.** “Enter uburoom” for password-only servers, “Sign in to join” otherwise. Describe choices on the status line.
- **Forms.** Open one local, server-password or Jellyfin password form below its button. Focus the first field. Switching methods closes it. Escape closes and returns focus. Automatically open a sole local or server-password form. Always wait for provider selection.
- **Feedback.** Scroll new forms, status and errors into view within the panel, including Quick Connect results. Keep one grid gap between rows.
- **Policies.** Put Privacy Policy beside entry status or below when narrow. Keep quiet Terms of Service and Privacy Policy links in Account while loading. Activity uses Discord’s browser prompt and the server’s public HTTPS address.
- A failed Activity or LAN sign-in clears progress and offers a return to uburoom, where the server’s enabled sign-in methods are available.

### Jellyfin and server password

- **Jellyfin.** Use the logo and “Sign in with Jellyfin”. Append the source name in parentheses only for multiple eligible sources. Show “Contacting Jellyfin…”, then Quick Connect if enabled or username and password otherwise. Quick Connect shows “Open Jellyfin → Quick Connect and enter this code”, a large centered handoff code, “Expires in N minutes” and Cancel to end the attempt server-side and close. Replace failures with one status line. Select again to retry.
- **Server password.** Continue replaces the form in place with the invite guest’s name form. Reuse this browser’s guest name or generate a random ubunym. Include `arrows-shuffle`, the italic guest hint and Join. Check password on name submission. On a wrong password, return to the password form with an error. Leave refused names editable.

### Where viewers land

- **Landing.** Resolve on the server before paint. Honor direct room links and [lobby](ui-rooms.md#lobby) requests first. Otherwise open the [default room](rooms-and-queues.md#default-room) or lobby if disabled. Unknown addresses count as fresh arrivals. Show **Join them** and where others are to someone alone in an idle default room. Explain opening failures on stage with Try again.
- **Leaving.** Disable Leave during entry. Leave opens the lobby and preserves it on reload, featuring the default room and Join when coming from there. Connection loss or updates keep the room address.
- **Room guests.** Limit their lobby to the invited room and its nights. When empty say “This room isn’t open right now”. Removal ends guest sign-in and lobby access.
- **Creation permissions.** Hide Separate room, Saved queues and suggestions to create a room when a viewer cannot create one.
