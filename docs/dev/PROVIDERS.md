# Provider Gateway & Key Management

> **Last updated:** 2026-12-11

This document covers the Rev4a Provider Gateway (proxy), the provider key
endpoints, and how agent containers authenticate against the Rev4a proxy.
Provider and API-key configuration lives in the [Gateway](GATEWAY.md) page.

---

## Rev4a Provider Gateway

The Rev4a server at `/api/provider/v1/` acts as an OpenAI-compatible proxy.
Agent containers point their `rev4a` provider to this gateway instead of
connecting directly to upstream APIs.

```
Agent Container          Rev4a Gateway              Upstream API
     │                         │                         │
     │ Authorization: Bearer <agent-proxy-token>               │
     │ POST /api/provider/v1/chat/completions            │
     │ model: rev4a/deepseek/deepseek-flash         │
     │────────────────────────>│                         │
     │                         │ POST https://api.deepseek.com/v1/chat/completions
     │                         │ Authorization: Bearer <deepseek-key>
     │                         │────────────────────────>│
     │                         │       response          │
     │                         │<────────────────────────│
     │       response          │                         │
     │<────────────────────────│                         │
```

### Authentication

The Gateway authenticates `Authorization` Bearer credentials using the shared
`rev4a` key in `<REV4A_DATA_DIR>/data/provider-keys.json` as the root for derived
agent tokens. The data directory defaults to `~/.config/rev4a` on Unix and to
`rev4a` under the roaming application data directory on Windows.

```json
{
  "rev4a": "<gateway-token>"
}
```

| Token match | Result |
|---|---|
| Valid derived agent token | Authenticated — identity comes from the token; caller header ignored |
| Matches `rev4a` key or `REV4A_API_KEY` | Authenticated — legacy identity from `x-rev4a-agent` |
| No match | `GET /models` returns empty list, `POST /chat/completions` returns 401 |
| No token | Same as no match |

Agent tokens are `r4a1.<agentId>.<mac>`, where `mac` is the canonical base64url
encoding of the full 32-byte HMAC-SHA256 with key = the shared `rev4a` key and
message = `"rev4a:agent-proxy:v1\0" + agentId` (the separator is a NUL byte).
Ids must match `AGENT_ID_RE` in `lib/proxy-usage.js`. The pure helpers in
`lib/agent-proxy-token.js` reject empty keys and invalid ids and verify in constant
time. No per-agent secret is stored on the server; rotating the shared key
invalidates every derived token. `REV4A_API_KEY` cannot derive agent credentials.

Only the 'rev4a' entry roots these tokens. Other provider keys in the file (e.g.
`deepseek`, `openrouter`) are ignored for authentication — they are used as
upstream credentials by the proxy, not as client tokens.

### Gateway key startup seeding

`rev4a serve` seeds the Gateway key before the dashboard launches its background
startup provider sync. A generated key is 48
lowercase hexadecimal characters. New and updated key files have mode `0600`
on POSIX.

- With no key file, startup creates it exclusively with `rev4a` and copies any
  configured `PROVIDER_DEEPSEEK_API_KEY` and `PROVIDER_OPENROUTER_API_KEY` values to
  `deepseek` and `openrouter`.
- With a readable, writable JSON object and no Gateway key, startup adds `rev4a`
  while preserving the other entries. It checks for concurrent changes before
  replacing the file. It keeps an existing non-empty Gateway key without logging
  a generation message.
- Startup leaves the file alone and warns when the file is unreadable, is invalid
  UTF-8 or invalid JSON, belongs to another user on POSIX or cannot be written.
  A dangling symlink also causes startup to skip seeding.
- Creating the file or adding the key logs `Gateway key generated (provider-keys.json)`.
  A concurrent edit that prevents seeding logs
  `Warning: provider-keys.json changed during startup; Gateway key not generated`.
- Use a literal path for `REV4A_DATA_DIR`. Startup warns and skips seeding if the
  path contains a variable reference such as `${PORT}` or the directory cannot be
  resolved.

