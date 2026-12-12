#!/bin/bash
# Agent Container Entrypoint
#
# Resolves the gateway auth token, runs OpenClaw doctor on first boot and after
# version changes, fills missing image defaults, and starts the OpenClaw gateway.

set -e

# Determine auth token: /root/.agent-token file > OPENCLAW_GATEWAY_TOKEN env > random
AGENT_TOKEN=
if [ -f /root/.agent-token ]; then
  AGENT_TOKEN=$(head -1 /root/.agent-token | tr -d '[:space:]')
elif [ -n "$OPENCLAW_GATEWAY_TOKEN" ]; then
  AGENT_TOKEN="$OPENCLAW_GATEWAY_TOKEN"
fi

if [ -z "$AGENT_TOKEN" ]; then
  AGENT_TOKEN=$(openssl rand -hex 16 2>/dev/null || echo "agent-$(date +%s)-$$-${RANDOM}")
fi

# Run doctor before the gateway starts, while state is at rest. New volumes
# start without markers. Volumes from 1.38.0 have a build-stamped .last-version,
# and earlier volumes may have one from a successful doctor run. Both run
# doctor on their first boot with this image to establish the new marker.
#
# `--fix` is required. From 2026.9.x the agent database schema is migrated only by
# `doctor --fix` with the gateway stopped; the gateway refuses the old schema rather
# than migrating it. `--non-interactive` applies the supported migrations and skips
# restart and service actions, so it never restarts the gateway from under us.
#
# A matching doctor marker skips this step. An empty CLI version skips it too.
# Write both markers after success, with .last-version first for older images
# and the doctor marker last so a failed write leaves the run eligible for retry.
# A failed doctor run writes neither marker and the gateway still starts.
CUR_VER=$(openclaw --version 2>/dev/null || true)
# Only a regular file is read: anything else (a FIFO, a directory) counts as no marker.
PREV_VER=""
if [ -f /root/.openclaw/.rev4a-doctor-version ]; then
  PREV_VER=$(cat /root/.openclaw/.rev4a-doctor-version 2>/dev/null || true)
fi
if [ -n "$CUR_VER" ] && [ "$CUR_VER" != "$PREV_VER" ]; then
  echo "[entrypoint] Running OpenClaw doctor for '${CUR_VER}' (previous doctor version '${PREV_VER}')"
  if openclaw doctor --fix --non-interactive; then
    if ! mkdir -p /root/.openclaw ||
       ! printf '%s' "$CUR_VER" > /root/.openclaw/.last-version ||
       ! printf '%s' "$CUR_VER" > /root/.openclaw/.rev4a-doctor-version; then
      echo "[entrypoint] Could not record the doctor version. Doctor will retry on the next boot"
    fi
  else
    echo "[entrypoint] doctor --fix failed; migrations will be retried on the next boot"
  fi
fi

# The image seeds these defaults on new volumes. The entrypoint fills missing
# defaults before the gateway starts, preserving explicit choices:
#   - plugins.load.paths includes the plugins shipped under /opt/openclaw-plugins
#   - tools.web.search.provider is "duckduckgo" when no provider is set
#   - agents.defaults.heartbeat.every is "0m" when unset, only where the image's
#     OpenClaw accepts it. Each tick calls the model, so the cadence is opt-in.
#   - agents.defaults.compaction.maxActiveTranscriptBytes is "20mb" when unset. Up to
#     2026.12.3 the built-in runtime compacts before the active transcript grows past it,
#     so a long-lived session cannot keep inflating memory and cost; from 2026.12.10 it
#     only bounds the history seeded into a runtime that starts a fresh thread from
#     OpenClaw history, such as the Codex app-server
#   - agents.defaults.contextPruning.mode is "cache-ttl" when unset: old tool results
#     are trimmed from the in-memory context (1h TTL keeps prompt-cache prefixes stable)
#
# The config is read with one node process and written only through
# `openclaw config patch`, which validates. The plugin path goes in first: the
# provider is refused at validation unless its plugin is already discoverable.
# Nothing here blocks boot.
DDG_PLUGIN_DIR=/opt/openclaw-plugins/node_modules/@openclaw/duckduckgo-plugin
HEARTBEAT_CONFIG=0
if [ -f /opt/rev4a-image/heartbeat-config ]; then
  HEARTBEAT_CONFIG=1
