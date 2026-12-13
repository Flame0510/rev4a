# Agent Templates

> **Last updated:** 2026-12-02

## Base image: `openclaw-agent-base`

The image every agent container runs, built from
[`base-image/Dockerfile`](base-image/Dockerfile).

It contains Node 24, OpenClaw, `gh`, `jq`, `vercel`, `supabase`, the plugins
shipped with the image under `/opt/openclaw-plugins` (DuckDuckGo web search), and
the entrypoint. The OpenClaw release is the `OPENCLAW_VERSION` build argument, also
recorded as the `org.opencontainers.image.version` label:

```bash
docker image inspect openclaw-agent-base:<tag> \
  --format '{{index .Config.Labels "org.opencontainers.image.version"}}'
```

The agent's persistent volume is mounted at `/root`. Anything the image puts under
`/root` reaches only agents created on an empty volume. Plugins live under `/opt` so
agents with existing volumes can load them too. Rev4a re-applies its own settings
at create and recreate.

The image clears `/root/.npm` in each npm install layer. After installing DuckDuckGo,
the build adds its plugin path, then patches the web search provider, compaction
and context pruning defaults. New volumes inherit those defaults. A separate
build step tries to seed `agents.defaults.heartbeat.every: "0m"`. If OpenClaw
accepts it, the step writes `/opt/rev4a-image/heartbeat-config`. If OpenClaw
refuses it, the build continues without that marker.

On first boot, the entrypoint runs `openclaw doctor --fix --non-interactive` before
starting the Gateway. Doctor initializes per-agent state, including the shared
auth-store setting, and disables bundled skills with missing dependencies. Volumes
created with Rev4a 1.38.0 or earlier run doctor once on their first boot with
the new image, even if `.last-version` already matches.