To rotate the key, select **Generate** in Gateway and then **Save** to replace
the stored key and sync the fleet.

### Model Discovery

#### `GET /api/provider/v1/models`

Returns offered models from the local catalogue in OpenAI-compatible format:
enabled after user overrides, with a configured provider key. This endpoint never
fetches upstream models or sends upstream credentials.

**Response:**
```json
{
  "object": "list",
  "total": 9,
  "data": [
    {
      "id": "deepseek/deepseek-flash",
      "object": "model",
      "created": 1700000000,
      "owned_by": "deepseek"
    }
  ]
}
```

**Behaviour by auth state:**

| Auth state | Response |
|---|---|
| Valid agent token, shared `rev4a` key, or `REV4A_API_KEY` | All offered models |
| Invalid token | `total: 0`, empty `data` array |
| No token | `total: 0`, empty `data` array |

### Chat Completions

#### `POST /api/provider/v1/chat/completions` (optional)

Proxies a chat completion request to the correct upstream provider. The model
name is parsed to extract the provider and model ID.

**Model alias resolution:**

| Model alias | Upstream provider | Upstream model |
|---|---|---|
| `rev4a/deepseek-flash` | `deepseek` | `deepseek-flash` |
| `rev4a/deepseek-v4-pro` | `deepseek` | `deepseek-v4-pro` |

This map is a short list of two-segment shortcuts, not the general mechanism.
Every other model resolves through step 3 below, from its three-segment id:
`rev4a/kimi/kimi-k3` resolves to provider `kimi`, model `kimi-k3`. A two-segment
`rev4a/kimi-k3` is **not** an alias and does not resolve — `rev4a` is not a
provider key, so it falls through to the `deepseek` default with an unusable
model string.

**Model parsing fallback:**
1. Check `request.provider` field
2. Check `MODEL_ALIASES` map (for `rev4a/` prefixed aliases)
3. Parse `provider/model` from the model string (e.g. `rev4a/kimi/kimi-k3` → provider `kimi`, model `kimi-k3`)
4. Fall back to `deepseek`

