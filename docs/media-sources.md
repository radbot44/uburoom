# Media sources and admission

**Everyone admitted can browse and watch every shared library** using the source’s access, regardless of personal Plex or Jellyfin permissions (S1). Adding a source alone grants nobody entry. For example, if you admit members of one Plex server, they can also watch your shared Jellyfin libraries and folders.

Use [first-run setup](first-run-setup.md) or [Server settings](self-hosting.md#managing-sources-in-server-settings) to manage sources. See [config.example.yaml](../config.example.yaml) for complete examples.

## Configuration

`sources:` accepts up to 32 entries in display order, including at most one YouTube and one Uploads source. Restart to apply changes (S8).

| Field | Rule |
| --- | --- |
| `id` | Permanent, unique string of 1–64 ASCII letters, digits, dots, hyphens or underscores. Start with a letter or digit. Quote it and never reuse it for another server. Membership rules and download settings use this ID. |
| `type` | `plex`, `jellyfin`, `folders`, `youtube` or `uploads`. |
| `name` | Optional display label, up to 60 characters. If blank, uburoom uses the server’s name where available. Renaming a source leaves its identity intact. |
| `libraries` on Plex or Jellyfin | Omit to share every available library, including future additions. List Plex section keys or Jellyfin library IDs to share only those libraries. An empty list shares none. |

Queue entries, bookmarks and resume positions identify a video by its server and item. The same title on two servers stays separate. Removing a source leaves saved items unavailable until the same identity returns.

- **Plex and Jellyfin.** For each source ID, uburoom records the Plex machine ID or Jellyfin server ID on first contact. It refuses a different server at that address or two sources reporting the same server identity.
- **Folders** use `folders:<id>` (S7). When moving files, preserve the source ID, library ID and each file’s path relative to its library root.

## Admission

Enable at least one of these four server-wide rules in **Server settings → Access & Discord**. One match admits a viewer. The defaults below apply to hand-written YAML. [First-run setup](first-run-setup.md#4-who-can-get-in) starts with different choices.

| Setting | Who can enter |
| --- | --- |
| `access.discord_server` | Members of eligible Discord servers the bot has joined. Enabled by default in YAML. Discord is the only [external member directory](accounts-and-access.md#provider-directory-and-member-search) (S6). |
| `access.source_members` | People with verified access to a listed Plex source or an enabled account on a listed Jellyfin server. List **source IDs**. [Jellyfin sign-in](accounts-and-access.md#jellyfin-identities-membership-and-watch-sync) uses Quick Connect when enabled. Otherwise uburoom forwards the password once without saving it (S9). |
| `access.password` | Anyone who enters `secrets.server_password` becomes a server-wide guest in that browser. Guests choose a name or keep a generated one. Wrong guesses are limited per address. Changing the password ends those sessions (S3). |
| `access.accounts` | Enabled [local accounts](accounts-and-access.md#local-accounts) with a password. The operator issues one-time links for setup and recovery (S2). |

Set `secrets.server_password` to 8–1024 characters when password entry is enabled. Otherwise leave it blank.

With `guests.enabled` (off by default in YAML), a room that allows guests can admit a visitor by [invitation](accounts-and-access.md#room-invites-and-guests) to that room alone. Even with invites enabled the server requires one of the four rules above. [Room permissions](rooms-and-queues.md#roles-and-permissions), [downloads](downloads.md), uploads and server administration have separate controls.

A provider outage cannot establish membership or prove revocation. See the [authorization contract](accounts-and-access.md#authorization-contract) for rechecks, expiry and loss of access.

## Delivery and reporting

- [Direct Plex delivery](self-hosting.md#delivery) requires a dedicated non-owner account. Its temporary token can reach more than the current movie and may outlast uburoom access. It grants no admission. This option supersedes the original proxy-only decision (S5).
- Personal watch-state sync requires opt-in and writes only to the viewer’s linked account (S4). [Plex activity](accounts-and-access.md#plex-activity-and-viewer-attribution) can appear without updating personal history. Jellyfin sends no personal updates without opt-in.

## Code structure

The [source registry](../server/sources/index.js) maps each type to a module that owns its settings, validation (`validate`), provider creation (`create`), connection checks (`check`) and library discovery (`libraries`). Keep type checks inside the source modules.

[Identity](../server/identity/) verifies who signed in. [Admission](../server/admission/) calls `members(identity)` only on sources named by the membership rule. [Media providers](../server/media-providers.js) combine libraries and select the server for each item. Each provider enforces its offered libraries across all media operations and can implement `download(id)` for [downloads](downloads.md#code).

For fixture coverage see [source identity](../tests/media-sources.test.js), [library selection](../tests/source-libraries.test.js), [settings](../tests/source-settings.test.js), [entry rules](../tests/entry-rules.test.js) and [authorization](../tests/authorization.test.js).

S1–S9 identify the decisions approved on November 20, 2026. The [archived plan](archive/media-sources-plan.md) records the implementation sequence and follow-up decisions.
