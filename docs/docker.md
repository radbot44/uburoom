# Running uburoom in Docker

On Linux amd64, start with the versioned Docker image from GitHub Container Registry. Download the ready-to-use [Compose file](https://github.com/radbot44/uburoom/releases/latest/download/compose.yml) (also available on [uburoom.com](https://uburoom.com/#install)). Version 0.12.0 includes Intel and Mesa drivers. The standard Compose file works on CPU-only hosts. To enable hardware conversion, [give the same container access to your GPU](#enable-gpu-support-on-an-existing-installation).

---

## Prerequisites

- [Docker Engine](https://docs.docker.com/engine/install/) and [Docker Compose](https://docs.docker.com/compose/) (v2+), or Docker Desktop on Windows/macOS.
- A media source the container can reach: a Plex or Jellyfin server, or folders mounted into the container.

---

## Install from a versioned image

Create a working directory for uburoom and save the image-based Compose file there as `compose.yml` (or paste it into a stack manager such as Portainer or Dockge):

```yaml
services:
  uburoom:
    image: ghcr.io/radbot44/uburoom:0.12.0
    restart: unless-stopped
    stop_grace_period: 45s
    ports:
      - "5756:5756"
    volumes:
      - uburoom_config:/config
      - uburoom_secrets:/var/lib/uburoom
    # To reach Plex or Jellyfin on the Linux Docker host, enable this mapping.
    # extra_hosts:
    #   - "host.docker.internal:host-gateway"

volumes:
  uburoom_config:
  uburoom_secrets:
```

The container starts with `--config /config/config.yaml --setup-host 0.0.0.0`, and relative paths in `config.yaml` resolve beside it, so `data` and setup's `data/certs/...` point into `/config`:

- `uburoom_config` mounts at `/config` (writable directory holding `config.yaml`, `data/certs/`, and `data/accounts.sqlite`).
- `uburoom_secrets` mounts at `/var/lib/uburoom` (holds `uburoom/credentials.key`).

Because Docker initializes empty named volumes from the image's pre-created `/config` and `/var/lib/uburoom` directories (`UID 1000`, `GID 1000`, mode `0700`), no manual folder creation or `chown` step is needed on Linux, macOS, or Windows. Always mount a directory or volume at `/config`, never a single file: Server settings saves write a new `config.yaml` beside the old one and swap it in, which fails on a read-only or single-file mount.

> [!IMPORTANT]
> **Preserve `uburoom_secrets` and `uburoom_config`:**
> `credentials.key` is generated automatically on first startup inside `uburoom_secrets` (`/var/lib/uburoom/uburoom/credentials.key`). It protects provider credentials in `/config/data/accounts.sqlite`. Keep the original key with the matching database, and **never** pass `-v` (`--volumes`) to `docker compose down`, which deletes named volumes.

Before moving or upgrading, choose **Server settings → System & backup → Back up this server** (labeled **Backup → Back up this server** on `v0.9.0`). To restore the ZIP on a compatible installation, start first-run setup with both destination mounts empty and choose **Restore from a backup** after entering the setup code. Copy media, uploads, and external TLS files separately. [Backup and restore guide](upgrading.md)

### First run

Pull and start the container. With no `/config/config.yaml` yet, uburoom starts first-run setup:

```sh
docker compose up -d
docker compose logs uburoom
```

Open the setup link printed in the container logs. In builds that print only the setup code, open `https://<Docker host address>:<published port>/setup` and enter it. For **My home network**, open setup on the Docker host's LAN IP and published port before choosing that option. For example, with `6756:5756` and a host at `192.168.1.20`, open `https://192.168.1.20:6756/setup`. The wizard uses that browser-facing address for the room's links and leaves the container listening on port `5756`. Setup uses a self-signed HTTPS certificate, so the browser shows a certificate warning. Docker's port binding controls which host interfaces are reachable. Publish on `127.0.0.1` for access confined to the Docker host. The wizard writes `/config/config.yaml` and the running server's certificate in `/config/data/certs/`. See [first-run setup](self-hosting.md#first-run-setup) and [remote access](remote-access.md).

### Host folder mounts (optional)

If you prefer visible folders beside `compose.yml` on the host (for example, to edit `config.yaml` directly on disk), replace the named `volumes:` entries with `./config:/config` and `./secrets:/var/lib/uburoom` and remove the top-level `volumes:` block. Because Docker creates missing bind-mount folders on Linux as `root`, create both folders and grant ownership to the container's non-root `node` user (`UID 1000`, `GID 1000`) before starting:

```sh
mkdir -p config secrets
chown -R 1000:1000 config secrets
chmod 700 config secrets
```

---

## Update or switch an existing installation

Read the target release notes and download a backup ZIP. Keep your existing Compose file and persistent mounts. A 0.9.0 installation uses `./config:/config` and `./secrets:/var/lib/uburoom`. The named volumes in the current download are for fresh installations.

For releases that include `uburoom-update.js`, use the [managed Compose update](upgrading.md#install-the-update) from your existing project directory. It runs the required schema and configuration migrations and preserves the mounts.

For a release whose notes allow a manual image change, set `image:` to the target release tag, keep any custom port and mount mappings, then run:

```sh
docker compose up -d --pull always --no-build
docker compose ps
```

For a same-version switch from a source build to the published image, edit the existing service in its original Compose project. Replace `build:` with the matching published `image:`, remove any local-only `pull_policy:`, and run the command above. Keep your project name, service name, ports, mounts and host mappings. If you use a custom project name or Compose file, keep passing the same `-p` or `-f` options. Check that you can sign in and reopen a saved room. For rollback and backups tied to a database version, follow the [upgrade guide](upgrading.md).

## Configuration by hand (`config.yaml`)

Instead of first-run setup, you can write the config yourself using [host folder mounts](#host-folder-mounts-optional). Get `config.example.yaml` from the matching release source. In a source checkout, copy it directly:

```sh
cp config.example.yaml config/config.yaml
```

On Linux hosts, ensure `config.yaml` is readable and writable by UID `1000` while keeping it restricted from other host users (for example, `chown 1000:1000 config/config.yaml && chmod 600 config/config.yaml`).

A hand-written config also needs a certificate and key for `server.tls_cert` and `server.tls_key` (unless `server.listen` is `http-proxy`), for example a self-signed pair for a local test:

```sh
mkdir -p config/certs
openssl req -x509 -newkey rsa:2048 -nodes   -keyout config/certs/server-key.pem   -out config/certs/server-cert.pem   -days 365   -subj "/CN=localhost"
```

On Linux hosts, ensure both PEM files are readable by UID `1000` (for example, `chown 1000:1000 config/certs/*.pem && chmod 600 config/certs/server-key.pem`).

Key configuration adjustments for Docker deployments:

### Network & Host Binding

Inside a container, `127.0.0.1` refers to the container's local network loopback. uburoom must bind to `0.0.0.0` so published container ports are accessible from outside:

```yaml
server:
  host: '0.0.0.0'
  port: 5756
  public_url: 'https://watch.example.com' # Your public HTTPS origin
  tls_cert: 'certs/server-cert.pem'
  tls_key: 'certs/server-key.pem'
```

### Connecting to Plex

- **Plex on another machine or LAN IP:** Use the LAN IP directly:
  ```yaml
  sources:
    - id: 'living-room'
      type: 'plex'
      url: 'http://192.168.1.100:32400'
      token: 'YOUR_PLEX_TOKEN'
  ```
- **Plex on the same host machine:** Container loopback (`127.0.0.1`) cannot reach the host. Use `host.docker.internal`:
  ```yaml
  sources:
    - id: 'living-room'
      type: 'plex'
      url: 'http://host.docker.internal:32400'
      token: 'YOUR_PLEX_TOKEN'
  ```
  *(On Linux hosts, ensure `extra_hosts` is enabled in your Compose file to resolve `host.docker.internal`).*

### Storage Paths

Leave `storage.data_directory` set to default `'data'`. It resolves beside `config.yaml`, so data is stored in `/config/data/` inside the volume (or `config/data/` on the host when using bind mounts).

```yaml
storage:
  data_directory: 'data'
```

---

## Build from source

The repository’s `docker-compose.yml` builds from the local Dockerfile and uses host folder mounts:

```yaml
services:
  uburoom:
    build: .
    container_name: uburoom
    restart: unless-stopped
    stop_grace_period: 45s
    ports:
      - "5756:5756"
    volumes:
      # config.yaml, certs/ and data/ (writable: Server settings save here)
      - ./config:/config
      # credentials.key; back up together with config/
      - ./secrets:/var/lib/uburoom
    # Optional: Hardware transcoding acceleration for Intel / AMD GPUs (VAAPI/QSV)
    # devices:
    #   - /dev/dri:/dev/dri
    # Optional: Required on Linux hosts when Plex runs directly on the host machine
    # and config.yaml connects to http://host.docker.internal:32400
    # extra_hosts:
    #   - "host.docker.internal:host-gateway"
```

---

## Managing the Container

### Start the source build

```sh
docker compose -f docker-compose.yml up -d --build
```

### View Live Logs

```sh
docker compose logs -f
```

### Check Container Status

```sh
docker compose ps
```

You can verify server health from the host:

```sh
curl -k https://localhost:5756/health
```

To run Doctor's pre-start checks against the same mounts, use a stopped server and a one-off container:

```sh
docker compose stop uburoom
docker compose run --rm --no-deps uburoom node scripts/doctor.js --config /config/config.yaml
docker compose up -d
```

### Stop the Container

```sh
docker compose down
```

*Stopping or removing the container with `docker compose down` (without `-v`) preserves your configuration, database and encryption key in `uburoom_config` and `uburoom_secrets` (or `./config` and `./secrets`).*

---

## Hardware Transcoding (Optional)

uburoom converts video with its own FFmpeg. Jellyfin supplies the original file, so Jellyfin's hardware settings apply only to Jellyfin. For uburoom, the image needs the drivers, the container needs access to the device, and FFmpeg needs a working path for the selected codec. An Intel GPU that decodes HEVC or encodes H.264 may still lack AV1 encoding. On Linux, uburoom's Intel AV1 encoding path uses Quick Sync (QSV). AMD's VAAPI drivers can assist with decoding while uburoom encodes on the CPU.

For custom builds, choose the driver set with `--build-arg GPU_DRIVERS=<mode>`. The published 0.12.0 image uses `all`. The published 0.11.0 image used `none`; use the managed update to get the drivers while retaining your existing Compose project and data.

| `GPU_DRIVERS` | Added image size | Included drivers | When to choose |
| --- | --- | --- | --- |
| `none` | `0 MB` | No optional GPU drivers | Original playback and CPU conversion |
| `vulkan` | `+~61 MB` | `mesa-vulkan-drivers` | Vulkan `libplacebo` tonemapping / Dolby Vision Profile 5 filter paths |
| `all` (default) | `+~89 MB` | `mesa-vulkan-drivers`, `mesa-va-drivers`, plus `intel-media-va-driver` on `amd64` | Intel Quick Sync / VAAPI or AMD GPU decoding via `/dev/dri` alongside Vulkan filters |

### Enable GPU support on an existing installation

Keep the existing project directory, service, ports, and mounts. Download a backup ZIP from **Server settings → System & backup** before changing an existing installation. Add the settings for your GPU to the existing service or merge them into a single `compose.override.yml` alongside `compose.yml`. Keep any settings already in your override. Run all Compose commands with your usual project and file options.

**Intel on Linux.** Start with [`compose.intel.yml`](../deploy/compose.intel.yml). Replace `UBUROOM_RENDER_GID` with the output of `stat -c '%g' /dev/dri/renderD128` on the host. If your host uses another render node, use that path on the left side of the device mapping and get the group of that same device. Use `qsv` in the command below.

**NVIDIA on Linux.** Install and configure the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html) on the Docker host. Use [`compose.nvidia.yml`](../deploy/compose.nvidia.yml) and `nvenc` in the command below. The card must support **AV1 encoding** for this path.

Run the encode check before starting or recreating the uburoom service. Substitute `nvenc` for NVIDIA. This creates a temporary container and leaves the running server alone.

```sh
docker compose run --rm --no-deps uburoom node server/encoder-check.js qsv
```

When the check passes, run `docker compose up -d --no-deps --no-build --wait uburoom`. Play the title that failed at a limited quality and check **Encoder** and **Using CPU fallback** in the player's media information when available. A short AV1 encode checks the encoder. HEVC decoding, HDR tone mapping, and playback of your title are checked by playing it.

To use CPU conversion again, remove the GPU settings and recreate uburoom with the same command. If you saved only GPU settings in a new override during a fresh install, you can also start the standard configuration with `docker compose -f compose.yml up -d`.

## Troubleshoot first playback

### Check which image is running

From your existing Compose project directory, inspect the running container and the image it was created from. The image reference is the configured name or tag. The image ID, revision label and any repository digests identify the build more precisely.

```sh
container_id=$(docker compose ps -q uburoom)
docker inspect --format 'image={{.Config.Image}} id={{.Image}} oom={{.State.OOMKilled}}' "$container_id"
image_id=$(docker inspect --format '{{.Image}}' "$container_id")
docker image inspect --format 'digests={{json .RepoDigests}} revision={{index .Config.Labels "org.opencontainers.image.revision"}}' "$image_id"
```

If the service has stopped, use `docker compose ps -a -q uburoom` in the first line. Local builds can have no repository digest.

### Video conversion fails before playback

1. Retry the failing title at **Original** quality with subtitles off. A lower quality can require conversion even if the browser can play the original. If the title still fails, try an 8-bit SDR H.264/AAC MP4 at **Original**, ideally a compatible copy of the same title.
2. Right after the failure, run `docker compose logs --since 10m uburoom`. Keep the conversion lines around the failure and copy the player's **Technical details** diagnostic report. Remove private addresses, tokens and setup codes before sharing logs. The quality line (for example, 720p AV1) describes the selected output. The source codec, encoder and failure reason need their own evidence.
3. If the server reports `WebM process exceeded the server memory limit`, uburoom stopped an FFmpeg process at its own per-process limit (2 GiB for a single ordinary video output in v0.11.0). Increasing Docker's RAM allowance leaves that limit in place. Try a lower output quality if available. For titles that still fail and a Linux host with suitable graphics, [enable GPU support](#enable-gpu-support-on-an-existing-installation) and verify the actual playback path.

---

## Optional: Caddy Reverse Proxy Recipe

If you are hosting uburoom publicly and want automated HTTPS certificates via Let's Encrypt or ZeroSSL, [Caddy](https://caddyserver.com/) is recommended. Caddy serves your domain over HTTPS and talks plain HTTP to uburoom over a private Compose network (`server.listen: 'http-proxy'`), so uburoom needs no certificate and Caddy needs no `tls_insecure_skip_verify`. Cloudflare Tunnel and Tailscale work the same way; see [remote access](remote-access.md) for every route.

uburoom is only `expose`d, never published with `ports:`: published traffic can arrive from the Docker bridge gateway, which a broad CIDR would trust. Both services share a network with a fixed subnet, and `trusted_proxies` lists exactly that subnet.

```yaml
services:
  uburoom:
    image: ghcr.io/radbot44/uburoom:0.12.0
    restart: unless-stopped
    stop_grace_period: 45s
    expose:
      - "5756"
    volumes:
      - uburoom_config:/config
      - uburoom_secrets:/var/lib/uburoom
    networks:
      - edge

  caddy:
    image: caddy:2-alpine
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    depends_on:
      - uburoom
    networks:
      - edge

networks:
  edge:
    ipam:
      config:
        - subnet: 172.30.0.0/24

volumes:
  uburoom_config:
  uburoom_secrets:
  caddy_data:
  caddy_config:
```

### Example `Caddyfile`

Caddy gets a trusted certificate by itself, sends `X-Forwarded-For` and `X-Forwarded-Proto`, and passes WebSocket upgrades on `/watch-socket` without extra settings:

```caddy
watch.example.com {
    reverse_proxy uburoom:5756
}
```

### `config.yaml` behind Caddy

You can complete first-run setup through Caddy over `https://watch.example.com/setup`, or configure `/config/config.yaml` directly:

```yaml
server:
  listen: 'http-proxy'
  host: '0.0.0.0'
  port: 5756
  public_url: 'https://watch.example.com'
  trusted_proxies: ['172.30.0.0/24'] # the Compose network above
  trusted_proxy_header: 'x-forwarded-for'
```

Remove `tls_cert` and `tls_key`; they are not read in this mode (the doctor warns if they are set). The container's health check follows `server.listen` and asks `/health` over plain HTTP.

> [!NOTE]
> To keep uburoom's own HTTPS listener instead (the default, `server.listen: 'https'`), point Caddy at `https://uburoom:5756`. Caddy then has to trust uburoom's certificate, which for a self-signed one means turning verification off; `http-proxy` avoids that.