**Metering.** The proxy is also the meter: after every upstream answer (2xx and errors, streaming
and not) it adds one call to `proxy_usage_hourly` in `costs.db` — hour, caller, provider, model, calls,
prompt / completion / cached tokens as the provider reports them, errors, and the cost at `priceAt()` for
the moment the call started (so DeepSeek's peak and off-peak bands are right). For an agent token,
the caller is the authenticated id in the token, regardless of `x-rev4a-agent`. It must also be a
known agent (`agent_id` or `container` in `agent_cost_sources`, cached for at most 60 s, never read
from Docker). This set retains historical agents: a deleted agent id still meters under its id
while its row remains, exactly like a legacy header naming that id. Deletion removes the
container holding the token; it does not revoke a copied token. Rotate the shared gateway key
to revoke all agent tokens, then sync to give running agents fresh tokens (Sync All also
rewrites stopped containers). An id outside the known set, or an unavailable set, meters as `unknown`;
a newly created agent can stay `unknown` until the daemon's cost pass and the cache refresh.
The sync still writes `models.providers.rev4a.headers` = `{ "x-rev4a-agent": "<AGENT_ID>" }` for older
Rev4a readers and upgrade tooling. This header is not forwarded upstream.
Only shared-key and `REV4A_API_KEY` callers use the header, with unchanged legacy rules: missing,
malformed or reserved (`assistant` / `unknown`, case-insensitive) values meter as `unknown`; known
ids always pass; other valid ids share a 200-distinct-ids-per-process-per-hour allowance. Token calls
do not use or consume that allowance. PULSE calls upstream directly and remains metered as `assistant`.
A streamed call carries its usage only in a last chunk that the client has to ask for, so for `stream: true`
the proxy sets `stream_options.include_usage` on the upstream request itself, to every upstream (a
provider that rejected the field would answer 400; DeepSeek and OpenAI accept it), and forwards that chunk (a
standard OpenAI chunk with an empty `choices`) with the rest of the stream: chunks pass through as they
arrive and are read on the fly, never collected. A client that disconnects mid-stream still records what
was seen (a call with no usage report counts in `no_usage`, and so does a stream cut by an upstream error after
a 200). Metering is best effort and runs after the response is handed over: a failure to write is logged and never
fails the proxied call. It is bounded, not free: `costs.db` is opened with a 200 ms busy timeout, so the worst case
of a locked database is about 200 ms once per minute while it stays locked (the wait is synchronous, so it blocks the
whole event loop), after which metering is skipped (calls dropped, one log line) for 60 s instead of trying on every call. See
`lib/proxy-usage.js` and `app/api/provider/upstream.ts`.

**Provider API paths.** The upstream module (`app/api/provider/upstream.ts`) defaults to
`/v1/chat/completions` after the configured base URL. GLM uses
`/api/paas/v4/chat/completions` and Qwen uses `/compatible-mode/v1/chat/completions`.
Google's base URL already includes `/v1beta/openai`, so its explicit empty `basePath`
appends only `/chat/completions`. This fixes requests that previously went to
`/v1beta/openai/v1/chat/completions`. [Google's Chat Completions compatibility guide](https://aistudio.google.com/docs/openai)

The Claude compatibility endpoint rejects `file` content parts. The direct Anthropic
catalogue advertises text and image input. [Anthropic's compatibility guide](https://platform.claude.com/docs/en/cli-sdks-libraries/libraries/openai-sdk)

**Request body** (OpenAI-compatible):
```json
{
  "model": "rev4a/deepseek-flash",
  "messages": [{"role": "user", "content": "Hello"}]
}
```

The proxy authenticates using the provider's real API key from
`<REV4A_DATA_DIR>/data/provider-keys.json`.

Rev4a ignores an unreadable key file, logs one warning per unreadable file state
and leaves its content as is. Reads still tighten permissions on regular key files
to `0600` when needed. Saving or removing a key returns HTTP `409` until its JSON
is fixed (do not delete the file: it also holds the Gateway key). The setup wizard displays the save error and stays on the
Providers step. Legacy environment keys are migrated only when the file is missing,
using exclusive creation. Saving also returns `409` if the final read fails,
the bytes differ or another writer creates the file first, though an edit can still
land between the comparison and the write.

Upstream request failures return `502` with the fixed message
`Gateway error: the upstream request failed` (`type: "gateway_error"`). Fetch error
messages can contain an authorization header: neither those messages nor error
objects, stacks or causes are returned or logged. Logs contain only the error
name and optional code. A stream that fails after headers were sent terminates
with the same fixed error text, without forwarding the raw stream exception.
Previously stored keys containing ASCII control characters
are refused before headers are built or any network request is sent; replace such
a key through the Gateway page. The existing vault is not rewritten by this check.

---

## Cloudflare MCP proxy

Agents call `/api/provider/mcp/cloudflare/[profileId]` directly on Rev4a's Docker
host gateway at `host.docker.internal` on the configured dashboard port (`PORT`, default 3740).
The assignment bearer gates access. For defense in depth, the proxy requires a loopback or
private socket peer, a client key equal to the peer's key, and `Host: host.docker.internal`
when `server.js` supplies the peer header. A network check failure returns **403**. If the peer
header is absent (without `server.js`, as in `next dev`), authentication uses the bearer alone.
A LAN client that knows a valid bearer can pass the check.

Lifecycle reapply keeps the bearer when the effective URL uses the current port and the
raw config supplies a matching digest and agent ID. A missing or unreadable digest requires
replacement. Rev4a also recognizes Rev4a entries on old ports, rewrites enabled entries to
the current port, and removes entries without an enabled assignment.
The static OpenClaw bearer identifies the agent and contains a random
per-assignment secret. Rev4a keeps only the hash, requires an enabled
assignment and a connected profile, and replaces the bearer with the
Cloudflare OAuth access token before sending requests to Cloudflare's fixed MCP
URL. The assignment bearer is independent of the model gateway key and is
removed from service immediately on switch-off. Switch-off also closes that
agent's open streams. Disconnect, Delete and a profile needing reconnect close
every open stream for the profile.

The proxy forwards only the MCP and content-negotiation request headers,
buffers request bodies up to 4 MB so it can retry once after an upstream 401, and
streams responses including SSE. It passes through MCP session and protocol
headers without sending Cloudflare's authentication challenges to agents.
OAuth tokens are stored in the credential vault. The proxy omits headers and
bodies from logs.

## Vault & Provider Key Endpoints

### `GET /api/gateway/provider`

Provider state and the model catalogue.

**Query params:**

| Param | Required | Description |
|---|---|---|
| `summary` | No | `1` returns only which providers have a key — no models, no pricing. The full response waits on live pricing from OpenRouter, a network round trip costing seconds; callers that need just the boolean must not pay for it. |

**Auth:** browser cookie or bearer token

### `POST /api/gateway/provider`

Store a provider API key, or re-run the sync without changing keys.

**Body:** `{ "provider": "deepseek", "apiKey": "sk-..." }`, or `{ "_syncOnly": true }`
to push the current configuration to every agent container without touching any key.

**Response:** `{ "status": "ok", "provider": "...", "configured": true, "sync": { ... } }`.
The key is saved before the sync runs, so `status` reports the save and `sync`
reports whether every agent received it; its shape is documented under
`PUT /api/gateway/provider` in [API-REFERENCE.md](API-REFERENCE.md). With
`_syncOnly` the sync *is* the operation: a failed or partial sync returns `502` with
`status: "error"` and `error` set to the summary. Unknown provider names are
rejected with `400` and the list of known providers.

API keys containing any ASCII control character (`U+0000`–`U+001F` or `U+007F`)
are rejected with `400` before trimming, saving or syncing. Ordinary surrounding
spaces are still trimmed, and an empty or space-only value still removes the key.

Saving or removing a key can return either of these HTTP `409` bodies:

- `{"status":"error","error":"provider-keys.json could not be read. Fix its JSON, then try again; it also holds the Gateway key, so do not delete it."}` when the existing file is unreadable.
- `{"status":"error","error":"provider-keys.json changed while saving. Try again."}` when its bytes differ on the final read or another writer creates a missing file first.

A `409` skips agent sync. The setup wizard displays the error and stays on the
Providers step. During an overwrite, Rev4a writes a private temporary file next to
the resolved key file and renames it over the target after checking the original bytes.

**Auth:** browser cookie or bearer token

### `PUT /api/gateway/provider`

Enable or disable a single model in the catalogue.

**Body:** `{ "modelId": "deepseek/deepseek-flash", "enabled": true }` — both fields
required. Unknown `modelId` returns `404`.

**Response:** as for the key save — `status` for the toggle, `sync` for whether
the agents received it. If Docker cannot be reached the toggle is refused with `503` and
nothing is saved; a key save in the same situation is saved and the failure reported.

**Auth:** browser cookie or bearer token

There is no `DELETE`: a provider key is cleared by storing an empty one.


---

## Agent Container Gateway Config

Inside each agent container, the `openclaw.json` file has this structure for the Rev4a provider:

```json
{
  "models": {
    "providers": {
      "rev4a": {
        "baseUrl": "http://host.docker.internal:3740/api/provider/v1",
        "api": "openai-completions",
        "apiKey": "r4a1.<agentId>.<mac>",
        "auth": "api-key",
        "headers": { "x-rev4a-agent": "<agentId>" },
        "models": [
          { "id": "deepseek/deepseek-flash", "name": "DeepSeek Flash" },
          { "id": "deepseek/deepseek-v4-pro", "name": "DeepSeek V4 Pro" }
        ]
      }
    }
  },
  "agents": {
    "defaults": {
      "model": {
        "primary": "rev4a/deepseek/deepseek-flash"
      }
    }
  }
}
```

Key points:

- `models.providers.rev4a.models` uses model IDs **without** the `rev4a/` prefix
- `agents.defaults.model.primary` uses the model ID **with** the `rev4a/` 
  prefix (as it would appear at runtime). No fallbacks are set by default.
- The `apiKey` is derived for that agent id from the shared `rev4a` key. A generic
  block built without an agent id keeps the shared key and no header.

### SEC-20 update and rollback notes

Existing shared-key agents continue to work through the legacy path until sync or
patch replaces their provider block. The background startup sync rewrites both running and
stopped containers (`docker ps -a`), except agents skipped for an active operation
or backup, or whose config cannot be read/written. The dashboard can accept
connections while the sync runs and logs its outcome when it finishes. Those
missed keep working with the shared key until a later successful sync or patch.
The rewrite is idempotent and uses the existing bounded per-container operations;
there is no table scan, schema migration, new dependency, or change to `.env` or
`<REV4A_DATA_DIR>/data/provider-keys.json`. Older OpenClaw agents receive the same provider shape and
version-specific model fields; only the opaque API credential changes.

Rollback of SEC-20 to `v1.24.0` (verified in local tagged code)
self-heals on a successful startup sync in that release. Its instrumentation calls
`syncAllAgents()`, which replaces the whole block, including `apiKey`, with the
shared key. That release also includes stopped containers, so they are rewritten
on that sync too. Skipped/failed agents need a later successful sync or provider
patch; a plain container start does not itself patch this block. Until rewritten,
the previous proxy rejects a derived token. No stored data needs restoring.
Backups contain the derived credential. A successful restore then writes the target agent's own
block (key, header, catalogue) once its Gateway is ready, so neither a rotation since the backup
nor a backup from another agent leaves a stale or foreign credential. `"auth": "api-key"` makes
OpenClaw use this key before a copy its Doctor keeps in an auth profile (see GATEWAY.md, "The
Gateway key copied into an auth profile"). The upgrade
skill's `neutralize-backup.mjs` already removes the provider `apiKey` and identity header.

---

## GitHub credential delivery

When switching on or re-applying a GitHub PAT, Rev4a writes a one-use secret
handoff with `secrets.store.set` and binds it with `tools.github.configure`.
Each RPC has a 60-second client timeout and a 90-second host exec timeout.
The SDK receives the PAT on stdin. The compatibility path for older OpenClaw
versions passes the same timeout to the Gateway CLI.

Rev4a reads `agents.entries.main.tools.github.profileId` from `openclaw.json`
before writing the handoff. If the configure call fails and the baseline was
readable, it schedules checks at 0, 5 and 10 seconds after the failure. A check
can start within the first 12 seconds. The whole confirmation has a 15-second
wall-clock deadline, and each config or digest read gets the lesser of 5 seconds
and the remaining time. Rev4a accepts only a changed profile ID matching
`^[A-Za-z0-9_-]{1,80}$`. Inside the container, it hashes the trimmed `oauth_token`
from `/root/.openclaw/credentials/github/agents/*/<profileId>/hosts.yml` and returns
only the first 12 hex characters of SHA256. The digest must match the PAT from
the vault. Only indented `oauth_token` lines under the top-level `github.com:` key
count (OpenClaw 2026.12.3 writes the same token twice there, at host level and under
`users.<login>`); a token under any other key, two different tokens, a missing or
unreadable file, or conflicting tokens across matching directories prevent confirmation. If confirmation fails, Rev4a attempts to remove
the handoff and reports the redacted error.

Once the background startup provider sync settles, Rev4a retries enabled GitHub assignments with the previous
`failed — command output hidden` error, using the existing timeout repair's
per-agent queue and one-candidate-per-provider rule. The repair skips busy or
unavailable agents and uses the same sibling check as the timer below. Success
clears the stored error. Failure stores the redacted error with the prefix
`GitHub credential re-apply failed. ` so later starts skip that startup repair.
The periodic timer can still retry a transient error with that prefix.

---

## Automatic credential delivery retries

The first pass runs three minutes after the dashboard starts the timer. It ticks
every two minutes after that and skips any tick while a pass is running. It retries
failures marked `failed — command output hidden`, `timed out`, `was killed`,
`exit 137`, `exited with code 137`, `ECONNREFUSED`, `ECONNRESET`, `socket hang up`,
`Gateway not ready — credentials not re-applied`, `Gateway call failed: … timeout`,
`Busy:`, `Not running`, and the two slow-reload messages (`The agent is still applying the change`,
`The secrets reload could not be confirmed`). Bad credentials and unsupported versions stop the retry cycle.

A pass reads enabled assignments with a stored error and no pending removal, then
handles them in sequence. It checks Gateway readiness via `/startupz` and skips a
Gateway that is starting or unreachable without spending an attempt. The backoffs
before attempts two through six are 2, 5, 10, 20 and 40 minutes. The cap is six attempts,
so the 60-minute backoff entry never schedules a seventh. Eligibility is checked on
the first pass after backoff expires. The count survives a change from one transient
error to another. Rev4a keeps it in memory until a pass sees the assignment is healthy,
switched off, pending removal or gone, or until Rev4a restarts. Rev4a logs each attempt
using a safe error summary and logs when it gives up.

The timer rechecks agent ownership and eligibility under the agent config lock
before delivery. The timer and the legacy GitHub startup repair both skip delivery
when another assignment for the same provider on the same agent is pending
removal or is enabled with any error or no recorded delivery. An ownership refusal
under the lock or an eligibility read that fails there skips the retry without
spending an attempt. Automatic switch-on results update existing rows only, so
deleting an agent during delivery cannot recreate its assignment.

A GitHub token rejected by GitHub reaches Rev4a as `failed — command output hidden`
and can be retried up to six times. A row parked by a non-transient result reopens
only when a different transient error is stored and it still has attempts left.

---

## Subscriptions

ChatGPT sign-in stays in the agent's volume. Rev4a reads OpenClaw's
`auth.sharedStore` entry in `config_machine_state` in
`/root/.openclaw/state/openclaw.sqlite`. A `state-db` marker selects the
`authProfiles.store` row in that table. A `legacy-main` marker or an absent
marker selects the `primary` row in `auth_profile_store` in
`/root/.openclaw/agents/main/agent/openclaw-agent.sqlite`. A nonempty
`OPENCLAW_AGENT_DIR` overrides the main agent directory after trimming and
home-directory expansion.

Rev4a reads only the selected store. A missing legacy database, table or
`primary` row means there are no profiles. An invalid marker fails with
`auth store location unreadable`. The read opens the databases read-only in a
single exec and returns profile metadata. OAuth tokens stay inside the agent.

On Disconnect, the same status read also supplies the config needed to revert
the ChatGPT model references. Rev4a applies the changes in one verified patch
before the Gateway sign-out RPC. Claude Disconnect includes runtime rule removal
in that patch and verifies it from the config before running Claude Code sign-out.
Both providers confirm sign-out with a final status read.

A Claude Disconnect started right after a sign-in first waits (at most 75 s) for the terms probe
that sign-in started in the background, so `claude -p` never overlaps `claude auth logout`.

Every Connect, Disconnect and post-sign-in terms probe logs one line with named step durations,
for example `[subscriptions] disconnect claude agent=atlas read=1.2s patch=8.4s readback=0.9s
logout=0.6s verify=1.1s total=12.2s result=ok`. Operations: `disconnect chatgpt`,
`disconnect claude`, `login chatgpt`, `login claude`, `probe claude`. The line carries only
the agent id and step names, never an email, link, code, token or config content.

Claude subscription usage is read with the local `claude -p /usage --output-format json`
command in one running connected agent per account. It uses zero plan tokens. Rev4a
keeps only the parsed quota windows and usage advice from the command's result text.
Each quota line is `Current session|week (<model>): NN% used`, followed by ` · `-separated
parts; the reset is read from the part that starts with `resets`, wherever it sits, and other
parts (the progress part Claude Code 2.1.346 added, such as `day 2 of 7`) are ignored.
Quota readings are fresh for three minutes per account and are served for up to 30 minutes while
one background read refreshes them; a failure is cached for three minutes. Anthropic terms answers live
in a separate in-memory register fed by the token-consuming Haiku probe. Claude Connect
reports success after the config steps, then runs the probe in the background. A terms
request for the same account can join that probe, including the first-model setup check.
Rev4a uses Haiku on the first read after server start, every 30 minutes after a
"not required" answer, and at most once per 60 s while a notice is pending. Ordinary reads
wait three minutes after a failed probe. Haiku also supplies quotas when `/usage` fails.
**Check again** uses `terms=1` to join an in-flight probe or retry as often as every 10 s
per account.

### Claude Code context limit

On connect and once per dashboard start for running agents with the Claude route on, Rev4a
sets `models.providers.anthropic.models[].contextTokens` to 300,000 where a target model
has no cap. OpenClaw forwards the budget as `CLAUDE_CODE_AUTO_COMPACT_WINDOW`. A running
Claude Code process picks it up when OpenClaw respawns it. The startup pass skips agents busy
with another operation. Use **Model → Context limit** in the
agent panel to change the value per agent. Disconnect leaves the rows in place because they
apply only to Anthropic runs.

`lib/claude-context-adapters.json` holds entries for OpenClaw 2026.10.10, 2026.12.3 and
2026.12.10. Older versions, versions without an exact adapter, and hand-managed
`models.mode: "replace"` inventories are skipped. The adapter points to the version's
static Anthropic plugin manifest. Automatic updates target static models whose native
window exceeds 300,000 tokens and add named overrides that retain catalogue metadata. A remote-only
model's config row replaces that metadata. The adapter therefore supplies the complete
Claude Fable 5.2 row, including reasoning, input modalities and pricing. For existing full rows,
Rev4a fills missing metadata keys and preserves operator values. Rev4a reads
only the static manifest and uses the metadata in the adapter for remote-only models.

The dashboard locks the config from read through verification and patches the full merged
array because OpenClaw replaces arrays. It preserves row order and model metadata, as well
as provider settings such as the base URL. A `$include` anywhere in the config skips the
write and reports `include`. A model row with headers or fields outside the metadata
whitelist reports `custom-fields` so those fields stay private and intact. The dashboard logs
one warning per startup pass when it skips agents for this reason. Set these agents' limits by hand.
Automatic updates preserve existing limits. Explicit saves and the status read cover
static models with a native window above 200,000 tokens and every adapter full row.
Saving **1M (no limit)** sets every target to 1,000,000 tokens, lifting earlier caps on
models with a native 1M window. After a patch, Rev4a rechecks eligibility, the version and
the merged rows before reporting success.

## Subscription usage pace

Rev4a calculates pace for five-hour and weekly windows, including weekly windows for individual
models. It compares usage with the share of the window elapsed and projects exhaustion using
average usage from the window start to the observation. When history is available, the projection
uses the oldest sample from 30 minutes to three hours before the observation for that account
and label, with the reset matching within 60 seconds. Expected usage and time remaining use
the current clock. A flat or falling rate has no exhaustion forecast. Usage more than five
percentage points below expected shows a reserve. Usage more than five points over expected
shows above pace. A run-out forecast before reset takes precedence over either verdict. Except at the limit, Rev4a
suppresses the verdict for the first 10% of a window or below 5% used. When history is unavailable,
the linear projection still works.

## Security Notes

- The `GET /api/gateway/provider` endpoint calls `requireAuthJWT` directly
  (browser cookie or bearer token) — API routes are never covered by `proxy.ts`
  (it explicitly exempts `/api/*`), so each route must guard itself. Only
  authenticated users can reveal keys.
- The UI **must never** log, screenshot, or otherwise persist the revealed key
  outside the active screen view.
- All secrets in documentation, logs, or reports must be masked (e.g. `sk-...ast4`).
- The Gateway's `GET /api/provider/v1/models` endpoint returns an empty list when
  no valid token is provided, preventing model information leakage.
- API keys live in `<REV4A_DATA_DIR>/data/provider-keys.json` (gitignored), never in committed code.
