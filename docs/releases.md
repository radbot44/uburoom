# Releases and versioning

This document defines how uburoom versions and releases work, including the operational runbook for cutting a release. Draft Windows packaging is automated in `.github/workflows/release.yml` using `scripts/package-standalone.js` and `installer/uburoom.iss`; SignPath Foundation OSS code signing remains pending approval. Current release readiness and verification evidence live in [testing](testing.md) and the [roadmap](../ROADMAP.md).

For a maintainer release, follow the [release runbook](#release-runbook), build the [Docker image](#docker-image) from the same application commit, and record both results in [testing](testing.md). The [upgrade guide](upgrading.md) is what hosts follow after publication.

## Unreleased upgrade notes

- Direct upgrades now start at 0.12.0 (schema 22). Older supported releases must update through 0.12.0. Keep a matched backup for each step. See [upgrade paths](upgrading.md#choose-the-upgrade-path).
- Server settings → System & backup shows media usage and a read-only cleanup preview. The [offline backup tool](upgrading.md#include-saved-uploads) pairs the state ZIP with saved videos and subtitles.

- An update leaves omitted room settings alone, even when upgrading an older database. Set `rooms.default_room: false` to keep the lobby first. Explicit legacy room settings still migrate. The database schema is now 25.
- New rooms are temporary unless **Keep this room** is on: they go when everyone leaves, or after 7 days if a video is unfinished. Rooms from before the update stay until their creator chooses which to keep in **Saved queues → Tidy up old rooms**. New installations no longer delete kept rooms after 180 days; an explicit `rooms.inactive_days` still applies. New rooms are named after the person who starts them, and a default room still called "Room" becomes "Main room".
- Watch nights now keep their own videos, below the room's queue, and play them only when a host selects **Start watch night**. The update moves a separate room's waiting queue to its next night. A night already planned in the default room starts without videos; add them from its ⋯ menu.
- Use separate directories for original libraries, uploads, prepared downloads and the active YouTube cache. Overlap can now block startup or update planning. Review any paths named in the error before moving data. Keep saved uploads with their source ID and back them up separately.
- Startup only removes marked, generated job directories from web import and YouTube staging areas. Unmarked leftovers from interrupted older jobs may need manual review with the server stopped.

## Authority and version identity

- `package.json` is the source of truth for the **application** version. Keep the root `package-lock.json` in sync when that version changes. Diagnostic output, UI, startup messages, and distribution metadata should derive their version from this value, not hardcoded copies.
- A development build must also identify the exact Git commit when available (for example, `0.6.0-dev (gabcdef0)`). If it was built from modified working files, identify it as dirty. In distributed artifacts without `.git`, include the built commit identifier in build metadata instead. This is an implementation requirement, not a claim that it is already supported.
- An untagged build is not a published release, even if its package version has no prerelease suffix. Release tags use `vMAJOR.MINOR.PATCH` (or `vMAJOR.MINOR.PATCH-rc.N` for explicitly published release candidates) and must point to the exact tested source revision.
- Application versions are **not** database schema versions, configuration format versions, or wire-protocol versions. Maintain and validate those contracts independently; a version number by itself does not guarantee upgrade compatibility.
- Ordinary commits, merges, agent tasks, and deployment to a private server **never** bump the application version automatically. Only the owner can authorize a version bump, release candidate, tag, or publication. A requested documentation change does not authorize publishing a release.

## Choosing a version

Use [Semantic Versioning](https://semver.org/), with explicit pre-1.0 conventions:

| Change | Version rule |
| --- | --- |
| Ordinary development, tests, refactors, or docs | No automatic application version bump; identify the commit |
| Bug-fix release with no intended compatibility break | Increment PATCH (`0.6.0` → `0.6.1`) |
| Feature release before 1.0 | Increment MINOR (`0.6.0` → `0.7.0`) |
| Required operator migration, changed rollback requirements, or another compatibility break before 1.0 | Increment MINOR and document the migration and recovery steps |
| Breaking change at or after 1.0 | Increment MAJOR |
| Backward-compatible feature at or after 1.0 | Increment MINOR |

The direct upgrade baseline lives in `server/update-baseline.json`. The release manifest takes the minimum application version from this file and the migration planner uses its minimum schema. Keep intermediate release instructions in [upgrading](upgrading.md) when retiring earlier steps. The first supported self-hosted release was `0.9.0`. Earlier prereleases have no supported forward migration to `0.9.0`. A transparent schema change follows the version rule for the feature or fix it serves, provided normal upgrade and rollback remain compatible. Before `1.0.0`, rehearse a populated upgrade from a supported public release and recovery from an interrupted or failed upgrade.

During preparation, an owner may choose `X.Y.Z-dev` as the next development version and `X.Y.Z-rc.1`, `rc.2`, etc. for frozen release candidates. The next `-dev` version is a planning choice, not something agents calculate and write automatically. The Git commit distinguishes development builds sharing the same package version. Prereleases are not stable releases.

## Release procedure

1. **Authorize and scope.** The owner chooses the intended version, release commit, feature freeze, supported environments, and whether any release candidates are needed. Do not infer approval from completed features or a green test run.
2. **Prepare the version and notes.** Update `package.json` and `package-lock.json` together. Prepare release notes that distinguish added features, fixes, known limitations, breaking behavior, schema/config/protocol changes, and operator action required. Avoid claiming a feature has live verification just because it has fixture tests.
3. **Meet the release gates.** Review [ROADMAP.md](../ROADMAP.md) and [testing.md](testing.md). Run the required automated suites and relevant real provider/device, installation, security/privacy, license/provenance, packaging, and human-acceptance checks. Record exact revision and results. Outstanding gates mean it remains a development build or candidate, not a stable published release.
4. **Validate upgrades and rollback.** Follow [upgrading.md](upgrading.md). Test with matched code, config, database/WAL state, TLS materials, and the **original credential encryption key**. Preserve account UUIDs and authenticated encrypted state. Do not assume private pre-release layouts have supported migrations; a published release changing a supported baseline needs an explicit reviewed forward migration and rollback guidance.
5. **Build and inspect artifacts.** Ensure ZIPs, containers, and other supported distribution paths identify the same version and exact commit. Check that archives exclude `personal/`, credentials, private configuration/state, and other secrets. Only distribute a platform/package that was actually verified. Never move a tag once its GitHub Release has been published.
6. **Publish only on approval.** After the owner authorizes publication, create the matching Git tag and publish the GitHub Release with the reviewed notes, artifacts, and upgrade warnings. Automated workflows must create drafts only and never silently publish on routine merges or pushes.

For a patch release, apply the same release and upgrade discipline with a smaller, risk-based test scope; do not assume a patch is harmless to an operator's stored state.

## Release runbook

Follow this concrete sequence when the owner authorizes a release (`vX.Y.Z`):

1. **Audit schema, config, and doc drift since the last published release.**
   - Find the last **published** release tag via `gh release list` (do not compare against superseded unpublished drafts).
   - Diff storage, configuration, upgrade docs, and wire protocol against it:
     ```powershell
     git diff <last-published-tag>..HEAD -- server/storage.js config.example.yaml docs/upgrading.md docs/wire-protocol.md
     ```
   - Confirm [upgrading.md](upgrading.md) matches `SCHEMA_VERSION` in `server/storage.js`. Rehearse explicit SQLite and config migrations from the supported baseline, and note them in the release notes. Review the minimum supported version in the update manifest when changing the upgrade path.

2. **Check bundled and Docker FFmpeg security currency.**
   - Check that the bundled Windows FFmpeg (`scripts/standalone-dependencies.json`) and the Docker image's Debian FFmpeg package are current on security fixes before cutting the release.

3. **Run local and remote pre-tag verification.**
   - Run `npm run check` on the release candidate. Use the browser smoke suites when their paths changed or the release has no applicable pass. Reuse a recorded candidate pass when the final changes only affect version metadata or packaging. Record the candidate commit and run focused checks on the changed boundary.
     ```powershell
     npm run check
     npm run test:ffmpeg
     npm run smoke
     npm run smoke:uploads
     ```
   - Push the authorized candidate commit to `main`. Before cutting an immutable tag, run the CI `Verify` job on GitHub's `windows-latest` runner without packaging or creating a draft release:
     ```powershell
     gh workflow run release.yml --ref main -f verify_only=true
     ```
     This catches GitHub-runner-only differences (such as built-in Administrator `RID -500` SDDL serialization or headless runner quirks) before tagging.

4. **Bump the version and commit.**
   - Run `npm version X.Y.Z --no-git-tag-version --ignore-scripts` to update the package and lockfile together. Include the compatibility guidance from step 1 and change the image version in `deploy/compose.yml` if the release includes Docker.
   - Re-run `npm run check` to confirm formatting, lint, typecheck, and unit tests pass on the bumped version.
   - Commit on `main` (for example, `Bump version to 0.8.0`).

5. **Tag and build the draft release.**
   - Create an annotated tag pointing to the verified commit and push both `main` and the tag:
     ```powershell
     git tag -a vX.Y.Z -m "uburoom vX.Y.Z"
     git push origin main vX.Y.Z
     ```
   - Watch `.github/workflows/release.yml` (`gh run list --branch vX.Y.Z` then `gh run watch <run-id> --exit-status`). The workflow runs `Verify`, builds the three Windows assets, and creates a draft. A hyphenated prerelease tag such as `v0.9.0-rc.1` marks the draft as a prerelease. `v0.9.0` creates a regular release draft.
   - If an unpublished tag fails CI before any release is published, ask the owner whether to fix and move the unpublished tag or bump to the next version. Never move a tag after publication.

6. **Verify the downloads and write release notes.**
   - Inspect the draft with `gh release view vX.Y.Z --json tagName,isDraft,isPrerelease,assets`. Download each asset, compare its SHA-256 to GitHub's digest, and inspect the ZIPs for the expected build, license and source files and the absence of private material.
   - Run the [clean Windows VM check](development.md#windows-installer-smoke) using the downloaded draft installer and the expected tag commit and digest. Capture the Windows build, installed slot, and result in [testing](testing.md). The private maintainer helper is `personal/run-vm-installer-smoke.ps1 -ReleaseTag vX.Y.Z`. If the VM startup shim stalls, start its staged guest entry from the signed-in desktop so the installer runs in the interactive standard-user session.
   - Build and verify Docker in parallel when it is part of the release. See the [Docker image procedure](#docker-image).
   - Write curated release notes to a file covering:
     - Direct links to the installer (`uburoom-<slot>-setup.exe`) and portable ZIP (`uburoom-<slot>-win-x64.zip`) with bundled Node.js/FFmpeg versions from `scripts/standalone-dependencies.json`.
     - New features and fixes since the last **published** release.
     - Schema/config changes and required operator actions (backup matched config, SQLite/WAL, TLS, and `%LOCALAPPDATA%\uburoom\credentials.key`).
     - Known limitations (unsigned Windows SmartScreen notice while SignPath is pending) and honest verification scope (do not present fixture/smoke passes as live acceptance).
     - `Full Changelog` compare URL anchored to the last **published** release tag (`compare/<last-published-tag>...vX.Y.Z`), since GitHub's `--generate-notes` may otherwise pick a leftover draft tag.
7. **Publish and verify.**
   - Publish with owner authorization:
     ```powershell
     # Release candidate:
     gh release edit vX.Y.Z --draft=false --prerelease --title "uburoom vX.Y.Z" --notes-file <notes-file>
     # Final release intended to become GitHub Latest:
     gh release edit vX.Y.Z --draft=false --prerelease=false --latest --title "uburoom vX.Y.Z" --notes-file <notes-file>
     ```
   - Verify the public release and all download links. When Docker is included, verify the public pull and put the image digest, Compose file, and matching source record in the release. Record the final asset and image identities in [testing](testing.md).

8. **Check the download page and any separately approved deployment.**
   - Follow the live website's Windows installer, portable ZIP, Docker Compose and tagged source links in a fresh browser profile. Compare the packaged downloads with GitHub's published digests and check that the source archive and Compose image use the published tag. When updating the site's pinned fallbacks, verify that its Compose file matches the release asset. Follow the website repository's validation and deployment instructions.
   - Private server deployments (such as Vigrid) are independent of GitHub Releases and require explicit authorization. For a deployment, use its current updater, retain the matched state backup when required, and record the installed revision and health result.

### Recovering a Windows packaging failure

Check `gh run view <run-id> --log-failed`. A transient runner failure can be retried with `gh run rerun <run-id> --failed`. For a local fallback, use a clean checkout of the exact tag and `node scripts/package-standalone.js --installer` with Inno Setup 6. If upstream fetches are the blocker, seed the cache with the same pinned sources from a verified candidate corresponding-source archive. Match the archive digest and its individual source entries before reuse.

Give the installer, portable ZIP, and GPL source ZIP the same names expected by the release workflow. Upload them to a draft, download and inspect them through GitHub, and run the clean VM against the draft installer before publication. Record the local build and the CI failure in the test evidence. Published tags are immutable.

## Docker image

### Build the candidate

Build from tracked files at the release tag. Set the revision and version labels, and record the base-image digest resolved by the build. On the first `0.9.0` image, the Dockerfile and context rules came from the packaging update after the tag. The application files came from the tag, and the source archive contains both.

```powershell
$version = 'X.Y.Z'
$tag = "v$version"
$revision = (git rev-parse "${tag}^{commit}").Trim()
$staging = Join-Path ([IO.Path]::GetTempPath()) "uburoom-image-$([guid]::NewGuid())"
$context = New-Item -ItemType Directory -Path (Join-Path $staging 'source') -Force
$archive = Join-Path $staging 'source.tar'
git archive --output=$archive $revision
if ($LASTEXITCODE -ne 0) { throw 'Source archive failed' }
tar -xf $archive -C $context.FullName
if ($LASTEXITCODE -ne 0) { throw 'Source extraction failed' }
docker build --platform linux/amd64 --build-arg "UBUROOM_REVISION=$revision" `
  --label "org.opencontainers.image.version=$version" `
  --tag "uburoom-candidate:${version}" $context.FullName
```

### Rehearse the pull

Tag and push the candidate to a loopback registry. Copy [deploy/compose.yml](../deploy/compose.yml) to an empty scratch directory. In that copy, point `image:` at the loopback registry and bind the port to loopback. Run `docker compose pull` and `docker compose up -d --no-build --wait`. Complete setup, play fixture media and confirm decoded video, recreate the container, then sign in and reopen the saved room. Check that the config and key mounts use the documented destinations and the key bytes match across container recreation. For a release that claims a supported cross-version upgrade, repeat with populated data and rehearse rollback with its matched backup. Record the commands and outcomes in [testing](testing.md).

Inspect the runtime image and context for private files. Preserve app and dependency notices. Pair the image with its archived app source, the exact Dockerfile and context rules, and matching runtime sources or durable source references. Record the platform, base digest, image manifest digest, and OCI application version and revision. Use `dpkg-query` to obtain exact Debian binary and source package versions and map those sources against [Debian Snapshot](https://snapshot.debian.org/). The Windows GPL ZIP describes a different FFmpeg build.

### Publish the image that passed

After publication approval, authenticate Docker to GHCR as a maintainer with package write access. Use a scoped classic token via Docker's password prompt or `--password-stdin`. A GitHub Actions publisher can use its repository `GITHUB_TOKEN` with `packages: write`.

```powershell
docker login ghcr.io --username radbot44
docker tag "uburoom-candidate:${version}" "ghcr.io/radbot44/uburoom:${version}"
docker push "ghcr.io/radbot44/uburoom:${version}"
```

For a first publication, set the package visibility to **Public** in its GitHub package settings. Verify from a Docker client configuration without registry credentials:

```powershell
$anonymousConfig = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) "uburoom-pull-$([guid]::NewGuid())")
docker --config $anonymousConfig.FullName pull "ghcr.io/radbot44/uburoom:${version}"
docker image inspect "ghcr.io/radbot44/uburoom:${version}" --format '{{json .RepoDigests}} {{json .Config.Labels}}'
```

Compare the reported manifest digest and app revision to the tested candidate. Keep the release tag pinned in the Compose download. Attach the Compose file and matching source record to the GitHub Release and include the image reference and digest in the notes. If a release image needs a correction after publication, publish a new version instead of replacing the published tag.

## Windows installer and SignPath Foundation OSS signing

The draft release workflow (`.github/workflows/release.yml`) builds three Windows release assets on GitHub-hosted `windows-latest` runners:

1. `uburoom-<slot>-setup.exe` — per-user Inno Setup installer compiled from `installer/uburoom.iss` (installs to `%LOCALAPPDATA%\Programs\uburoom` with `PrivilegesRequired=lowest`, preserves `config\` and `%LOCALAPPDATA%\uburoom\credentials.key`).
2. `uburoom-<slot>-win-x64.zip` — portable standalone bundle containing `uburoom-tray.exe`, `start-uburoom.bat`, `doctor.bat`, and the versioned slot (`versions/<slot>/`).
3. `uburoom-gpl-source-<slot>.zip` — GPLv3 Corresponding Source archive for uburoom and its bundled Node.js/FFmpeg binaries.

The draft also includes `uburoom-update.json` with the release commit and minimum supported version, and the standalone `uburoom-update.js` command for Compose and older Git checkouts. Update discovery uses GitHub's asset digests for the manifest and Windows downloads. Verify the Compose image identifies the same commit before offering that path in release notes.

Local builds can also compile the installer when Inno Setup 6 (`ISCC.exe`) is installed:

```powershell
node scripts/package-standalone.js --installer
```

### Enabling SignPath Foundation OSS signing

Release binaries are currently unsigned until SignPath Foundation OSS onboarding is approved. Do not add unconfigured signing steps to `.github/workflows/release.yml` before approval, as missing secrets or unapproved projects will fail release builds.

Once the [SignPath Foundation](https://signpath.org/) approves uburoom:

1. **Install the SignPath GitHub App** on the repository so SignPath can verify workflow origin and confirm all jobs ran on GitHub-hosted runners.
2. **Create SignPath artifact configurations** in the SignPath organization for:
   - First-party tray binary (`uburoom-tray.exe`, PE Authenticode signing).
   - Inno Setup installer (`uburoom-*-setup.exe`, Inno Setup artifact configuration so both the outer installer and embedded uninstaller are signed).
   - Do **not** re-sign bundled third-party runtimes (`node.exe`, `ffmpeg.exe`, `ffprobe.exe`).
3. **Add repository secrets and variables** (never store private keys or PFX certificates in GitHub Secrets):
   - Secret: `SIGNPATH_API_TOKEN`
   - Variables (or explicit slugs): `SIGNPATH_ORGANIZATION_ID`, `SIGNPATH_PROJECT_SLUG` (e.g. `uburoom`), `SIGNPATH_SIGNING_POLICY_SLUG` (e.g. `release-signing`).
4. **Plug in the two marked hooks in `.github/workflows/release.yml`:**
   - **Stage 1 (before `Compile Windows installer`):** upload `uburoom-tray.exe` from `steps.artifacts.outputs.verify_dir` with `actions/upload-artifact@v4`, submit it to `signpath/github-action-submit-signing-request@v3`, replace `uburoom-tray.exe` in `verify_dir` with the signed binary, and re-zip `verify_dir` into `bundle_path` so both the portable ZIP and installer ship the signed tray executable.
   - **Stage 2 (after `Compile Windows installer`, before `Create Draft GitHub Release`):** upload `steps.artifacts.outputs.installer_path` and submit it with the Inno Setup artifact configuration, replacing `installer_path` with the signed output:

```yaml
- name: Upload unsigned installer for SignPath
  id: upload-unsigned-installer
  uses: actions/upload-artifact@v4
  with:
    name: uburoom-unsigned-installer
    path: ${{ steps.artifacts.outputs.installer_path }}
    retention-days: 1

- name: Sign installer with SignPath
  uses: signpath/github-action-submit-signing-request@v3
  with:
    api-token: ${{ secrets.SIGNPATH_API_TOKEN }}
    organization-id: ${{ vars.SIGNPATH_ORGANIZATION_ID }}
    project-slug: ${{ vars.SIGNPATH_PROJECT_SLUG }}
    signing-policy-slug: ${{ vars.SIGNPATH_SIGNING_POLICY_SLUG }}
    artifact-configuration-slug: inno-setup-installer
    github-artifact-id: ${{ steps.upload-unsigned-installer.outputs.artifact-id }}
    wait-for-completion: true
    output-artifact-directory: ${{ steps.artifacts.outputs.upload_dir }}
```

5. **Verify signatures** before publishing the draft release (`Get-AuthenticodeSignature` on both `uburoom-<slot>-setup.exe` and the installed `uburoom-tray.exe`).
