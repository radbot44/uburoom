# Remote access

Choose how friends will reach your server from outside your home. A public address lets someone reach the sign-in page. Your [uburoom access rules](accounts-and-access.md) still decide who gets in and which rooms they can enter.

| Route | Who can reach the server? | What you need |
| --- | --- | --- |
| [Tailscale Funnel](#route-2-tailscale) | Anyone with the public link. Friends can use an ordinary browser. | Tailscale on the host. Setup can detect the address and help you enable Funnel. |
| [Tailscale Serve](#tailscale-serve-private-tailnet-only) | Devices on your private Tailscale network. For browser viewing only. | Tailscale on the host and each viewer's device. |
| [Cloudflare Tunnel](#route-1-cloudflare-tunnel) | Anyone with the public link. | A domain on Cloudflare and a tunnel connector. Read the [video delivery caveat](#caveat-about-cloudflare-and-video) before choosing this route. |
| [Your own domain and Caddy](#route-3-your-own-domain-and-caddy) | Anyone with the public link. | A domain, a public IP, and router access to forward ports 80 and 443. |

For a Discord Activity, choose a public HTTPS route so Discord can reach uburoom. If your router cannot accept incoming connections, Funnel and Cloudflare Tunnel both work without port forwarding.

## Before you connect a proxy

If you already run uburoom, play a video locally first so you know the media source works. If you're using the first-run wizard, choose **The internet** on the network screen. Use your actual host name wherever the examples show `watch.example.com` or `media.tail1234.ts.net`.

In these recipes the proxy handles HTTPS for viewers. It connects to uburoom using `server.listen: 'http-proxy'`. For a manual setup:

- Set `server.public_url` to the HTTPS address friends open. Keep the internal HTTP port private.
- List only the proxy addresses you control in `server.trusted_proxies`. The proxy must forward WebSockets and send `X-Forwarded-Proto: https`.
- With Docker and a proxy container, use `expose:` on uburoom and put the two containers on a dedicated network. Keep public traffic on the proxy's port.
- After saving `config.yaml`, restart uburoom. Test the public room link from a phone with Wi-Fi off, sign in the way a friend would, and play a video. For Serve, test from a device connected to your tailnet.

The [TLS and remote access reference](tls-and-remote-access.md) explains proxy checks and the local health endpoint.

## Route 1: Cloudflare Tunnel

1. **Domain.** Add your domain to Cloudflare (Websites → Add a site) and move its nameservers there. Pick a hostname, for example `watch.example.com`.
2. **Create the tunnel.** In the Cloudflare dashboard open Zero Trust → Networks → Tunnels → Create a tunnel → Cloudflared. Name it `uburoom`. Copy the **tunnel token** it shows (a long string). Menu names change; the token is what you need.
3. **Public hostname.** In the tunnel's Public Hostname tab add `watch.example.com`, service type `HTTP`, URL `uburoom:5756`. Use HTTP, not HTTPS: the tunnel already encrypts everything between the browser and your machine, and uburoom only accepts plain HTTP from the proxies you list. Cloudflare creates the DNS record for you.
4. **uburoom config** (`config/config.yaml`):

   ```yaml
   server:
     listen: 'http-proxy'
     host: '0.0.0.0'
     port: 5756
     public_url: 'https://watch.example.com'
     trusted_proxies: ['172.30.0.0/24'] # the Compose network below
     trusted_proxy_header: 'cf-connecting-ip'
   ```

5. **Compose** (`docker-compose.yml`). Only the tunnel token is left for you. uburoom has no `ports:`.

   ```yaml
   services:
     uburoom:
       build: .
       container_name: uburoom
       restart: unless-stopped
       stop_grace_period: 45s
       expose:
         - "5756"
       volumes:
         - ./config:/config
         - ./secrets:/var/lib/uburoom
       networks:
         - edge

     cloudflared:
       image: cloudflare/cloudflared:latest
       container_name: uburoom-tunnel
       restart: unless-stopped
       command: tunnel --no-autoupdate run
       environment:
         TUNNEL_TOKEN: "" # paste the tunnel token from step 2
       depends_on:
         - uburoom
       networks:
         - edge

   networks:
     edge:
       ipam:
         config:
           - subnet: 172.30.0.0/24
   ```

   Keep the token private; anyone holding it can run your tunnel. Do not commit this file with the token in it.
6. **Discord (optional).** For Discord login or an Activity, register `https://watch.example.com/auth/callback` as the OAuth redirect URI. For the Activity, also configure the URL mapping for your public host. See [Discord setup](self-hosting.md#discord-optional).
7. **Start and verify.**

   ```sh
   docker compose up -d
   docker compose logs cloudflared   # look for "Registered tunnel connection"
   curl https://watch.example.com/health
   ```

   A healthy reply on the setup computer confirms the tunnel reaches uburoom. Try the room link on mobile data before sharing it. If the tunnel fails, check `docker compose logs uburoom`.

Without Docker: run `cloudflared` on the same machine, point the public hostname at `http://localhost:5756`, and use `host: '127.0.0.1'` and `trusted_proxies: ['127.0.0.1', '::1']`.

### Caveat about Cloudflare and video

Check whether your plan permits the video traffic you intend to send through the tunnel. Cloudflare describes its video delivery options and restrictions in [Delivering videos with Cloudflare](https://developers.cloudflare.com/fundamentals/reference/policies-compliances/delivering-videos-with-cloudflare/).

## Route 2: Tailscale

Tailscale supports two modes with uburoom—**Funnel** for friends over the internet (no Tailscale needed on their device), or **Serve** for a private tailnet only.

### Tailscale Funnel (friends over the internet — simplest)

1. Install Tailscale on the uburoom host and sign in. Enable MagicDNS and HTTPS certificates for the tailnet and allow this host to use Funnel. [Tailscale Funnel requirements](https://tailscale.com/docs/features/tailscale-funnel)
2. **In first-run setup (Step 5):** choose **The internet** → **Tailscale**. uburoom automatically detects your `https://<host>.<tailnet>.ts.net` address, fills in the Public HTTPS address, and offers **Enable Tailscale Funnel on this port** (which runs `tailscale funnel --bg <port>` for you, or shows the exact command to paste if your tailnet ACL or OS permissions require running it in a terminal).
3. **Or configure `config.yaml` manually:**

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

4. **Verify.** After setup, check `https://media.tail1234.ts.net/health` once uburoom finishes starting. Confirm external reachability by opening `https://media.tail1234.ts.net/watch` from outside your home network (for example, on a phone using mobile data with Wi-Fi off).

> [!NOTE]
> Funnel publishes your `*.ts.net` address to the internet so friends can join without installing Tailscale. Keep your uburoom access rules (Step 4 / `access:` in `config.yaml`) set to allow only the people you intend. To stop Funnel later, run `tailscale funnel --https=443 off`.

### Tailscale Serve (private tailnet only)

If you want only people invited to your tailnet to be able to reach the server at all:

1. Install Tailscale on the uburoom host and on every viewer's device, invite viewers to your tailnet (admin console → Users), and turn on HTTPS certificates in DNS settings.
2. Use the same `config.yaml` settings as above (`listen: 'http-proxy'`, `host: '127.0.0.1'`, `public_url: 'https://media.tail1234.ts.net'`, `trusted_proxies: ['127.0.0.1', '::1']`, `trusted_proxy_header: 'x-forwarded-for'`).
3. On the host run `tailscale serve --bg --https=443 http://127.0.0.1:5756` (do not run `tailscale funnel`).
4. Verify from a device on the tailnet: `https://media.tail1234.ts.net/health`, then `/watch`. A device without Tailscale will not be able to connect.

## Route 3: Your own domain and Caddy

1. Point `watch.example.com` at your public IP (an A record) and forward TCP 80 and 443 from the router to the Caddy machine. If your ISP gives you no public IPv4 address (CGNAT), use Cloudflare Tunnel or Tailscale instead.
2. In the Compose file from [docker.md](docker.md), change uburoom to `expose` only, set `server.listen: 'http-proxy'`, and put both services on a fixed-subnet network as in Route 1.
3. `Caddyfile`:

   ```caddy
   watch.example.com {
       reverse_proxy uburoom:5756
   }
   ```

   Caddy gets a trusted certificate by itself, sends `X-Forwarded-For` and `X-Forwarded-Proto`, and passes WebSockets without extra settings. Set `trusted_proxy_header: 'x-forwarded-for'` and `trusted_proxies` to the Compose subnet.
4. `docker compose up -d`, then check `https://watch.example.com/health` from outside your network.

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
