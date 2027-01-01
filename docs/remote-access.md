# Remote access

Choose how friends will reach your server from outside your home. A public address lets someone reach the sign-in page. Your [uburoom access rules](accounts-and-access.md) still decide who gets in and which rooms they can enter.

![At home friends use the local address. Over the internet they use a public HTTPS link. Both routes lead to the same uburoom entry rules.](images/remote.svg)

| Route | Who can reach the server? | What you need |
| --- | --- | --- |
| [Tailscale Funnel](#route-1-tailscale) | Anyone with the public link. Friends can use an ordinary browser. | Tailscale on the host (free, no domain or port forwarding). Setup and Server settings can detect the address and help you enable Funnel. |
| [Tailscale Serve](#tailscale-serve-private-tailnet-only) | Devices on your private Tailscale network. For browser viewing only. | Tailscale on the host and each viewer's device. |
| [Cloudflare Tunnel](#route-2-cloudflare-tunnel) | Anyone with the public link. | A domain on Cloudflare and a tunnel connector. Read the [video delivery caveat](#caveat-about-cloudflare-and-video) before choosing this route. |
| [Your own domain and Caddy](#route-3-your-own-domain-and-caddy) | Anyone with the public link. | A domain, a public IP, and router access to forward ports 80 and 443. |

Already set up? Choose the route under **Server settings → Network** and restart. Sign in at the new address within 15 minutes, or uburoom goes back to the previous one.

For a Discord Activity, choose a public HTTPS route so Discord can reach uburoom. If your router cannot accept incoming connections, Tailscale Funnel and Cloudflare Tunnel both work without port forwarding.

## Route 1: Tailscale

The Funnel and Serve instructions assume Tailscale and uburoom run directly on the same machine. If uburoom runs in Docker, see [Tailscale on a Linux Docker host](#tailscale-on-a-linux-docker-host).

### Tailscale Funnel (friends over the internet — simplest)

Before you start:

- **Video quality may be limited.** Tailscale limits Funnel's bandwidth, does not publish the figure and offers no way to raise it. If friends see buffering that you do not see at home, lower the playback quality or use [your own domain](#route-3-your-own-domain-and-caddy).
- **Your computer's name becomes public.** It is part of the address and is recorded permanently in public certificate logs. To use another name, [rename the machine in Tailscale](https://tailscale.com/docs/concepts/machine-names) before you enable Funnel.

1. Install [Tailscale](https://tailscale.com/download) on the bare-metal uburoom host and sign in.
2. In step 5 of setup, choose **The internet → Tailscale**. When setup detects your `*.ts.net` address, select **Enable Tailscale Funnel on this port**. If Tailscale requests approval, follow its link, return to setup and select the button again. After setup, **Server settings → Network** has the same help. [Funnel requirements](https://tailscale.com/docs/features/tailscale-funnel)

   ![Setup detects an example Tailscale address and offers Enable Tailscale Funnel on this port and Recheck.](images/setup-network.webp)
3. For manual setup, use the following `config.yaml` settings and restart uburoom.

   ```yaml
   server:
     listen: 'http-proxy'
     host: '127.0.0.1'
     port: 5756
     public_url: 'https://media.tail1234.ts.net'
     trusted_proxies: ['127.0.0.1', '::1']
     trusted_proxy_header: 'x-forwarded-for'
   ```

   Then run one command on the host:

   ```sh
   tailscale funnel --bg 5756
   ```

   If Linux refuses permission, whether you use the button or the command, run it with `sudo`.

4. **Verify.** After setup, check `https://media.tail1234.ts.net/health` once uburoom finishes starting. Confirm external reachability by opening `https://media.tail1234.ts.net/` from outside your home network (for example, on a phone using mobile data with Wi-Fi off). A new address can take up to 10 minutes to work outside your tailnet. The server computer is already on Tailscale, so sign in there first if you changed the address in Server settings.

> [!NOTE]
> Funnel publishes your `*.ts.net` address to the internet so friends can join without installing Tailscale. Keep your uburoom access rules (Step 4 / `access:` in `config.yaml`) set to allow only the people you intend. To stop Funnel later, run `tailscale funnel --https=443 off`.

#### Tailscale on a Linux Docker host

When uburoom runs inside a Docker container and Tailscale runs on the Linux Docker host, `127.0.0.1` inside the container is isolated from the host, and the shipped [`deploy/compose.yml`](../deploy/compose.yml) uses Docker Compose's default bridge network rather than `172.30.0.0/24`. Configure all three of the following (note: this host-gateway layout is for Linux Docker Engine and has not been verified in automated CI or on Docker Desktop VM proxies, where running bare-metal uburoom is simpler):

1. **Publish the port on host loopback only** in `compose.yml` so LAN/WAN peers cannot hit the plain-HTTP container port directly while `tailscaled` (and your local browser during setup) on the host can reach it:

   ```yaml
   ports:
     - "127.0.0.1:5756:5756"
   ```

2. **Bind `0.0.0.0` inside the container.** First-run setup in the Docker image sets `server.host: '0.0.0.0'` automatically. If you write `config.yaml` by hand, set `server.host: '0.0.0.0'` (do **not** use `'127.0.0.1'`, or Docker's port forwarder will not reach the listener).
3. **Trust the container network's actual Docker bridge gateway IP.** Host-loopback traffic forwarded into the container arrives from the Compose network's bridge gateway rather than `127.0.0.1`. With the container running, inspect its gateway IP on the host:

   ```sh
   docker inspect -f '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}' "$(docker compose ps -q uburoom)"
   ```

   Enter that gateway IP (for example `172.18.0.1`) in **Trusted proxy addresses** in Step 5 (replacing the placeholder `172.30.0.0/24` CIDR), or set `trusted_proxies: ['172.18.0.1']` in `config.yaml`, then run `tailscale funnel --bg 5756` on the Linux host. Because `docker compose down` removes the default project bridge and a later `up` can assign a different subnet, either re-check the gateway after recreating the network or pin a fixed `networks:` subnet in `compose.yml` as shown in [Route 2](#route-2-cloudflare-tunnel).

### Tailscale Serve (private tailnet only)

If you want only people invited to your tailnet to be able to reach the server at all (bare-metal host):

1. Install Tailscale on the uburoom host and on every viewer's device, invite viewers to your tailnet (admin console → Users), and turn on HTTPS certificates in DNS settings.
2. Use the same bare-metal `config.yaml` settings as above (`listen: 'http-proxy'`, `host: '127.0.0.1'`, `public_url: 'https://media.tail1234.ts.net'`, `trusted_proxies: ['127.0.0.1', '::1']`, `trusted_proxy_header: 'x-forwarded-for'`).
3. On the host run `tailscale serve --bg --https=443 http://127.0.0.1:5756` (do not run `tailscale funnel`).
4. Verify from a device on the tailnet: `https://media.tail1234.ts.net/health`, then `https://media.tail1234.ts.net/`. A device without Tailscale will not be able to connect.

## Before you connect a custom-domain proxy

If you already run uburoom, play a video locally first. On a new installation open the wizard locally and choose **The internet**. Replace `watch.example.com` or `media.tail1234.ts.net` with your actual host name.

In these recipes the proxy handles HTTPS for viewers. It connects to uburoom using `server.listen: 'http-proxy'`. For a manual setup:

- Set `server.public_url` to the HTTPS address friends open. Keep the internal HTTP port private.
- List only the proxy addresses you control in `server.trusted_proxies`. The proxy must forward WebSockets and send `X-Forwarded-Proto: https`.
- With Docker and a proxy container, use `expose:` on uburoom and put the two containers on a dedicated network. Keep public traffic on the proxy's port.
- After saving `config.yaml`, restart uburoom. Test the public room link from a phone with Wi-Fi off, sign in the way a friend would, and play a video. For Serve, test from a device connected to your tailnet.

The [TLS and remote access reference](tls-and-remote-access.md) explains proxy checks and the local health endpoint.

## Route 2: Cloudflare Tunnel

Check the [video delivery caveat](#caveat-about-cloudflare-and-video) before choosing this route.

This example is for a **fresh Docker installation on Linux amd64**. If you already run uburoom, back up first, keep your existing Compose project, `config.yaml`, and both config and secrets mounts, and configure the [proxy settings](#before-you-connect-a-custom-domain-proxy) on that installation. Do not switch existing bind mounts to the empty named volumes shown below.

1. **Domain and tunnel.** In Cloudflare, choose a hostname on your domain, such as `watch.example.com`. In Zero Trust, create a Cloudflared tunnel and copy its tunnel token. Add a public hostname for `watch.example.com` with service type **HTTP** and URL `uburoom:5756`. This route is for the configured app, not the setup wizard; leave DNS and HTTPS to Cloudflare.
2. **Save `compose.yml`** in a new directory. Set `TUNNEL_TOKEN` to the token from step 1. Keep this file private and do not commit it.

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

     cloudflared:
       image: cloudflare/cloudflared:latest
       restart: unless-stopped
       command: tunnel --no-autoupdate run
       environment:
         TUNNEL_TOKEN: "" # paste your tunnel token
       depends_on:
         - uburoom
       networks:
         edge:
           ipv4_address: 172.30.0.2

   networks:
     edge:
       ipam:
         config:
           - subnet: 172.30.0.0/24
             ip_range: 172.30.0.128/25

   volumes:
     uburoom_config:
     uburoom_secrets:
   ```

   The `ip_range` keeps Docker's automatic assignments away from Cloudflared's fixed address. If this subnet overlaps another network on the Docker host, choose an unused private subnet and adjust `ip_range` to stay inside it without covering Cloudflared's fixed address. Set Cloudflared's fixed address within the new subnet, then use the same address for the trusted proxy in step 4.

   If you intend to use media folders on the host, mount them into the `uburoom` service (for example `- /path/to/videos:/media:ro`) before setup.

3. **Open setup locally.** In the same directory, save the temporary port mapping below as `compose.setup.yml`. It binds only to the Docker host's loopback interface; do not publish the setup port to the internet.

   ```yaml
   services:
     uburoom:
       ports:
         - "127.0.0.1:5756:5756"
   ```

   ```sh
   docker compose -f compose.yml -f compose.setup.yml up -d
   docker compose -f compose.yml -f compose.setup.yml logs uburoom
   ```

   On the Docker host, open the printed setup link. If the code is printed separately, enter it at `https://localhost:5756/setup`. The browser may warn about the self-signed certificate; only proceed at this expected local setup address. Do not open the wizard through the tunnel.

4. **Finish the wizard.** Create or sign in to choose your operator account, add a media source, and choose who can join. On the network screen, choose **The internet → Cloudflare Tunnel**, enter `https://watch.example.com` (your own public HTTPS address), and replace the default **Trusted proxy addresses** with just `172.30.0.2`. Leave the port at `5756`. The wizard selects plain HTTP for the tunnel and writes `/config/config.yaml` in the config volume; both mounts persist when the container is recreated. Use **Open uburoom** at the public address once the wizard reports it can connect.

5. **Remove the local port and verify.** In the same directory, start the stack using only the base Compose file. This removes the temporary host port without deleting either volume. Remove the temporary `compose.setup.yml` so you don't reuse it.

   ```sh
   docker compose -f compose.yml up -d
   docker compose -f compose.yml logs cloudflared
   curl https://watch.example.com/health
   ```

   Sign in again at the public address and confirm your media source is still there. Test a room link from another network before sharing it. If the tunnel doesn't connect, check the Cloudflared and uburoom logs.

6. **Discord (optional).** For Discord login or an Activity, register `https://watch.example.com/auth/callback` as the OAuth redirect URI. For the Activity, also configure the URL mapping for your public host. See [Discord setup](self-hosting.md#discord-optional).

Without Docker: run `cloudflared` on the same machine, point the public hostname at `http://localhost:5756`, and configure uburoom's `server` with `listen: 'http-proxy'`, `host: '127.0.0.1'`, `public_url: 'https://watch.example.com'`, `trusted_proxies: ['127.0.0.1', '::1']`, and `trusted_proxy_header: 'cf-connecting-ip'`.

### Caveat about Cloudflare and video

Check whether your plan permits the video traffic you intend to send through the tunnel. Cloudflare describes its video delivery options and restrictions in [Delivering videos with Cloudflare](https://developers.cloudflare.com/fundamentals/reference/policies-compliances/delivering-videos-with-cloudflare/).

## Route 3: Your own domain and Caddy

1. Point `watch.example.com` at your public IP (an A record) and forward TCP 80 and 443 from the router to the Caddy machine. If your ISP gives you no public IPv4 address (CGNAT), use Tailscale Funnel or Cloudflare Tunnel instead.
2. Follow the [Docker Caddy recipe](docker.md#optional-caddy-reverse-proxy-recipe) for the Compose network, `Caddyfile` and trusted proxy settings. On a new installation, use its [local setup instructions](docker.md#configyaml-behind-caddy) before opening the public address.
3. Check `https://watch.example.com/health` and try a room link from outside your network.

## Direct LAN access alongside remote access (optional)

If you want devices at home to reach uburoom directly on the LAN (keeping local playback off your internet connection or tunnel) while remote friends keep using `server.public_url`, set `server.lan_url` in `config.yaml`:

- **Bare-metal installs (`server.listen: 'https'`):** Set `server.lan_url: 'auto'` and `server.host: '0.0.0.0'`. uburoom trusts this machine's detected private IP(s) and hostname on `server.port` (for example `https://192.168.1.10:5756` and `https://myserver:5756`) for local-network peers.
- **Docker or a local HTTPS reverse proxy:** Set `server.lan_url` to the explicit HTTPS origin (for example `'https://192.168.1.10:5756'` or `'https://uburoom.lan'`). Note that `server.listen: 'http-proxy'` rejects direct LAN connections unless a proxy in `server.trusted_proxies` also serves that LAN origin over HTTPS.

How it behaves:

- Local accounts, Jellyfin sign-in, guests, rooms, WebSockets, playback, and operator settings work directly on the LAN address.
- Discord and Plex sign-in (and account linking) bounce through `server.public_url`'s single registered callback and return to the LAN tab through a one-time handoff—no second Discord redirect URI or split DNS is needed.
- Shared invite links and password-set links continue to use `server.public_url`.
- The LAN address must still use HTTPS. If you generate a local self-signed certificate, pass `--lan` so the certificate's SANs include this machine's LAN IP and hostname:

  ```sh
  node scripts/new-dev-cert.js --lan
  ```

## If it does not work

| Symptom | Likely cause |
| --- | --- |
| 421 or "needs X-Forwarded-Proto: https" | The proxy is publishing plain HTTP or does not send the header. nginx needs `proxy_set_header X-Forwarded-Proto $scheme;`. |
| Connection reset from the proxy | The proxy's address is not in `trusted_proxies`. |
| Everyone shows the same address, rate limits trip early | `trusted_proxy_header` does not match what the proxy sends. |
| Login loops | `public_url` differs from the address in the browser (scheme, host or port). |
| Room connects then drops | The proxy does not pass WebSocket upgrades on `/watch-socket`. |
