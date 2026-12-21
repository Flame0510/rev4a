# CONNECT.md — Getting Started with Rev4a

> **Last updated:** 2026-12-10

**1.29.0:** Choose guarded presets on the **Remote access** page of the dashboard (`/remote-access`, guide: [rev4a.app](https://rev4a.app/en/docs/remote-access)) or in the Access step of the first run; Save & Restart works under systemd and under `rev4a serve` (a direct `next dev` asks for a manual restart).

> A monitoring dashboard for AI agent systems — tracks sessions, costs, agent hierarchy, workspace files, and event streams.

## Deploy on a VPS

Follow this section top to bottom on a fresh Ubuntu VPS. This npm install path was
verified on Ubuntu 24.04.5 x86-64. Commands use `sudo` and work from a sudo-enabled
account or as root. Rev4a runs as root in this guide: `~/.config/rev4a` means
`/root/.config/rev4a`, including when you start it with `sudo`.

### Prerequisites

| Dependency | Minimum | Notes |
|---|---|---|
| Linux | Ubuntu 20.04+ / Debian 11+ | This guide was verified on Ubuntu 24.04.5 x86-64. For a Mac, see [Run on macOS](#run-on-macos-personal-use) |
| Node.js | 22 | Install first; Rev4a does not install Node.js |
| npm | 10+ | Comes with Node.js |
| Build tools | `make`, `g++`, `python3` | Native modules (`better-sqlite3`, `node-pty`) compile on Linux. Install `build-essential` on Debian/Ubuntu; Ubuntu 24.04 already includes `python3` |
| Docker | 24+ | Required for agent containers. See [Start Rev4a](#start-rev4a) for auto-install conditions |
| RAM | 2 GB | 4 GB recommended |
| Disk | 5 GB free | 10 GB recommended for agents |

### Install Node.js, build tools, and Rev4a

```bash
sudo apt-get update \
  && sudo apt-get install -y curl build-essential \
  && curl -fsSL https://deb.nodesource.com/setup_22.x -o /tmp/nodesource_setup.sh \
  && sudo bash /tmp/nodesource_setup.sh \
  && sudo apt-get install -y nodejs \
  && sudo npm i -g rev4a
```

Each step runs only if the previous one succeeded: if the block stops, fix the error it
printed before going on.

The `rev4a` package installs the `rev4a` command. Installation compiles the native
modules and builds the dashboard through the postinstall hook. Wait for installation to finish before starting Rev4a.

### Start Rev4a

```bash
sudo rev4a serve
```

On first run, Rev4a creates `/root/.config/rev4a/.env` with secrets. It installs
Docker with `get.docker.com` only when run as root on Debian, Ubuntu, or a derivative
and it finds neither Docker nor Podman. Set `REV4A_DOCKER_AUTO_INSTALL=0` in the
process environment to skip auto-install (for systemd, use an `Environment=` line).
When Docker is ready, Rev4a creates `rev4a-network` and pulls the agent image if
needed. Wait until it listens on port 3740 and prints:

```text
[SETUP] XXXX-XXXX-XXXX-XXXX — open the dashboard and enter this code
```

`rev4a serve` starts the dashboard, session daemon, and terminal server as a single
foreground process group. **Ctrl+C** cleanly stops all three. Keep this terminal
open while completing setup.

### Plain HTTP or HTTPS

HTTPS through a reverse proxy is recommended. Plain HTTP by IP works with no extra setting: the
session cookie follows the scheme your browser uses. On plain HTTP, the **Open** buttons on agents warn
first, because the agent's port receives your Rev4a session too; use an SSH tunnel or HTTPS.
Use one address consistently: after an HTTPS login or silent cookie upgrade, the Secure cookie prevents a later plain-HTTP login on the same host (even on port 3740) until it expires, up to 7 days; log out over HTTPS to clear it.

### Behind a reverse proxy or Tailscale

By default the panel (3740) and every agent's ports (from 3700 up, 10 per agent, skipping 3740) listen on all interfaces, and Docker
bypasses `ufw`, so on a VPS they are reachable from the internet. To close them, add to
`/root/.config/rev4a/.env`:

```
REV4A_LISTEN=local
REV4A_AGENT_PORTS_LISTEN=local
REV4A_TRUSTED_PROXIES=127.0.0.1,::1
```

then `sudo systemctl restart rev4a` and Recreate each agent in the dashboard (Recreate, Update and Edit all
apply the agent setting; running agents keep their old ports until then). The panel keeps answering on 127.0.0.1, ::1 and the Docker gateway address (agents
reach their model there). A reverse proxy on the host targets `127.0.0.1:3740`; Traefik or nginx in
Docker target `host.docker.internal:3740` with `extra_hosts: host.docker.internal:host-gateway`; Tailscale:
`tailscale serve --bg 3740`. The agents' **Open** buttons then show the SSH tunnel steps when the
dashboard is not on the server itself. With `ufw` on and the proxy in a container, allow the Docker bridge to
reach 3740 (`ufw allow from 172.17.0.0/16 to any port 3740`). Rolling back to 1.27.x ignores `REV4A_LISTEN` and
opens 3740 on every interface again.
On Linux, hosts on the same network segment could route to the Docker bridge gateway even in local mode; firewall port 3740 on the public interface.

### Caddy Domain mode (1.30.0)

1. Point DNS for `rev4a.example.com` and `*.rev4a.example.com` at the Rev4a host. Allow public HTTP and HTTPS on ports 80 and 443.
2. On the Linux host, preview and apply root setup. The **Domain mode** section on **Remote access**
   provides commands with the running dashboard port and any custom `REV4A_DATA_DIR`, `REV4A_CADDY_MAIN` and `REV4A_CADDY_FILE`.
   Setup reads omitted port and Caddyfile settings from the selected data directory's `.env`, with a default dashboard port of 3740.
   If Caddy is already installed, `GET /config/admin` on its local admin endpoint must return a JSON object or `null`.
   When Caddy reports that it cannot read the admin section because no config is loaded, setup accepts a `null` root config.
   Setup and `--dry-run` check this before editing the configuration. Setup checks again under the lock and refuses
   if the main Caddyfile changes during that check. Setup reloads the verified address explicitly, including on
   rollback, and reloads even if only the Domain settings changed. Local TCP and Unix sockets are supported.
   A TCP port range must name one port. Use an unscoped IPv6 address and unset an empty `CADDY_ADMIN` if the
   Caddyfile supplies no admin address. The official apt package starts Caddy on a fresh install.

   ```bash
   sudo PORT=3740 rev4a domain setup rev4a.example.com --dry-run
   sudo PORT=3740 rev4a domain setup rev4a.example.com
   ```

3. Restart Rev4a (`sudo systemctl restart rev4a` on a systemd install), then Recreate running agents so Docker republishes their ports on loopback.
   For a stopped agent with wide bindings, choose **Move and start** when you next start it.
4. Open the dashboard at `https://rev4a.example.com`. For an agent named Atlas, use `https://atlas.rev4a.example.com` for its Control UI and
   `https://atlas-3001.rev4a.example.com` for its published container port 3001. Control UI uses the existing OpenClaw token and device pairing.
   Dev ports require sign-in unless you switch them to public in the agent's **Ports** section.
   Sign in as `rev4a` with the password in `<REV4A_DATA_DIR>/domain-auth.json`. This is a private file (0600).

Setup installs Caddy from its official apt repository if needed, backs up the main Caddyfile, comments out an existing dashboard site,
and adds the Rev4a import and the global certificate permission callback. Setup and Caddy sync require `flock` from util-linux.
Rev4a must be able to write the generated file and reload
the system Caddy instance. Caddy must be able to read the import. If you override the main file path, configure the service to use that file as well.
Routes are added for running, unpaused agents with active port bindings. The dashboard requests a sync after lifecycle
operations, and the daemon checks changes made outside the dashboard every five minutes. Rev4a reserves ports from
the managed file, including a candidate whose reload remains unconfirmed. If setup reports an unconfirmed rollback, follow
the printed manual reload or import removal instructions. Setup keeps the Domain settings so Rev4a can track the candidate's ports.
It withdraws the Domain settings from `.env` only if the verified admin endpoint refuses the connection (on every address family the host can use; a disabled IPv6 does not count) or its Unix socket is missing. A timeout or any HTTP answer keeps them.
If setup only changes Domain settings, it restores them on a reload failure even if Caddy is still unavailable on retry.
The local listen settings take effect after the restart and each agent rebuild. During the transition, original wildcard publishes still accept direct connections.
If the dashboard starts in local Domain mode and Caddy's admin API is unreachable, the dashboard logs a warning.
Start Caddy (`sudo systemctl enable --now caddy`), or remove `REV4A_DOMAIN`, `REV4A_LISTEN` and
`REV4A_AGENT_PORTS_LISTEN` from `<REV4A_DATA_DIR>/.env` and restart Rev4a to go back to Direct access.

**Rollback or disable Domain mode:** Rolling back to 1.29.0 leaves Caddy serving the last imported file. To restore your earlier
configuration, remove the Rev4a import (or exclude its file from an existing import glob) and undo the Rev4a ask change and
dashboard adoption in the main Caddyfile, or restore the
timestamped backup if it contains all the settings you want to keep. Validate and reload the main Caddyfile, clear `REV4A_DOMAIN`
in its configured environment, and restart Rev4a. Review the two local listen settings before changing how you connect.
Agents keep their existing Docker bindings until rebuilt.

### Open the dashboard and complete setup

Open `http://<server>:3740` in your browser, replacing `<server>` with your VPS IP,
or use your HTTPS dashboard address. Enter the **Setup code** printed by the current
`rev4a serve`, choose your dashboard password, and complete the wizard. The code
changes on every restart until a password exists; use the latest code. Configured
installs do not require a setup code.

For a custom port, stop the foreground process with **Ctrl+C**, then use either:

```bash
# Custom port:
sudo rev4a serve --port 8080

# Or via env:
sudo env PORT=8080 rev4a serve
```

### Run it as a service (systemd)

After setup, press **Ctrl+C** to stop any `rev4a serve` started by hand before
enabling the service, so two instances do not compete for the same port.
Confirm the binary path:

```bash
command -v rev4a
```

With the NodeSource install above it is `/usr/bin/rev4a`. If yours differs, use the
path printed by that command in `ExecStart` below. Write the full unit:

```bash
sudo tee /etc/systemd/system/rev4a.service > /dev/null <<'EOF'
[Unit]
Description=Rev4a Dashboard
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=/root/.config/rev4a
EnvironmentFile=/root/.config/rev4a/.env
ExecStart=/usr/bin/rev4a serve
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now rev4a
sudo systemctl status rev4a --no-pager
```

The service starts now and at boot. It runs all three internal processes under
`rev4a.service`. To follow logs (press **Ctrl+C** to leave the log viewer):

```bash
sudo journalctl -u rev4a -f
```

If setup has not been completed, find the current `[SETUP]` code in these logs.
After changing `/root/.config/rev4a/.env`, restart the service:

```bash
sudo systemctl restart rev4a
```

For a custom service port, change `ExecStart` to `/usr/bin/rev4a serve --port 8080`,
then run `sudo systemctl daemon-reload` and `sudo systemctl restart rev4a`.

## Run on macOS (personal use)

Rev4a runs on a Mac (Apple Silicon or Intel) with Docker Desktop, for personal or local
use: your own agents on your own machine. For an always-on fleet reachable from other
devices, use a Linux VPS (above). Differences from the VPS guide:

- **No sudo.** Install and start Rev4a as your own user. Its data lives in
  `~/.config/rev4a` in your home folder, and Docker Desktop's socket
  (`~/.docker/run/docker.sock`) belongs to you. Started with sudo, Rev4a would keep its data
  in `/var/root/.config/rev4a` and usually could not reach Docker; `rev4a serve` prints a
  warning when it runs as root on macOS.
- **Node.js from Homebrew or nvm.** `npm i -g` must work without sudo, so that the
  dashboard's update banner can install new versions too. The installer from nodejs.org
  puts global packages in a folder only root can write; use Homebrew or nvm instead.
- **Docker Desktop, installed by you.** Rev4a installs Docker on its own only on Debian or
  Ubuntu. Install [Docker Desktop](https://docs.docker.com/desktop/setup/install/mac-install/)
  and start it before Rev4a. Agents share the memory of Docker Desktop's virtual machine
  (Settings → Resources), not the Mac's total memory.
- **No service.** There is no systemd: run `rev4a serve` in a terminal and keep it open
  (or in tmux). When the Mac sleeps, Rev4a and the agents pause with it.
- **Keep it on this computer.** By default the dashboard (3740) and the agents' ports
  (from 3700 up) listen on every interface, so other devices on the same Wi-Fi can reach them.
  On a laptop, set `REV4A_LISTEN=local` and `REV4A_AGENT_PORTS_LISTEN=local` in
  `~/.config/rev4a/.env`, restart Rev4a, then Recreate each existing agent (Recreate, Update
  and Edit apply the setting; until then an agent keeps its old ports).
- **Not on macOS:** Caddy Domain mode (`rev4a domain setup` requires Linux) and Docker
  auto-install.

```bash
# Node.js 22 with Homebrew (https://brew.sh), then Rev4a — no sudo
brew install node@22
echo 'export PATH="$(brew --prefix node@22)/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc
npm i -g rev4a

# Start Docker Desktop, then:
rev4a serve
```

If npm reports a compile error for `better-sqlite3` or `node-pty`, install Apple's
command-line tools with `xcode-select --install` and run `npm i -g rev4a` again.

Open `http://localhost:3740`, enter the `[SETUP]` code printed in the terminal and complete
the wizard. Updates from the dashboard banner and `rev4a update` work as on Linux. The
backup scripts in [Backup & Restore](#backup--restore) run without sudo; archives go to
`~/rev4a-backups/`, and you stop `rev4a serve` yourself (Ctrl+C) before a restore.

## Configuration

Rev4a reads environment variables from `~/.config/rev4a/.env`
(`/root/.config/rev4a/.env` for the VPS guide above). Key variables:

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3740` | Dashboard HTTP port |
| `REV4A_DB` | `~/.config/rev4a/data/events.db` | SQLite database path (the data directory follows `REV4A_DATA_DIR`) |
| `REV4A_TOKEN` | — | Auth token for API access (required) |
| `REV4A_PASSWORD` | — | Password for dashboard login |
| `REV4A_JWT_SECRET` | — | JWT signing secret (auto-generated) |
| `REV4A_LISTEN` | `all` | Where the panel listens: `all`, `local` or one IP (restart Rev4a) |
| `REV4A_AGENT_PORTS_LISTEN` | unset (keep current) | Where agents' ports listen: `all`, `local` or one IP (applies at create, Recreate, Update or Edit; unset keeps each agent's address, new agents use every interface; `all` moves agents back to every interface) |
| `REV4A_DOMAIN` | unset | Dashboard hostname for Caddy Domain mode |
| `REV4A_CADDY_FILE` | `/etc/caddy/rev4a.caddy` | Generated Caddy import |
| `REV4A_CADDY_MAIN` | `/etc/caddy/Caddyfile` | Main Caddyfile used for setup, validation and reload |

Saving in Config, applying an access preset and setting the first password replace `.env` with a new file, so
the folder that holds it (for a linked `.env`, the folder of the file it points to) must be writable by the user
Rev4a runs as. In a container, mount the folder, not `.env` alone. The root install above needs nothing.

Set them inline or via `.env`:

```bash
sudo env PORT=3740 rev4a serve
```

## Running for Development

Contributors use the [git-clone development setup in README.md](./README.md#development).
From that checkout:

```bash
npm run dev          # Next.js dev server on port 3720
```

## Backup & Restore

The scripts ship with the global npm package. Run them as root for the VPS install:

```bash
# Archive Rev4a's data directory (.env, data/, shared/) into /root/rev4a-backups/
sudo bash "$(npm root -g)/rev4a/scripts/backup.sh"

# Restore it (the current state is archived first; rev4a.service is stopped if running,
# any other running `rev4a serve` must be stopped first)
# Replace the archive path with the backup you want to restore:
sudo bash "$(npm root -g)/rev4a/scripts/restore.sh" /root/rev4a-backups/rev4a-backup-20260926-120000.tar.gz
```

Run them as the user Rev4a runs as (root on a typical server install). The archive holds
every secret in plain text: keep a copy off the machine. Agent volumes are not included —
the dashboard's cold backups cover them. Details: `docs/dev/DATABASE.md` § Backup.

## Architecture

Rev4a runs three processes under the hood:

1. **Dashboard** (`server.js`) — Next.js (UI and API routes) plus the terminal's WebSocket, on port 3740
2. **Daemon** (`daemon.js`) — reads every running agent's sessions from its container (every 30 s while something runs, 60 s idle), writes to SQLite, collects system metrics
3. **Terminal WebSocket** (`terminal-ws-server.js`) — PTY terminal access to containers (127.0.0.1:3741, reached through the dashboard's own port — no reverse proxy needed)

`rev4a serve` manages all three as a single process group. On Ctrl+C or SIGTERM, all children are cleanly stopped. The daemon asks each running agent container for its sessions through the container's own Gateway; it does not read the host's `openclaw`. With no agent running, the dashboard still works (you'll see an empty state).

## Lineage

Rev4a reads each agent's sessions from its own container (OpenClaw's `sessions.list`), so sub-agent
links and cron runs appear on the Lineage page without any agent doing anything. There is nothing to
register by hand (the old `lineage.js` utility and `POST /api/lineage` are gone).

## Troubleshooting

| Problem | Likely cause | Solution |
|---|---|---|
| Port in use | Another process on PORT | Change `PORT` env var |
| Blank dashboard | Daemon stopped | Restart `rev4a serve` |
| Auth 401 | Wrong token | Check `REV4A_TOKEN` |
| `gyp ERR! stack Error: not found: make` / node-gyp build failure | Missing build tools for `better-sqlite3` or `node-pty` | Run `sudo apt-get install -y build-essential`, then retry `sudo npm i -g rev4a` |
