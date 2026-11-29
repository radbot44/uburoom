# Code Signing Policy

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

> **Status:** SignPath Foundation OSS onboarding is in progress. Once approved and enabled in `.github/workflows/release.yml`, official Windows release builds published on [GitHub Releases](https://github.com/radbot44/uburoom/releases) will carry Authenticode signatures issued to SignPath Foundation under this policy.

## Team roles

`uburoom` is an open-source project (`GPL-3.0-only`) maintained by a solo maintainer with multi-factor authentication (MFA) enabled on GitHub and SignPath:

| Role | Member | Responsibility |
| --- | --- | --- |
| **Committer** | [@radbot44](https://github.com/radbot44) | Authoring and committing code changes to `radbot44/uburoom`. |
| **Reviewer** | [@radbot44](https://github.com/radbot44) | Reviewing all changes (including any external pull requests) and verifying automated test passes before merge or tagging. |
| **Approver** | [@radbot44](https://github.com/radbot44) | Authorizing release tags (`v*`) and approving SignPath release-signing requests. |

## Build provenance and signed artifacts

- Signed binaries are built **exclusively** from tagged commits (`v*`) in the public repository `https://github.com/radbot44/uburoom` on GitHub-hosted `windows-latest` runners via [`.github/workflows/release.yml`](.github/workflows/release.yml).
- No official release binary is built or signed locally on a developer workstation.
- **Signed first-party artifacts:**
  - `uburoom-tray.exe` — native Windows system-tray launcher compiled from `tools/tray-win/` in CI.
  - `uburoom-<slot>-setup.exe` — per-user Inno Setup Windows installer compiled from `installer/uburoom.iss` in CI (including its embedded uninstaller).
- **Bundled third-party runtimes (not re-signed):** `node.exe`, `ffmpeg.exe`, and `ffprobe.exe` are downloaded from pinned official upstream releases, verified against exact SHA-256 digests recorded in `scripts/standalone-dependencies.json`, and shipped alongside their GPLv3 corresponding source archive without re-signing.

## Privacy policy

This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it.

Specifically:
- `uburoom` contains **no telemetry, analytics, crash reporting, update pings, or background phone-home** to the project author or any third party.
- All user accounts, room state, watch history, and encrypted credentials stay strictly on the self-hosted computer configured by the operator.
- Network connections occur only to services explicitly configured or invoked by the operator or user, such as:
  - Media servers and sources configured in `config.yaml` (e.g., Plex, Jellyfin, or YouTube playback via `yt-dlp` / YouTube embeds when enabled).
  - Sign-in and room-sharing providers explicitly configured by the operator (e.g., Plex OAuth, Discord OAuth / Bot / Activity SDK when enabled).
  - Optional remote-access tools explicitly invoked by the operator during setup (e.g., Tailscale Funnel).