The entrypoint runs doctor when `/root/.openclaw/.rev4a-doctor-version` is missing
or differs from the running version. After doctor succeeds it writes the full
`openclaw --version` text without a trailing newline to `.last-version` for older
images and to `.rev4a-doctor-version` for subsequent boots. Doctor and marker-write
failures are logged and retried on the next boot. The Gateway still starts.
The entrypoint patches a missing plugin path first, then batches any other missing
defaults. It includes the heartbeat default only if the image marker is present.
From image build 7209169 (OpenClaw 2026.12.3), the entrypoint and `rev4a-gateway-auth` share a reader
that tries strict JSON first, then uses the JSON5 parser bundled with OpenClaw to
read the values saved in `openclaw.json`. If the batch fails, the entrypoint reads
the file again and retries only the defaults still missing, in order. It logs which
defaults are already present and skips patches if the config is unreadable.
See [Entrypoint behavior in published images](../docs/REV4A.md#agent-templates).

### Durable apt installs

Only `/root` survives a recreate, an OpenClaw update or a restore; an `apt-get install`
lands in the container layer and would be lost. The image makes it durable without
anyone keeping a list:

- `rev4a-apt` is installed as `/usr/local/sbin/apt-get` and `/usr/local/sbin/apt`
  (ahead of `/usr/bin` on `PATH`). It runs the real command with the same arguments,
  output and exit code. After a successful `install` it records the packages named on
  the command line (not their dependencies) as `name=version` in
  `/root/.rev4a/packages.txt`, and copies the apt sources and keyrings that are not part
  of the image, and the key files those sources name with `signed-by` / `Signed-By:`
  (absolute files outside `/root`), to `/root/.rev4a/apt/` keeping their paths. A successful `remove` or `purge` drops the entry.
  Simulations (`-s`, `--dry-run`, `--download-only`) and local `.deb` files are not
  recorded. A recording failure is one `[rev4a-apt]` line on stderr and never changes
  the exit code. The image's own apt files are listed in
  `/usr/local/share/rev4a/apt-baseline`, written at build time, and are not copied.
  From image build 7209169 (OpenClaw 2026.12.3), the recorder warns and skips non-regular keys, files
  larger than 1 MiB, and files named or resolved under `/proc`, `/sys`, `/dev`, or
  `/run`. It replaces a backup destination symlink and skips files with symlinked
  parents inside the backup directory.
- `rev4a-gateway-auth` decides how the entrypoint hands the agent token to the gateway.
  The token goes in `OPENCLAW_GATEWAY_TOKEN` and the gateway starts without `--token`, so
  it is no longer in process listings (`ps`, `docker top`) on the host or in the container;
  processes in the container run as root and can still read the environment and the token
  file, and the gateway's child processes inherit the live token. Agents on 2026.9.3 and on
  a 2026.9.9 image built before 384bd8e still use `--token` until recreated or updated. When `openclaw.json` sets its own `gateway.auth` (token,
  password or a non-token mode; the config beats the environment) or cannot be read, the
  entrypoint keeps `--token` and logs it. From the 384bd8e build on the image is built
  natively for amd64 and arm64 and published as one multi-arch tag (see `CONTRIBUTING.md`);
  2026.9.3 (28cf675) and older tags are amd64 only and run emulated on ARM hosts, and a
  retag of a pre-multi-arch `:latest` copies only amd64. On a Mac the native image arrives
  after the new 2026.9.9 build is downloaded (NEW BUILD) and the agent is recreated or updated.
- `rev4a-packages-restore` is started by the entrypoint in the background just before
  the gateway, which never waits for it. It puts the saved sources back and lists the
  recorded packages dpkg does not have (an installed package, at any version, is left
  alone). Before each install it checks again, accepting packages
  already at their recorded version or newer, including dependencies pulled in earlier in
  the run. It runs `apt-get update` once if an install is needed, then tries `name=version`
  with the real `apt-get`. If apt cannot find the recorded version or refuses it because
  it would downgrade installed packages, or the package needs a dependency at exactly its own
  version older than the one installed, the script retries the bare `name`. Lock, network
  and other dependency errors are failures. A held package (`apt-mark hold`, dpkg status
  `hi`) counts as installed. After a
  failed install, a package still counts as restored if dpkg shows the recorded version
  or newer. The entire run is bounded to 15 minutes.
- The restore writes back only paths under `/etc/apt/` and `/usr/share/keyrings/` plus
  key files a saved source names, including custom locations such as
  `/usr/local/share/keyrings/`. From image build 7209169 (OpenClaw 2026.12.3) it removes a saved copy of
  a path under `/proc`, `/sys`, `/dev` or `/run` (older images could save one; it is
  never an apt key) and logs it; it logs and skips saved files larger than 1 MiB, a
  destination that is a symlink, and a destination whose directory resolves into those
  paths or `/root`. Symlinked parents that lead elsewhere are followed, as the recorder
  followed them (Debian's `/lib`, `/bin` and `/sbin` are links into `/usr`). If a previous
  run was cut off mid-install it first runs `dpkg --configure -a`. A recording lock
  older than a minute is treated as stale.
- The outcome is `/root/.rev4a/packages-status.json`:
  `{"at": <ms>, "state": "running"|"ok"|"partial"|"failed"|"nothing-to-do", "restored": [...],
  "versionChanged": [...], "failed": [{"name", "error"}]}`. `restored` lists packages
  reinstalled, or missing at the start and pulled in by an earlier install at the recorded
  version or newer. apt exiting 0 while dpkg still lacks the package counts as failed. `versionChanged` lists
  the subset whose installed version differs from the recorded version.

Rev4a shows the outcome (phase 2): the agent panel's SYSTEM PACKAGES section lists the recorded packages and the last restore, and the daemon records a `packages_failed` alert (System page, Recent alerts) when a restore ends `failed` or `partial`. Both are read-only (`cat` of the two files in `/root/.rev4a/`); the image is unchanged.

Tools installed any other way (`npm -g`, `pip`, a downloaded binary) are not recorded:
the agent keeps them under `/root/.local`, whose `bin` is on `PATH`. The rules the agent
reads are in `rev4a-rules/AGENTS.md`, which also tells it that credentials are provided by OpenClaw
when switched on in Rev4a — environment variables plus the enabled skill, OpenClaw's managed
identity for GitHub, the CLI's own login files for Vercel — and never come from TOOLS.md. Test: `bash scripts/test-rev4a-apt.sh`.

### Access

An agent's Control UI is reached on its published host port,
`http://<host>:<port>`, with the gateway token. The Agents page opens it with a
one-time link that also approves the browser; any other browser needs approval once
in the agent's Browser access section.

For HTTPS, [Domain mode](../CONNECT.md#caddy-domain-mode-1300) manages a dedicated hostname for
each agent through Caddy. You can also configure your own reverse proxy to the published port.

### Creating an agent by hand

The creation wizard (`/agents/create`) copies the template files, mounts the
shared volumes, waits for the Gateway and applies provider configuration when
the Gateway key and catalogue are available. Choose an offered model in Create
or deploy without one. For an agent without a model, **Set up the model** chooses
`gpt-6.1-sol` for ChatGPT or the first Sonnet for Claude when available, then
falls back to the first model from that provider. The agent panel's **Model**
section lets you set the primary and fallbacks manually.

To test the image in a bare container, run the following.

```bash
export OPENCLAW_GATEWAY_TOKEN=<token>   # docker reads the value from the environment
docker run -d --init \
  --name <id> \
  --network rev4a-network \
  --restart unless-stopped \
  --add-host host.docker.internal:host-gateway \
  -v agent-<id>-data:/root \
  -l "AGENT_ID=<id>" \
  -e OPENCLAW_GATEWAY_TOKEN \
  -p <port>:3000 \
  openclaw-agent-base:<tag>
```

## Template directories

The bundled `custom/` template contains `AGENTS.md`, `MEMORY.md`, and `BOOTSTRAP.md`.
To add a template, place its files in a new subdirectory of `agent-templates/`. Its name must start with a letter or digit and use only letters, digits, `.`, `_` and `-` (the create API refuses any other name).
The creation wizard discovers the directory and copies its supported files into
the new agent's workspace. See
[docs/REV4A.md](../docs/REV4A.md#template-directories).
