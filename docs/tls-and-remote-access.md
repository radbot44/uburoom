# TLS and remote access

For working configurations, see [Remote access](remote-access.md) and [Caddy in Docker](docker.md#optional-caddy-reverse-proxy-recipe). This reference covers the listener and proxy checks approved on 2026-11-21.

## Decisions

### T1. Allow plain HTTP only for a trusted local proxy

The default `server.listen: 'https'` requires a working certificate and private key. A missing file stops startup. With `server.listen: 'http-proxy'`, a trusted reverse proxy or tunnel handles HTTPS for viewers. Only its private connection to uburoom uses HTTP. uburoom ignores `server.tls_cert` and `server.tls_key` in this mode. Doctor warns if they are set.

### T2. Who may connect in `http-proxy` mode

- `server.trusted_proxies` must list at least one proxy address or CIDR. uburoom drops connections from other remote peers before reading a request. An unlisted loopback peer may only request `GET /health`.
- Bind to loopback for a proxy on the same host. Inside Docker, use `0.0.0.0` and a dedicated network with `expose`. For a proxy running on the Docker host, publish on host loopback only. Traffic on a published port can appear to come from the bridge gateway, so avoid broad trusted ranges.
- Choose `server.trusted_proxy_header` to match your proxy. The [client address resolver](../server/client-address.js) uses forwarding headers only from trusted peers. The resulting address affects rate limits and LAN delivery.

### T3. Require proof the browser used HTTPS

The proxy must send `X-Forwarded-Proto: https` and forward WebSocket upgrades on `/watch-socket`. Except for `GET /health`, a missing or incorrect scheme returns HTTP 421, including during a WebSocket upgrade. Check the [request guard](../server/http/server.js) and [proxy tests](../tests/http-proxy.test.js).

### T4. `public_url` stays HTTPS and required

Set `server.public_url` to the exact HTTPS origin viewers open, including any nonstandard port. The [configuration validator](../server/config.js) enforces HTTPS in both modes. Doctor warns about a loopback public address behind a proxy.

### T5. What stays forbidden

The running app has no plain HTTP browser mode, even on the LAN. Session cookies stay `Secure`. The separate [setup listener](first-run-setup.md#transport-during-setup-d2) uses HTTP only on loopback.

### T6. Docker and the health check

The [Docker health check](../Dockerfile) calls `GET /health` on container loopback using the configured port and listener. Before setup has written a config, it uses HTTPS on port 5756. A healthy container can still be waiting for setup. Test the public address and playback separately.

### T7. Setup wizard

Open setup locally. Choose **The internet** to configure Tailscale, Cloudflare Tunnel, Caddy / proxy or Direct HTTPS. The proxy routes set `http-proxy` and check the public address after setup. [Network choices](first-run-setup.md#5-where-will-people-watch)

### Direct LAN access (`server.lan_url`)

For direct HTTPS, `auto` uses detected private addresses, the hostname and loopback on `server.port` for local peers. Docker or a local reverse proxy can use an explicit HTTPS origin. With `http-proxy`, a trusted proxy must also serve that LAN origin. Discord and Plex sign-in return through `server.public_url` using a one-time ticket bound to the LAN browser. [LAN configuration and sign-in](remote-access.md#direct-lan-access-alongside-remote-access-optional)
