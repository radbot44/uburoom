# Media sources and admission: implementation plan

**Archived plan, completed November 2026.** All seven phases landed by `62dbd56`, including folder editing in `e82cdbd`. Eligible Discord server entry followed in `4f4a886`. Live Discord Activity verification remains open. See [testing](../testing.md) for evidence, [media sources](../media-sources.md) for current behavior and [upgrading](../upgrading.md) for supported upgrades.

## Approach

Separating admission from media access first let the remaining phases add sources and sign-in methods independently.

| Phase | Outcome | Config change | Database change | UI approval |
| --- | --- | --- | --- | --- |
| 1 | Admitted means everything | Removes fallback and `require_plex` keys | — | — |
| 2 | Multiple sources | `sources:` list replaces `plex:`, `jellyfin:`, `local_media:` | Folder `serverId` rewrite (O2) | Source names in the library |
| 3 | Identity, admission and entry rules | New `access:` shape | — | Entry page, password guest name |
| 4 | Local accounts | `access.accounts` | **Schema bump** | Account management, sign-in form |
| 5 | Jellyfin sign-in, members and watch sync | Per-source member rule | — | Jellyfin sign-in |
| 6 | Manage sources in Server settings | Writes `sources:` | — | Sources panel |
| 7 | First-run setup | Writes a whole config | — | Revised wizard |

## Phase 1 — Admitted means everything

Everyone admitted can watch every offered library, including room guests. Personal Plex entitlements, fallback credentials and the Plex member directory were removed. Optional direct delivery uses the separate account described in O1. [Playback reporting](../accounts-and-access.md#plex-activity-and-viewer-attribution) remains independent of admission.

## Phase 2 — Any number of sources

The source registry replaced provider-specific config sections and the global Plex pin. It gives each source a stable identity and one provider interface for libraries, playback and diagnostics. [Source configuration](../media-sources.md#configuration) explains current limits and ID rules.

## Phase 3 — Identity, admission and entry rules

Identity verifies a person. Admission evaluates the operator’s [entry rules](../media-sources.md#admission), including individual server memberships and server password guests. The entry screen shows enabled choices. See [authorization](../accounts-and-access.md#authorization-contract) for rechecks and outages.

## Phase 4 — Local accounts

The operator creates accounts, issues one-time password links and can disable accounts. Credentials use provider and subject together so several providers can store encrypted tokens safely. See [local accounts](../accounts-and-access.md#local-accounts).

## Phase 5 — Jellyfin sign-in, members and watch sync

Jellyfin identities belong to a particular server. The implementation added Quick Connect, password sign-in, per-source membership and optional personal [watch sync](../accounts-and-access.md#jellyfin-identities-membership-and-watch-sync).

## Phase 6 — Manage sources in Server settings

The operator can add, test, edit, reorder and remove sources in the [Sources panel](../ui-administration.md#media-sources). A validated editor saves private settings to YAML. Restart to apply changes.

## Phase 7 — First-run setup

The owner accepted the wizard and Sources panel on 2026-11-21. The default config stayed beside the code for source installs. Docker uses `/config`. See [first-run setup](../first-run-setup.md).

## Later

The original plan deferred Emby, applying source changes without a restart and combining duplicate titles across sources. The [remote access guide](../remote-access.md) is now available. See the [roadmap](../../ROADMAP.md) for priorities.

## Answered questions (2026-11-20)

- **O1 — Direct delivery.** The owner retained direct Plex delivery as an option in phase 1, superseding S5. The current implementation requires a dedicated non-owner `direct_token` separate from the source's main credential. See [delivery](../self-hosting.md#delivery).
- **O2 — Folder history.** The pre-release decision was to remap existing queue and resume entries to the new source identity. Released upgrades use the [update procedure](../upgrading.md).
- **O3 — Phase order.** The approved sequence was entry rules, local accounts, then Jellyfin sign-in.
