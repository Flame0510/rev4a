# REV4A — Multi-Agent Dashboard for OpenClaw

[![npm](https://img.shields.io/npm/v/rev4a)](https://www.npmjs.com/package/rev4a)
[![CI](https://github.com/Flame0510/rev4a/actions/workflows/ci.yml/badge.svg)](https://github.com/Flame0510/rev4a/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

> **Last updated:** 2026-12-11

> **A self-hosted control plane for your OpenClaw agent fleet.**
> Each agent in its own Docker container; providers, credentials, costs and
> maintenance in one dashboard. Zero external databases. Only Node.js + Docker.

**Website:** [rev4a.app](https://rev4a.app) · **npm:** [`rev4a`](https://www.npmjs.com/package/rev4a)

```bash
sudo npm i -g rev4a   # on a Debian/Ubuntu VPS with Node.js 22 and build tools
sudo rev4a serve      # dashboard on port 3740
```

On a Mac, for personal use: the same two commands **without sudo**, with Docker Desktop
running ([Run on macOS](./CONNECT.md#run-on-macos-personal-use)).

The full steps, prerequisites included, are in [Quick Start](#quick-start).

## Screenshots

<!-- Taken on an instance with made-up agents and accounts. The files live in .github/screenshots,
     outside the npm package; absolute URLs so they also render on npmjs.com. Retake them at a
     minor release when the UI has changed visibly. -->

![Dashboard: system health, machine load, spend and subscription usage](https://raw.githubusercontent.com/Flame0510/rev4a/main/.github/screenshots/dashboard.png)

| Agents | Gateway |
|---|---|
| ![Agents: search, filters, pinned agents and each agent with its image, ports, model and pending updates](https://raw.githubusercontent.com/Flame0510/rev4a/main/.github/screenshots/agents.png) | ![Gateway: provider keys and the models each agent can use, with prices](https://raw.githubusercontent.com/Flame0510/rev4a/main/.github/screenshots/gateway.png) |

---

## ✨ Features

- **Multi-container agent management** — Create, monitor, and manage OpenClaw agents in isolated Docker containers from a single UI
- **Agent creation wizard** — Start from the custom template (or one you add to `agent-templates/`), choose an offered model or set one up after deployment
- **Provider sync** — Add API keys once, push them to all agent containers with one click
- **Model configuration** — Change the primary model and fallbacks per agent, from the detail panel on the Agents page. Providers: OpenAI, Anthropic, Google, DeepSeek, Groq, Kimi, GLM, Qwen, plus OpenRouter as an aggregator.
- **Model details** — Every model row opens a modal with its description, price and provider, architecture and parameter count (mixture of experts, context, vision encoder, precision, weights on disk), reasoning modes, capabilities, benchmarks with sources and licence. Numbers come from the model card on Hugging Face plus curated entries that cite a source; nothing is estimated
- **Shared gateway token** — One token to rule all agents. Manage from the dashboard, sync to all containers
- **Live event stream** — Real-time session lineage, agent spawning, cost reporting
- **Workspace browser** — Browse, preview and edit agent files live from the dashboard (Markdown, highlighted code, JSON, CSV tables, PDF, images, audio and video)
- **Provider proxy** — OpenAI-compatible chat completions proxy that routes through a shared key vault
- **System health** — runtime sessions, daemon heartbeat and failed runs, cron jobs and what the agents spent today, with recommendations
- **System** — the host machine's CPU, memory, swap and storage, now and over 1h / 24h / 7d / 30d (sampled every 30 s, kept 30 days); what each agent and container consumes (CPU, memory, storage, processes — charts per container) and what Docker holds on disk; recent alerts for the machine and its containers, plus spend and loop alarms (a session past its model's context window, a day of spend far above the agent's usual day, a failing retry loop, money leaving a provider account that Rev4a did not meter; alarms only, snoozable)
- **Memory limit per agent** — optional, never imposed: set it for an agent in its RESOURCES section (applied live), when creating one, or as a default that only prefills new agents on the Configuration page. Usage is shown against it, an out-of-memory kill appears under Recent alerts, and the System page warns when memory is high and running agents have no limit
- **CPU limit per agent** — optional: set it in the RESOURCES section (applied live) or when creating an agent, from 0.1 to the cores Docker can use; Update, Rollback, Recreate, Edit and Move and start keep it, including caps set directly in Docker.
- **Subscriptions** — connect a ChatGPT Plus or Pro (Codex) account with a device code, or a Claude Pro/Max plan with guided sign-in (Experimental). No Gateway key is needed. A new agent without a model can set up its first model from the deployment screen. The agent's MODEL section offers subscription and Rev4a proxy models and can pre-fill the previous model as a fallback. Sign-in stays inside the agent. The page shows account usage limits, reset times and pace, with a compact summary on the dashboard.
- **Costs** — what each agent spent, priced by its own OpenClaw with the prices Rev4a syncs (cache rates included, DeepSeek off-peak applied): by day, agent, model and session, with the calls that could not be priced
- **Per-agent metering at the proxy** — every call through the Rev4a provider proxy is counted per agent with the provider's own token counts and the price in force at that moment; the Costs page sets it next to what each agent recorded and marks an agent the proxy saw clearly more of
- **Update screen** — while Rev4a updates itself, every open tab shows the phase and the log, and the server refuses changes (reads and the agents' proxy keep working) until the new version answers
- **PWA-ready** — Install on phone for mobile monitoring

---

## Quick Start

On an Ubuntu VPS, install Node.js 22 and the build tools first. Rev4a does not install
Node.js. These commands run Rev4a as root, with its data in `/root/.config/rev4a`.
Use `sudo` from a sudo-enabled account or as root.

```bash
# Node.js 22, build tools and the current npm package (it provides the rev4a command).
# Each step runs only if the previous one succeeded.
sudo apt-get update \
  && sudo apt-get install -y curl build-essential \
  && curl -fsSL https://deb.nodesource.com/setup_22.x -o /tmp/nodesource_setup.sh \
  && sudo bash /tmp/nodesource_setup.sh \
  && sudo apt-get install -y nodejs \
  && sudo npm i -g rev4a

# Then, once the install above finished without errors, start everything:
sudo rev4a serve
```

The npm install compiles native modules and builds the dashboard. On first start,
`rev4a serve` creates `/root/.config/rev4a/.env` and starts all services. It installs
Docker with `get.docker.com` only when run as root on Debian, Ubuntu, or a derivative
and it finds neither Docker nor Podman. Set `REV4A_DOCKER_AUTO_INSTALL=0` in the
process environment to skip auto-install. When Docker is ready, Rev4a creates
`rev4a-network` and pulls the agent image if needed.
Wait for the dashboard to listen on port 3740 and the `[SETUP]` code to appear.

**Plain HTTP or HTTPS:** HTTPS through a reverse proxy is recommended. Plain HTTP by IP works
with no extra setting (the session cookie follows the scheme your browser uses); the agents'
**Open** buttons then warn first and offer an SSH tunnel.
Use one address consistently: after an HTTPS login or silent cookie upgrade, the Secure cookie prevents a later plain-HTTP login on the same host (even on port 3740) until it expires, up to 7 days; log out over HTTPS to clear it.

Open `http://<server>:3740` (replace `<server>` with your VPS IP), or your HTTPS
dashboard address. Enter the **Setup code** printed by the current `rev4a serve`,
choose your dashboard password, and complete the wizard. The code changes on each
start until a password exists; configured installs do not print or require it.

Connect your ChatGPT or Claude subscription to an agent, or add an API key in the
Gateway. From **Agents → New**, deploy an agent, then use **Set up the model** if
the wizard had no model to offer.

Then [run it as a service](./CONNECT.md#run-it-as-a-service-systemd) so it starts on
boot. [CONNECT.md](./CONNECT.md#deploy-on-a-vps) has the full VPS guide, including
the systemd unit and logs.

```bash
# Custom port:
sudo rev4a serve --port 8080

# Or via the environment:
sudo env PORT=8080 rev4a serve
```

**On a Mac** (personal use, with Docker Desktop): install Node.js 22 with Homebrew or nvm, then
run `npm i -g rev4a` and `rev4a serve` **without sudo**, and open `http://localhost:3740`.
[CONNECT.md → Run on macOS](./CONNECT.md#run-on-macos-personal-use) lists what differs from a VPS
(no service, Docker Desktop's memory, keeping the ports on this computer).

> **Production install:** see `CONNECT.md` for systemd deployment on a VPS.
>
> **Container deploy:** on hold. The root `Dockerfile` (dashboard packaging using
> the host Docker socket, with agent containers as siblings) is experimental, not currently built or published —
> see the file for details. Use the npm install in [Quick Start](#quick-start) above.

---

## Prerequisites

| Dependency | Minimum | Notes |
|---|---|---|
| Node.js | 22 | Required for the dashboard server |
| Build tools | `make`, `g++`, `python3` | Native modules (`better-sqlite3`, `node-pty`) compile on Linux. Install `build-essential` on Debian/Ubuntu; Ubuntu 24.04 already includes `python3`. On macOS, `xcode-select --install` if npm reports a compile error |
| Docker | 24+ | Required for creating agent containers. See [Quick Start](#quick-start) for auto-install conditions; on macOS, Docker Desktop |
| npm | 10+ | Comes with Node.js |

**That's it.** No PostgreSQL, no Redis, no external services.

---

## Development

Contributors can work from a git clone after installing the prerequisites above:

```bash
git clone https://github.com/Flame0510/rev4a.git
cd rev4a
npm install
npm run dev
```

The development server uses port 3720. Direct Next.js starts (`npm run dev`) print
the setup code in that terminal on the first setup request.

---

## Environment Variables

`rev4a serve` generates `~/.config/rev4a/.env` on first run with the secrets
already filled in — you normally never set these by hand. See
[.env.example](./.env.example) for the full reference.

| Variable | Default | Required | Description |
|---|---|---|---|
| `PORT` | `3740` | No | Dashboard HTTP port |
| `TERMINAL_WS_PORT` | `3741` | No | Loopback port of the container terminal server (the browser uses the dashboard's port) |
| `REV4A_PASSWORD` | — | Yes | Dashboard login password (set via the setup wizard) |
| `REV4A_TOKEN` | auto-generated | Yes | Bearer token for API routes and agent calls |
| `REV4A_JWT_SECRET` | auto-generated | Yes | Secret for auth cookies |
| `REV4A_API_KEY` | auto-generated | No | Legacy master key, still accepted by the Gateway provider endpoint. Agents use tokens derived from the Gateway key instead |
| `GATEWAY_TOKEN` | auto-generated | No | Shared token handed to agent containers |
| `REV4A_DATA_DIR` | `~/.config/rev4a` | No | Root of all persistent data |
| `REV4A_DB` | `<data dir>/data/events.db` | No | SQLite database path |
| `REV4A_DEV_ORIGINS` | — | No | Extra comma-separated hostnames or IPs allowed to reach `next dev` (e.g. a LAN address, without scheme or port); no effect on a production build |
| `REV4A_ALLOWED_ORIGINS` | — | No | Extra trusted browser origins for cookie-authenticated API writes when a reverse proxy rewrites `Host`. Comma-separated full origins, e.g. `https://rev4a.example.com`; no wildcards. Restart Rev4a after changing it |
| `REV4A_SKIP_POSTINSTALL_BUILD` | — | No | `1` in CI so `npm ci` skips the post-install `next build`; the workflows build as a separate step. Outside CI, a failed post-install build fails the installation. Any non-empty value skips it, `0` included |
| `REV4A_AGENT_IMAGE_REGISTRY` | `ghcr.io/flame0510/rev4a/openclaw-agent-base` | No | Registry repository agent images are pulled from, as `<repository>:<OpenClaw version>`. A `localhost` registry is reached over plain HTTP |
| `REV4A_TRUSTED_PROXIES` | — | No | Comma-separated IPs or CIDRs (e.g. `192.0.2.10`; `127.0.0.1,::1` for a proxy on the same host) of the reverse proxies whose `X-Forwarded-For` names the client for the login lock. Unset: no `X-Forwarded-For` is trusted. List the proxy's own address, pinned and not on `rev4a-network` with the agents |
| `REV4A_LISTEN` | `all` | No | Where the panel listens: `all` (every interface), `local` (127.0.0.1 and ::1, plus the Docker host-gateway address on Linux so agents reach their model; if Docker is down at start-up only loopback at first, and Rev4a adds the bridge listener by itself when Docker answers) or one IP address of this host (that address plus the `local` ones). An address this host lacks, or any other value, falls back to `local` with a log line. Read at start-up: restart Rev4a |
| `REV4A_SLOW_REQUEST_MS` | `1000` | No | Minimum API request duration in milliseconds for a warning in the server log. Use decimal digits only after trimming whitespace. Invalid values use the default. `0` disables the warning. Restart Rev4a after changing it |
| `REV4A_EVENT_LOOP_WARN_MS` | `200` | No | Minimum peak event-loop delay in milliseconds for a warning in the server log, checked every 10 seconds. Use decimal digits only after trimming whitespace. Invalid values use the default. `0` disables the warning. Restart Rev4a after changing it |
| `REV4A_AGENT_PORTS_LISTEN` | unset (keep current) | No | Where agents' published ports listen: `all` (`0.0.0.0`), `local` (`127.0.0.1`) or one IP address. Applies at create, Recreate, Update or Edit, and an explicit setting wins over the address the agent had. Unset keeps each agent's current address, including on a port edit (new agents use every interface); `all` moves agents back to every interface |
| `REV4A_DOMAIN` | unset | No | Dashboard DNS hostname for Caddy Domain mode (1.30.0). Configure it with `sudo rev4a domain setup <domain>` |
| `REV4A_CADDY_FILE` | `/etc/caddy/rev4a.caddy` | No | Rev4a-generated Caddy import for the dashboard and agent HTTPS routes |
| `REV4A_CADDY_MAIN` | `/etc/caddy/Caddyfile` | No | Main Caddyfile that imports the generated file and is passed to Caddy validate and reload |
| `REV4A_TIMEZONE` | server's own zone | No | Default dashboard time zone (IANA name, e.g. `Europe/Rome`), used only while none is saved in *Config > Time zone*; an invalid name is ignored |
| `REV4A_DOCKER_WAIT_SECONDS` | `90` | No | How long `rev4a serve` waits for the Docker daemon at start-up before starting without it. Capped at 600; `0` checks once; a negative or non-numeric value means 90. Read from the process environment, not from the `.env` file |

**Remote access:** choose guarded presets on the **Remote access** page of the dashboard (`/remote-access`, guide: [rev4a.app](https://rev4a.app/en/docs/remote-access)) or in the Access step of the first run; Save & Restart works under systemd and under `rev4a serve` (a direct `next dev` asks for a manual restart).

**Caddy Domain mode (1.30.0)** serves the dashboard and running agents’ published ports on separate HTTPS hostnames.
The Linux root setup command configures Caddy and saves local listen settings. See [Domain mode setup](./CONNECT.md#caddy-domain-mode-1300).

**Behind a reverse proxy or Tailscale (1.28.0):** by default the panel (port 3740) listens on every network
interface and every agent publishes its ports (from 3700 up, skipping 3740) on `0.0.0.0`; Docker bypasses `ufw`, so on a VPS both are
reachable from the internet. Set `REV4A_LISTEN=local`, `REV4A_AGENT_PORTS_LISTEN=local` and
`REV4A_TRUSTED_PROXIES=127.0.0.1,::1` (Config page or `.env`; the last so the login lock sees the real client behind
your proxy), restart Rev4a, and Recreate each agent (Recreate, Update and Edit all apply the agent setting): the panel then answers only on this host (plus the Docker gateway on Linux,
which agents use to reach their model)
and the agents' ports only on 127.0.0.1. A reverse proxy on the host targets
`127.0.0.1:3740`; Traefik or nginx in Docker target `host.docker.internal:3740` with
`extra_hosts: host.docker.internal:host-gateway`; Tailscale: `tailscale serve --bg 3740`. From another computer the
agents' **Open** button then shows the SSH tunnel steps instead of a link that cannot work. See
[Remote access](https://rev4a.app/en/docs/remote-access).
On Linux, hosts on the same network segment could route to the Docker bridge gateway even in local mode; firewall port 3740 on the public interface.
If the proxy runs in a container and `ufw` is on, allow the Docker bridge to reach port 3740 (for example
`ufw allow from 172.17.0.0/16 to any port 3740`).

**Rolling back to 1.27.x** ignores `REV4A_LISTEN` and opens port 3740 on every interface again; agents recreated with
`local` keep their 127.0.0.1 ports until recreated.

**Login lock:** from the 6th wrong password within an hour the dashboard locks that client address (30 s, doubling up to 15 minutes). Behind a reverse proxy, the proxy must send the real client in `X-Forwarded-For` and its address must be set in `REV4A_TRUSTED_PROXIES` (`127.0.0.1` for a proxy on the same host); without it every visitor shares one login-throttle key.

**BUG-40 update note.** Rev4a no longer rewrites an unreadable
`<REV4A_DATA_DIR>/data/provider-keys.json` (invalid JSON, invalid UTF-8, a broken
symlink): its keys are ignored until the file is fixed, a warning is logged once, and
saving or removing a key in Gateway (or in the setup wizard) answers 409 with
"provider-keys.json could not be read" instead of replacing the file. Fix its JSON rather
than deleting it: it also holds the Gateway key. Legacy `PROVIDER_*_API_KEY` env keys are
imported only into a missing file. Key saves are now written to a temporary file first and then
renamed (or, for a new file, linked) into place, so a failed write keeps the previous keys. Keys already lost to this defect cannot be restored.

**BUG-41 update note.** Disconnect for Claude reports success only when the agent is
proven signed out. When Claude Code's sign-in state cannot be read, the job fails with
"Could not confirm the sign-out. Try again." and the row keeps offering Disconnect;
retrying is safe.

**SEC-36 / BUG-42 update note.** Agent setup, create, edit, recreate and update logs no
longer quote `openclaw.json` or command output: a failure is logged by its kind and exit code
(for example `config patch failed on agent_x: Error (exit 2)`). Saving a model checks the
stored value: a save whose read-back does not match is reported as an error ("Could not
confirm the saved model"), and unexpected failures answer "Could not set the model." Nothing
to do after updating; earlier log lines are not rewritten.

**UX-12 update note.** The memory rules for creating and updating agents are unchanged.
A refusal now explains them with numbers and what to do (which agent to stop, or how much
memory to give Docker), and the create page shows the same check before **Create**.

**BUG-38 update note.** Disconnect for ChatGPT works again on OpenClaw 2026.10.10
agents. No action is needed after updating.

**BUG-36 update note.** At startup, `rev4a serve` seeds a missing Gateway key
when it can write the key store. Agents receive their derived proxy tokens on
the following successful sync. Add an upstream API key in Gateway to offer that provider's
enabled proxy models. Startup seeding keeps an existing Gateway key and leaves
an unreadable `<REV4A_DATA_DIR>/data/provider-keys.json` untouched.

**BUG-39 update note.** The Agents page recognizes a primary already set on the
main entry and protects it from first-model setup. After sign-in, setup retries
while the login finishes. The Agents page shows the informational provider
banner until an upstream key is configured. Gateway sync preserves legacy model
and auth files on agents whose OpenClaw version is unknown or unsupported.

**FEAT-28 update note.** Gateway keys are no longer required to create an agent.
Agents without a primary show **No model** and **Connect subscription**. No migration
is needed. Existing agents with a primary keep their model and controls; an older agent
created through the API without a model (before 1.3.0) now shows **No model** too, because
it really has none: set one from the setup dialog or the Model section. Disconnecting a ChatGPT
or Claude subscription with no replacement model now signs the agent out and returns it to
**No model**. Previously, the disconnect was refused.

**SEC-21 update note:** after updating, every browser has to log in once. Browser
session cookies now carry a keyed password fingerprint; cookies from earlier releases
are refused. Once a password change takes effect, all cookies issued for the previous
password are refused by API authentication, protected pages and terminal WebSocket
upgrades. A password saved in Config takes effect after restarting Rev4a. The 7-day
cookie lifetime, cookie flags and `REV4A_TOKEN` Bearer access are unchanged. No stored
data, configuration files or agent volumes are migrated or deleted.

**SEC-22 update note:** Gateway key saves reject ASCII control characters before
trimming. Old malformed upstream keys fail closed; replace them in Gateway.
Proxy exceptions return `Gateway error: the upstream request failed` (502) and
log only the error name/code, keeping credentials out of fetch error messages.
Commands fed through stdin now reject output beyond their combined stdout/stderr
limit (1 MiB by default), rather than collecting it without a bound. Container
recreates retain specific IPv4/IPv6 publish addresses and UDP; ordinary wildcard
publishes still produce one mapping. Config, initial password setup and shared environment writes enforce
`.env` mode `0600`; startup also repairs older files with broader permissions and
logs the repair once. The unused `remove-auth-profile.js` maintenance helper was
removed. No database, provider vault or agent volume migration is required;
older agents and rollback remain compatible. An address restriction already lost
in an earlier recreate cannot be inferred from the resulting Docker inspect.

**SEC-18 update note:** cookie-authenticated API writes now reject foreign origins with
`403 { "error": "Cross-site request refused" }`, including sibling subdomains and other ports.
A request the browser marks `Sec-Fetch-Site: same-origin` is accepted (every current browser
sends it, and it stays right behind a reverse proxy, nginx included). Otherwise the browser's
`Origin` host and port must match `Host` (case-insensitive).
Explicit and implicit default ports match (HTTP :80, HTTPS :443), using the Origin's scheme.
Only for an old browser without fetch metadata behind a proxy that rewrites `Host`, set `REV4A_ALLOWED_ORIGINS` to the dashboard's public
origin and restart Rev4a; only list origins you control. With no `Origin`, requests marked
`Sec-Fetch-Site: cross-site` or `same-site` are refused; `same-origin`, `none` and absent
metadata still work. `Origin: null` is refused. Requests with an `Authorization` header
and GET/HEAD/OPTIONS keep their existing behaviour; agents using Bearer keys keep working.
The unused gateway provider OAuth device-flow endpoint has been removed. The active
per-agent ChatGPT connection on the Subscriptions page is unchanged. No stored data or
credentials are migrated or deleted.

**SEC-14 update note:** first-run setup now requires the operator's setup code.
Environment edits require string values without CR, LF or NUL (clearing a stored
non-empty Config value removes its assignment; unchanged empty assignments stay).
Loader settings are no longer read from `.env`: at start
`rev4a serve` comments out `NODE_OPTIONS`, `NODE_REPL_EXTERNAL_MODULE`, `LD_PRELOAD`,
`LD_LIBRARY_PATH` and `DYLD_*` lines in `.env` (Next.js reads `.env` itself for the build
and the server, so ignoring them in the launcher alone is not enough) and logs the key
names, never the values. Set such options in the shell or systemd environment instead. After the line repair, the launcher asks Next.js's own `.env` loader (`@next/env`, in a separate process) which keys it would load from the package root: if a loader key is still there in a form the line repair cannot follow (for example the key and its `=` on different lines), Rev4a refuses to start and logs the key name with the file to fix (if that check itself cannot run, it logs a warning and starts, relying on the line repair and on `server.js` removing loader keys Next loaded). Values are written so that Next.js and Rev4a read them back exactly: a value with `#`, leading or trailing spaces or a leading quote is single-quoted; a value containing `$` is refused with 400 (Next.js expands `$VAR` in every `.env` value it loads, even single-quoted, and its server overwrites what the launcher passed, so a password with `$` would change after a restart; values already in `.env` are not touched), and so is one that cannot be represented (a single quote combined with leading/trailing spaces, `#` or a leading quote; a backslash at the end of a quoted value; a Unicode line separator).
Loader settings inherited from the operator's shell or systemd environment are preserved,
including `NODE_OPTIONS=--max-old-space-size=4096`. Other operator-defined keys still
reach child processes. The setup code is runtime-only: Config never returns or
persists `REV4A_SETUP_CODE`, and the launcher ignores it in `.env`. Environment
writes abort on read errors other than a missing file; existing dotted keys remain
valid when saving other keys. Existing passwords and stored data are unchanged.

**BUG-14 update note:** Config saves only edited values and replaces `.env` atomically (its folder must be writable),
preserving other keys (including `GATEWAY_TOKEN` and `PORT`), comments, blank lines
and order. Values shown from the process environment are not saved unless edited.
Unchanged values (also empty ones) stay byte-for-byte intact, and an unchanged
GET-to-PUT round trip does not write the file. Rev4a edits `.env` automatically only when every line is blank, a comment or a one-line `KEY=value` (a quoted value closing on the same line). A file with a multi-line or unterminated quoted value, a value on the next line, text after a closing quote (including an inline comment such as `REV4A_TOKEN="t" # comment`), or a backslash immediately before a same-kind quote (including the closing quote) is ambiguous across tools: an edit from Config then answers `409` and writes nothing (edit the file by hand), and the startup repair of runtime keys is skipped with a log line. Unchanged values, including inherited multi-line ones, are never an edit.
`REV4A_SERVER_PID`, `REV4A_STARTED_AT`, `REV4A_RUNNING_VERSION`,
`REV4A_TERMINAL_SECRET`, `REV4A_SETUP_CODE`, `REV4A_LISTEN_STATE`, `REV4A_DOTENV_KEYS` and `REV4A_SUPERVISED` are never returned by Config and are
silently ignored on save, including from older open tabs. At startup, `rev4a serve`
automatically removes existing assignments of those runtime-only keys from
`.env`, logging names only; a second pass makes no further changes. Inherited
copies of these keys (including from systemd's `EnvironmentFile`) are
also cleared from the base child environment before fresh per-boot values are set.
Previously deleted keys and comments cannot be restored automatically. No database, provider
key file or agent volume changes are required; older agents and rollback remain
compatible with the resulting `.env`.

**FIX-133 update note:** Config edits now replace the last assignment of an edited key
and remove earlier duplicates; clearing a stored non-empty value removes all its assignments.
Config and runtime-key cleanup operate on physical lines only after the plain-file check
above, preserving unrelated settings. Ambiguous quotes are refused with visible recovery
instructions beside **Save & Restart**. Previously deleted settings cannot be reconstructed.
The automatic, logged loader repair also recognizes lone CR separators, `KEY: value` and
`export KEY=` forms, retaining original line endings; it comments matching lines even inside
quoted multiline values, while runtime cleanup skips non-plain files. Run it again and
it makes no further changes. A partial skill promotion now reports skipped files. Control UI
links from `::1` / `[::1]` use `localhost` so IPv6-only publishes remain reachable while
using a separate cookie host; older agents retain the token-link fallback. CLI image
commands and git updates pass literal arguments and checkout paths without a shell.
No database, provider key file or agent volume migration is required, no new startup
scan of stored data is added, and older releases can still read the resulting files on rollback.

---

## Architecture

```
┌──────────────────────────────────────────────────┐
│                   REV4A Dashboard              │
│  Next.js 16 · SQLite · no external dependencies  │
└──┬───────┬───────┬───────┬───────┬───────────────┘
   │       │       │       │       │
   ▼       ▼       ▼       ▼       ▼
 Agent  Agent   Agent   Gateway  Provider
  #1     #2      #3      Vault    Proxy
┌──────┐┌──────┐┌──────┐┌──────┐┌────────────┐
│Docker││Docker││Docker││Shared││OpenAI-comp.│
│Open- ││Open- ││Open- ││Token ││chat proxy  │
│Claw  ││Claw  ││Claw  ││Store ││with key    │
│Agent ││Agent ││Agent ││      ││vault       │
└──────┘└──────┘└──────┘└──────┘└────────────┘
```

**Key design decisions:**
- Every agent runs in an **isolated Docker container** with its own OpenClaw instance
- Container state is ephemeral; persistent data lives in shared volumes
- Provider API keys are stored once in `<REV4A_DATA_DIR>/data/provider-keys.json` and synced on demand
- No PostgreSQL, no Redis — the entire dashboard uses SQLite via `better-sqlite3`
- Gateway token is shared across all containers and managed from the UI

---

## Documentation

| Document | What it covers |
|---|---|
| [AGENTS.md](./AGENTS.md) | Repository entry point and contribution rules |
| [docs/REV4A.md](./docs/REV4A.md) | App pages, navigation, agent management, gateway UI |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | System architecture and component layout |
| [docs/FRONTEND-ARCHITECTURE.md](./docs/FRONTEND-ARCHITECTURE.md) | Frontend structure and design decisions |
| [docs/CONTAINER-TERMINAL.md](./docs/CONTAINER-TERMINAL.md) | Terminal WebSocket implementation |
| [docs/DESIGN-SYSTEM.md](./docs/DESIGN-SYSTEM.md) | Design tokens and visual standards |
| [docs/dev/API-REFERENCE.md](./docs/dev/API-REFERENCE.md) | All API endpoints with request/response examples |
| [docs/dev/GATEWAY.md](./docs/dev/GATEWAY.md) | Provider sync and agent model configuration |
| [docs/dev/PROVIDERS.md](./docs/dev/PROVIDERS.md) | Provider login, key management, proxy details |
| [docs/dev/DATABASE.md](./docs/dev/DATABASE.md) | SQLite schema and storage notes |
| [docs/dev/WORKSPACE.md](./docs/dev/WORKSPACE.md) | Workspace file explorer and editor |
| [SECURITY.md](./SECURITY.md) | How to report a vulnerability privately, supported versions |

---

## Agent Templates

Rev4a ships one template, **custom**: a blank slate where the agent introduces itself and
you define its identity together (`BOOTSTRAP.md`). Any other directory you add to
`agent-templates/` appears in Create as a pre-built template.

Templates are plain Markdown files (SOUL.md, AGENTS.md, IDENTITY.md, etc.) that
define the agent's personality and rules. They are copied into `/root/.openclaw/workspace/`
at container creation time.

---

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](./CONTRIBUTING.md) first
(language rule, `npm run precheck`) and [AGENTS.md](./AGENTS.md) for the
repository rules, including upgrade safety (§2.2c). Report vulnerabilities privately as described in [SECURITY.md](./SECURITY.md),
never in a public issue.

---

## License

MIT — see [LICENSE](./LICENSE).
