# First-run setup

After [installation](../README.md#install), follow the [wizard steps](#wizard-steps) to create a private `config.yaml` and a server operator account. A local account works without Plex or Discord.

**Moving an installation?** [Restore your backup](upgrading.md#restore-on-another-computer) before creating an account. If the setup link opens **Your account**, choose **Back → Restore from a backup**.

## Lifecycle

Setup runs only when the selected config file is missing. An unreadable or invalid file stops startup. If an existing installation opens setup unexpectedly, stop and check its config path and mounts. Keep the original database, key and configuration together.

## Where the config lives (D4)

| Installation | Config path |
| --- | --- |
| Windows installer or portable package | `config/config.yaml` inside the installation |
| Docker | `/config/config.yaml` in a writable directory mount. Keep the separate `/var/lib/uburoom` mount for the key. |
| Source | `config.yaml` beside the code, or the file selected with `--config` |

Relative paths resolve beside the selected file. Mount the whole config directory so Server settings can replace the file on save.

## Transport during setup (D2)

- The default setup listener uses loopback HTTP at `http://localhost:5756/setup`.
- `--setup-host 0.0.0.0` makes setup reachable beyond loopback and enables HTTPS with a temporary self-signed certificate held in memory. Docker uses this mode. Only proceed through a warning at your expected local setup address.
- `--setup-port` changes the listening port. `--setup-origin https://localhost:6756` changes the advertised link for a mapped port. The scheme must match the listener. Use `localhost` or a literal IP address. Open the wizard locally even when a public proxy will serve the finished app.

## Security of setup mode

Keep the console link, logs and code private. Anyone who can read the code can begin setup. The server stores a hash of the 128-bit code and rotates it on restart or after ten wrong attempts. A successful exchange starts one 30-minute session and replaces any previous session. Its cookie is `HttpOnly` and `SameSite=Strict`, with `Secure` on HTTPS. Changes require the setup page's own origin. Setup cannot overwrite an existing config.

## Wizard steps

### 1. Setup code

Open the printed link. The browser removes the code from the address bar and submits it automatically. To enter the code manually, open the [local setup address](#transport-during-setup-d2), type the code and choose **Continue**. Under Compose, find the link and code with `docker compose logs uburoom`.

### 2. Your account

Create a local account with a password of at least 10 characters, or sign in with Plex. A Plex operator must let members of at least one of their Plex sources join in step 4. A local operator can still share Plex media.

![Your account offers Sign in with Plex and Create a local account.](images/setup-account.webp)

### 3. Media sources

Add at least one [media source](self-hosting.md#managing-sources-in-server-settings). Choose Plex, Jellyfin, a folder on the host, YouTube or Uploads. For Docker, mount any media folders first. A Plex account only needs access to the selected server. For Jellyfin, sign in once as an administrator, then choose the user whose libraries to share.

![The Media sources screen offers Plex, Jellyfin, a folder, YouTube, and Uploads and web links.](images/setup-sources.webp)

Select the Plex and Jellyfin libraries to offer. Saving an explicit selection leaves new libraries off until you add them. **Everyone you admit can watch every shared library across sources.**

### 4. Who can get in

These are the wizard defaults. Hand-written YAML has its own [defaults](../config.example.yaml).

| Entry rule | Initially enabled |
| --- | --- |
| Members of each added Plex or Jellyfin server | Yes |
| Local accounts | Yes |
| Room guests with an invite | Yes |
| Anyone with the server password (at least 8 characters) | No |
| Members of eligible Discord servers | No |

One matching rule is enough. Keep the operator’s sign-in method enabled. Room guests stay in their invited room. Direct file sharing is on by default and can be changed later under **Server settings → Rooms**.

![A local operator keeps local accounts and Guests with a room invite enabled. Direct file sharing is a separate switch.](images/setup-access.webp)

For Discord, enter the application ID, client secret and bot token. Setup verifies them and records the application or team owner. Uncheck servers to exclude them. Setup warns about servers with more than 500 members. [Discord configuration](self-hosting.md#discord-optional)

### 5. Where will people watch?

- **This computer only** gives you a local address. On Docker, publish only on host loopback to restrict access to this computer.
- **My home network** uses a LAN address. In Docker, open setup at the host's LAN IP and published port first. The container port stays fixed. Outside Docker, this choice enables automatic LAN origins.
- **The internet** defaults to Tailscale. You can also select Cloudflare Tunnel, Caddy / proxy or Direct HTTPS. Use your public HTTPS origin and follow the [remote access guide](remote-access.md) for the chosen route.

![The internet selected with Tailscale, the detected address and the button to enable Funnel.](images/setup-network.webp)

The example uses **The internet**. If everyone is at home, choose **My home network** and skip Funnel.

### 6. Check and finish

Review **Who can watch what**. Use **Edit libraries** and **Back to review** to adjust the selection. Check the final OAuth redirect in the Discord Developer Portal if you enabled Discord.

Setup checks the port, source connections and tools, certificate, storage and key. With direct HTTPS, the installation's certificate and key go in `data/certs/`. With a proxy, the proxy handles HTTPS. Resolve any failures before choosing **Finish setup**. Finish validates the configuration again, provisions the account and starts the app in the same process.

On a slower computer, these steps can take a few minutes. Leave uburoom running. If the browser loses contact after you click **Finish setup**, open the address shown by the running server and sign in with the account you chose.

#### If Finish is interrupted

If the key folder is inaccessible or the first account cannot be saved, check free space and permissions, then retry **Finish setup**. The wizard stays open with your choices. If the server stopped before it wrote `config.yaml`, start it again and use the new setup code. Keep the original credential key.

For a local operator, Finish saves and checks the account in a private `data/.uburoom-setup-<operator UUID>` folder before writing the config. If the server stops after writing the config, restart it normally. It uses that operator UUID to finish placing the database at `data/accounts.sqlite`. Keep the setup folder, config and key together until startup succeeds. Setup never replaces an existing account database.

<a name="7-ready-already-signed-in"></a>

### Open uburoom and finish signing in

Choose **Open uburoom** to finish signing in. The link carries a single-use ticket in `/auth/setup#ticket=…` for two minutes. If it expires, sign in normally. A restored server uses its existing accounts.

With a proxy, the browser checks `/setup-readiness` at the public address. Check forwarding and use **Retry connection** if needed. A successful check only confirms that this browser reached the app. Verify a room link and playback from the network your viewers will use.

A new installation opens **Main room**. Use **Invite** for room guests. With guests off, **Copy link** copies the server address for members. Keep the operator’s setup link private.

## Approved decisions (2026-11-20)

D1 covers missing-config startup, D2 the setup listener, D3 operator proof, D4 config location, D6 in-process startup and D8 the console link. The revised design allows local operators (D3), drops the shared Plex fallback question (D5) and accepts a Plex account with access to the server (D7).

## Implementation notes (2026-11-21)

The original acceptance goal was to connect Plex and reach a room in under ten minutes without editing YAML, copying a token or generating a certificate by hand. The owner accepted the wizard and retained the source checkout's config location, withdrawing D4's proposed per-user default. The handoff uses a fragment ticket so the browser can handle the new HTTPS certificate before submitting it. See [setup](../server/setup/index.js), [handoff](../server/http/setup-handoff.js), [wizard behavior](ui-administration.md#first-run-setup) and [setup tests](../tests/setup.test.js).
