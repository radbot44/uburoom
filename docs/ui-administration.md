# Setup, administration and sign-in

[All screen behavior](ui-behavior.md) · [Design guide](design-guide.md) · [Operator guide](self-hosting.md)

## First-run setup

The owner accepted the implemented wizard on 2026-11-21. See [first-run setup](first-run-setup.md#implementation-notes-2026-11-21). Each card shows the wordmark, the current step and Back and Next controls where applicable.

1. **Set up uburoom** accepts the Setup code from the terminal in a single large field. Opening the terminal link removes the code from the address bar before automatically submitting it. Show an error for a wrong code. The tenth wrong attempt prints a fresh link and code. Offer **Continue** and [Restore from a backup](upgrading.md#restore-on-another-computer).
2. **Your account** offers Sign in with Plex (pop-up with Open Plex again and Cancel on the waiting card) or Create a local account (Username, Password, “At least 10 characters.”). Done shows the name, “Signed in with Plex” or “Local account”, and Change.
3. **Media sources** lists sources in Media order with a drag handle when there are several, the icon, name, sharing summary, Edit and Remove. An empty list reads “Add at least one to continue.” Use the [source flows](#media-sources) in place of the list. Reuse the step 2 Plex sign-in when available. Libraries and folders can be reordered. Disable each built-in option after adding it. Remove needs no confirmation before setup is saved.
4. **Who can get in?** Show one checkbox and hint per rule. Discord shows the redirect, application credentials, bot invitation, and joined servers. Each server starts checked and can be excluded by unchecking it. For counts above 500, show how many members may gain access. Preserve draft exclusions across list refreshes. The rule the operator's own account uses is on and disabled with "Your account gets in this way."
5. **Where will people watch?** The choices are My home network, The internet and This computer only. Narrow screens stack the network choices and put the four internet routes in a two-column grid. Changing the layout preserves the selected route and the address draft.
6. **Check and finish** shows a check mark or cross and details for each required check. Offer **Check again** on failure and **Finish setup** (Finishing… while writing and starting uburoom). Report the result of a short encode with the configured local codec. Owners can finish with software encoding or an unverified encoder. With Discord enabled, show the final OAuth2 redirect and tell the operator to replace any earlier address in the Developer Portal.

### Sharing summary and first invitation

The December 2, 2026 follow-up pairs libraries and entry rules in **Who can watch what**. Show it expanded on the **Check and finish** card and as a disclosure in **Access & Discord**. **Edit libraries** preserves the draft. Show saved changes awaiting restart. As names arrive, preserve focus, scroll and the draft. Keep membership and playback diagnostics separate.

**Ready** tells the operator to finish signing in and either open the default room or create a room, depending on the saved configuration. A computer-only setup explains that invitations to other devices require a reachable server address and a restart. Use **Share room** for the invite and optional QR. Computer-only addresses show local guidance without a QR. The default room offers **Copy link** when guests are off.

## Server settings

Server settings opens from the header (`adjustments-horizontal` beside Account) for operators in a normal browser. Admin mode is a separate switch in Account. While active, `shield-check` replaces the account button’s `user` icon. Use wrapping tabs for the eight sections on phones. Use a left rail on desktop and in short landscape windows at least 561 px wide and at most 500 px tall.

Keep the footer compact so there’s room to edit unsaved changes. It names sections with unsaved changes and offers **Discard**, **Save** and, when available, **Save & restart**. Discard restores saved values in place. After saving, show “Restart to apply saved changes” and **Restart uburoom** when available. Hide the idle footer.

Narrow conversion controls stack their options. The server and room permission tables keep Host and Viewer headings visible while scrolling, with room for the focused button below the headings.

- **Rooms** covers the default room, room creation, limits, direct sharing and host/viewer permissions. Include **Suggest media** for both roles and block viewer management rights. Show temporary upload limits unless the Uploads source manages them, then offer **Open Sources**.
- **Access & Discord** shows [entry rules](media-sources.md#admission), a write-only server password of at least eight characters, the Discord exclusion list with the same large-server warning as setup, and independent host directory search. Require a way in and warn if the operator’s sign-in loses coverage. Discord text and voice destinations have separate searchable lists, bulk selection of usable filtered channels and inline defaults.
- **Sources** shows yt-dlp outside the editor. Dragged rows track the pointer. Adding Plex or Jellyfin offers to allow that server’s members to sign in.
- **Accounts** links back to Access when local accounts are off in saved or running settings.

### Network

- **Where people watch** offers My home network, The internet and This computer only, the same choices as setup. The internet adds the route (Tailscale, Cloudflare Tunnel, Caddy / proxy or Direct HTTPS) and the public address. The choices share one area, so switching moves nothing. In a container the port is read-only.
- The Tailscale route shows what Tailscale on the server needs next, in setup's words (`web/tailscale-status.js`), and can turn Funnel on. It fills in the detected address unless one was typed. Its buttons sit above the changing text, and the area has room for the longest status.
- The panel saves one choice that uburoom expands into the `server.*` address settings. It keeps hand-written details the panel does not show while the place and route stay the same. It makes a certificate for a direct address when needed and never replaces one it did not make. A port in use is refused before saving.
- **A change is on trial after the restart.** Unless a server operator signs in at the new address within 15 minutes, uburoom restores the previous address and restarts. It also goes back at once if it cannot listen there. See [network settings](../server/network-settings.js).
- While restarting, show the new address as a link and move the page there once it answers. Say so first when browsers will warn about its certificate.
- Restarting asks for confirmation only when it would interrupt someone other than the operator.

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

- **Title.** For ordinary sign-in, show “Enter uburoom” when the server password is the only option and “Sign in to join” otherwise. The status line describes the available choices.
- **Inline forms.** Open the local account, server password or Jellyfin password form under its button and focus the first field. Only one opens at a time. Choosing another way or pressing Escape closes it. Escape returns focus to the button. If the server password or local accounts is the only way in, open its form automatically. Provider buttons always wait for the viewer.
- **Every action shows a result in view:** any form, error or status line that appears (an opened form, a wrong-password error, a Quick Connect status or error) is scrolled into view within the entry panel, so pressing Sign in or Continue always shows something. Rows in the list are one grid gap apart whichever forms are open.
- **Service policies:** Privacy Policy sits beside the entry status and wraps below it when space is tight. Account offers Terms of Service and Privacy Policy as quiet text links, including while account details load. In the Discord Activity, opening a policy uses Discord’s browser prompt and the server’s public HTTPS address.
- A failed Activity or LAN sign-in clears progress and offers a return to uburoom, where the server’s enabled sign-in methods are available.

### Jellyfin and server password

- **Jellyfin:** the button carries the Jellyfin logo and reads "Sign in with Jellyfin", adding the source name only when more than one Jellyfin source is a member rule ("Sign in with Jellyfin (Den)"). Choosing it shows "Contacting Jellyfin…", then either the Quick Connect panel (the line "Open Jellyfin → Quick Connect and enter this code", the code large and centred in the browser hand-off code style, "Expires in N minutes", and Cancel, which ends the attempt on the server and closes the panel) or, when the server has Quick Connect off, the username and password form. Errors replace the panel's content with one status line. Choosing the button again retries.
- **Server password, then a name:** the password form (Continue) gives way, in the same place, to the invite guest's name form, reused: the name field with its `arrows-shuffle` reroll, pre-filled with this browser's earlier guest name or a random ubunym, the italic-guest hint, and Join. The server checks the password when the name is sent. A wrong password returns to the password form with the error, and a refused name stays to be fixed.

### Where viewers land

- **Landing.** A direct room link takes priority. `/lobby` always opens the [lobby](ui-rooms.md#lobby). Otherwise open the [default room](rooms-and-queues.md#default-room), or the lobby when it’s off. Someone alone there with nothing on sees where people are (“2 people in Movie club”) and **Join them**. Treat an unknown address as a fresh arrival. The server chooses the first screen so nothing swaps after the page appears. If the default room fails to open, explain on the stage and offer **Try again**.
- **Leaving:** Leave always goes to the lobby. Out of the default room, the lobby leads with that room and **Join**. The address becomes `/lobby`, so a reload stays there. A lost connection or an update keeps the room’s address, so a reload goes back in. Leave is disabled for the moment the page is still entering the room, so a press is never lost.
- **Room guests** get the same lobby holding only their own room and its nights, so leaving it or its lounge is never a dead end. With neither, it reads "This room isn’t open right now". A removed guest gets no lobby, because their sign-in ended with the room.
- **Creation permissions.** Hide Separate room, Saved queues and suggestions to create a room when a viewer cannot create one.