fi
DEFAULTS=$(DDG_PLUGIN_DIR="$DDG_PLUGIN_DIR" HEARTBEAT_CONFIG="$HEARTBEAT_CONFIG" node -e '
  const fs = require("fs");
  const dir = process.env.DDG_PLUGIN_DIR;
  let cfg = {};
  try {
    const file = "/root/.openclaw/openclaw.json";
    if (fs.existsSync(file)) cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    console.log("unreadable");
    process.exit(0);
  }
  const hasPlugin = fs.existsSync(dir + "/openclaw.plugin.json");
  const paths = Array.isArray(cfg.plugins?.load?.paths) ? cfg.plugins.load.paths : [];
  const out = {};
  if (hasPlugin && !paths.includes(dir)) out.paths = { plugins: { load: { paths: [...paths, dir] } } };
  if (hasPlugin && !cfg.tools?.web?.search?.provider) out.provider = { tools: { web: { search: { provider: "duckduckgo" } } } };
  if (process.env.HEARTBEAT_CONFIG === "1" && cfg.agents?.defaults?.heartbeat?.every === undefined) {
    out.heartbeat = { agents: { defaults: { heartbeat: { every: "0m" } } } };
  }
  if (cfg.agents?.defaults?.compaction?.maxActiveTranscriptBytes === undefined) out.compaction = { agents: { defaults: { compaction: { maxActiveTranscriptBytes: "20mb" } } } };
  if (cfg.agents?.defaults?.contextPruning?.mode === undefined) out.contextPruning = { agents: { defaults: { contextPruning: { mode: "cache-ttl", ttl: "1h" } } } };
  for (const [name, patch] of Object.entries(out)) console.log(name + " " + JSON.stringify(patch));
' 2>/dev/null || echo "unreadable")

apply_image_default() {
  if printf '%s' "$2" | openclaw config patch --stdin >/dev/null 2>&1; then
    echo "[entrypoint] image default applied: $1"
  else
    echo "[entrypoint] image default not applied: $1 (config patch refused it)"
  fi
}

if [ "$DEFAULTS" = "unreadable" ]; then
  echo "[entrypoint] openclaw.json could not be read as JSON; image defaults not applied"
elif [ -n "$DEFAULTS" ]; then
  remaining=
  count=0
  while read -r name patch; do
    if [ "$name" = "paths" ]; then
      apply_image_default "$name" "$patch"
    else
      remaining="$remaining$name $patch
"
      count=$((count + 1))
    fi
  done <<< "$DEFAULTS"

  batch_applied=false
  if [ "$count" -gt 1 ] && combined_patch=$(node -e '
    function merge(target, patch) {
      for (const [key, value] of Object.entries(patch)) {
        target[key] = value && typeof value === "object" && !Array.isArray(value)
          ? merge(target[key] ?? {}, value)
          : value;
      }
      return target;
    }
    const combined = {};
    for (const line of process.argv[1].trimEnd().split("\n")) {
      merge(combined, JSON.parse(line.slice(line.indexOf(" ") + 1)));
    }
    process.stdout.write(JSON.stringify(combined));
  ' "$remaining") && printf '%s' "$combined_patch" | openclaw config patch --stdin >/dev/null 2>&1; then
    batch_applied=true
  fi

  while read -r name patch && [ -n "$name" ]; do
    if [ "$batch_applied" = true ]; then
      echo "[entrypoint] image default applied: $name"
    else
      apply_image_default "$name" "$patch"
    fi
  done <<< "$remaining"
fi

# Reinstall what the agent installed with apt before its container was recreated
# (see rev4a-apt). In the background: the gateway never waits for apt, and the script
# never fails or blocks the boot. A plain restart finds nothing missing and ends at once.
if [ -x /usr/local/sbin/rev4a-packages-restore ]; then
  # Detached (double fork): its parent becomes PID 1 (docker-init with --init), which reaps it.
  # As a plain child it would end as a zombie under the gateway, which never reaps.
  ( /usr/local/sbin/rev4a-packages-restore </dev/null & )
fi

# The token reaches the gateway in the environment, not in its arguments: a --token
# argument is readable in /proc/*/cmdline (ps) by every process in the container. The
# token still sits in the container's environment (Rev4a sets OPENCLAW_GATEWAY_TOKEN at
# create, visible to docker inspect and every docker exec) and in /root/.agent-token, both
# root-only inside the container: this removes the argv exposure only (processes in the container
# run as root and can still read the environment and the token file; the gateway's child processes
# now inherit the live token in their environment). Agents still on OpenClaw 2026.9.3, or on a
# 2026.9.9 image built before 384bd8e, keep using --token until they are recreated or updated.
# The one exception is a config that sets its own
# gateway.auth (token, password or another mode): the config beats the environment
# but not --token, so --token is kept there and the agent token stays in charge.
# An unreadable config keeps --token too. The token is never printed.
GATEWAY_AUTH=$(/usr/local/sbin/rev4a-gateway-auth 2>/dev/null || echo "token unreadable")
case "$GATEWAY_AUTH" in
  env)
    echo "[entrypoint] Starting gateway with auth token (from the environment)"
    export OPENCLAW_GATEWAY_TOKEN="$AGENT_TOKEN"
    exec openclaw gateway --bind lan --port 3000 --auth token --allow-unconfigured
    ;;
  "token configured")
    echo "[entrypoint] openclaw.json sets gateway.auth: passing --token so the agent token stays in charge"
    ;;
  *)
    echo "[entrypoint] gateway auth check failed (openclaw.json unreadable or the check could not run): passing --token so the agent token stays in charge"
    ;;
esac
exec openclaw gateway --bind lan --port 3000 --auth token --token "${AGENT_TOKEN}" --allow-unconfigured
