# Rev4a API Reference

> **Last updated:** 2026-12-14

All routes are under `/api/`. Authentication is required on every endpoint
unless otherwise noted.

---

## Authentication

### Bearer token (programmatic)
```
Authorization: Bearer <REV4A_TOKEN>
```
Set the `REV4A_TOKEN` environment variable. There is no default. When unset,
bearer authentication is unavailable; protected routes still require a valid
browser JWT. An absent or empty token never grants access.

### Browser cookie (UI)
After a successful `POST /api/auth/login`, the server sets an `rev4a_token`
cookie (signed JWT, 7-day expiry). All subsequent UI requests use this cookie
automatically.

The JWT includes `pwf`: the first 22 base64url characters of HMAC-SHA256 keyed
by `REV4A_JWT_SECRET` over the fixed label `rev4a:session-password:v1\0` followed
by the effective password. The password itself is never included. After signature
and expiry verification, API authentication, protected pages and terminal WebSocket
upgrades compare this claim in constant time against the current password's
fingerprint. A missing, malformed or different claim is unauthenticated; an empty
password cannot authenticate a cookie session. Password resolution is
`process.env.REV4A_PASSWORD || .env value`, as at login. A Config password change
therefore ends existing browser sessions once applied after restart. Bearer
authentication remains independent of the password.

**SEC-21 upgrade:** every browser must log in once after updating, because cookies
issued by earlier releases have no `pwf`. No stored data or configuration migration
is needed; cookie flags and the 7-day lifetime are unchanged.

### Browser write protection (SEC-18)

`proxy.ts` checks every POST/PUT/PATCH/DELETE to `/api` or `/api/*` carrying the
`rev4a_token` cookie and no `Authorization` header, before route authentication:

- Literal `Origin: null` is always refused. Otherwise, `Sec-Fetch-Site: same-origin`
  is accepted first, even with a mismatched or malformed `Origin`. The browser computes
  this metadata from the real page and target URLs, including behind a proxy rewriting `Host`.
- Without that same-origin metadata, a present `Origin` must be well-formed and its
  host and port must equal `Host` (case-insensitive), or its full
  origin must be listed in `REV4A_ALLOWED_ORIGINS` (comma-separated HTTP(S) origins,
  e.g. `https://rev4a.example.com`). Schemes and ports are significant for the allowlist;
  sibling subdomains, wildcards and forwarded headers do not grant trust.
  Host and Origin use the Origin scheme to normalize default ports: explicit and
  implicit HTTP :80 / HTTPS :443 match; non-default ports must still match exactly.
- Without `Origin`, `Sec-Fetch-Site: cross-site` and `same-site` are refused.
  `same-origin`, `none` and missing metadata are allowed for older browsers and clients.

Refusals return **403** `{ "error": "Cross-site request refused" }`. Requests with any
`Authorization` header bypass this check; the route still owns authentication.
GET/HEAD/OPTIONS and requests without the session cookie are unaffected. The update guard
runs first and retains its existing 503 response and exemptions. This check applies to
update-exempt routes too. It does not replace the terminal WebSocket's own Origin check.

Normally no setting is required. For an older browser without fetch metadata behind a
reverse proxy that rewrites `Host`, list only the dashboard's trusted public origins in
`REV4A_ALLOWED_ORIGINS` and restart Rev4a.

### API-only auth
`Authorization: Bearer <REV4A_TOKEN>`. No other fallback is accepted: a `?token=` query
parameter is ignored (it would end up in logs and browser history).

For Control UI deep links, prefer `#token=<token>` instead of `?token=<token>`. The hash fragment is consumed by the browser client before the WebSocket connects.

---

## Domain mode

### `GET /api/domain/status` (1.30.0)

Requires a dashboard session cookie or bearer token. The response uses `Cache-Control: no-store`.
Reports read-only local configuration, without looking up DNS or contacting Docker.
The `caddy` fields report CLI availability and the Caddyfile state on disk. The root setup CLI and the dashboard's
startup check probe the local admin API separately. The setup CLI pins its reload and rollback reload to the address
verified under the Caddyfile lock.

```json
{
  "domain": "rev4a.example.com",
  "enabled": true,
  "port": 3740,
  "dataDir": "/root/.config/rev4a",
  "caddyMain": "/etc/caddy/Caddyfile",
  "caddyFile": "/etc/caddy/rev4a.caddy",
  "caddy": { "installed": true, "managedFile": "ok", "imported": true, "onDemandAsk": true, "askTarget": "ok" },
  "listen": { "panel": "local", "agents": "local" },
  "routes": 2,
  "restartPending": false,
  "serverAddresses": { "ipv4": [], "ipv6": [] }
}
```

`domain` is the active hostname, the saved hostname if activation is pending, or `null`.
`enabled` reflects the current process. `port` and `dataDir` are the running service’s dashboard port
and absolute data directory. `caddyMain` and `caddyFile` report the running service's main and managed
Caddyfile paths, including when Domain mode is off. If the saved setup values differ, `savedSetup` contains
`port`, `caddyMain`, and `caddyFile` from the saved configuration for the setup commands.
Listen modes are `all`, `local` or `address`, with `keep` also available
for agents. `managedFile` is `ok`, `missing`, `pending` (a generated file awaiting activation or reload confirmation
for this domain), `unmanaged` (unrecognized or unreadable), or `incomplete` (a generated file
for this domain without both site blocks). `routes` counts agent routes in the managed file on disk
when it is `ok`.
`askTarget` is `ok`, `missing` (including unreadable main Caddyfiles), `invalid`, or `stale`
(a Rev4a loopback callback on a different valid port). `restartPending` reports changes to saved
Rev4a runtime settings. The interface lists contain only global IPs and exclude reserved ranges.

### `GET /api/domain/dns?domain=<hostname>` (1.30.0)

Requires a dashboard session cookie or bearer token. Responses use `Cache-Control: no-store`.
The server's DNS resolver looks up A and AAAA records for the dashboard name and a fresh
`rev4a-check-<random>` name under the wildcard. Each entry in
`{ records: [{ name, type, expected, found, ok }] }` uses the dashboard or wildcard name.
Expected addresses come from the host's global interfaces. Exact address sets match, including absent
records for an unused address family. With no detected global IPs, `ok` is false and the answers
can be compared manually. The process runs one check at a time. Requests for the same normalized
hostname share the pending check and reuse its result for ten seconds. A different hostname can
be checked after the active lookup finishes. Returns `400` for invalid or repeated hostnames, `429`
when a lookup for another hostname is active and no recent result is available, `504` after a
five-second timeout, and `502` for other resolver failures.

### `GET /api/domain/credential` (1.30.0)

Requires a dashboard session cookie or bearer token. All responses use `Cache-Control: no-store`
and `Referrer-Policy: no-referrer`. Returns `{ user, password }` from the protected credential file
when Domain mode is active. The bcrypt hash is kept on the server. Returns `404` when Domain mode
is off or the credential is unavailable. The UI requests it only after **Show**.

### `GET /api/domain/ask?domain=<hostname>`

Caddy certificate permission callback (1.30.0). This route requires no session. Call it directly from
`127.0.0.1` using the dashboard’s loopback HTTP address. It checks the socket peer and client address set by Rev4a’s
production HTTP server and the local callback Host. It returns an empty `200` for the configured dashboard hostname or
a generated name for a running agent with a matching active Docker binding. Other requests get an empty `404`,
including requests from non-loopback proxy peers and requests for stopped agents.

## Auth

### `POST /api/auth/login`
Login — exchange the static password for a signed JWT cookie.

**Body:** `{ "password": "***" }`

**Response:**
```json
{ "ok": true }
```
Sets `Set-Cookie: rev4a_token=<jwt>; HttpOnly; Secure; SameSite=Strict` in production.
The flags follow the scheme of the request's `Origin` header (`lib/session-cookie.ts`): `http:` (and development) gives a non-Secure cookie with `SameSite=Lax`; `https:`, no `Origin`, `null` or an unusable one gives Secure + Strict. `X-Forwarded-Proto` is never read. `REV4A_FORCE_INSECURE_COOKIE` is no longer read (1.28.0). `wizard_done` (wizard complete/reset) uses the same rule.

**Error:** `401` if the password is wrong or the server is not configured; `500` for an unreadable body.

**Throttle:** failed attempts are counted per client address, in memory. The first 5 failures in an hour are free; from the 6th the address is locked for 30 s, doubling with each further failure (60 s, 120 s, ...) up to 15 minutes. While locked the route answers `429` with `{ "error": "Too many failed attempts. Try again in <time>." }` and `Retry-After: <seconds>` (integer, rounded up, at least 1) **without checking the password**, so a correct password during a lock is refused too. A successful login clears the address; failures older than an hour are forgotten, but while an address keeps failing its lock does not fall back below the level it reached (it starts from zero after an hour without a failure). A wrong or empty password and an unreadable body count as failures; "server not configured" does not. Other addresses are not affected. An IPv6 client is counted per /64. `X-Forwarded-For` (rightmost entry) is honoured only from peers listed in `REV4A_TRUSTED_PROXIES`; with it unset no peer is trusted, loopback included, and every client is keyed by its socket address (see REV4A.md, auth flow). A proxy that is not trusted, or one that sends no header, puts every visitor under one address, and one lock then covers them all. The address is `x-rev4a-client-ip`, set by `server.js` (see ARCHITECTURE, Login throttle). Counters reset when Rev4a restarts. Bearer-token calls and the terminal WebSocket are not throttled.

### `POST /api/auth/refresh-cookie`
Re-sets `rev4a_token` with the same JWT as Secure + Strict, for a session made over plain HTTP and now used over HTTPS. Once per browser tab, from `AuthGuard`.

**Auth:** session (`401` otherwise). **Response:** `204` with `Cache-Control: no-store`. Only an `https:` Origin sets a cookie; any other Origin changes nothing. `Max-Age` is the time left until the token's `exp`; a token with no time left is left alone. No new token, no fingerprint change.

### `GET /api/auth/check`
Validate the current browser cookie and report whether the user is authenticated.

**Auth:** browser cookie

**Response:**
```json
{ "authenticated": true }
```

**Error:** `401` with `{ "authenticated": false }` if the cookie is missing, invalid,
has no `pwf` claim or no longer matches the current effective password. This endpoint
remains cookie-only; a Bearer token does not authenticate a browser session.

### `POST /api/auth/logout`
Delete the `rev4a_token` cookie.

**Auth:** browser cookie

**Response:**
```json
{ "ok": true }
```

---

### `GET /api/auth/status`
Whether a password has been configured, in the environment or in the `.env` the
setup wizard writes. Used by the frontend to choose between the setup wizard and
the login form.

**Auth:** none — it reveals only whether setup has happened, never the password

**Response:** `{ "configured": true }`

---

## Setup & wizard

While no password exists, **every endpoint in this section** requires header
`x-rev4a-setup-code`. `rev4a serve` prints a new random code at each unconfigured
start with `[SETUP]` in its terminal or service journal (`journalctl -u rev4a`). A
direct Next.js start generates and logs one on its first setup request. Input is
trimmed, case-insensitive, and ignores dashes/spaces; comparison is constant-time.
Missing or wrong codes return `403`:

```json
{ "error": "Setup code required: it is printed in the terminal (or the journal) where rev4a serve runs" }
```

After configuration the setup code is ignored: cookie/bearer authentication applies
to wizard, image and restart routes. Password setup instead always returns `409`.
Configured installations generate and print no setup code.

### `GET /api/wizard/status`
Whether the first-run wizard has been completed.

**Auth:** setup code before configuration; browser cookie or bearer token afterwards

**Response:** `{ "done": true }`

### `POST /api/wizard/complete`
Mark the wizard as completed.

**Auth:** setup code before configuration; browser cookie or bearer token afterwards

**Response:** `{ "done": true }`

### `POST /api/wizard/reset`
Reset the wizard so it runs again.

**Auth:** setup code before configuration; browser cookie or bearer token afterwards

**Response:** `{ "done": false }`

---

### `POST /api/setup/password`

Set the dashboard password during first-run setup.

Password setup replaces `.env` atomically with a mode `0600` file (see "Environment file
permissions" in `docs/ARCHITECTURE.md`), also when the previous file had broader permissions.
When the write fails, the previous file is left byte for byte and the password is not set; the
`.env` folder must be writable by the user Rev4a runs as.
It generates `REV4A_JWT_SECRET` and `REV4A_TOKEN` when their last parsed assignment is
missing or empty (including `KEY=`, `KEY=""`, `KEY=''` and comment-only values), unless the service environment already provides a non-empty
value for that key (the same rule as startup in `rev4a serve`).
An empty assignment is replaced; non-empty secrets and unrelated lines are preserved.

**Auth:** setup code, and only usable once — returns `409` if a password already exists

**Body:** `{ "password": "..." }` — minimum 8 characters

**Errors:** `400` invalid JSON, missing/non-string password, fewer than 8 characters,
or a value containing CR, LF or NUL (names `REV4A_PASSWORD`), or a password `.env` cannot
hold faithfully (contains `$`, or a single quote combined with leading/trailing spaces, `#`
or a leading quote; same rules as `PUT /api/config/env`); `403` missing/wrong setup
code; `409` already configured, including a request paused reading its body while
another request finished setup, or an existing `.env` with multi-line/ambiguous values; `500` the `.env` file could not be written (the previous file is unchanged; the server log names the cause). The file
is freshly read and configuration synchronously rechecked immediately before writing.

**Response:** `{ "status": "ok" }`

### `POST /api/setup/restart`
Restart the service so a freshly written `.env` takes effect.

**Auth:** setup code before a password exists, then browser cookie or bearer token (`requireAuthIfConfigured`)

**Errors:** `400` if the last parsed `REV4A_PASSWORD` in `.env` is empty or missing;
`409` with `{ "error": "Restart Rev4a by hand to apply" }` when neither systemd nor the supervisor owns the server; `500` if `.env` is missing or restart preparation fails.

**Response 200 (1.29.0):** `{ "status": "ok", "restarting": true, "mode": "systemd" }` (or `"supervisor"`). Execution is scheduled after sending the answer; it restarts every Rev4a service, never only the server.

### `GET /api/setup/agent-image`
Whether a supported OpenClaw version of the agent image is downloaded.

**Auth:** setup code before a password exists, then browser cookie or bearer token (`requireAuthIfConfigured`)

**Response:** `{ "exists": true, "version": "2026.9.3" }` (the newest one present), or
`{ "exists": false, "version": null }` when none is **or Docker is unreachable** — the two
are not distinguished.

### `POST /api/setup/agent-image`
Download the newest supported version the registry publishes, streaming progress as SSE
(`status`, `progress`, `step`, `log`, `complete`, `error`). Nothing is downloaded when
that version is already here as its pinned build (the same rules as
`POST /api/agents/download-image`).

**Auth:** setup code before a password exists, then browser cookie or bearer token (`requireAuthIfConfigured`)

**Errors:** `409` if a download is already running.

---

## Gateway

The Gateway API reads the model catalogue from [`models.config.json`](../../models.config.json)
(tracked in the repository). Full documentation at [GATEWAY.md](GATEWAY.md) and
[PROVIDERS.md](PROVIDERS.md).

### `PUT /api/gateway/provider`
Enable or disable a single model in the catalogue, then sync every agent.

**Auth:** browser cookie or bearer token

**Body:** `{ "modelId": "deepseek/deepseek-flash", "enabled": true }` — both
required. Missing either returns `400`; an unknown `modelId` returns `404`.
If the model disappears from the catalogue before the save, the route returns `409`
with `error: "Not changed: the model is no longer in the catalogue"` and skips sync.
If Docker cannot be reached the toggle is refused with `503` and nothing is saved,
so a whole-fleet outage never leaves the switches out of step with the agents.

**Response:** `status` is the toggle, which is saved before the sync runs. `sync`
reports separately whether the agents received it. When a damaged overrides file
was set aside, the success response also includes a `warning` string with its backup
filename and says whether the other models keep the choices Rev4a last read or are back
to their bundled defaults. A save refused because the file changed while it was being
saved returns `500` with nothing changed.
A filesystem error during the save returns `500` and skips sync.
```json
{
  "status": "ok",
  "modelId": "deepseek/deepseek-flash",
  "enabled": true,
  "provider": "deepseek",
  "sync": {
    "ok": true,
    "activeModels": 3,
    "total": 2,
    "synced": ["agent_2a3c3a07", "agent_9253eee3"],
    "stopped": [],
    "failed": [],
    "summary": "Synced 2 of 2 agent(s)."
  }
}
```

Provider saves, model toggles and Sync All wait for their own sync outcome. Docker
I/O is asynchronous, so other requests can proceed. Calls made during an active
fleet sync share the outcome of the next run. The lists in each outcome follow
fleet discovery order. Model toggle requests run their preflight and save in
arrival order. The next toggle can save while the previous one awaits propagation.

`sync.ok` is true only when every agent container received the catalogue; zero
agents counts as ok. "Every" includes agents that are not running (stopped, paused,
created). Rev4a uses `docker cp` and verifies the result byte for byte. If the
read-back shows a damaged file, it restores the original bytes and reports the
outcome in `failed`; a copy that left the file unchanged, or a file that cannot be
read back, is reported without a second copy. Verified copies are listed in both `stopped` and `synced`
and apply when the container starts or resumes. A container whose config
cannot be read is listed in `failed` and left untouched — the sync never writes a
config it did not read. An agent with a busy operation or cold backup detected
before its read or write is also listed in `failed`. When Docker cannot be reached
or discovery times out, `total` is `0`, `dockerError` carries the cause and
`ok` is false. For this toggle that case is refused up front
with `503`, so it appears here only if Docker drops between the check and the sync;
on a provider key save (`POST`) it is reported, not refused. `configError` is set,
and nothing is attempted, when the gateway key is missing or `models.config.json`
could not be read — except a missing gateway key on an install with no agent
containers (a fresh install): that sync reports `ok: true` and
`No agent containers to sync.` with no `configError`.

For Sync All and provider changes, each `failed[].error` contains a Rev4a
diagnostic or a command failure summary such as `Error (exit 1)`. Per-agent
errors omit command output in both the list and the summary.

**Side effects:**
- Writes `models.providers.rev4a` to each agent container's `openclaw.json`
- On running agents with a supported OpenClaw version that have finished starting, renames an `auth-profiles.json` OpenClaw has not imported to `auth-profiles.json.rev4a-<ms>` (never deleted)
- Writes `"auth": "api-key"` in the block and, on running agents from 2026.9.9 whose Gateway is ready, removes the copy of the key OpenClaw's Doctor keeps in a `rev4a` auth profile (see GATEWAY.md, "The Gateway key copied into an auth profile")
- **Does NOT touch `agents.defaults.model` or `agents.list[].model`** — model references are managed per-container from the agent detail panel (`PUT /api/gateway/agent`)
- Does NOT restart the gateway (config is written live to the file)

### `PUT /api/gateway/agent`
Update the primary model and fallbacks of a single agent container.

**Auth:** any auth method

**Body:**
```json
{
  "containerName": "openclaw-atlas",
  "model": "deepseek/deepseek-flash",
  "fallbacks": ["deepseek/deepseek-v4-pro"]
}
```
`fallbacks` omitted and `fallbacks: []` are different requests. Omitted leaves the
container's existing fallbacks untouched; `[]` clears them.

Set `onlyIfUnset: true` to set a first model. Under the same lock as the write,
the route uses the first non-empty primary in `agents.defaults.model`, the
`main` entry of `agents.list`, then `agents.entries.main.model`. Each model can
be a string or an object with `primary`. If a primary exists, the route returns
HTTP **409** and leaves the primary and fallbacks in place. Otherwise it writes
the primary only: any `fallbacks` in the request are ignored and the fallbacks
already stored in `agents.defaults.model` and in the `main` entry are kept.

```json
{ "status": "error", "code": "model-already-set", "error": "This agent already has a model." }
```

A model id sent as `subscription:openai/<id>` is a ChatGPT subscription model and one sent as
`subscription:anthropic/<id>` is a Claude subscription model; both are stored as the bare
`<provider>/<id>`. See [`PUT /api/gateway/agent` and subscription models](#put-apigatewayagent-and-subscription-models)
for the marks, their checks (409 when the agent has no sign-in for that provider) and what happens to stored fallbacks.

The busy check (409 while a long operation runs on the agent) is repeated just before the write.

`containerName` must be a string matching `^[A-Za-z0-9][A-Za-z0-9_.-]*$`, else **400**
`Invalid container name`. A container name or a Docker container id is accepted: the route asks
`docker inspect` for the container's name and its `AGENT_ID` label first, and every read, write,
config lock and the `agent` field of the answer use that name, so a save by id and a save by name
of one agent are queued one after the other. Every container's name currently equals its label, so
an agent id works. A missing container answers **404** `Container not found`; when Docker does not
answer that inspect, the route answers **503** and changes nothing, because the busy checks need
the agent id.

**Response:** reports the primary and fallbacks written to `agents.defaults.model`.
```json
{
  "status": "ok",
  "agent": "openclaw-atlas",
  "model": {
    "primary": "rev4a/deepseek/deepseek-flash",
    "fallbacks": ["rev4a/deepseek/deepseek-v4-pro"]
  },
  "verify": { "ok": true, "bytes": 2058 }
}
```

`verify.ok` is true when the read-back parses as JSON and
`agents.defaults.model` has the primary and ordered fallback list just written.
If the save updated the `main` entry in `agents.list`, its model primary and
ordered fallbacks must also match the values written to that entry. Missing
`fallbacks` reads as `[]` in either entry. An empty, failed or invalid read-back,
or a mismatch, gives `verify.ok: false` with HTTP **200** and `status: "ok"`.
The Agents model panel and subscription setup both treat that result as a failed
save. The Agents model panel says "Could not confirm the saved model. Reload and check it."
`verify.bytes` reports the length of the trimmed read-back in UTF-16 code units,
or 0 when the read is empty or fails.

If the initial config is invalid JSON, the endpoint returns HTTP **500** with
`{ "status": "error", "error": "Failed to parse config from container" }`.
The response omits `detail`. Unexpected errors return HTTP **500** with
`{ "status": "error", "error": "Could not set the model." }`.

**Behaviour:**
- Writes `agents.defaults.model`, and the entry in `agents.list` whose `id` is
  `main` if that entry exists, both as `{ primary, fallbacks }`. The write creates
  `agents` and `agents.defaults` when missing and removes the primary from its
  own fallback list.
- Streams the config through stdin with a 15 s write timeout. It writes to a unique
  temporary file beside `openclaw.json`, checks the byte count, applies the original
  mode, and renames the file over the target. OpenClaw hot-applies the change without
  a Gateway restart.
- Does not check the model against the catalogue. The proxy does that when the model
  is used, so a model saved here while disabled is refused at request time.

### `GET /api/gateway/provider`
Returns current provider configuration state.

**Auth:** any auth method

**Query params:**
| Param | Effect |
|---|---|
| `summary=1` | Returns only `{ provider, label, configured }` per provider — no `models`, no `pricing`, no `apiKey`. The full response awaits live pricing from OpenRouter, a network round trip costing ~2.4s on a cold cache; callers that only need to know whether *any* provider is configured should use this. |

**Response:** each provider carries its models, and a model carries `params` (the total
parameter count) when its Hugging Face card publishes one — the Gateway row shows it next
to the price, and a model without a card simply omits it. A model priced by time of day
carries `band` (`"peak"` or `"off-peak"`, what the vendor bills right now — the Gateway row
shows it as a chip) and its `pricing` is the rate in force at answer time, not the peak
list price: it flips with the band, like the agents' synced prices. The top level carries
`nextPriceChangeMs`, when the band flips next, so an open page can refresh the chips.

```json
{
  "nextPriceChangeMs": 1790532000000,
  "providers": [
    {
      "provider": "deepseek",
      "label": "DeepSeek",
      "configured": true,
      "baseUrl": "https://api.deepseek.com",
      "docsUrl": "https://platform.deepseek.com/api_keys",
      "models": [
        { "id": "deepseek/deepseek-flash", "name": "DeepSeek Flash", "enabled": true, "band": "off-peak", "pricing": { "input": 0.15, "output": 0.6, "cacheRead": 0.003, "cacheWrite": 0.15 } },
        { "id": "deepseek/deepseek-v4-pro", "name": "DeepSeek V4 Pro", "enabled": true, "band": "off-peak", "pricing": { "input": 0.66, "output": 1.98, "cacheRead": 0.022, "cacheWrite": 0.66 } }
      ]
    }
  ]
}
```

### `GET /api/provider/v1/models`

Rev4a Provider Gateway — returns the models this deployment offers (enabled after
overrides, provider has a key). A missing or wrong token gets an empty list, not a 401.

**Auth:** Bearer token (must match `rev4a` key in `<REV4A_DATA_DIR>/data/provider-keys.json`)

**Response (authenticated):**
```json
{
  "object": "list",
  "total": 9,
  "data": [
    { "id": "deepseek/deepseek-flash", "object": "model", "created": 1700000000, "owned_by": "deepseek", "permission": [], "root": "deepseek/deepseek-flash" }
  ]
}
```

**Response (unauthenticated):**
```json
{ "object": "list", "total": 0, "data": [] }
```

### `POST /api/provider/v1/chat/completions`

A model the deployment does not offer is refused with `400` before anything reaches
upstream. Routing fields that would let the upstream choose another model — `models`,
`route`, `preset` — are removed from the body before forwarding.

Rev4a Provider Gateway — proxy chat completions to the correct upstream.

**Auth:** Bearer token (must match `rev4a` key in `<REV4A_DATA_DIR>/data/provider-keys.json`)

**Body:**
```json
{
  "model": "rev4a/deepseek-flash",
  "messages": [{"role": "user", "content": "Hello"}]
}
```

**Error (401):**
```json
{ "error": { "message": "Invalid API key...", "type": "authentication_error" } }
```

**Error (502):** upstream request or body-read failure, including a malformed stored key:
```json
{ "error": { "message": "Gateway error: the upstream request failed", "type": "gateway_error" } }
```
The raw exception message is never returned or logged; only its name and optional
code are logged. Stored upstream keys with ASCII control characters are refused
before fetching. `POST /api/gateway/provider` rejects such keys with `400` before
trimming, writing or syncing (see [PROVIDERS.md](PROVIDERS.md)).

---

### `GET /api/models/details?id=<model id>`
Everything the details modal shows for one model, and nothing more: unknown optional
facts are omitted; `price` and `info` can be `null` when absent.

**Auth:** browser cookie or bearer token

**Response:**
```json
{
  "id": "glm/glm-5.3-flash", "name": "GLM-5.3 Flash", "provider": "glm",
  "modality": "text+image+video->text", "enabled": false, "deprecated": false,
  "price": { "input": 0.15, "output": 0.5, "source": "vendor", "scheduled": false },
  "details": { "description": "…", "created": "2026-08-26", "context": 1310720,
               "providerContext": 1048576, "maxOutput": 943718,
               "reasoning": { "mandatory": true, "default_effort": "max", "supported_efforts": ["max","high","low"] },
               "supportedParameters": ["tools","reasoning","…"],
               "benchmarks": { "design_arena": [ … ], "artificial_analysis": { … } },
               "huggingFaceId": "zai-org/GLM-5.3-Flash", "url": "https://openrouter.ai/…" },
  "info": null,
  "asOf": "2026-10-02T10:46:53.452Z",
  "detailsSource": "openrouter"
}
```

`price.source` is `openrouter` for an `openrouter/*` entry and `vendor` for a direct one,
which keeps prices honest: the refresh script never writes a vendor price. `price.scheduled`
identifies a time-of-day list price; the Gateway row separately shows the rate in force.
`details` comes
from the generated `model-details.json` (`npm run refresh:pricing`, see
`docs/dev/GATEWAY.md`), `info` from the catalogue's hand-written block, and `asOf` is when
the generated part was produced. An id the catalogue does not carry answers `404`.

**Errors:** `400` missing `id`, `404` unknown model.

### `GET /api/models`
Models eligible to be used: the catalogue filtered down to models that are enabled
(after overrides) and whose provider has a key configured, grouped by provider. Feeds the model pickers in the agent's
Model panel.

**Auth:** browser cookie or bearer token

**Response:**
```json
[
  {
    "provider": "DeepSeek",
    "emoji": "🧠",
    "models": [
      {
        "id": "deepseek/deepseek-flash",
        "label": "DeepSeek Flash (V4.1)",
        "input": 0.3,
        "output": 1.2,
        "deprecated": false
      }
    ]
  }
]
```

`input` and `output` are USD per 1M tokens, `null` when unpriced. `deprecated`
marks a name upstream has retired; it stays selectable and the pickers tag it.
See [GATEWAY.md](GATEWAY.md) for the deprecation lifecycle.

### `GET /api/gateway/provider/balance`
Remaining credit for one provider.

**Auth:** browser cookie or bearer token

**Query params:** `provider` — one of `deepseek`, `openrouter`, `glm`.

**Errors:** `502` when the provider's API cannot be reached or rejects the call. For `glm`, Z.AI's token-quota endpoint only serves Coding Plan subscriptions: a pay-as-you-go key gets `502` with `reason: "no-balance-api"` — Z.AI exposes no balance API for such accounts (verified 2026-09-16), and the Gateway hides the badge on this reason instead of offering a retry.

## Config

### `GET /api/config/env`
Read stored and runtime variables with `REV4A_` or `PROVIDER_` prefixes.

**Auth:** browser cookie or bearer token

**Response:** `{ "env": { "REV4A_PASSWORD": "...", ... } }`

Per-process keys are never included, from either the file or runtime environment:
`REV4A_SERVER_PID`, `REV4A_STARTED_AT`, `REV4A_RUNNING_VERSION`,
`REV4A_TERMINAL_SECRET`, `REV4A_SETUP_CODE`, `REV4A_LISTEN_STATE`,
`REV4A_DOTENV_KEYS` and `REV4A_SUPERVISED` (the shared
`RUNTIME_ONLY_ENV_KEYS` list in `lib/env-file.js`). Other allowed keys absent from
the file are supplemented from `process.env` for display.
The CLI-managed keys `REV4A_DOMAIN`, `REV4A_CADDY_FILE` and `REV4A_CADDY_MAIN` are hidden
from both sources.

File values use the shared `lib/env-file.js` reader, also used by the launcher,
authentication fallbacks, password setup and setup/restart: dotenv-style inline
comments are stripped from unquoted values, matching quotes are removed, quoted
`#` stays literal, double-quoted `\n`/`\r` are decoded and the last assignment wins,
including an empty one. CRLF, CR, LF, `export KEY=` and `KEY: value` are accepted.
Reading does not rewrite the file. Next.js's `$` expansion is separate; new writes
containing `$` remain refused.

### `PUT /api/config/env`
Update environment variables on the VPS host.

**Auth:** browser cookie or bearer token

**Body:** `{ "env": { "REV4A_PASSWORD": "newpass", ... } }`

**Side effects:**
- Patches the persistent data directory's `.env` (linked from the project root)
  by physical line, preserving CRLF, CR and LF separators. The last assignment of an
  edited key is replaced with `KEY=value` and its earlier duplicates are removed;
  clearing a stored non-empty value removes every assignment of that key. An absent
  non-empty key is appended. Rev4a edits `.env` automatically only when every line is blank, a comment or a one-line `KEY=value` (a quoted value closing on the same line). A file with a multi-line or unterminated quoted value, a value on the next line, text after a closing quote (including an inline comment such as `REV4A_TOKEN="t" # comment`), or a backslash immediately before a same-kind quote (including the closing quote) is ambiguous across tools: an edit then answers `409` and writes nothing (edit the file by hand), and the startup repair of runtime keys is skipped with a log line. Unchanged values, including inherited multi-line ones, are never an edit.
  Every other line, including unknown operator keys, comments, blank lines, order
  and line endings, is preserved. Stored parsed values are compared first, so
  unchanged empty assignments (`KEY=`, `KEY=""`, `KEY=''`) retain their original bytes. An unchanged full GET-to-PUT round trip
  performs no write
- After a file change, tries `sudo -n systemctl daemon-reload` (5 s, without blocking the server)
  so the next restart picks up the new environment. It is best effort: when it fails, for example
  because `sudo` needs a password, Rev4a logs a warning and the save still succeeds. A no-op save
  neither writes nor reloads
- Replaces `.env` atomically (temporary file in the same folder, fsync, rename) with a
  mode `0600` file, also when the previous one was `0644`; a symlinked `.env` stays a link
  and its target is replaced. A failed save answers `500`, leaves the previous file byte for
  byte and reloads nothing. The folder that holds the file must be writable: otherwise the
  error names it, and there is no in-place fallback. At startup the launcher independently tightens
  overly broad `.env` permissions and logs the repair once; no content change is
  needed for that repair
- Only keys prefixed with `REV4A_` or `PROVIDER_` are accepted. Runtime-only keys
  listed above are silently ignored, so older open tabs can still save
- Attempts to edit `REV4A_DOMAIN`, `REV4A_CADDY_FILE` or `REV4A_CADDY_MAIN` return `400`.
  Configure Domain mode on the host with the CLI.
- On Linux, Config uses `flock` to coordinate edits when it is available.
  When the executable is missing, Rev4a logs a warning once and continues the save.
- An absent key whose submitted value equals `process.env[key]` is ignored: it is
  an unchanged GET-injected value. A different non-empty value is a new setting
- Clearing a key absent from the file but non-empty in `process.env` rejects the
  entire request with `400`: `This value comes from the service environment, not .env; change it there.`
  Nothing is written or reloaded. Config displays the message and does not restart
- The Config client sends only values that differ from its last loaded/saved
  snapshot, including explicit clears
- Submitted keys use the shared assignment validator, which permits legacy dotted
  keys but rejects whitespace, control characters, `=` and a leading `#`.
  New or changed non-runtime values must be strings without CR, LF
  or NUL. Validation runs before any write. Clearing a stored non-empty value removes the key;
  space-only strings keep their previous behaviour. Non-string values, including
  `null`, are `400` rather than coerced or treated as removal

**Response:** `{ "status": "ok", "updated": ["REV4A_PASSWORD", ...] }`
`updated` lists keys whose assignment changed; ignored and unchanged keys are omitted.

**Writing:** values are serialised so Next.js and Rev4a read them back exactly (`#`, leading/trailing spaces or a leading quote -> single-quoted). `400` for a value containing `$` (`The value for <key> contains '$': Next.js expands it ...`: Next expands `$VAR` even single-quoted and overrides the launcher's value), for one that cannot be represented (a single quote together with leading/trailing spaces, `#` or a leading quote; a trailing backslash inside quotes: `The value for <key> cannot be stored in .env as typed ...`), or containing U+2028/U+2029 (`... contains a Unicode line separator ...`). `409` when `.env` itself is not plain (multi-line or ambiguous values): edit it by hand.

**Errors (400):** `Keys not allowed: ...`, `Invalid environment key: <key>`, or
`Invalid value for <key>: must be a string without CR, LF or NUL characters`.
An inherited-only clear returns `This value comes from the service environment, not .env; change it there.`

**Errors (500):** file read or write failure. Only ENOENT (a missing file) permits
starting from an empty file; any other read error aborts before writing. Password
setup, `writeEnvVar()` and the launcher's default configuration generation follow
the same rule.

### `POST /api/config/restart`
Restart all Rev4a services through the shared helper (1.29.0).

**Auth:** browser cookie or bearer token

**Response 200:** `{ "status": "ok", "restarting": true, "mode": "systemd" }` (or `"supervisor"`). After sending the response, the helper restarts its own `rev4a.service` or writes `<REV4A_DATA_DIR>/data/.restart-flag` for `rev4a serve`. Direct `next dev` returns `409` with `error` and `message` both **Restart Rev4a by hand to apply**, with no action scheduled. Preparation errors return `500`; execution failures after the response are logged.

---

## Sessions

### `GET /api/sessions`
Sessions of every agent, read from the `agent_sessions` table of `events.db` (filled by the daemon
from each agent's container). Default: running now or updated in the last 7 days, newest first, at
most 2000. Cron runs do not crowd out the other kinds: the other sessions are listed first and only the
newest 20 runs of each cron job (plus any run still running) fill what is left of the cap (`kind=cron_run` asks for them all, up to the
cap). Until the daemon has written the table the answer is empty, never an error.

**Auth:** browser cookie

**Query params (all optional):** `container`, `kind` (main, subagent, cron, cron_run, explicit, custom, direct, dashboard), `since` (ms; replaces the 7-day window), `active=1` (running only), `limit` (max 2000).

**Response:**
```json
{
  "sessions": [
    {
      "uid": "rev4a-agent_1|agent:main:subagent:3f2c",
      "container": "rev4a-agent_1", "agent_name": "Atlas",
      "session_key": "agent:main:subagent:3f2c", "session_id": "…",
      "kind": "subagent", "parent_uid": "rev4a-agent_1|agent:main:main",
      "parent_kind": "spawn", "spawn_depth": 1, "label": "Hygiene",
      "status": "done", "last_error": null,
      "model": "gpt-5.4", "provider": "openai-codex",
      "input_tokens": 12500, "output_tokens": 3200, "total_tokens": 15700,
      "cost_usd": null, "uses_subscription": true, "cron_job_id": null,
      "started_at": 1749200000000, "updated_at": 1749201000000, "ended_at": 1749201000000,
      "archived_at": null, "gone_at": null,
      "id": "agent:main:subagent:3f2c", "parent_id": "agent:main:main"
    }
  ],
  "total": 1,
  "version": 42
}
```

`parent_uid` is set only when the parent row exists in the same container (`parent_kind` is `spawn` for a
real sub-agent link, `cron` for a cron run, `nav` for a navigation parent). `cost_usd` is `null` when
OpenClaw did not price the session, never 0. `uses_subscription` is `true` when the session runs on a
ChatGPT subscription (`openai` or `openai-codex`) or on a Claude plan (`claude-cli`), the
`isSubscriptionProvider` rule in `lib/agent-costs.ts`; when the session's `provider` is `null`, the `provider` of the matching
`costs.db` `agent_cost_sessions` row for the same `(container, session_id)` decides. The Lineage shows
`subscription` instead of a dollar amount for such a session; `cost_usd` still carries OpenClaw's
figure and is not changed. The field is on every session object of `GET /api/sessions`,
`GET /api/session`, `GET /api/sessions/[id]`, and the SSE `sessions` and `sessions-delta` frames. `id` and `parent_id` are the old field names, kept for
one release. `version` changes whenever the daemon stored a change. `total` is the real number of matching
sessions: when it is larger than `sessions.length` the list was capped, and the Lineage page shows
"Showing N of M sessions".

---

### `GET /api/session?container=<name>&key=<session_key>`
One session with its events (the newest 20) and child sessions (rows whose parent is this key, same container; up to 50).

**Auth:** browser cookie

**Query params:** `key` (required), `container`. The old `id=<session key>` is accepted for one release and answers `400` when the key exists in more than one container.

**Response:**
```json
{ "session": { ...session... }, "children": [ ...sessions... ], "events": [ ...event rows... ] }
```

Events are those whose `data` carries this container; older events without it do not appear.

**Errors:** `400` missing key or ambiguous key; `404` not found.

---

### `GET /api/sessions/[id]`
Same as `GET /api/session`, with the session key in the path (`?container=` optional; `400` when ambiguous).

**Auth:** browser cookie or bearer token

**Response:** `{ "session": {…}, "events": [...], "children": [...] }`

**Errors:** `404` if the session does not exist.

---

## Costs

Agent costs come from `costs.db`: what each agent's own OpenClaw priced, copied by the
daemon (the queries are in `lib/agent-costs.ts` (spend) and `lib/cost-reconciliation.ts` (`vendor_balance`), on a read-only handle from `lib/costs-db.ts`). `GET /api/costs/usage` feeds the Costs
page, `GET /api/costs` the dashboard, `GET /api/costs/agent` the agent panel. `GET /api/stats`
and `GET /api/stats-since` were removed with the lineage rework; spend is only in `costs.db`.

### `GET /api/costs/usage?range=today|7d|30d`
What the agents spent in a range of UTC days, today included (default `7d`), read from
`costs.db` (written by the daemon every 5 minutes, see `docs/dev/DATABASE.md`). Rev4a
computes no cost: every figure is the one OpenClaw recorded with the prices Rev4a syncs.
Calls made with a ChatGPT subscription (provider `openai` or `openai-codex`) or on a Claude plan (provider `claude-cli`, an `anthropic` row of a day the agent's Claude Code rule was on) are left out of the spend in `totals`,
`daily`, `byAgent`, `byModel` and `proxy` (they are covered by the plan) and reported in `subscription`.
`sessions` keeps a session whose current provider is a subscription, with `usesSubscription: 1`. The
unpriced counts (`missing`, `unpriced`) stay as OpenClaw recorded them, subscription models included:
taking them out could hide an unpriced paid model.

**Auth:** browser cookie or Bearer

**Response:**
```json
{
  "available": true,
  "range": "7d",
  "startDate": "2026-09-21",
  "endDate": "2026-09-27",
  "intervalS": 300,
  "pricing": { "vendor": "DeepSeek", "band": "off-peak", "nextChange": 1790557200000, "source": "https://api-docs.deepseek.com/quick_start/pricing" },
  "totals": { "cost": 0.0086, "tokens": 114053, "input": 47436, "output": 2233, "cacheRead": 64384, "cacheWrite": 0,
              "inputCost": 0.0071, "outputCost": 0.0013, "cacheReadCost": 0.0002, "cacheWriteCost": 0, "missing": 0 },
  "daily": [ { "date": "2026-09-21", "cost": 0.0071, "tokens": 96806, "missing": 0 } ],
  "byAgent": [ { "container": "agent_9253eee3", "agentId": "agent_9253eee3", "name": "test", "cost": 0.0077, "tokens": 96806,
                 "missing": 0, "collectedAt": 1790526404843, "attemptedAt": 1790526404843, "error": null } ],
  "byModel": [ { "provider": "rev4a", "model": "deepseek/deepseek-flash", "cost": 0.0086, "tokens": 114053, "calls": 13 } ],
  "sessions": [ { "container": "agent_9253eee3", "agentName": "test", "sessionId": "…", "sessionKey": "agent:main:…", "label": "…",
                  "agentId": "main", "model": "deepseek/deepseek-flash", "cost": 0.004, "tokens": 18681, "missing": 0, "lastActivity": 1790322536609 } ],
  "unpriced": [ { "model": "rev4a/deepseek/deepseek-v4-flash", "calls": 84, "agents": ["test", "test 2"] } ],
  "reconciliation": [ { "vendor": "deepseek", "currency": "USD", "from": 1790529518869, "to": 1790536317000,
                        "billed": 0.02, "priced": 0.0171, "topUps": 0, "readings": 3, "comparable": true } ],
  "proxy": {
    "available": true,
    "recordedCost": 0.62, "meteredCost": 6.81, "combinedCost": 6.81,
    "byAgent": [ { "key": "agent_9253eee3", "container": "agent_9253eee3", "agentId": "agent_9253eee3", "name": "test",
                   "recorded": 0.62, "recordedTokens": 4100000, "combined": 6.81, "gap": 6.19, "flagged": true,
                   "metered": { "agent": "agent_9253eee3", "calls": 1417, "promptTokens": 91000000, "completionTokens": 310000,
                                "cachedTokens": 80000000, "errors": 12, "noUsage": 0, "cost": 6.81 } } ]
  },
  "subscription": {
    "totals": { "tokens": 52000, "calls": 14, "apiValue": 0.41, "unpricedCalls": 0 },
    "byAgent": [ { "container": "agent_9253eee3", "name": "test", "tokens": 52000, "calls": 14, "apiValue": 0.41, "unpricedCalls": 0 } ],
    "byModel": [ { "provider": "openai", "model": "gpt-5.4", "tokens": 52000, "calls": 14, "apiValue": 0.41, "unpricedCalls": 0 } ],
    "unpriced": []
  }
}
```

- `subscription` (additive): the calls made with a subscription (ChatGPT, Claude plan) over the range, all plans together, with `plans`: the same figures per plan (`id` `chatgpt` or `claude`, `label` "ChatGPT subscription" or "Claude subscription", `totals`, `byAgent`, `byModel`, `unpriced`), only the plans that have calls, kept out of every
  figure above. `apiValue` is what the calls would have cost at OpenAI API prices (OpenClaw's price
  catalog, refreshed every 6 hours): the saving the plan gives, not a spend. A model OpenClaw has no price
  for records tokens with cost 0: its calls are counted in `unpricedCalls` / `unpriced` (the page shows
  "no price", and "at least" on the total). Empty (`calls` and `tokens` 0) when there are none.

- `daily` has one entry per day of the range, zeros included.
- `missing` counts calls OpenClaw could not price (no price for their model): they are in
  the tokens, not in the cost. `unpriced` lists them by model over each agent's last 30
  days.
- `byAgent` holds every agent read, running or not, with use in the range, an error, or
  a read in the last 15 minutes; `error` is why its last read stored nothing (OpenClaw's
  own reason, e.g. "Gateway not reachable…"). An agent still being read (`attemptedAt`
  within 3 × `intervalS`) with an `error` or a `collectedAt` older than that is not
  current; a stopped or deleted agent is no longer read and keeps its last figures.
- `sessions`: the 20 most expensive sessions active in the range; a session's figures are
  its total over the last 30 days.
- `pricing`: the band DeepSeek bills at now and when it changes, when a DeepSeek model is
  on offer; `null` otherwise.
- `reconciliation`: per vendor with a configured key (DeepSeek, OpenRouter), what it
  billed next to what the agents priced over the same hourly readings — `{ vendor,
  currency, from, to, billed, priced, topUps, readings, comparable }`. `billed` is the
  balance drop (DeepSeek; rises are `topUps`, not spend) or the usage growth (OpenRouter);
  `priced` the growth of the agents' total for that vendor's models. `billed`/`priced`
  are `null` until two readings exist; `comparable` is false for a non-USD balance.
  `vendor` is the lowercase key (`deepseek`, `openrouter`); `pricing.vendor` is a display
  name. Known gaps, shown rather than corrected: the same key may also pay for the
  assistant or clients outside Rev4a; a top-up and spend in the same hour net out; an
  agent missed by a pass joins the agents' total one pass later; calls never priced are
  priced by OpenClaw when read, so the agents' total can grow for calls made earlier.
- `proxy`: what the Rev4a provider proxy metered over the same UTC days (`proxy_usage_hourly`, written
  by the proxy for every call it carries, with the provider's own token counts and `priceAt()` at the time
  of the call), next to each agent's recorded figure. `byAgent` pairs them by AGENT_ID (the
  authenticated agent proxy token; legacy shared-key/`REV4A_API_KEY` callers still use
  `x-rev4a-agent`, with its existing bounded resolution): `recorded` is OpenClaw's, `metered`
  the proxy's (`null` when nothing went through the proxy), `combined` the larger of the two, `gap` the
  proxy's excess (0 if none), `flagged` true when the proxy saw more than 20 % and more than 0.10 USD above
  the agent (never true for `unknown` and `assistant`, which have no recorded figure). Proxy rows
  under both an agent's AGENT_ID and its container name are merged into that agent before `combined` is computed. Agents left out of `byAgent` (stopped, nothing recorded in the range) are still paired by AGENT_ID or container name, with a recorded figure of 0.
  Token ids retained in the historical `agent_cost_sources` known set still receive
  attribution after deletion, exactly like legacy headers naming them. Deletion removes
  the container holding the token; revoke copied tokens by rotating the shared gateway
  key, then sync running agents for fresh tokens (stopped containers also sync).
  Callers no known agent claims are listed on their own with `container`/`name` null:
  `agent: "unknown"` (a token id outside that set, or a legacy caller without a valid
  accepted header; token identities ignore the header) and
  `agent: "assistant"` (PULSE). `recordedCost`, `meteredCost` and `combinedCost` are sums over those
  lines; `combinedCost` is the spend the page counts. The `unknown` line keeps its metered figures but its
  `combined` is 0: unidentified calls may be an agent's own spend that the agent already
  recorded (an agent not yet synced), so adding them would count it twice; `assistant` is added (PULSE
  is recorded nowhere else). `available: false` (no lines) when `costs.db`
  has no `proxy_usage_hourly` yet, or when reading it failed; `totals`, `daily` and the other lists are unchanged and stay the
  agents' own figures.
- `available: false` (zeros, empty lists) until the daemon has created `costs.db`.

**Errors:** `400` for another `range`; `500` when `costs.db` cannot be read.

---

### `GET /api/costs`
The dashboard's figures (without ChatGPT subscription calls): today's spend (UTC day), all-time spend, today's calls without a
price, and today's spend by model — from `costs.db`. The SSE stream (`GET /api/stream`)
uses the same UTC-day spend calculation for `today`.

**Auth:** browser cookie or Bearer

**Response:**
```json
{
  "today": 0.0112,
  "allTime": 0.0559,
  "allTimeSource": "agents_openclaw",
  "missingToday": 0,
  "byModel": [ { "model": "deepseek/deepseek-flash", "cost_usd": 0.0112, "tokens": 244157, "calls": 7 } ]
}
```

`byModel` lists the models that cost something today; the free and unpriced ones are on the
Costs page.

**Errors:** `500` when `costs.db` cannot be read.

---

### `GET /api/costs/agent?container=<name>`
One agent's spend for its panel, from `costs.db`.

**Auth:** browser cookie or Bearer

**Response:** `{ "available": true, "intervalS": 300, "pricing": { "vendor": "DeepSeek", "band": "off-peak", "nextChange": 1790532000000, "source": "https://api-docs.deepseek.com/quick_start/pricing" }, "today": 0.011, "week": 0.019,
"month": 0.022, "tokensMonth": 2409574, "topModel": { "model": "deepseek/deepseek-flash",
"cost": 0.022 }, "unpricedMonth": 81, "subscription": null, "collectedAt": 1790529516737, "error": null }` —
UTC days (today, last 7, last 30); `pricing` is the band billed right now, the same object
the Costs page header shows (`null` when no scheduled model is on offer); `collectedAt`/`error`
`subscription` is `{ tokens, calls, apiValue, unpricedCalls }` over the 30 days when the agent made calls with a subscription (ChatGPT or Claude plan; covered by the plan, not in the figures above), `null` otherwise; `subscriptions` (additive) is the same per plan: `[{ id, label, tokens, calls, apiValue, unpricedCalls }]`, empty when there are none;
from the agent's last read. Before `costs.db` exists, the response is
`{ "available": false, "intervalS": 300, "pricing": null }` (or the current pricing
object when a scheduled model is on offer).

**Errors:** `400` for an invalid container name; `500` when `costs.db` cannot be read.

---

## Events

### `GET /api/events?limit=50`
Events from the retained history, sorted by timestamp descending, then ID descending.

**Auth:** browser cookie or Bearer token

| Query parameter | Behaviour |
|---|---|
| `limit` | Defaults to 50 and clamps to 1–500. |
| `group` | Optional. `errors`, `sessions` or `system`. Omit for all groups. |
| `container` | Optional. Exact Docker container name from `data.container`. System-session events are only included when this parameter is omitted. |
| `before_ts` and `before_id` | Optional pair of safe integers. Pass the last row's raw `ts` (Unix milliseconds) and `id`. The next page contains only rows with a lower timestamp or the same timestamp and a lower ID. Keep the same filters on each request. |

Each event belongs to one group. **Errors** includes `session_failed`,
`session_aborted`, `fail`, `spawn_timeout` and types containing `error` or `fail`
regardless of case. The remaining events belong to **Agents & system** if the
type is `system_anomaly`, `agent_created` or `agent_deleted`, or if the session ID
is `system` or starts with `system:`. **Sessions** includes everything else.

A page shorter than the requested limit ends the history. Requests with only
`limit` keep the existing response. On a fresh install where `events.db` does not
exist yet, every form answers `[]` (the database is created first).

**Errors:** `400` with an `error` message for an unknown group, an empty or
invalid container name, a missing cursor partner, or a cursor value that is
not a safe integer.

**Response:**
```json
[
  {
    "id": 1042,
    "ts": 1749201500000,
    "session_id": "agent:ops:subagent:uuid",
    "type": "subagent_spawned",
    "data": "{\"container\":\"rev4a-agent_1\"}",
    "session_label": "Hygiene",
    "agent_name": "Atlas",
    "container": "rev4a-agent_1"
  }
]
```

Each row also carries `session_label` and `agent_name` (from the session row of the same container, `null` when there is none) and `container` (from `data.container`, `null` for events without one).

---

### `GET /api/stream`
Server-Sent Events stream. It polls immediately and every 5 s. It sends `events` for new rows of the
`events` table when there are any, and `costs` on each poll with today's UTC spend, the same figure
as `GET /api/costs`.

| Query parameter | Behaviour |
|---|---|
| `delta` | `1` asks for `sessions-delta` updates and resumable event frames. |
| `after` | Optional. The last event checkpoint, a single non-negative safe integer written with digits only. Invalid or repeated values are ignored. |
| `generation` | With `delta=1`, send the opaque database generation received with the checkpoint. A different generation invalidates `after`; a missing or malformed one is ignored, and `after` is then used as given. |

An `events` frame carries up to 50 arrival rows in `data`, in ascending `id` order, with the same fields
as `GET /api/events`. A normal frame carries the rows written past the checkpoint, regardless of timestamp.
With `delta=1` it carries `cursor` and `generation`; save both from the last received frame and send
both on reconnect. An idle poll with a valid checkpoint sends no event frame.

A successful first read without a checkpoint sends an explicit resync, even when the table is empty
(`cursor: 0`). Resync also occurs when more than 50 rows are waiting, when the database file generation
changes, or when the highest stored ID drops below the checkpoint. A resync carries `reset: true`,
the newest arrivals by ID in `data`, and a separate `snapshot`: the dashboard's newest 50 rows by
`ts DESC, id DESC`, taken in the same read transaction as `cursor`. The snapshot replaces the dashboard
list; consumers of filtered or older history restart paging from `GET /api/events` after the resync.
Read failures emit no event frame and do not advance the checkpoint. File replacement is detected
after reconnect or the scheduled delta handle reopen (every 60 seconds, so within about 65). Same-file changes that do
not lower the highest ID, such as a partial deletion, do not invalidate the checkpoint.

Without `delta=1`, event frames keep the original `{type, data}` shape, including on overflow, and no
empty frame is sent. Neither mode replays the full event backlog. Older open tabs can still read
the frames; reload them after upgrade to get gap recovery. After rollback, a new tab or an existing
tab without a negotiated checkpoint uses the legacy frames as ordinary arrivals, not as snapshots.
The events database, agents and `GET /api/events` contract do not change.

The first `sessions` frame after each connection carries the default list from `GET /api/sessions`
(at most 2,000 rows) and `total`, the number of matching sessions before trimming. With
`?delta=1`, later updates use `sessions-delta`. Replace or insert each complete row in `upsert`
by `uid`, delete the UIDs in `remove`, and take the new `total`. Sort by `updated_at` or
`started_at` when `updated_at` is null (zero if both are null), newest first, then by `container`
and `session_key` in ascending string order. An update to the total alone has empty `upsert` and
`remove` arrays. If the combined number of upserts and removals exceeds half the current list
length, the stream sends a full `sessions` frame. An unchanged list and total produce no sessions
frame.

Without `delta=1`, the stream sends full `sessions` frames on the first poll and when the
collector version or the original rounded costs signature changes. A costs database that cannot
be read leaves the sessions available with the prices stored in the events database.

Connections can reuse a list computed less than 5 seconds ago for the same database files,
collector version, and costs signature. Delta connections also refresh when rows age out of
the default window and recheck the full list at least every 60 seconds, even if the change
signals stay the same.

**Auth:** browser cookie or Bearer

**Event format:**
```
data: {"type":"events","data":[{"id":1042,"ts":1749201500000,"session_id":"agent:ops:subagent:uuid","type":"subagent_spawned","data":"{\"container\":\"rev4a-agent_1\"}","session_label":"Hygiene","agent_name":"Atlas","container":"rev4a-agent_1"}]}

data: {"type":"events","data":[...],"cursor":1042,"generation":"<opaque generation>","reset":true,"snapshot":[...]}

data: {"type":"sessions","data":[...],"total":120}

data: {"type":"sessions-delta","upsert":[],"remove":["agent_1|agent:main:session"],"total":119}

data: {"type":"costs","data":{"today":0.0112}}
```

Use `EventSource` in the browser or `curl -N` for testing.

---

## Agents

### `GET /api/agents`
List running and stopped agent containers (Docker containers with `AGENT_ID` label) with full metadata.

The container list can be up to 3 seconds old and the image list, used for versions and update badges, up to
30 seconds; a change made through Rev4a shows at the next read. Each container is inspected live. Without the
image list the agents are still listed; without the container list the route answers `500`.

**Auth:** browser cookie

**Response:**
```json
[
  {
    "id": "abc123def456",
    "agentId": "prometheus",
    "name": "prometheus",
    "image": "openclaw-agent-base:2026.9.3",
    "imageTag": "2026.9.3",
    "template": "prometheus",
    "status": "running",
    "state": "running",
    "ports": "",
    "ip": "172.19.0.5",
    "created": "2026-07-01T16:58:42.876829416Z",
    "env": ["AGENT_ID=prometheus", "AGENT_TEMPLATE=prometheus"],
    "controlPort": "3033",
    "controlUiHostIp": null,
    "publicUrl": null,
    "domainConfigured": false,
    "portBindings": null,
    "portsDiffer": false,
    "openclawVersion": "2026.10.10",
    "versionRetired": false,
    "updateAvailable": false,
    "newBuildAvailable": false
  }
]
```

**Notes:**
- `portsDiffer` (1.29.0) compares inspected port bindings with the current agent-port setting,
  read once per request, using the same `publishesDifferently` rule as `/api/system/listen`.
  Unset/empty means false; explicit `all` also detects restricted bindings.
  The comparison and rebuild skip dynamic bindings with an empty `HostPort`. Rev4a always
  publishes explicit host ports.
- `openclawVersion` comes from the image's `org.opencontainers.image.version` label (read by
  image id, so also for an image that lost every tag) or version tag, else from
  `openclaw --version` inside the running container (cached per Docker container id and
  image id, or name + image id without a container id; ten minutes on success, five on
  failure; only metadata is cached per image id). A stopped agent whose image carries
  neither returns its own unexpired cached exec version, or `null` without one. Exec-derived versions
  remain available for display and update planning, but never select recreate/edit images.
  Malformed image tag arrays (including any non-string element) are treated as
  unknown metadata; they do not fail the agent listing.
- `versionRetired` is `true` when the agent's OpenClaw is older than every version this Rev4a supports; `false`
  also when its version cannot be read.
- `updateAvailable` is `true` when a newer supported OpenClaw version is downloaded.
- `newBuildAvailable` is `true` when the image this release pins for the agent's version is
  downloaded and the agent's container runs a different image id (a recreate moves it).
  The version must come from image metadata (including inspection by id); an exec-only
  legacy version never produces this prompt because recreate retains that image id.
- `controlPort` is the host port published for the Control UI. Authenticated links are
  issued by `GET /api/agents/[id]/open-control-ui`.
- `publicUrl` (1.30.0) is the credential-free HTTPS origin for the running agent's managed
  Control UI route when its upstream port matches the current Docker publish, or `null` when unavailable.
- `domainConfigured` (1.30.0) indicates whether `REV4A_DOMAIN` is set. When true and `publicUrl`
  is `null`, the UI can retry discovery on Open while Caddy is catching up.
- `portBindings` is the inspected `HostConfig.PortBindings` map, or `null` when unavailable.
  The Ports panel uses each publish's address to show an SSH tunnel command.
- `controlUiHostIp` is the host address the Control UI port is published on (`HostConfig.PortBindings`), or `null`
  (empty or wildcard: every interface). Set by `REV4A_AGENT_PORTS_LISTEN`; the Open button uses it to offer the SSH
  tunnel when the port is not reachable from the browser. Never a token.
- Containers are discovered via Docker API with label filter `AGENT_ID`
- OpenClaw agent templates are reported from the container's `AGENT_TEMPLATE` environment variable, with `custom` as the fallback when the variable is absent.

---

### `GET /api/settings/agent-list`

Returns the Agents page preferences from `REV4A_DATA/settings.json` with
`Cache-Control: no-store`. The default is `{ "sort": "name", "pinned": [] }`.
Pins are stable `AGENT_ID` values. At most 500 valid, distinct IDs are returned.

**Auth:** browser cookie or Bearer token

### `PUT /api/settings/agent-list`

Send exactly `{ "sort": "name" }` or `{ "sort": "status" }` to change the sort mode.
Send exactly `{ "agentId": "agent_1234abcd", "pinned": true }` to pin an agent,
or set `pinned` to `false` to unpin it. The response is the full `{ sort, pinned }`
object. Pinning and unpinning the same ID repeatedly is safe.

**Auth:** browser cookie or Bearer token

Pinning checks a fresh Docker container list. A successful pin request removes saved
pins for missing containers (not for an agent with an operation running: a Recreate, Edit or
Update replaces its container) before applying the 500-pin limit. When a newer pin or unpin of the same agent
arrives while a pin is still waiting for Docker, the newer request wins and the older one
answers with the saved preferences without writing. Unpinning works while
Docker is unavailable.

- `404` with `{ "error": "This agent no longer exists" }` when the agent is absent or has been marked for deletion.
- `503` with `{ "error": "Docker is not answering; try again" }` when the container list is unavailable.

Both errors leave saved preferences intact.

Invalid JSON, fields, sort modes and agent IDs return 400, and so does a pin past the
limit of 500 pinned agents. A failed save returns 500.

---

### `GET /api/agents/live-summary`

Returns the Agents list's spend and session activity in one response. Requires a
dashboard session cookie or Bearer token and sends `Cache-Control: no-store`.
The server reuses a snapshot for up to five seconds within the same dashboard day.
`X-Rev4a-Snapshot-Age` reports its age in milliseconds at response time.

```json
{
  "asOf": 1796896800000,
  "timezone": "Europe/Rome",
  "dayStart": 1796857200000,
  "costs": { "agent-1": { "today": 0.0065 } },
  "sessions": {
    "agent-1-container": { "running": 2, "subagents": 1, "lastActivityAt": 1796896680000, "seenAt": 1796896740000 }
  }
}
```

- `asOf` is the response snapshot time and `dayStart` is midnight in the dashboard
  time zone. All response timestamps are Unix milliseconds. Session timestamps can
  be `null`.
- `costs` is keyed by `agentId`. `today` is an unrounded USD estimate for calls
  metered by the provider proxy, using the Rev4a price catalogue. Calls with no
  usage data or an unpriced model contribute zero. Subscription calls and the
  `assistant` and `unknown` buckets are excluded. In zones with a non-whole-hour
  offset, the total starts at the beginning of the UTC hour containing midnight.
  An agent missing from an available cost map has zero metered spend.
- `sessions` is keyed by container `name`. It counts rows with `status = 'running'`
  and `gone_at IS NULL` that the daemon saw within ten minutes of `seenAt`.
  `subagents` is the subset with `kind = 'subagent'` or a session key matching
  `agent:%:subagent:%`. `lastActivityAt` is the largest activity timestamp (using
  the start time if needed), and `seenAt` is the latest collector observation
  among rows with `gone_at IS NULL`.
  The daemon polls agents in turn, so results can lag by minutes. The list
  displays a dash when `seenAt` is missing or more than ten minutes old. A
  container with no session rows also shows a dash.
- Each map is independently `null` if its source file or table is missing or
  unreadable. An available source with no matching rows returns an empty object.

### `GET /api/agents/gateway`
Whether each agent's Gateway has finished starting. Docker reports a container `running` at
once; the Gateway inside needs seconds to minutes. The list route answers from Docker alone, so
this one runs a readiness probe inside each running container.

**Auth:** browser cookie

**Response:**
```json
{
  "agents": {
    "prometheus": { "state": "ready", "startedAtMs": 1760000000000, "blocksOpen": false, "checkedAtMs": 1760000123456 },
    "atlas": { "state": "starting", "startedAtMs": 1760000100000, "blocksOpen": true, "checkedAtMs": 1760000123456 },
    "argus": { "state": "stopped", "startedAtMs": null, "blocksOpen": false, "checkedAtMs": 1760000123456 }
  }
}
```

**Notes:**
- `state` is `stopped`, `starting`, `ready`, `not_ready` or `unknown` (`lib/gateway-state.ts`).
  `ready` is the `/startupz` rule of `lib/agent-readiness.ts` (`probeGateway`): HTTP 200 with
  `status: "started"`. A running agent that is not ready is `starting` for 10 minutes after
  the budget anchor (below), then `not_ready`; a 503 and no answer at all (refused, timeout) both count as not ready. An HTTP answer that is neither (a 200 without `started`, a 404: `probeGateway` answered `unexpected`) is `unknown`. `unknown` also means the exec, the probe or the inspect failed for that
  agent (`probeGateway` answered `error`, which is never cached); the UI treats it like `ready`.
- `blocksOpen` (additive boolean) is true only when the Gateway answered 503, the state is `starting`, `RestartCount` is 0 and the start time is readable: the same cases the Open route refuses. No answer, `unexpected`, `error`, `not_ready` and `stopped` are false. The page disables Open only on `blocksOpen === true`.
- `startedAtMs` is the budget anchor: the first start Rev4a saw for the container id. Docker resets `State.StartedAt` at every restart-policy restart, so a crash loop would otherwise stay `starting`; the anchor stays while `RestartCount` grows and moves to the new `StartedAt` when it drops (or is 0 with a new start time: a manual restart or start). It is cleared when the Gateway is ready, dropped when the container disappears, and kept in memory only: after a Rev4a restart a container with `RestartCount` 0 is anchored again at its `StartedAt` (same clock), while a policy-restarted one starts a new 10 minutes. Known limit: a loop whose Gateway becomes ready for a moment in each run clears the anchor every time, so it never reaches `not_ready`. For `stopped` the field is null; for `ready` it is Docker's `StartedAt`.
- A container Docker lists as `restarting` is not probed (no `docker exec` into it): it counts as running with no answer, so it shows `starting`, then `not_ready` by the anchor, with `blocksOpen` false, instead of `stopped`.
- A stopped container is `stopped` and is never probed. Running containers are probed
  asynchronously (`docker exec` through `execFile`, never a blocking call), at most 4 at a time, 3 s each.
- Cached per container and `StartedAt` (a restart starts over): a `ready` answer for 60 s,
  `starting` and no answer for 2 s; concurrent requests share one probe.
- `{ "agents": {} }` when Docker is unavailable.

---

### `GET /api/agents/ports`
The host ports held by any container, running or stopped: the set the validators in
`lib/agent-ports.ts` take, sorted ascending. In Domain mode the list also includes Caddy-reserved ports
from the managed file, covering the dashboard upstream and routed agent ports. After an unconfirmed reload,
the candidate file supplies the reservations.
Backed by the shared lookup
(`getUsedHostPorts()`, `lib/agent-ports-server.ts`), which reads every container's
`HostConfig.PortBindings` — a stopped container keeps its block while `docker ps -a` and
the API's container list report nothing for it.

**Auth:** `rev4a_token` cookie or `Authorization: Bearer <REV4A_TOKEN>`

**Response:**
```json
{ "ports": [3700, 3701, 3710, 3711, 3741, 5555] }
```

The Edit panel fetches it when it opens and the create form refreshes it on mount (the
page also receives it as a prop), so both validate a range as the operator types, against
the same numbers and with the same messages, and both disable their action while the range
is refused.

In Domain mode, an unreadable managed file or a failure to acquire its directory lock returns HTTP `503`.
The JSON `error` explains why host port allocation is paused.

---

### `GET /api/agents/models-summary`
One row per agent container, running or not: the model it runs and whether that
model is still in good standing. Feeds the model chip on the agent cards. Running
agents are read with `docker exec`, others with `docker cp`. If Docker cannot be
reached the route answers `503` with an `error`, not an empty list.

The per-agent config summary has a 30-second freshness TTL. Gateway model
writes, catalogue sync, subscription model changes, start, stop, restart and
delete invalidate that agent's summary. The route reads the model catalogue
separately on each request to calculate health.

`primary` and `health` use the effective primary in the same order as
`PUT /api/gateway/agent` with `onlyIfUnset`. Fallback metadata comes from
`agents.defaults.model`.

**Auth:** any auth method

**Response:**
```json
{
  "agents": [
    {
      "agentId": "atlas",
      "containerName": "openclaw-atlas",
      "primary": "rev4a/deepseek/deepseek-flash",
      "fallbackCount": 0,
      "firstFallback": null,
      "health": "ok"
    }
  ]
}
```

`health`, ordered by the remedy each needs:

| value | meaning | remedy |
|---|---|---|
| `missing` | the primary is not in the catalogue at all | pick another model |
| `disabled` | in the catalogue but not offered — unchecked, or its provider has no key; the proxy refuses it | pick another model |
| `out-of-sync` | offered by the gateway, absent from this container's synced copy | Sync All Agents |
| `deprecated` | works, on a name upstream has retired | switch when convenient |
| `ok` | usable | — |
| `unset` | no primary configured | — |
| `unknown` | the container did not answer | — |

### `GET /api/agents/[id]/model`
The model configuration of one agent. The route inspects the container by agent ID
and checks its `AGENT_ID` label. If that lookup misses, it falls back to a Docker list
filtered by the label, including stopped containers. Both calls are asynchronous.
Writes still go to `PUT /api/gateway/agent`.

**Auth:** any auth method

**Response:**
```json
{
  "agentId": "atlas",
  "reachable": true,
  "primary": "rev4a/deepseek/deepseek-flash",
  "fallbacks": [],
  "resolvable": true,
  "catalogueSize": 41,
  "primaryStatus": "offered"
}
```

`resolvable` is tri-state. `false` means the primary is absent from the catalogue
synced into that container, usually because the model was disabled on the Gateway
page while this agent still pointed at it. `true` means it is present. `null` means
the question does not apply: either the container did not answer, or no primary is
set.

When `reachable` is `false` the container did not answer, `primary` and `fallbacks`
come back empty rather than read, and **`catalogueSize` is omitted entirely** — it
is present only on the reachable branch.

`primaryStatus`, also reachable branch only, says why the primary would fail
regardless of this container: `offered`, `disabled` (unchecked, or its provider has
no key) or `missing` (no longer in the catalogue). `null` when no primary is set.
`resolvable` answers a different question — whether *this container's* synced copy
has it — so `offered` with `resolvable: false` means the container is out of sync.

### `POST /api/agents/create`
Create a new agent container from a template. `docker run` is spawned without a shell and the gateway token is handed to docker through its environment (`-e OPENCLAW_GATEWAY_TOKEN`), so it never appears in argv; error messages returned or logged have the token replaced with `***`. Since 1.30.0 the success response no longer returns the gateway token (`controlToken`); Open builds the Control UI link server-side. Every Docker call in the route and in its rollback is asynchronous, so other requests are served while an agent is being created or cleaned up.

**Auth:** `requireAuthJWT` accepts a session cookie or the configured `REV4A_TOKEN` as a bearer token.

**Body:**
```json
{
  "name": "my-agent",
  "template": "custom",
  "portRange": "3700-3709",
  "model": "deepseek/deepseek-flash",
  "fallbacks": []
}
```

| Field | Required | Description |
|---|---|---|
| `name` | yes | Display name (`AGENT_NAME`); the container name and `AGENT_ID` are generated (`agent_<hex>`) |
| `template` | yes | Template name (directory in `agent-templates/`) |
| `portRange` | no | Optional port range (e.g. `3700-3709`) or single port (e.g. `3700`). Default: auto-assigned 10-port block, chosen by `findAvailablePortBlock()` |
| `model` | no | Primary model id in any form the proxy accepts. The model must be offered by this deployment (in the catalogue, enabled, provider has a key), otherwise `400`. A missing or empty string defaults to `rev4a/deepseek/deepseek-flash` when `noModel` is absent or false |
| `noModel` | no | Boolean. Set to `true` to create without a primary or fallbacks. Omit `model` or send an empty string, and omit `fallbacks`. Invalid values or conflicting fields return `400` |
| `fallbacks` | no | Array of fallback model IDs. Allowed when `noModel` is absent or false |
| `memoryLimitMb` | no | Memory limit in MB, an integer from 256 to 1048576 (1 TiB). Absent, `null`, `0` or `''` mean no memory limit. Validated before anything is created (`400` on a bad value). Adds `--memory <bytes> --memory-swap <bytes>` when set (swap equals the limit). |
| `cpuLimitCores` | no | Number or decimal string from 0.1 through Docker's core count, with up to two decimal places. Absent, `null` or empty means no CPU limit. Invalid values return `400` before Docker mutation, and `503` means Docker did not report its core count. When set, adds `--cpus <cores>` to `docker run`. |

**Gateway readiness.** Create waits up to 300 s for `/startupz` on native and emulated images. During the wait it reads the container state with the Docker CLI (`docker inspect`, the same client and engine as `docker run`, never the API socket, which can point at another engine) and fails at once when the container has exited, is restarting, or the CLI says it does not exist. A Gateway that answers ready on a running container is kept even after an earlier restart; the server logs the restart count. A failed state read without a confirmed exit or removal lets the wait continue. The route declares `maxDuration` 600 s (enforced only by platforms that apply it; a self-hosted `rev4a serve` does not cut requests).

**Reservation.** From just before `docker run` until the response, rollback included, the agent counts as busy: Start, Stop, Restart, Delete, Recreate, Edit, Update, Restore, backups and limit changes on it answer `409` ("This agent is still being created…"). Workspace, channel and provider writes are not refused: they share the config lock or replace single files. A create that hangs cannot be cancelled with Delete; it ends by itself at the readiness deadline and cleans up. The reservation is in memory, so a Rev4a restart ends it.

**Ports.** `portRange` is checked at the start (`400`). The Create page sends it only when the user typed one; a suggestion left untouched means automatic. The ports are settled just before `docker run`, one create at a time, with a fresh read of the ports in use: two creates sent together get different automatic blocks, and the second of two with the same typed range gets `400`. If Docker cannot say which ports are in use, nothing is created (`500`).

**Rollback.** After `docker run` is attempted, a failed run or readiness check triggers cleanup of the container and the data volume `agent-<container>-data`. Cleanup keeps a volume if it existed before the request or Docker could not confirm its prior state. The response describes what was removed, for example "The agent and its data were removed." The server logs the removal (`[agent:create] rollback: …`). Container removal uses immediate force removal with a 30 s deadline; when Docker answers "No such container" (the container already went away) it counts as removed, so the volume this request created is still removed. Before cleanup on a readiness failure, Create tries for up to 10 s to read the last 50 container log lines and saves them to `<REV4A_DATA>/create-failures/<container>-<time>.log` (directory 0700, file 0600; the 5 newest files are kept). Gateway output can quote configuration and credentials, so it never goes to the server log, which gets one line with the file path; the file sits next to `data/provider-keys.json` and adds no reader. Known Gateway tokens and provider keys (raw and JSON-escaped) and common credential shapes are also masked, and each line is capped at 500 characters before any pattern runs.

**Readiness errors (500).** The examples below show the response when cleanup removes both the container and its volume. Emulated images include the hint "(the image runs under emulation on this host, so it is slower)".

- "The agent's gateway stopped while starting (the container exited or restarted). The agent and its data were removed. The gateway's last output was saved as create-failures/<file> in the Rev4a data directory." (the last sentence is present only when the file was written; it is appended to the timeout messages too)
- "Container started but its gateway did not finish starting within 300s. The agent and its data were removed. Try again."
- "Container started but its gateway did not finish starting within 300s: the host CPU was saturated (7.2 of 8 cores busy; busiest: Giroso, build-worker). The agent and its data were removed. Try again when the busy agents have finished, or stop them." On timeout Create reads the host's own CPU counters (`os.cpus()`) twice, 1 s apart, within 6 s: saturated means at least 80% of the host's CPU time was busy. This is measured only on Linux with the Docker CLI on its default local engine (no `DOCKER_HOST`, no `DOCKER_CONTEXT`, no other current context), where Node runs on the Docker host; elsewhere no CPU sentence is added. The host reading never waits for Docker. One `docker stats --no-stream` (every container in one daemon pass, same engine as `docker run`) only ranks the busiest other containers, shown by their agent name; when it is late or fails the names are left out.

**Every agent is created with a host port mapping:**
- Port block: `-p <start>-<end>:3000-<3000+offset>` — maps a range of host ports to the same range starting at container port 3000
- Single port: `-p <port>:3000` — maps a single host port to container port 3000
- Control UI: the wizard's Open button goes through `GET /api/agents/[id]/open-control-ui`, like the Agents page
- Port 3740 is reserved for Rev4a
- A port held by any container, running or stopped, is refused (`400`): the shared lookup
  reads every container's bindings (`lib/agent-ports-server.ts`), because a stopped
  container keeps its allocation while `docker ps -a` and the API's list report none
- Image: `openclaw-agent-base:<version>`, the newest supported OpenClaw version downloaded here; `409` when none is

**Response:**
```json
{
  "success": true,
  "containerId": "00f5de1eb08d...",
  "containerName": "agent_2a3c3a07",
  "displayName": "my-agent",
  "image": "openclaw-agent-base:2026.9.3",
  "network": "rev4a-network",
  "port": 3700,
  "portEnd": 3709,
  "isBlock": true,
  "portDisplay": "3700-3709",
  "noModel": false,
  "warnings": []
}
```

A successful response always includes `warnings`, an array of entries with a
`step` and a fixed, credential-free `message`. An empty array means none of the
four steps below reported a failure. If one fails after readiness, the response keeps
`success: true` and the container and volume stay in place.

| `step` | Failed operation | Recovery action |
|---|---|---|
| `config` | Create-specific configuration write | Set the model again from the agent's Model section |
| `runtime` | At least one Rev4a runtime patch | Recreate the agent |
| `provider` | Write of the Rev4a provider block | Run **Sync All Agents** on the Gateway page |
| `token` | Write of a gateway token saved while the create was running | Save the token again (**Gateway token**, **Save & Sync**) |

**Post-creation pipeline:**
1. OpenClaw gateway starts with `--allow-unconfigured` and uses the default config seeded by the image.
2. The route waits up to 300 s for the gateway on both native and emulated hosts. Docker
   ends the wait early if the container has exited, is restarting, or has disappeared.
   If the Gateway is ready after an earlier restart and the container is running, Create
   continues and records the restart count in the server log.
3. Once ready, atomically replaces `openclaw.json` in one write — `gateway.controlUi`,
   the system rules hook, the shared skills directory, `models.providers.rev4a`,
   `agents.defaults.model` (primary and fallbacks, always as `rev4a/<provider>/<model>`)
   and `update`. With `noModel: true` the config has no `agents.defaults.model` and the
   response reports `noModel: true`. A config failure is logged with the shared
   `configErrorSummary`, and creation still returns the requested `noModel` status.
   The summary reports an error kind matching `/^(?:[A-Z][A-Za-z0-9]{0,40})?Error$/`
   (such as `SyntaxError` or `SubscriptionError`) and uses `Error` for other names.
   It can append one cause in parentheses: `exit N`, `timed out`, `output too large`,
   or `Docker not available`. It omits raw messages, command output and configuration
   contents. Update resolution notes also use this summary. The Gateway reloads
   the file by itself after a successful write.
4. Reads the file back and applies only the runtime settings that are missing (hooks, shared
   skills, Control UI access) with `openclaw config patch --stdin`: none after a successful
   write. The remaining patches still run when a patch fails. After a timeout the file is read
   again, and it is a failure only if the setting is still missing or the file cannot be read.
5. Patches `models.providers.rev4a` the same way, only when step 3 did not write it,
   independently of runtime patch outcomes.
   None of these writes needs a restart. `gateway.reload`
   defaults to `hybrid`, which hot-applies changes under `agents`, `models` and
   `routing`. `rev4a serve` generates the shared Gateway key at startup when it is
   missing, so the provider block can be written at create. A missing key skips
   the block without a warning; an unreadable `provider-keys.json` skips it with the
   `provider` warning (Sync All Agents can write the block only once the file is
   readable again). With a key present, an unreadable catalogue or a
   failed write produces a provider warning. A successful sync writes the block
   once the key and catalogue are available.

**Side effects:**
- Template files (`AGENTS.md`, `SOUL.md`, etc.) that the workspace does not have yet are written into it through `docker exec`
- An `agent_created` event is logged to `data/events.db` if available. An explicit
  no-model create records `model: null` and `noModel: true`. A model create records its
  selected or default model.

**Errors** include `400` for validation errors and explicitly requested ports
already in use, and `409` for an existing agent name or an unavailable base image.
A template directory that does not exist returns `400` with
`Template '<name>' not found. Available: <templates>`.
A memory admission refusal also returns `409` with `{ success: false, error, code }`.
For `insufficient-host`, `resources` contains the same breakdown as the preview below.

### `GET /api/agents/create/resources?limitMb=<n>`

**Auth:** `requireAuthJWT` accepts a session cookie or the configured `REV4A_TOKEN` as a bearer token.

Omit `limitMb` or leave it empty for an unlimited agent. The Create memory-limit
parser also accepts `0` for unlimited. An invalid value returns `400` with
`{ ok: false, error }`.

The route previews admission for the newest supported local image from current
Docker data and in-flight reservations. It performs Docker reads only. A failed
or timed-out image lookup returns `200` with `{ ok: false, code: 'unknown-host',
error: 'Docker could not be read. Check that Docker is running, then retry.' }`.
When a successful lookup finds no supported image, it returns `200` with `{ ok: false, code: 'no-image',
error: 'No supported agent image is downloaded. Download it from the Agents page first.' }`.
With an image, it returns `200` with `ok` and `version`, plus `code` and `error` on refusal.

Success and `insufficient-host` include `breakdown`. Create returns the same
fields under `resources` on an `insufficient-host` 409.

- `dockerTotalMb`, `requiredMb`, `shortfallMb`, and `headroomMb`
- `target` with `reserveMb` and `basis`
- `others` sorted by reserved size, with `agentId`, `name`, `reservedMb`,
  `basis`, and `kind` on each entry. A running agent with an in-flight reservation
  also has `claimed: true` and is excluded from stop suggestions.
- `suggestion` with `stopAgentId`, `stopAgentName`, `freesMb`, and `dockerMemoryGb`.
  The first three are `null` when stopping any single eligible agent would
  fail to cover the shortfall.

Create checks admission again on submission.

---

### `DELETE /api/agents/[id]`
**Destructive.** Permanently deletes the agent: the container, its persistent
volume (`agent-<id>-data`), and **all** its backups (`agent-<id>-*.tar.gz` in `<data>/backups`, and in the legacy
`rev4a-backups` volume while it still exists). This cannot be undone. Volume and backup removal are
best-effort — a missing volume or absent backups do not fail the delete.

After validating the ID, deletion claims the agent from container lookup through cleanup.
It uses the same `AGENT_ID` lookup as the model route.

The asynchronous Docker CLI (`docker rm -f`, which honours `DOCKER_HOST` and contexts) force-removes the container with a 30 s deadline.
Rev4a clears the agent's list pin, then allows up to 5 s to clear its saved public dev ports
and, in Domain mode, up to 20 s for the route-removing sync. A cleanup failure or timeout
is logged and deletion continues; a cleanup still running at its deadline finishes in the background after the claim is released. Managed routes keep their host ports reserved until
sync succeeds. Rev4a then tries to remove the agent's persistent volume with a 15 s
deadline and cleans up its backups.

**Auth:** browser cookie

**Response:**
```json
{ "success": true }
```

**Error (400):** `{ "success": false, "error": "Invalid agent id" }`
**Error (404):** `{ "error": "No container found with AGENT_ID '...'" }`
**Error (409):** `{ "error": "<busy reason>" }` when another operation has claimed the agent.
Competing operations on the same agent also receive `409` while deletion holds the claim.
**Error (500):** `{ "success": false, "error": "<Docker error>" }` if container removal fails.

---

### `PATCH /api/agents/[id]`
Edit an agent's display name, its port range, or both. The job runs in the background
(`lib/agent-edit.ts`) and returns `202` once it has started. Edit keeps the agent's
exact current image build (never a newer downloaded build of the same version). When Docker
confirms that image is gone it uses the Recreate image resolver; when Docker cannot tell, the
edit fails before anything is removed. The rebuild keeps the persistent
volume and skips the cold backup. For an agent that is on, Rev4a then waits up to
5 minutes for the gateway and re-applies the runtime config. A stopped agent stays stopped: its new container is
created and not started, so a port or network Docker cannot set up shows at the next Start.
An agent in a restart loop counts as running. `edit.wasRunning` in `GET` below is the state
when the edit was accepted (`null` for edits by older releases). A slow Start or Stop that
ends before the rebuild decides instead. If Docker cannot say whether the agent is on, the
edit fails before it changes anything.

Only Edit (including removal of a memory limit) and Recreate opt into graceful removal
in the shared rebuild. The original inspected container ID is verified against its
`AGENT_ID` label; missing/mismatched IDs are refused. Stop and remove both use that ID,
never a name that could now belong to a replacement. `docker stop -t 60` gives normal
SIGTERM cleanup time to release the owner lease without waiting for OpenClaw's extended
325 s drain. Inspections have 5 s deadlines, stop 65 s, and `rm -f` 15 s: at most 90 s
before rebuilding, within the background caller's budget. A failed/timed-out stop,
Docker exit 137, or an unconfirmed stop records a warning before forced removal.
The job's `error` field retains that warning on success as well as failure; `status`
is authoritative for the outcome. Failed-run cleanup, Update and Rollback retain their
previous force-removal policy.

When the Recreate cold backup already stopped the agent with `docker stop -t 30`,
that is its graceful stop. Recreate observes the backup's stop outcome and persists
exit-137/kill-fallback warnings before archiving; it does not apply another stop policy
to the stopped container. Inspection wall-clock deadlines abort the underlying HTTP
request, including a response that keeps trickling bytes.

The job is recorded in `agent_edits`, so a page reload or a Rev4a restart never loses it:
`GET` below reports the running or last edit, and while it runs anything else that would
touch the agent answers `409`.

**Auth:** browser cookie

**Body:**
```json
{ "displayName": "Argus", "portRange": "3700-3709" }
```

`portRange` is `"<start>"` or `"<start>-<end>"`, mapped onto the gateway port 3000
(`3700-3709` → `3700-3709:3000-3009`). It is validated with the same rules and messages as
agent creation (`lib/agent-ports.ts`) against the shared lookup
(`getUsedHostPorts()`, `lib/agent-ports-server.ts`): a range that holds Rev4a's port
`3740`, an invalid format, or a port already held by **another** container answers `400`
(`Ports already in use: 3711, 3712`) before anything is rebuilt. The agent's own published
ports are excluded, so keeping or shifting its block is not a conflict with itself.
A port held by a **stopped** container counts as in use: the lookup reads every
container's `HostConfig.PortBindings`, because both `docker ps -a --format '{{.Ports}}'`
and the API's container list report nothing for a container that is not running.
At least one field is required; an empty `displayName` is rejected.

The rebuild itself (`recreateAgentContainer()`) re-checks the ports it is about to
publish against every other container and refuses **before removing anything** when one
is taken, naming the holder (display name first): `Port 3700 is already published by Night
Shift (agent_a0000004). Change this agent's port range in the Edit panel, then retry: nothing was
changed.` The row lands in `failed` with that message and the agent keeps running. The
same guard protects Update and Rollback, whose rows record the same text.

**Response (202):**
```json
{ "started": true, "id": 4 }
```

`PATCH` itself does not change the memory limit; removing one is `PUT /api/agents/[id]/memory-limit` with `null`, which starts the same edit job (the container is rebuilt without the memory flags, `memoryLimitRemoved: true` in the edit view).

**Errors:** `400` invalid body, invalid port range or empty display name; `409` an edit,
recreate, restore, update or backup of this agent is already running, or the agent is stopped
under an unresolved rollback hold (`{ "error": "<message>" }`, no `code`).

---

### `GET /api/agents/[id]`
The running or last edit of an agent (`null` when it was never edited) — what the edit
banner polls to resume after a reload. `status`: `rebuilding` → `done` | `failed`;
`interrupted` after a Rev4a restart cut it off.

**Auth:** browser cookie or bearer token

```json
{
  "edit": {
    "id": 4, "agentId": "agent_2a3c3a07", "status": "rebuilding",
    "displayName": "test 2 async", "portRange": null,
    "memoryLimitRemoved": false, "wasRunning": true,
    "error": null, "startedAtMs": 1790007512520, "finishedAtMs": null
  }
}
```

---

### `POST /api/agents/[id]/restart`
Restart an agent container (shorter than recreate — keeps everything intact). After a successful restart, credential assignments are re-applied in the background once the Gateway is ready.

**Auth:** browser cookie or bearer token

**Body:** optional `{ "ports": "as_is" | "move" }`; an empty body remains supported.
A stopped container with mismatching ports returns the same **409** `ports_differ`
body as lifecycle Start below. `as_is` restarts its existing container; `move` starts the
shared Recreate job and returns **202** `{ "started": true, "id": <job id> }`.
Invalid `ports` returns **400**. A busy agent returns **409** before any port choice;
ownership is rechecked after inspect and immediately before the Docker command.
An unresolved rollback hold on a stopped agent returns **409** with
`{ "error": "<message>", "code": "rollback_hold" }` before any restart or port move.
Running restart does not read the port setting and keeps its existing success response.

**Response:**
```json
{ "success": true }
```

**Error (404):** `{ "error": "No container found with AGENT_ID '...'" }`

After the 30 s soft timeout, the route waits up to 15 more seconds for the Docker CLI.
A late success requires a running container with a new start time. A late CLI failure
during that wait returns **500** with Docker's error.

**Error (504):** If the CLI is still pending, the route returns
`{ "error": "Docker has not finished the restart yet. Other actions on this agent stay locked until it does; refresh in a minute." }`
The pending Docker command continues to hold the agent's lifecycle claim. If the CLI
finished and the restart could not be confirmed, the 504 asks the caller to refresh and check the agent.

---

### `GET /api/agents/[id]/backup`
List the agent's backup archives: the plain files in `<data>/backups`, merged by name with the legacy
Docker volume `rev4a-backups` while it still exists (the folder wins). Errors as `502` when the volume
exists but cannot be listed, never as an empty list.

**Auth:** browser cookie or bearer token

**Response:**
```json
{ "backups": [ { "name": "agent-prometheus-preupdate-2026.12.3-2026-12-13_043512345.tar.gz", "size": "227.4 MB", "sizeBytes": 238442455, "date": "13/12/2026 04:35", "epoch": 1797136512, "kind": "before-update", "version": "2026.12.3" } ] }
```

Archives use the cold backup flow and exclude the npm package cache (`~/.npm/_cacache/`).
They are sorted by modification time, newest first. `kind` is `manual`, `before-update`,
`before-recreate`, `before-restore` or `other` (including legacy dated archives).
Only `before-update` includes `version`, the source OpenClaw version or `null` if unknown.
A cold archive referenced by `agent_restores.recovery_file` is `before-restore`. If restore
history cannot be read, cold archives are listed as `manual`.


---

### `DELETE /api/agents/[id]/backup?file=...`
Remove one backup archive from `<data>/backups` with a plain file call (and from the legacy volume when
it is there too). The name is validated (`agent-<id>-….tar.gz`, no separators or `..`) and joined to the
folder by the server; a file `fs` may not delete falls back to one helper container.

**Auth:** browser cookie

**Response:** `{ "success": true }`

**Error (400):** invalid or path-traversing file name.

**Error (409):** the backups migration is running (`Backups are being moved to the data folder; try again when it ends`), or a rollback of this agent is restoring this archive (`A rollback of this agent is restoring this backup; try again when it ends`), or, for the agent's latest rollback archive, Docker still lists a rollback helper of the agent that has not exited, or cannot tell (`A rollback of this agent may still read this backup…`); nothing is deleted. While a delete of an archive is in progress, a rollback that would restore it is refused (`409`, `The pre-update backup <file> is being deleted`).

### `POST /api/agents/[id]/cold-backup`
Cold backup of the agent's volume (`lib/cold-backup.ts`). Returns `202` once the job
has started; the work continues in a helper container, `rev4a-backup-<id>`.

1. Rev4a creates the helper without starting it. The agent is then stopped (`docker stop -t 30`, 45 s CLI deadline, kill as a fallback)
   if it runs. This policy is unchanged for manual and pre-operation cold backups.
2. The helper, started from the agent's own image, measures the volume (`du`),
   refuses when the backups folder has less free space than about 60% of it, and writes
   `agent-<id>-cold-<ts>.tar.gz.partial` (npm cache excluded) with GNU tar checkpoints
   for progress.
3. `tar -tzf` reads the whole archive back with its own progress checkpoints and must
   find `.openclaw/openclaw.json` before the helper renames it to `.tar.gz`.
4. The agent is started again if it was running, unless a rollback hold applies
   (`rollback_hold`, see `POST lifecycle`): the job then ends as `failed` with the reason and
   the finished archive is kept. A hold left by Rev4a 1.45.0 or earlier does not apply to an
   agent that was running when the backup started, if no rollback was tried since.

The helper labels record the agent's previous power state and whether a lifecycle job
owns the handoff. Startup checks surviving helpers and pending agent restarts in the
background.

While a backup runs or cleanup is pending, or Docker cannot confirm the helper state,
`POST restore`, `POST recreate`, `POST lifecycle`,
`PATCH` and `DELETE /api/agents/[id]` answer `409`, and the provider sync skips the
agent, reporting it in `sync.failed`.

**Auth:** browser cookie or bearer token

**Response (202):** `{ "started": true, "helperId": "<Docker container ID>", "file": "agent-agent_9253eee3-cold-2026-09-16_000607123.tar.gz" }`

**Errors:** `404` no container or no volume; `409` a backup of this agent is already
running or its state could not be confirmed. `500` the helper could not start. If
cleanup or the agent restart could not be confirmed, the error gives recovery steps.
During cleanup, the request can wait up to 60 s for a pending Stop before the watcher
continues recovery in the background.

### `GET /api/agents/[id]/cold-backup`
The running or last job; `{ "backup": null }` when there is none since Rev4a started.

```json
{
  "backup": {
    "agentId": "agent_9253eee3", "status": "running", "kind": "manual",
    "helperId": "<Docker container ID>",
    "file": "agent-agent_9253eee3-cold-2026-09-16_000607123.tar.gz",
    "startedAtMs": 1789524367123, "finishedAtMs": null,
    "totalBytes": 2023456789, "doneBytes": 812400000, "percent": 40, "phase": "archiving",
    "archiveBytes": null, "error": null
  }
}
```

`status` is `running`, `succeeded` or `failed`; `error` is `cancelled` for a cancelled job.
`phase` is `archiving` or `verifying` when reported by the helper and may be absent.
Returns `502` when Docker cannot confirm the backup status or finish cleanup.
Status can wait up to 60 s for a pending Stop when finishing the backup.
The Backup panel retries this read at its two-second polling interval even if the first request fails.

### `DELETE /api/agents/[id]/cold-backup`
Cancel the running job: the helper is removed, the partial archive deleted (a failed
deletion is logged) and the agent started again if it was running. If Cancel arrives after
the rename, Rev4a keeps the finished archive. Returns `409` when nothing is running or
the selected backup already finished. Returns `502` with an error when cleanup or the
restart fails to complete within its deadline, or when a rollback hold keeps the agent
stopped after a manual backup. If Docker cannot confirm helper removal,
Rev4a leaves the agent stopped. Once Docker answers, check Agents > Backups, cancel
any remaining backup and start the agent from its panel.

Pass `?helperId=<Docker container ID>` from GET or POST to cancel the selected helper.
If a different helper has taken its place, the API leaves it alone and returns `409`
with “The backup changed; reload the page”. Clients omitting `helperId` cancel the
currently observed helper.

---

### `POST /api/agents/[id]/restore?file=<archive>`
Start a persisted background restore (`lib/agent-restore.ts`). Returns `202` with
`{ "started": true, "id": <job id> }` after claiming the job; inspect GET for its outcome.
Authentication: browser cookie or bearer token.

1. Validate the name/local regular source and agent busy state. Refuse with `409` if a labelled or
   legacy rollback helper is running, restarting or paused, or Docker cannot confirm whether there
   is a writer. Rev4a attempts to remove inactive labelled helpers; one it cannot remove also refuses. Heavy preflight then runs in the background.
2. Pin the source privately on the backups filesystem and validate archive, config, core SQLite/WAL integrity
   and compatibility with the agent's actual image. Failure leaves the running agent and volume untouched.
3. Take a cold recovery backup using the existing manual cold-backup filename format. Record it before clearing.
   The safety backup allows 30 minutes to measure the volume, 10 minutes between checkpoints thereafter,
   and up to 6 hours in total. On failure, cancel the identified helper, clean its partial archive
   and restore the previous running state once Docker confirms cleanup and the rollback checks allow it.
   A rollback writer or hold that prevents a restart also clears the saved cold-backup restart intent.
4. Recheck for rollback writers before extraction. Extract only the pinned source with a 30-minute
   limit, start the container and wait for Gateway `/startupz` readiness before `done`. A successful
   Restore also records a resolution on the latest update if its unfinished rollback is still held.
5. After `done`, in the background: re-apply credentials and write the agent's own `models.providers.rev4a` block (key, identity header, catalogue), removing a copied key from its auth profiles. Best effort; a failure is logged as `[restore] provider patch failed` and the next fleet sync writes the block too.

Unknown targets, corrupt evidence and incompatibility fail preflight explicitly. A versioned archive
must not have a newer config version or exceed the target's core schema ceilings. A metadata-free
legacy archive needs recognized actual core schema generations; a legacy-volume archive waits for
host-directory migration.
A volume-only agent needs a compatible container before restore; the target format is never guessed.
Partial extraction/readiness failure retains the recovery filename, removes the named extraction
helper and verifies the agent stop. A Docker 404 must confirm helper removal before the reservation
or pinned source is released. Cleanup uncertainty keeps status `unresolved` and blocks lifecycle
actions; direct restore failure reports stopped, still running or unknown agent state. Startup
only marks active restores interrupted for review; interrupted extraction becomes unresolved and
names its helper. It makes no Docker cleanup calls and there is no periodic scan over restore
history. Operators confirm `POST /restore/resolve` in Agents > Backups to remove only containers
with that restore's labels. The agent and cold-backup helpers are left untouched. Docker errors
keep the unresolved reservation; a resolve finding no labelled container releases it. Interrupted
jobs require review. Cold-backup recovery can restart an agent interrupted during its
safety backup before extraction begins. Startup leaves possibly changed data for review.
An abrupt termination can retain a private `.rev4a-restore-source-*` directory for controlled cleanup.

Additional disk space is needed for the pinned compressed source, selected inspection files and cold
recovery archive. Copying reserves the source size plus 1 GiB free; the cold backup has its own space
preflight. Inspection has explicit size/member/time budgets and fails safely when exceeded; these
checks do not guarantee arbitrary workload capacity or native plugin downgrade compatibility.

Errors before admission: `400` invalid name/id; `404` missing local archive; `409` busy/conflicting
operation or unavailable local source. Later failures are recorded on the returned job, without a second POST.

---

### `GET /api/agents/[id]/restore`
The running or last restore of an agent (`null` when it was never restored), with the
archive being applied. `status`: `restoring` → `done` | `failed` | `unresolved`; `interrupted`
after a restart outside extraction, or after confirmed manual resolution. Extraction interrupted
by a restart becomes `unresolved`. Its `finishedAtMs` stays NULL, its pinned source is retained,
and an operator must confirm Resolve restore; there is no automatic retry.

**Auth:** browser cookie or bearer token

```json
{
  "restore": {
    "id": 3, "agentId": "agent_2a3c3a07", "status": "restoring",
    "file": "agent-agent_2a3c3a07-cold-2026-09-21_172032317.tar.gz",
    "error": null, "startedAtMs": 1790004046548, "finishedAtMs": null,
    "phase": "preflight", "recoveryFile": null, "preflight": null
  }
}
```

---

### `POST /api/agents/[id]/recreate`
Rebuild the agent container on its **own** OpenClaw version while preserving the
persistent volume (workspace files, credentials, state DB, config). A recreate never
changes version: moving to a newer OpenClaw version migrates the data one way, so it
is a separate update. The job runs in the background (`lib/agent-recreate.ts`); this
answers `202` once it has started.

The image is `openclaw-agent-base:<version>` for the version the agent runs
(`resolveRecreateImage()` in `lib/agent-images.ts`). When that tag is missing but the
container's image is still here, the image is tagged; when it is gone, a supported
version is pulled. Recreate and edit use only image metadata (label or version tag,
including inspection by image id); an image with neither keeps its current image id,
regardless of the version reported inside the container.
An image or version-tag inspection error, timeout, malformed tag array or inconclusive response keeps the
current image id without retagging. Only a confirmed missing version tag permits tagging
the current image. Only a confirmed missing legacy image permits falling back to
`Config.Image` (which may be `:latest`);
without a current image id or that confirmed fallback, the job refuses before
removing the container. Display and update/restore planning may still read the
version inside a legacy container: these answers are cached by Docker container id
and image id (name + image id if no container id is available), for ten minutes on
success or five minutes on failure. Recreating on the same image with a new Docker
container id therefore reads the new container's version.

Flow (each step recorded in `agent_recreates`):
1. **Cold backup** `agent-<id>-prerecreate-<ts>.tar.gz` — the agent stops for it, so
   the archive cannot catch its SQLite files mid-write. A failed backup aborts the recreate.
   Rev4a waits up to 6 hours while the backup is making progress. After 30 minutes of
   silent volume measuring, 10 minutes without progress afterwards, or at the ceiling, Rev4a cancels the helper and removes the
   partial archive before restarting an agent that was running.
2. The container is rebuilt (`lib/agent-recreate.ts`) on the current build of its OpenClaw version (`openclaw-agent-base:<version>`, the pinned build when downloaded; an image with no version label and no version tag keeps its current image id, the version read inside the container being display-only, and the current image is kept when Docker cannot be read), environment
   variables (`AGENT_*`, `MODEL_*`, `OPENCLAW_*`), labels, port mappings and network,
   reattaching the same volume. A valid token read from the old agent's `/root/.agent-token`
   sets `OPENCLAW_GATEWAY_TOKEN` in the replacement environment. If the read fails or
   returns no valid token, the copied environment is used. The network comes from the
   attached networks, or from the container's `NetworkMode` when its endpoint was lost.
3. The gateway is waited for (`/startupz`, up to 5 minutes), then `applyRuntimeConfig()`
   (`lib/agent-setup.ts`) guarantees the hooks, shared skills, provider proxy and
   Control UI origin policy.
4. After success, or after failure handling finishes with a verified backup and confirmed backup
   cleanup, Rev4a prunes older `prerecreate` archives to the newest two per agent. A failed job's
   own archive is protected. Pruning skips if the backup failed or its cleanup is unconfirmed.

On failure, Rev4a tries to restart the original container only if it still exists,
was running when the job was admitted and was stopped by the backup. If the rebuild
already removed it, nothing is restarted. If the replacement has already started when
a later step fails (for example, a Gateway timeout), it is left running and the job is
marked `failed`.

After a Rev4a restart, an active job becomes `interrupted`. Recovery leaves a job
admitted on a stopped agent alone. For a job admitted on a running agent or an older
row without a recorded state, recovery waits for any backup helper to finish before
trying to start the agent's container if it exists and is stopped. A helper created
by an earlier release uses the 6-hour ceiling because its verification is silent.

**Auth:** browser cookie or bearer token

**Response (202):**
```json
{ "started": true, "id": 12 }
```

**Errors:** `404` when no image can be resolved; `409` when there is no container, an
update, a recreate, a restore, an edit or a backup of this agent is running.
A stopped agent under an unresolved rollback hold returns **409** with
`{ "error": "<message>", "code": "rollback_hold" }` before starting a Recreate job.

---

### `GET /api/agents/[id]/recreate`
The running or last recreate of an agent, with live backup progress (`null` when the
agent was never recreated).

**Auth:** browser cookie or bearer token

```json
{
  "recreate": {
    "id": 12, "agentId": "agent_9253eee3", "status": "backing_up",
    "image": "openclaw-agent-base:2026.9.3",
    "backupFile": "agent-agent_9253eee3-prerecreate-2026-09-17_171000.tar.gz",
    "backupPercent": 40, "error": null,
    "startedAtMs": 1789656372120, "finishedAtMs": null
  }
}
```

- `status`: `backing_up` → `recreating` → `done` | `failed`; `interrupted` after a
  Rev4a restart cut it off.
- `backupPercent` is live only while `backing_up`.

---

### `GET /api/agents/[id]/update`
The agent's OpenClaw version, the update it could take, and its latest update
(`lib/agent-update.ts`).

**Auth:** browser cookie or bearer token

```json
{
  "currentVersion": "2026.9.3",
  "retired": true,
  "candidate": { "fromVersion": "2026.9.3", "toVersion": "2026.12.3" },
  "update": {
    "id": 3, "agentId": "agent_9253eee3", "status": "backing_up",
    "fromVersion": "2026.9.3", "toVersion": "2026.12.3",
    "backupFile": "agent-agent_9253eee3-preupdate-2026.9.3-2026-09-16_003512345.tar.gz",
    "backupPercent": 40, "verification": null, "error": null,
    "startedAtMs": 1789524912000, "finishedAtMs": null,
    "laterJob": null, "resolvedAtMs": null, "resolution": null
  },
  "history": [
    { "id": 3, "status": "backing_up", "fromVersion": "2026.9.3", "toVersion": "2026.12.3",
      "error": null, "resolution": null, "resolvedAtMs": null,
      "backupFile": "agent-agent_9253eee3-preupdate-2026.9.3-2026-09-16_003512345.tar.gz",
      "startedAtMs": 1789524912000, "finishedAtMs": null }
  ]
}
```

- `retired`: `currentVersion` is older than every OpenClaw version this Rev4a supports. The agent keeps working and can be updated.
- `candidate` is `null` when no newer supported version is downloaded.
- `update.status`: `pending` → `backing_up` → `migrating` → `verifying` → `done` |
  `failed`; `interrupted` after a Rev4a restart cut it off; `rolling_back` →
  `rolled_back` | `rollback_failed` for a rollback. When startup interrupts `rolling_back`,
  it applies the same hold as manual Start. Docker must confirm no rollback helper remains.
  An intact volume (`pending`) can start on its installed version. A completed extraction
  (`extracted`) must match `fromVersion` (lookup bounded to 10 s). A missing archive permits
  the version-only fallback for legacy rows with NULL phase. An incomplete extraction
  (`extracting`) stays stopped. `update.error` keeps the standard
  `Rev4a restarted while this step was running: rolling_back`, so the panel offers
  **Roll back to …** (the previous version) again while the pre-update backup exists
  (`backupAvailable`) and the row has its previous version (`fromVersion`). The server log
  gives the reason and names any rollback helper Docker found.
- `update.laterJob`: for a `failed` or `interrupted` update, the agent's latest recreate or latest restore when it
  finished `done` strictly after the update ended (`finished_at`, else `updated_at`), the more recent of the
  two: `{ "kind": "recreate" | "restore", "atMs": … }`; `null` otherwise. A rollback restores the
  pre-update backup, so it undoes that job too; the panel says so. It never blocks the rollback.
- `update.backupAvailable`: `true`/`false` when the pre-update backup file exists, `null` when unknown or not checked. Checked (a short alpine container) only when the panel could offer a rollback, cached 60 s per agent and file; `GET …/update?fresh=1` clears the cache first (the panel passes it when a rollback confirmation opens), and `DELETE /api/agents/[id]/backup` clears it. `false` hides Roll back in the panel; the rollback route still refuses a missing backup (`409`).
- `update.resolvedAtMs` / `update.resolution`: set for a `failed` or `interrupted` update that was later proved
  fine. Only an update that stopped before its own verification qualifies (its `verify_json` is empty and its
  error is a slow-start timeout, or it was interrupted); one with a recorded verification result, a version
  mismatch or any other error never does. The text names the cause ("after a slow start", "after Rev4a
  restarted during the update") and a later recreate or restore. Proof: the container runs, its Gateway is ready, it reports `toVersion` and the stored baseline verification
  passes now (before the resolution is stamped Rev4a re-applies its config and provider block, best-effort; sessions have at least their baseline events, every baseline cron job exists; an unreadable cron
  list is not verified). `status` is not rewritten. Rev4a checks at startup (once per agent, not awaited) and
  in the background when this route is read (at most every 5 minutes per agent); an unresolved failure stays
  as it was. A slow start (the Gateway not ready after 10 minutes) is no longer a failure by itself: the
  update stays `migrating` with a note in `error`, waits up to 30 more minutes (in 30 s waits, each probing the Gateway every 2 s), then finishes the remaining
  steps and becomes `done` (or `failed` if the Gateway never answers or the verification fails).
- `history`: the agent's last 20 updates (newest first) with `id`, `status`, `fromVersion`, `toVersion`,
  `error`, `resolution`, `resolvedAtMs`, `backupFile`, `startedAtMs`, `finishedAtMs`. Read-only; the panel
  offers no rollback from it (only the latest update can be rolled back). The backup is the agent's data from
  before that update: a Restore from the Backup section brings the data back but keeps the OpenClaw version
  (and 2026.9.9 migrates it again), so going back to the previous version is the Roll back of the latest update.
- `verification`: `{ sessions, lostEvents: [{ session, before, after }], missingCronJobs, ok }`, plus `retiredCronJobs` and `convertedCronJobs` when the update accepted an evaluated upstream retirement or a heartbeat job moved to Automations.

`503` when Docker cannot be reached.

### `POST /api/agents/[id]/update`
Start an update. **Body (optional):** `{ "version": "2026.12.3" }`; by default the newest
supported version downloaded. Returns `202` with the new `update`; the steps continue in
the background.

1. **Preflight** (refused with `409`): the agent runs, the target is downloaded,
   supported and newer than the agent's version, no update or backup is running.
2. **`pending` / baseline**: wait up to 5 minutes for the existing Gateway's `/startupz`
   to report `started`, then confirm the container is still running. The panel shows
   "Waiting for the agent to finish starting…"; the Update button's availability is unchanged.
   If startup times out or the container has stopped, the row fails with guidance to wait
   until the agent is ready and try again; nothing was stopped or backed up. Read the cron
   list only after readiness; if unreadable, retry once after 5 seconds, then fail with
   the existing unreadable-list message before any backup or stop. Record transcript events
   per session (`transcript_events`
   rows in `openclaw-agent.sqlite`, plus `sessions/*.jsonl` and the
   `session-sqlite-import-archive/` the 9.x import moves old files into, taking the
   maximum per session; trajectory files not counted) and cron job names.
3. **`backing_up`**: cold backup `agent-<id>-preupdate-<from>-<ts>.tar.gz`
   (`startColdBackup`, agent left stopped). The wait fails after 30 minutes of silent volume measuring, 10 minutes without
   progress or 6 hours in total. Progress includes read-back verification. Rev4a
   cancels the helper and removes its partial archive before restarting the agent.
4. **`migrating`**: the container is recreated on `openclaw-agent-base:<to>`
   (`lib/agent-recreate.ts`); its entrypoint runs `doctor --fix`; Rev4a waits up to 10
   minutes for `/startupz` to report `started` with the target version, then re-applies
   its config and provider block.
5. **`verifying`**: every session has at least as many events as before and every cron
   job is still there → `done`. Rev4a then removes unused agent images (`pruneAgentImages`)
   and older `preupdate` archives, keeping the newest two per agent across source versions.
   The latest update's rollback archive is protected even if its modification time is older.
   The rollback archive availability cache is cleared after pruning. Failed or interrupted updates
   and rollback never prune archives. Cleanup is best-effort and leaves the job result intact.

A failure between the cold backup stopping the old container and the recreate restarting it
starts the old container again once backup cleanup is confirmed. A failure after the recreate
leaves the agent on the new version and the panel offers Rollback.

**Errors:** `400` unsupported version, `409` refused (reason in `error`), `500`.

While an update runs, `backup`, `cold-backup`, `restore`, `recreate`, `lifecycle`,
`PATCH` and `DELETE /api/agents/[id]` answer `409 "An update of this agent is running"`,
and the provider sync skips the agent.

### `POST /api/agents/[id]/update/rollback`
Roll back the latest update — `done`, `failed`, `interrupted` or `rollback_failed` — while
its pre-update backup exists. `202` with the `update` (`rolling_back`). A failed or interrupted update that was
resolved (`resolvedAtMs` set) is still accepted: the panel offers it as "Roll back anyway…" and asks for the agent's
name to be typed; the route itself does not ask. Starting a rollback clears `resolved_at` and `resolution`, so an
interrupted rollback is red again with Roll back.

1. Rev4a attempts to remove inactive labelled rollback helpers before checking archive availability.
   The previous version's image is made local (pulled only when its version tag is
   confirmed missing and the version is supported or retired). An inconclusive lookup fails the
   job with `Could not check the local image for <version>; try again.` before any
   pull, retag, stop or volume restore.
2. Every check that can refuse the rollback runs while the agent is still untouched. First a read-only
   helper reads the whole pre-update archive (the agent keeps running meanwhile; a large archive can take
   minutes; the Docker command is stopped after one hour). A damaged one ends with `The pre-update backup '<file>' is damaged or cannot be read (<reason>)…`.
   Then Docker's
   core count (for CPU settings), that the agent's network still exists, the ports and their addresses (a port read Docker does
   not answer counts as a failure, not as a free port), the backup file and
   leftover rollback helpers, which are removed. A failure here ends as `rollback_failed` with the
   agent as it was. The agent's power state is read again and, if it runs, it is stopped. Rev4a records
   `extracting` with the reserved name before creating the network-isolated helper that extracts
   the pre-update backup. Rev4a removes confirmed exited helpers and records successful extraction
   after confirming a zero exit code and helper removal. If the archive vanished before the wipe,
   it restores the phase that applied before extraction.
3. Ports and addresses are checked once more, then the container is recreated on
   `openclaw-agent-base:<from>` and must report that version.

The restored `openclaw.json` stays in place; credential assignments are re-applied in the background after the previous version starts and its Gateway is ready. Everything the agent did after the backup is lost. `409` when there is nothing
to roll back, the backup is gone, or an update or backup is running.

---

### `POST /api/agents/[id]/lifecycle`
Start, stop or restart an agent container.

**Auth:** browser cookie or bearer token

**Body:** `{ "action": "start" | "stop" | "restart" | "restart_if_running", "ports"?: "as_is" | "move" }`

`restart_if_running` restarts only an agent that is really running when checked under the lifecycle operation claim after earlier power commands settle. Cooldown (**429**), a busy agent or rollback hold (**409**), and a timeout waiting for earlier power commands come before the state check. Otherwise, if the agent is not running, the response is **200** `{ "skipped": "paused" | "not_running", "containerName" }` with no power command and no cooldown consumed. Sending `ports` with this action returns **400**. The Credentials page uses this action for **Restart now** after a GitHub change. A server older than 1.54 does not know this action and never runs a power command for it (**400** once the request reaches action validation; an earlier 404 or 409 is also possible), so the client never starts a stopped agent by accident.

Redundant actions are no-ops: starting a running container, or stopping a stopped
one, succeeds without touching it.
After an actual start or restart, credential assignments are re-applied in the background once the Gateway is ready.

Start and Restart on a stopped agent under an unresolved rollback hold return **409**
with `{ "error": "<message>", "code": "rollback_hold" }`, including an explicit
`ports: "move"`. The error points the operator to **Roll back** in **OpenClaw Version**.

**Port choice (1.29.0):** when starting a stopped container (including Restart),
its inspected bindings are compared with the current Remote access agent-port setting.
A container counts as stopped when its status is `exited`, `created` or `dead`.
Status `running` or `paused`, or `State.Running: true`, counts as running.
An empty setting never asks. A mismatch without `ports` returns **409** without starting,
recreating or consuming the lifecycle cooldown:

```json
{ "error": "This agent's ports do not match the Remote access setting.", "code": "ports_differ", "setting": "local" }
```

`setting` is the effective mode (`all`, `local` or `address`).
Repeat with `ports: "as_is"` to start the existing container, or `ports: "move"` to call
the same backed-up recreate starter as `POST /api/agents/[id]/recreate`, with its busy,
backup and address checks. Move returns **202** `{ "started": true, "id": <job id> }`;
poll `GET /api/agents/[id]/recreate` until that id reports done/failed/interrupted.
With no mismatch either choice follows ordinary lifecycle behavior. Stop and running Restart
skip the port check. A busy agent's existing 409 wins over the port prompt.

**Errors:** `400` for a malformed body, an unknown action, an invalid agent id, or any
`ports` value other than `as_is` / `move`; `404` when no container carries that
`AGENT_ID`; `429` during the lifecycle cooldown. Move shares Recreate's error statuses.
No operator choice is persisted and no agent is automatically recreated.
Both lifecycle and `/restart` recheck busy state after asynchronous inspect and the final
backup probe. Owners are revalidated inside a short SQLite IMMEDIATE transaction (it sees every persisted
lifecycle claim); the Docker command runs right after it, outside the transaction, so other
writers are never blocked while Docker works.
A backup that becomes busy during inspect returns **409** with no Docker mutation.
The Docker container lookup and initial inspection have five-second deadlines on both routes.
After a soft timeout, the route waits up to 15 more seconds for its Docker command.
It returns **200** if Docker reports success and the container reached the requested
state. A late Restart also requires a new container start time. A late CLI failure
during the wait returns **500** with Docker's error. A Stop confirmed by its fallback
Kill or inspection returns without waiting for the original Stop CLI.
While a timed-out command is still pending, the route returns **504** with
`{ "error": "Docker has not finished the <action> yet. Other actions on this agent stay locked until it does; refresh in a minute." }`
A pending command keeps its lifecycle claim in the background, so competing actions return **409**.
If the CLI finished and the requested state could not be confirmed, the 504 asks the caller to refresh and check the agent.
A container that reports `Restarting` is never confirmed as running. The credential re-apply and the
domain route sync run whenever the Start or Restart CLI exits 0: also when the confirming read
fails or shows no new start, and when the CLI succeeds after the 504.
Stop's waits add up: 45 s for Stop, 15 s for the fallback Kill, its inspection and the
15 s reply wait, so a Stop whose Kill also hangs answers after about 75 to 90 s.
Move uses the [Recreate failure handling](#post-apiagentsidrecreate).

---

## Channels

Channel APIs use the Docker Engine API to find running agent containers by label. They read and write Telegram configuration asynchronously via `docker exec`. Telegram config changes hold the per-agent config lock from the read through the atomic write.

### `GET /api/agents/[id]/channels`
Get channel configuration for an agent.

**Auth:** browser cookie

**Response:**
```json
{
  "agentId": "atlas",
  "telegram": {
    "connected": true,
    "botToken": "1234...5678",
    "dmPolicy": "pairing",
    "allowFrom": ["123456789"]
  }
}
```

- `telegram` is `null` if the config is absent or unreadable, Telegram is not configured, or no running container is found
- `botToken` is masked (first 4 + last 4 chars)
- `allowFrom` lists approved sender IDs

---

### `PUT /api/agents/[id]/channels/telegram`
Connect Telegram to an agent by saving a bot token.

**Auth:** browser cookie

**Body:**
```json
{
  "botToken": "1234567890:ABCdefGHIjklMNOpqrsTUVwxyz"
}
```

| Field | Required | Description |
|---|---|---|
| `botToken` | yes | Bot token from @BotFather |

**Response (200):** `{ "success": true }`

**Response (400):** `{ "error": "botToken is required" }`

**Response (404):** `{ "error": "Agent container not found: ..." }`

**Side effects:**
- Atomically replaces `/root/.openclaw/openclaw.json` with the updated
  `channels.telegram.botToken` and `channels.telegram.dmPolicy: "pairing"`
- Creates a binding for this agent → telegram channel
- If the token changed, wipes previous pairing data
- The agent must be restarted for the gateway to pick up the new config

---

### `DELETE /api/agents/[id]/channels/telegram`
Disconnect Telegram from an agent.

**Auth:** browser cookie

**Response (200):** `{ "success": true }`

**Response (404):** `{ "error": "Agent container not found: ..." }`

**Side effects:**
- Sets `channels.telegram.enabled: false`, removes `botToken` and `allowFrom`
- Removes the telegram binding
- Clears the channel's approved senders in OpenClaw's pairing store (`clearChannelAllowlist()`)
- No restart required

---

### `GET /api/agents/[id]/channels/pairing?channel=telegram`
Get pending and approved pairings for a channel.

Pending requests come from `openclaw pairing list --channel <channel> --json`. Approved
senders come from OpenClaw's pairing store via the public pairing SDK when available,
with a legacy reader for older builds. The two reads start in parallel on each request
and each has a 20-second command deadline.

**Auth:** browser cookie

**Query params:**
| Param | Required | Description |
|---|---|---|
| `channel` | no | Channel name (default: `telegram`) |

**Response:** `{ pending: [...], approved: [...], error: null }` on success. If either read
fails, its list is empty and `error` describes the failure alongside any rows from the
other read. A missing store gives an empty approved list. If no running container is
found, the response contains two empty lists and omits `error`.

```json
{
  "pending": [
    { "code": "A1B2", "senderId": null }
  ],
  "approved": [
    { "senderId": "123456789" }
  ],
  "error": null
}
```

- Pending codes are from `openclaw pairing list --json`

---

### `POST /api/agents/[id]/channels/pairing?channel=telegram`
Approve a pending pairing code.

**Auth:** browser cookie

**Query params:**
| Param | Required | Description |
|---|---|---|
| `channel` | no | Channel name (default: `telegram`) |

**Body:**
```json
{ "code": "A1B2" }
```

**Response (200):** `{ "success": true }`

**Response (400):** `{ "error": "Pairing code is required" }`

**Response (404):** `{ "error": "..." }`

---

### `DELETE /api/agents/[id]/channels/pairing?channel=telegram&senderId=123456789`
Revoke an approved sender.

There is no CLI or RPC for this (`openclaw pairing` covers pending requests only,
`channels.pairing.*` has no remove — verified on 2026.9.3). The pairing store's own
writer is used instead: `removeChannelAllowFromStoreEntry`, located by function name in
OpenClaw's `pairing-store` module and run inside the container, so the write goes
through the same state transaction the CLI uses. On a release that no longer exposes the writer the call
fails with a message pointing at `/allowlist remove` from the chat — nothing is silently
left unchanged.

**Auth:** browser cookie

**Query params:**
| Param | Required | Description |
|---|---|---|
| `channel` | no | Channel name (default: `telegram`) |
| `senderId` | yes | Sender ID to revoke |

**Response (200):** `{ "success": true }`

**Response (400):** `{ "error": "senderId query param is required" }`
**Response (404):** `{ "error": "..." }` when the store is unavailable
(the sender is already gone when present — the desired state).

---

### `GET /api/agents/[id]/devices`
Browser access to one agent's Control UI: requests waiting for approval and browsers
already approved.

**Auth:** browser cookie

Reads browser access live using `openclaw devices list --json` inside the
container. Concurrent panel and summary reads publish the newest-started
successful result to the cache for `GET /api/agents/devices-summary`. Approve,
reject, rename and remove invalidate that entry and prevent earlier reads from
repopulating it.

**Response:**
```json
{
  "running": true,
  "requiresApproval": true,
  "pending": [
    {
      "requestId": "facd76cb-0dd5-462e-8d1d-d18ed35f6129",
      "deviceId": "f1ad26df8bc4…",
      "displayName": null,
      "platform": "MacIntel",
      "clientId": "openclaw-control-ui",
      "clientMode": "webchat",
      "roles": ["operator"],
      "scopes": ["operator.admin", "operator.read", "operator.write"],
      "remoteIp": "192.168.65.1",
      "browserOrigin": "http://192.168.1.88:3710",
      "isRepair": false,
      "requestedAtMs": 1789490956623
    }
  ],
  "approved": [
    {
      "deviceId": "848f99c9b0af…",
      "label": null,
      "platform": "MacIntel",
      "clientId": "openclaw-control-ui",
      "clientMode": "webchat",
      "roles": ["operator"],
      "scopes": ["operator.admin", "operator.read", "operator.write"],
      "remoteIp": "192.168.65.1",
      "approvedVia": "bootstrap",
      "createdAtMs": 1789492279000,
      "approvedAtMs": 1789492279000,
      "lastUsedAtMs": 1789492300000
    }
  ]
}
```

- A stopped agent answers `200` with `running: false` and empty lists.
- `requiresApproval` is `null` when neither `/startupz` nor the config can be read.
- `approvedVia`: `silent` (local connection, approved automatically), `owner` (approved
  by an operator), `bootstrap` (one-time link), or another OpenClaw value.
- Public keys and token values are never returned.

**Errors:** `404` unknown agent, `503` Docker unreachable, `502` the OpenClaw command
failed or returned incomplete JSON.

---

### `POST /api/agents/[id]/devices`
Approve or reject a pending request.

**Auth:** browser cookie

**Body:** `{ "action": "approve" | "reject", "requestId": "<requestId>" }`

**Response (200):** `{ "ok": true }`

**Errors:** `400` invalid action or `requestId`, `404` unknown agent, `409` agent not
running, `502` command failed.

---

### `PATCH /api/agents/[id]/devices`
Rename an approved browser. The label is preferred over the name the client reports.

**Auth:** browser cookie

**Body:** `{ "deviceId": "<deviceId>", "name": "Office laptop" }` — 1-64 printable characters

**Response (200):** `{ "ok": true }`

**Errors:** as for `POST`.

---

### `DELETE /api/agents/[id]/devices?deviceId=<deviceId>`
Revoke an approved browser (`openclaw devices remove`). It needs approval again the next
time it connects.

**Auth:** browser cookie

**Response (200):** `{ "ok": true }`

**Errors:** as for `POST`.

---

### `GET /api/agents/[id]/open-control-ui`
Where the "Open" buttons navigate, in a new tab. Redirects (`302`) to the agent's
Control UI.

**Auth:** browser cookie

Optional `job=<id>` selects `/automations?job=<id>` under the existing native base path. The
existing query and authentication fragment are preserved. Invalid, empty or repeated job parameters
return 400 before container discovery or native link issuance. Callers cannot supply a target host.
Without `job`, the existing root navigation is unchanged.

With an active managed route (1.30.0), Open redirects to the running agent's assigned
HTTPS subdomain. The one-time link uses HTTPS and WSS on that host's default port.
The token fallback uses `https://<agent>.<domain>/#token=<token>`. Rev4a reads the
route from its managed Caddy file and server configuration and checks its upstream
port against the current Docker publish. When Domain mode is configured and the route
is unavailable, the navigation returns `503` with “This agent's address is being updated.
Try again in a moment.” and requests a Caddy sync in the background. Both explicit
tunnel modes continue to return JSON in Domain mode.

Outside Domain mode, the target host is derived from the `Host` header, with the
agent's published port. To keep dashboard cookies away from
agent ports, `localhost` (case-insensitive, including `localhost.`) maps to `127.0.0.1`;
`::1`, `[::1]` and any `127.x.y.z` map to `localhost`, which resolves to both loopback
address families so IPv6-only publishes remain reachable. Other hosts, including
LAN/public IPs, domains and `localhost.example.com`, stay unchanged. Both link kinds
use this mapping, including the one-time link's `gatewayUrl` fragment. Paths, query
parameters and authentication fragment values are preserved.

**`?tunnel=1`:** instead of redirecting, answers `200` JSON `{ "url": "...", "port": "4550" }` with the link built for the host `localhost` (for an SSH tunnel `ssh -L <port>:127.0.0.1:<port> user@<host>`); the host is fixed by the server, never taken from the query or the `Host` header. `job` is kept. Errors are JSON `{ "error": "..." }` with the same statuses (400, 404, 409, 502, 503). `Cache-Control: no-store`, `Referrer-Policy: no-referrer`. Used by the Open dialog shown on plain HTTP, only when the person presses Copy tunnel link.

**`?tunnel=port`:** answers `200` JSON `{ "port": "4550" }` only, after the same auth and running checks, and issues no link (no readiness probe, no `docker exec`). The Open dialog reads the port for the SSH command this way when it opens. The command writes an IPv6 host without brackets (`user@2001:db8::1`), which is what OpenSSH expects in `user@host`.

- Runs `openclaw dashboard --json` in the container and redirects to its `browserUrl`,
  with the host, the port and the `gatewayUrl` fragment parameter rewritten to that host
  and the published port. The link is single-use, expires after ten minutes, and pairs
  the browser with no approval.
- When no one-time link can be issued: redirects to the plain link
  `http://<host>:<port>/#token=<token>`, with the token read inside the container
  (`/root/.agent-token`, then `OPENCLAW_GATEWAY_TOKEN`).

**Upgrade note (SEC-16):** a browser previously paired on `localhost:<port>` now opens
on `127.0.0.1:<port>`. The one-time link pairs it again without approval; a plain token
link may require pairing approval once. No database, configuration or volume migration
is needed, and older agents retain the plain token fallback.

Before resolving the link the route runs one readiness probe (`probeGateway`, 3 s). Only a Gateway that
answers 503 on `/startupz` inside 10 minutes of the container's `StartedAt` gets a `503` page
instead of a redirect to a dead port. `ready`, `not_ready`, no answer or a timeout, an unexpected answer, a failed probe, an
unreadable `StartedAt` and a container with `RestartCount > 0` (restarted by its policy, not a fresh start) resolve the link as usual.

The Open button navigates to this URL in a new tab. If the public URL lookup needs
a retry, the button opens the tab during the click and uses it after discovery.

**Errors** (plain text, meant for the tab): `400` host not readable, `404` unknown agent,
`409` agent not running or no published Control UI port outside Domain mode, `503` Docker
unreachable, managed route unavailable, or the agent's Gateway still starting,
`502` neither a one-time link nor a token available.

### `GET /api/agents/[id]/ports`

Returns the agent's published TCP container ports 3000–3009 (1.30.0), ordered by
container port. Requires a dashboard session cookie or Bearer token. An unknown agent returns
`404`. A failed Docker lookup or inspect returns `503`, or `504` if the five-second Docker read
deadline is reached. Request cancellation also cancels Docker reads.

```json
{
  "ports": [
    { "containerPort": 3000, "hostPort": 3700, "listening": true, "url": "https://atlas.example.com", "auth": null, "requireSignIn": null, "openWithoutPassword": false },
    { "containerPort": 3005, "hostPort": 3705, "listening": false, "url": "https://atlas-3005.example.com", "auth": "basic", "requireSignIn": true, "openWithoutPassword": false }
  ]
}
```

`listening` is a snapshot of the IPv4 and available IPv6 TCP tables inside the container.
It is `null` when the container is stopped or paused, or the listener read fails or times out.
`url` is the managed HTTPS route when it matches the active Docker publish, a reachable
HTTP host-port URL outside Domain mode, or `null` when neither applies. A managed URL on port 3000 is an origin
only. Use `open-control-ui` to obtain the authenticated navigation.
`auth` is `"basic"` or `"public"` according to the applied dev route, and `null` when there is no applied dev route.
`requireSignIn` is the saved preference for a published dev port in Domain mode and defaults to `true`.
It is `null` for Control UI and outside Domain mode. `openWithoutPassword` is `true` when at least one
binding for the dev port uses a non-loopback address, in Domain mode too: an agent keeps its bindings until
Recreate, and Caddy's sign-in does not protect a host port published on a reachable address.

### `PATCH /api/agents/[id]/ports`

Requires the same authentication as GET. Send `{ "containerPort": 3005, "requireSignIn": false }` to
make the specified dev port public. Use an integer container port from 3001 through 3009 and a boolean.
The preference is keyed by agent ID and container port. A `200` can mean the preference was saved and will
apply when the agent runs or publishes the port. Success returns the same fresh `{ "ports": [...] }`
snapshot as GET. If the change succeeds and the snapshot read
fails or reaches its five-second deadline, PATCH returns `200` with `{ "ok": true, "ports": null }`.

Returns `400` for an invalid body, `404` for an unknown agent when opening a port (a close is recorded without
asking Docker, so it works while Docker is unreachable), and `409` when Domain mode is off
or Caddy sync is paused until Rev4a restarts. On pause, both directions warn that the port may stay
public until restart. A paused open says “Sign-in was restored but Caddy sync is paused until Rev4a
restarts; the port may be public until then.”

Rev4a retries a close once if sync fails or live auth cannot be confirmed. If it still cannot apply
sign-in, the response is `502` with “Sign-in is saved, but Rev4a could not confirm that the port is protected:
Caddy could not apply it (<reason>). The port may still be public: use Retry sign-in in the Ports section, or check Caddy.”
Sending `requireSignIn: true` again re-runs sync
when sign-in is already saved. An open retries once if a successful sync cannot confirm live auth.
A failed open restores sign-in, requests a sync to reapply it and returns `502` if sync is active, with
“Could not make this port public: Caddy could not apply the change. Sign-in stays on.”, or, when the sync that
reapplies sign-in fails too, “Could not make this port public, and Caddy could not confirm that sign-in is back on.
The port may be public: use Retry sign-in in the Ports section, or check Caddy.” Caddy output stays in the server log.
If restoring the preference fails twice, PATCH returns `500` with instructions to turn the switch
back on. A storage or initial Docker lookup failure returns `503`. Opening or closing also returns `503` if
`domain-public-ports.json` is non-regular or writable by the group or others. The error names the file and
asks the operator to run `chmod 600` on it or move it away.

---

### `GET /api/agents/[id]/invite-link`
A Control UI link to send to someone else — the "Invite link" button in Browser access.
The browser that opens it passes gateway auth and waits in the agent's approval list;
nothing opens until an operator approves it.

**Auth:** browser cookie

**Response:**
```json
{ "url": "http://203.0.113.7:3710/#token=…", "loopbackHost": false }
```

- `url` is the token link. In Domain mode it uses the agent's managed public HTTPS host.
  In direct mode it uses the request's `Host` header and the published Control UI port. The token is
  read inside the container with the entrypoint's precedence (`/root/.agent-token`,
  then `OPENCLAW_GATEWAY_TOKEN`), so it is the one the Gateway checks.
- `loopbackHost` is true when that host is `localhost`, `127.x` or `[::1]`: nobody else
  can reach the link.
- The gateway token is shared by every agent. Changing the agents token
  (`PUT /api/agents/token`) invalidates every link sent.
- `Cache-Control: no-store`.

**Errors:** `400` host not readable, `404` unknown agent, `409` agent not running, no
published Control UI port, or no browser approval on this agent (the link would open
with no approval), `502` approval state or token not readable, `503` Docker
unreachable or the managed route unavailable in Domain mode. An unavailable managed route
triggers a background Caddy sync.

---

### `GET /api/agents/devices-summary`
Browsers waiting for approval, per running agent — the "browser waiting" badge on the
agent list.

The per-agent browser list has a 120-second freshness TTL. An outside pairing
change can take about 2.5 minutes to appear on the visible Agents list under
normal conditions. After the TTL, a 15-second poll can return the previous
count while a roughly 8-second read refreshes it for a subsequent poll. The
live Browser access panel shares successful reads with this cache. Approve,
reject, remove and rename invalidate the entry so the next summary can use
fresh data.

**Auth:** browser cookie

**Response:**
```json
{ "agents": [ { "agentId": "agent_2a3c3a07", "requiresApproval": true, "pending": 1 } ] }
```

- At most three agents are read at a time; one that cannot be read reports
  `error: true` and `pending: 0` without failing the others.
- `503` with `agents: []` when Docker cannot be reached.

---

### `GET /api/agents/activity-summary`
The long operation each agent is in the middle of, if any — the chip on the agent cards:
`BACKUP nn%`, `RESTORING`, `RECREATING`, `UPDATING`.

**Auth:** browser cookie or bearer token

**Response:**
```json
{ "agents": [
  { "agentId": "agent_9253eee3", "kind": "backup", "file": "agent-agent_9253eee3-cold-2026-09-17_163103795.tar.gz", "percent": 16 },
  { "agentId": "agent_2a3c3a07", "kind": "restore", "file": "agent-agent_2a3c3a07-cold-2026-09-21_172032317.tar.gz" },
  { "agentId": "agent_a0000011", "kind": "update", "version": "2026.9.3" }
] }
```

- `kind`: `backup`, `restore`, `recreate`, `update` or `edit`. A running cold backup takes
  precedence, because while its helper archives the volume that is the phase actually in
  progress (an update's or recreate's own backup phase reports `backup`).
- `percent` is only on `backup` (`null` until the archive size has been measured; the
  client renders `BACKUP…` then). `version` is on `recreate`/`update`.
- Idle agents are not listed: an idle system answers `{ "agents": [] }`.
- Read from the state modules (`agent_restores`, `agent_recreates`, `agent_upgrades`,
  `agent_edits`) and the shared container list (up to 3 seconds old) for the running backup helpers,
  whose progress is read live.

---

### `GET /api/agents/channels-summary`
Lightweight channel status for all running agents (used for TG chips on the agent list).

**Auth:** browser cookie

**Response:**
```json
{
  "atlas": { "telegram": true },
  "prometheus": { "telegram": false }
}
```

- Only includes agents with `AGENT_ID` Docker label
- `telegram: true` means the channel is connected and configured
- The per-agent status has a 30-second freshness TTL. Telegram configuration
  and pairing changes invalidate that agent's entry.

Model, channel and device summaries find their agents in the container list that
`GET /api/agents` also uses, up to 3 seconds old. Crons and System Health verify Docker on each poll. Successful start,
stop, restart and delete invalidate discovery and the affected agent's entries.
When a replacement container is discovered, its new ID starts with empty
per-agent caches. Restoring volume data in the same container becomes eligible
for refresh within the normal TTL (30 seconds for model and channel summaries,
60 seconds for crons, 120 seconds for device summaries), then appears after the
next poll and successful refresh.

The first request after a per-agent TTL elapses can receive the previous value
while a refresh runs. A failed refresh keeps that value and waits 10 seconds
before retrying. Values ten times the TTL or older wait for a fresh read, with
the System Health exception below. A cold read failure is cached for 10 seconds.

---

### `GET /api/agents/config-json`
Read `openclaw.json` from a running agent container with secrets masked server-side.
Useful for inspecting the container config without SSH or terminal.

`redactConfigSecrets()` in `lib/redact-secret.ts` recursively replaces secret-named
values with `***`, sharing the key classifier used by update-log redaction
(`isSecretName()` in `lib/update-state.js`). This covers Gateway and Telegram tokens,
provider API keys, passwords, private keys and unknown secret-named keys, including
short and non-string values. Context also masks channel bot/account tokens and secrets,
serialized channel service accounts, `authTag` and other auth-named keys, all `headers`
values anywhere (including nested provider requests and plugin configuration), TLS
`ca`/`cert` values including proxy TLS, every value in an `env` object anywhere (including plugin
MCP configuration), skill `apiKey`, credentials and auth-profile material. Primitive
array members inside private locations are masked too. Non-secret structure, model
lists, channel settings and `gateway.auth.mode`/`allowTailscale` remain visible; other
`gateway.auth` material is masked. No source file is modified. Malformed JSON and any
non-object root (including arrays, strings and null) return 500 without raw content;
transport errors return a generic message without stdout/stderr.

**Query params:** `name` (required) — Docker container name

**Response:**
```json
{
  "name": "my-agent",
  "config": {
    "gateway": { "controlUi": { "dangerouslyAllowHostHeaderOriginFallback": true } },
    "agents": { "defaults": { "model": { "primary": "rev4a/deepseek/deepseek-flash", "fallbacks": [] } } },
    "models": { "providers": { "rev4a": { "baseUrl": "...", "apiKey": "***", "models": [...] } } }
  }
}
```

**Error (404):** `{ "error": "Config file not found or empty in container" }`
**Error (400):** `{ "error": "name query param is required" }`
**Error (500):** `{ "error": "Failed to parse config JSON" }`,
`{ "error": "Config JSON must be an object" }` or
`{ "error": "Could not read the agent config" }`.

---

### `GET /api/agents/token`
Read the shared agents gateway token.

**Auth:** browser cookie

**Response:**
```json
{ "token": "asdfghjkl", "updated_at": 1751270000000 }
```

The token is stored in `data/agents-token.json`.

---

### `PUT /api/agents/token`
Update the shared agents gateway token and push it to every agent container: running ones are
restarted with it, stopped ones get it on their volume and use it at their next start (since 1.30.1;
before, stopped agents kept the old token, even across Recreate, because the token file on the volume
wins over the container environment). Agents with a long operation in flight (create, update, recreate,
restore, edit, backup) and paused agents are skipped and listed, and a container that could not be updated is reported instead of
being swallowed.

**Auth:** browser cookie

**Body:**
```json
{ "token": "new-token-value" }
```

**Response:**
```json
{ "success": false, "error": "The token was saved but 1 agent(s) were not updated: agent_x.", "containersUpdated": 2, "stoppedUpdated": 3, "stopped": ["agent_a", "agent_b", "agent_c"], "skipped": ["agent_9253eee3"], "failed": [{ "container": "agent_x", "error": "…" }] }
```

**Side effects:**
- Writes the new token to `data/agents-token.json` (mode 0600, also on a file written by an older release)
- Saves and agent creates are serialized by one process-wide lock (`lib/agent-token-lock.ts`): two saves end with the file and every container on the last token, and a save during a create waits for the new container to exist. That agent is then listed in `skipped`, because it is still being created; the create gives it the new token and restarts it before it ends
- If Docker cannot be reached the file is still written and the answer is `502 { success: false, error: "Docker is not reachable: …" }`; when some containers failed, `success` is `false` and `error` summarizes them (the page shows it)
- Writes the token file (`/root/.agent-token`, mode 0600, replaced atomically) into every running container with `AGENT_ID` label. The token is sent on stdin to a constant script, so the write never puts it in host or container argv (the gateway process itself receives it in `OPENCLAW_GATEWAY_TOKEN` from the image entrypoint, `agent-templates/base-image/entrypoint.sh`, not as `--token`; images built before SEC-13 and agents whose `openclaw.json` sets `gateway.auth` still use `--token`); every `error` returned (per container and the outer one) has the token replaced with `***`
- Checks the running agent's temporary token file against the expected UTF-8 byte count, including the final newline. A mismatch leaves the previous token file in place and reports the agent as failed.
- Uses the same lifecycle admission as Start and keeps the agent claimed through the token write and restart. The entrypoint reads the new token from `/root/.agent-token`, falling back to the container's `OPENCLAW_GATEWAY_TOKEN` when the file is absent. If the file write succeeds but the restart fails, the Agents page lists the agent as failed and Gateway CLI calls fail until it restarts because the Gateway still has the old token in memory while the file holds the new one.
- Stopped (exited, created) containers: writes `/root/.agent-token` (0600) with `docker cp` from a private host temp dir that is removed afterwards; the token never appears in argv. A directory or symlink at that path is reported as failed and never written through. An agent that started between the listing and the write is then updated like a running one (write + restart). `success` stays true when agents were only skipped; the page lists restarted, stopped, skipped and failed agents, says that agents not updated still accept the old token, and keeps that warning until the next save. At startup (since 1.30.1) Rev4a gives the saved token to every stopped agent still on another one (volume file, else environment), under the same token lock; idempotent, logged

---

## Agent Image Management

### `GET /api/agents/image-status`
Which OpenClaw versions of the agent image are downloaded, and whether the registry
publishes a newer supported one.

**Auth:** browser cookie or bearer token

The registry tag list is read over the registry HTTP API (anonymous token for ghcr,
plain HTTP for a `localhost` registry), cached for 10 minutes and de-duplicated while
in flight, so polling this endpoint does not re-query the registry every time. The local image list can be
up to 30 seconds old; it is read again after Rev4a pulls, tags or removes an image.

**Response:**
```json
{
  "downloading": false,
  "downloadingVersion": null,
  "downloadPercent": null,
  "downloadMessage": null,
  "canceled": false,
  "lastResult": {
    "version": "2026.12.3",
    "result": "succeeded",
    "source": "registry",
    "message": "OpenClaw 2026.12.3 image downloaded",
    "at": 1758700000000
  },
  "serverTime": 1758700004000,
  "exists": true,
  "needsUpdate": false,
  "localVersions": ["2026.12.3"],
  "newestLocal": "2026.12.3",
  "available": null,
  "registryReachable": true,
  "revisions": [
    { "version": "2026.12.3", "status": "current", "expected": "7209169", "local": "7209169" }
  ],
  "outdatedVersions": []
}
```

| Field | Description |
|---|---|
| `exists` | A supported version is downloaded as `openclaw-agent-base:<version>` |
| `needsUpdate` | `true` when none is, or when `available` is set |
| `localVersions` | Supported versions downloaded, newest first |
| `newestLocal` | The version new agents are created on |
| `available` | Newest supported version on the registry that is not downloaded and is newer than `newestLocal`, or null |
| `downloading` / `downloadingVersion` | A download running, and its version |
| `downloadPercent` | Fraction of layers finished, from `docker pull`'s own per-layer lines (`getDownloadProgress()`), 0-99. Null until it can be computed: while the version is resolved, while docker is still listing the layers, on a pull where every layer is already present, and on the local-build fallback |
| `downloadMessage` | The latest line of docker's output, verbatim (the banner shows it under the percent) |
| `canceled` | Whether the last finished download ended as cancelled — derived from `lastResult`, so a cancel that arrived after the image was already tagged does not make a successful download read as cancelled |
| `serverTime` | The server's clock (epoch ms) when it answered; clients age `lastResult.at` with it instead of their own clock |
| `lastResult` | The last download's outcome (`getLastDownloadResult()`, `lib/buildAgentImage.ts`), or null before any download has run this process. `result` is `succeeded` / `failed` / `canceled`; `source` (`present` / `registry` / `build`) only on success. Kept regardless of whether a download is running now, so a client that missed the live transition — a page reload, a return from another screen — still sees it via `at` (epoch ms); overwritten by the next download, never cleared on its own. Same idea as `finished` in `lib/cold-backup.ts` |
| `registryReachable` | The tag list could be read |
| `revisions` | One entry per supported version: `status` is `missing` (no local image), `current`, or `outdated` (a revision is pinned in `lib/agent-versions.json` and the local image's revision is unknown or different); `expected` is the pinned revision or null (also null when `REV4A_AGENT_IMAGE_REGISTRY` is set, which turns the pin off); `local` is the revision read from a local `<version>-rev.<sha>` tag on the image holding the `<version>` tag (the pinned one when the image carries several, else the first), or null |
| `outdatedVersions` | The versions whose status is `outdated`; the banner offers a download for them. `needsUpdate` does not include them |

### `POST /api/agents/download-image`
Downloads one OpenClaw version of the agent image in the background. Returns 202
immediately; the frontend polls `GET /api/agents/image-status` for completion.

**Auth:** browser cookie or bearer token

**Body (optional):** `{ "version": "2026.12.3" }` — a supported version. Without it, the
newest supported version the registry publishes.

**Response (202):**
```json
{ "started": true, "version": "2026.12.3" }
```

**Errors:** `400` unsupported version; `409` a download is already in progress; `503`
Docker is not available (refused here, before `202`, so the client gets the reason).

The download is `lib/buildAgentImage.ts` → `downloadAgentImage({ version, onEvent, signal })`:
- nothing to do when the local `openclaw-agent-base:<version>` is already the pinned build
  (`imageRevision` in `lib/agent-versions.json`), or, for a version without a pin, when it is
  present at all
- `docker pull <registry>:<version>-<pin>` (or `:<version>` without a pin), tag it
  `openclaw-agent-base:<version>` (and `openclaw-agent-base:<version>-rev.<pin>`), untag the
  registry reference; the previous build keeps an identity tag `<version>-rev.<12 hex>` so
  retention can remove it once unused — also when the tag step fails or is cancelled, so no
  `<registry>:<version>` reference is left behind (`pullAgentImage()` in `lib/agent-images.ts`)
- when a pinned pull fails while the version is already present, the job fails and nothing
  is touched; when the version is missing and the repository Dockerfile's
  `ARG OPENCLAW_VERSION` is that version, `docker build --build-arg OPENCLAW_VERSION=<version>`
  instead (that build has no revision tag, so it stays `outdated`); any other version fails
- one download at a time (in-process lock, `getIsDownloading()` /
  `getDownloadingVersion()`); docker's output also goes to
  `/tmp/rev4a-download-<timestamp>.log` (mode 0600; logs older than 24 h are removed when a download ends) for diagnosis
- progress: a layer counts as finished at `Pull complete` or `Already exists` (not at
  `Download complete`, which still has the extraction ahead); the percent is withheld
  until the first layer starts transferring — before that the layer list may be
  incomplete — never goes down, and stays below 100: completion is reported by
  `lastResult`, not by the percent

### `DELETE /api/agents/download-image`
Cancels the running download, if any (`cancelDownload()`): the `docker pull`/`docker build`
process is killed, or never started when the cancel arrives before it (`runDocker` refuses
an already-aborted signal, and the download checks after every wait). The rejected
`downloadAgentImage()` promise carries a distinct `'canceled'` message, so the route's
background `.catch` does not log it as a failure; `lastResult.result` becomes `canceled`.

**Auth:** browser cookie or bearer token

**Response (202):**
```json
{ "canceling": true }
```

**Errors:** `404` nothing is running — the download has not started yet, or has
already ended.

## Metrics

### `GET /api/metrics`
Machine metrics of the host Rev4a runs on — CPU, RAM, swap, storage — read from
`metrics.db` (written by the daemon every 30 s, see `docs/dev/DATABASE.md`): the latest
sample, live host facts, and a bucketed history for one range. The System page
(`/system`) and the dashboard's Machine card use it.

**Auth:** Bearer or browser cookie

**Query:** `range` — `1h` (default), `24h`, `7d` or `30d`; anything else answers `400`.
The range is cut into buckets of `bucket_s` seconds (about 120 points, never shorter than
60 s — two samples, so a timer that drifts a second leaves no false gaps), each with its
average and peak: 60 s for `1h`, 720 s for `24h`, 5040 s for `7d`, 21 600 s for `30d`.

**Response:**
```json
{
  "latest": {
    "ts": 1790419256, "age_s": 12, "cpu": 21.5,
    "ram_used_mb": 4779, "ram_total_mb": 7851, "swap_used_mb": 2048, "swap_total_mb": 4096,
    "load_avg_1m": 1.35, "load_avg_5m": 1.56, "load_avg_15m": 1.21,
    "disks": [
      { "mount": "/", "roles": ["root", "docker", "data"], "used_mb": 61440, "avail_mb": 38912, "total_mb": 102400, "percent": 61 }
    ]
  },
  "host": { "hostname": "vps", "platform": "linux", "cores": 4, "uptime_s": 290000 },
  "interval_s": 30,
  "range": "1h",
  "bucket_s": 60,
  "history": [ { "ts": 1790419230, "cpu_avg": 21.5, "cpu_max": 29.1, "ram_avg": 60.9, "ram_max": 61.2 } ],
  "disk_history": [ { "mount": "/", "points": [ { "ts": 1790419230, "percent": 61 } ] } ]
}
```

- `ts` values are in **seconds**; a `history` point's `ts` is the start of its bucket.
  Buckets with no samples are absent (the daemon was not running), not zero.
- `ram_used_mb` is total − available, the figure `free` shows (Linux `/proc/meminfo`); on
  macOS active + wired + compressed pages. `swap_*` are `null` where there is no swap
  figure. `ram_avg`/`ram_max` are percentages.
- `disks`: each filesystem once — `/`, Docker's data root (`docker info`), and Rev4a's
  data directory, merged when they are the same device; `roles` says which of the three
  it is. `percent` is used / (used + available), as `df` computes it.
- `latest` is `null` before the daemon's first sample (the database is created when the
  daemon starts, the first sample about 5 s later), and when `metrics.db` has no tables. `age_s` older than 3 × `interval_s`
  means the daemon is not sampling; the page says so.
- `host` is read live by the API process, which runs on the same host.

### `GET /api/metrics/containers?range=1h|24h|7d|30d`
What every container consumes — now, and as an average and peak over the range — plus what is
not a container and the disk Docker holds. From `metrics.db` (the daemon samples every 60 s,
see `docs/dev/DATABASE.md`). Default range `1h`.

**Auth:** browser cookie or Bearer

**Response:**
```json
{
  "available": true, "range": "1h", "interval_s": 60,
  "host": { "ncpu": 10, "mem_total_mb": 7837 },
  "sampled_at": 1790789760, "age_s": 10,
  "containers": [
    { "container": "agent_9253eee3", "name": "test", "agent_id": "agent_9253eee3", "is_agent": true,
      "running": true, "last_seen": 1790789760,
      "now": { "cpu_cores": 0.022, "cpu_percent": 0.22, "mem_mb": 668, "mem_percent": 8.5, "pids": 12,
               "net_rx_bps": 0, "net_tx_bps": 0, "blk_read_bps": 0, "blk_write_bps": 0 },
      "range": { "cpu_avg_percent": 1.02, "cpu_max_percent": 2.17, "mem_avg_mb": 679, "mem_max_mb": 701 },
      "storage": { "volume_mb": 1544, "layer_mb": 10, "total_mb": 1554, "ts": 1790789645 },
      "is_backup": false }
  ],
  "rest": { "cpu_percent": 42.26, "mem_mb": 11864 },
  "docker_storage": { "ts": 1790789645, "images_mb": 4734, "images_reclaimable_mb": 3518,
                      "build_cache_mb": 1597, "build_cache_reclaimable_mb": 1597,
                      "volumes_mb": 10120, "unused_volumes_mb": 7337, "layers_mb": 30,
                      "unused_volumes": [ { "name": "agent-atlas-data", "size_mb": 7337 } ] }
}
```

- `is_backup` is true for a cold-backup helper (`rev4a-backup-<agentId>`, see `lib/cold-backup.ts`);
  its `name` reads "Backup of <agent name> (manual | before update | before recreate)" while it runs.
  A helper is listed only while it runs: `running`, or seen by Docker on the latest passes without a sample yet
  (its first pass, or a stats call that fails); once it is neither, it is left out of `containers` whatever the
  range. The read side recognises a helper by its container name alone (`lib/backup-helper.js`), so a container of
  your own named `rev4a-backup-…` is treated the same way. Its rows stay in `metrics.db` until the daemon prunes them. It is
  never an agent (`is_agent` false, `agent_id` null).
- `cpu_percent` is a share of Docker's cores (`host.ncpu`), `mem_percent` of Docker's memory —
  on Docker Desktop that is its VM, on the VPS the machine. `cpu_cores` is the raw figure.
- `now` is `null` for a container that is not running (no sample within 3 intervals of the
  newest sample — running is judged against the newest sample, not the wall clock, so a
  stopped daemon does not make every container look stopped);
  `running: false` ones stay listed while they were seen in the range. A rate that is null in
  the newest sample (the first after a start) is replaced by the previous reading.
- The list is sorted running first, then by CPU now. `storage` is the named volumes plus the
  writable layer, from the last Docker disk reading. The next pass waits 20 times the time
  Docker took to measure, bounded to 10–60 min, or retries after 30 min on failure.
- `rest` is the machine's newest sample minus the running containers (the containers' CPU
  re-scaled to the machine's cores first, so on Docker Desktop the two shares still compare):
  the host, Rev4a and other software (`null` without a machine sample or Docker's figures).
- `docker_storage.*_reclaimable_mb` and `unused_volumes` (the 5 largest): what **no container
  uses** — images of older agent versions you may still roll back to count as such; a volume
  like the cold backups' is listed, not advised for removal. `volumes_mb` sums all volumes;
  `unused_volumes_mb` is the total of what no container uses, `unused_volumes` only names the
  five largest.
- `available: false` until the daemon has created the tables; with the tables present and no
  rows yet it answers `available: true` with an empty list.

**With `&container=<name>`** — that container's history, bucketed like `GET /api/metrics`:
```json
{ "available": true, "range": "1h", "interval_s": 60, "host": { "ncpu": 10, "mem_total_mb": 7837 },
  "container": "agent_9253eee3", "name": "test", "bucket_s": 120,
  "history": [ { "ts": 1790789640, "cpu_avg": 1.41, "cpu_max": 2.17, "mem_avg": 685, "mem_max": 701 } ],
  "storage_bucket_s": 1200, "storage_history": [ { "ts": 1790788800, "total_mb": 1554 } ] }
```
`cpu_*` are shares of Docker's cores, `mem_*` MB. A container that was not running has no
points for that stretch (a gap). A name that matches the rules but was never sampled answers
`available: true` with an empty history.

**Errors:** `400` for another `range` or an invalid container name. A `metrics.db` that
cannot be opened (missing, corrupt) answers `available: false`, not an error.

### `GET /api/agents/[id]/packages`
The apt packages an agent recorded and the outcome of its last restore, read with argv `docker exec` (`cat`, 5 s timeout each, 1 MB cap) from `/root/.rev4a/packages.txt` and `/root/.rev4a/packages-status.json`. Read-only.

**Auth:** browser cookie or Bearer `REV4A_TOKEN`

```json
{ "supported": true, "running": true,
  "status": { "at": 1791648030000, "state": "partial", "restored": ["jq"], "versionChanged": [], "failed": [{ "name": "postgresql-client-17", "error": "E: Unable to locate package" }] },
  "packages": [{ "name": "jq", "version": "1.7.1-3" }] }
```
`supported` is false when the image has no `/usr/local/sbin/rev4a-apt` (an agent that predates the recorder); `running` is false for a stopped container (nothing is read, `status` null, `packages` empty). A paused or restarting container answers `running: true` with `transient: "paused"` or `"restarting"` (nothing is read). `supported` is false only when `test -x` exits 1; any other failure of the read (timeout, Docker error) answers `error: "Could not read the agent's packages"` with the other fields empty. `status` is null when the file is missing or unreadable; a failed entry named `*` is the restore script reporting that the run itself timed out or exited unexpectedly; `state` is one of `running`, `ok`, `partial`, `failed`, `nothing-to-do`. The contents come from inside the container: names and errors are cut at 200 characters, lists at 500 (status) and 2000 (packages). **Errors:** `400` invalid id; `404` no container carries the id.

### `GET /api/agents/[id]/memory-limit`
The agent's memory limit, read from the container inspect.

**Auth:** browser cookie or Bearer `REV4A_TOKEN`

```json
{ "limitMb": 2048, "swapMb": 2048, "running": true, "usageMb": 896, "dockerTotalMb": 7940 }
```
`limitMb` is `null` when there is no limit; `swapMb` is memory plus swap (`-1` for unlimited swap, `null` for none). `usageMb` is the working-set memory from the Docker stats API (one-shot read when the request arrives; `null` when the container is stopped or the read failed); `dockerTotalMb` is `/info` `MemTotal` (the VM on macOS, the host on Linux). `404` when no container carries the id.

### `PUT /api/agents/[id]/memory-limit`
`{ "limitMb": 2048 }` sets the limit **live** with `docker update --memory <b> --memory-swap <b>` (both flags together, swap equal; no restart; it also works on a stopped container) and answers `200` with the new GET body. If the re-read after the update fails or times out, the answer carries the applied value (`limitMb`, usage and total `null`), never the old one. While the update runs the agent is claimed: an edit, recreate, update or restore that starts meanwhile answers `409`.

`{ "limitMb": null }` removes it. `docker update` cannot (0 means "unchanged"), so an edit job (`startAgentEdit` with `removeMemoryLimit`) rebuilds the container without the flags — no backup, the data volume is kept, a stopped agent stays stopped — and the answer is `202 { "started": true, "id": 4 }`, followed through `GET /api/agents/[id]` like any edit. Answers `200` with the current body when there is nothing to remove. The edit is recorded in `agent_edits.memory_limit_removed`.

**Auth:** browser cookie or Bearer `REV4A_TOKEN`. **Errors:** `400` invalid id, missing `limitMb`, or a value outside 256–1048576 MB or not a whole number (`0`, `''` and `"0"` included: only a literal JSON `null` removes the limit); `404` no container; `409` another long operation is running, or recovery has put the stopped agent on hold.

### `GET /api/agent-defaults` / `PUT /api/agent-defaults`

**Auth:** browser cookie or Bearer `REV4A_TOKEN`.

`GET` returns `{ "memoryLimitMb": 2048, "cpuLimitCores": null, "hostCores": 16 }`. `PUT` accepts either or both default fields, validates them like Create, and returns the same shape. Send `null` or an empty string to clear a default. The memory field also accepts zero to clear its default. An omitted field keeps its saved value. Defaults in `agent-defaults.json` only prefill the wizard. An older file without `cpuLimitCores` reads as `null`. `hostCores` is Docker's core count, or `null` when Docker does not say within 3 seconds. Setting a CPU value waits up to 10 seconds for that count, then returns `503` and writes nothing; other saves do not depend on it. Invalid request values return `400`. If an existing defaults file cannot be read (permissions, I/O), `PUT` returns `500` without writing it; a file that is not valid JSON, or a saved value that is no longer valid, reads as `null` and the save replaces it.

### `GET /api/agents/[id]/cpu-limit`

**Auth:** browser cookie or Bearer `REV4A_TOKEN`.

`{ "limitCores": 0.5, "hostCores": 16, "cpusetCpus": null }`. Reads the bandwidth cap from Docker inspect. An uncapped container returns `limitCores: null`. A hand-set CFS quota is reported as quota divided by period. `hostCores` is the core count Docker reports (on Docker Desktop, its virtual machine's), or `null` when Docker does not say within 3 seconds. `cpusetCpus` reports a Docker CPU affinity list when one is set. An unknown agent returns `404`.

### `PUT /api/agents/[id]/cpu-limit`

**Auth:** browser cookie or Bearer `REV4A_TOKEN`. Browser writes use the API's same-origin checks.

Send `{ "limitCores": 0.5 }` to apply a cap live with `docker update --cpus`. Containers configured with CFS flags use `docker update --cpu-quota` and adjust the period only when necessary to express the requested cap. A live change returns `200` with the GET shape. Use `{ "limitCores": null }` or an empty field value to remove a cap. This starts an edit job that keeps the existing data volume, valid CPU pins and CPU shares, leaves a stopped agent stopped, and returns `202 { "started": true, "id": 123 }`. Follow that edit through `GET /api/agents/[id]`. A request for the current value returns `200` without a write.

Missing or invalid values return `400`. The allowed range is 0.1 through Docker's core count, with up to two decimal places. `503` means Docker did not report that count, and nothing was changed; removing a cap does not need it. Busy agents and rebuilds refused by stopped-agent recovery checks return `409`. The same recovery checks apply to memory-limit removal.

### `GET /api/settings` / `PUT /api/settings`
`{ "timezone": "Europe/Rome", "source": "saved" }`: the time zone every dashboard page shows times in. `source` is `"saved"` when one was saved; otherwise `"env"` when `REV4A_TIMEZONE` holds a valid zone, else `"server"` (the server's own zone, `"UTC"` if it cannot tell). `PUT { "timezone": "Europe/Rome" }` accepts only an IANA name the runtime knows (the `Intl.supportedValuesOf("timeZone")` list, `UTC`, or an alias it resolves, such as `Asia/Kolkata`); anything else is `400`. The name is stored and returned in canonical spelling (`europe/rome` becomes `Europe/Rome`, `utc` becomes `UTC`). `PUT { "timezone": null }` forgets the saved zone and answers with the default now in effect. Stored in `settings.json` (see DATABASE.md). **Auth:** browser cookie or Bearer `REV4A_TOKEN`.

### `GET /api/metrics/alerts?limit=10&metric=&container=&agent=`
The latest `system_anomaly` events: the machine (CPU above 85 % or memory above 90 % on two
samples in a row, a disk at 90 %) and the containers (`container_pids`: 1 000 processes on two
samples in a row; `container_memory`: 90 % of Docker's memory on five; `container_oom`: a process was killed for lack of memory, at most one alert per container per 10 minutes; `packages_failed`: an agent could not reinstall some of its recorded apt packages after a start, `container` field set, `values` the failed package names), newest first, from `events.db`. `limit` 1–50, default 10. Optional `container=<name>` keeps only the events written with that `container` field (today the `container_oom` and `packages_failed` ones); unknown params are ignored. Optional `metric=<name>` keeps only the events of that metric (exact match; it must match `^[a-z_.]{1,64}$`, `400` `Invalid metric` otherwise) and the limit then counts matches only, so a frequent metric cannot crowd a rare one such as `container_oom` out of a short list; without it the behaviour is unchanged.

**Auth:** browser cookie or Bearer

**Response:**
```json
{ "alerts": [ { "ts": 1790789625355, "metric": "disk", "message": "Disk high: / 94% used", "threshold": 90, "values": [94],
               "container": null, "scope": null, "agent": null, "resolved": false, "snoozedUntil": null,
               "agentName": null, "displayMessage": "Disk high: / 94% used" } ] }
```
Every alert carries `container`, `scope`, `agent`, `resolved` and `snoozedUntil` (`null`, or `false` for `resolved`, when not set).
`ts` is in **milliseconds** (the `events` table's unit); `metric` is `cpu`, `ram`, `disk`, `container_pids`, `container_memory`, `container_oom`, `packages_failed`, `spend.session`, `spend.loop`, `spend.unusual`, `spend.unaccounted` or `null`. Each alert also carries two fields added at read time (stored rows are never rewritten, so older rows get them too): `agentName`, the agent's display name (`AGENT_NAME`) when the alert's `container`, or the one container named in the message, is known, else `null`; and `displayMessage`, `message` with each known `agent_<8 hex>` container name rewritten to `Name (container)`. The page shows `displayMessage`. Spend alarms (`spend.session`, `spend.loop`, `spend.unusual`, `spend.unaccounted`; see REV4A.md, Spend and loop alarms) also carry `agent` (the agent id the proxy saw, or the container for a session), `scope` (`vendor:<name>` for the balance alarm), `resolved` (`true` for the "back to normal" note; `spend.unaccounted` has none) and `snoozedUntil` (ms, from the server, `null` when not snoozed). Optional `agent=<id>` joins `container=` (either name keeps an event); the `container` filter also matches a spend alarm whose `agent` is that name. `container` is the container name for `container_oom` events and `null` for the others; for `container_oom`, `values` is `[limit in MB]` (empty when the agent has no limit or it could not be read).

---

## Remote access

### `GET /api/system/listen`
Where Rev4a listens (SEC-9B, 1.28.0). No secrets.

**Auth:** browser cookie or bearer token

**Response 200:**
```json
{ "panel": { "mode": "local", "port": 3740, "addresses": ["127.0.0.1", "::1", "172.17.0.1"] }, "startedAtMs": 1794960000000, "agents": { "mode": "local", "differing": 1, "stoppedDiffering": 2, "runningDiffering": [{ "id": "atlas", "name": "Atlas" }] } }
```
`panel.mode` is `all` | `local` | `address` as resolved at start-up from `REV4A_LISTEN` (`addresses` is empty for `all`);
`agents.mode` is `keep` when `REV4A_AGENT_PORTS_LISTEN` is unset or empty (each agent keeps its current address), otherwise `all` | `local` | `address` read now (explicit `all` means every interface; an IP the host lacks reads as `local`); `agents.differing` is the number of running agents published on a different address than that (Recreate, Update or Edit applies the setting), or `null` when Docker cannot be read; it is `0` in `keep` mode. Since 1.29.0, explicit `all` also counts agents still bound to a specific address. `agents.stoppedDiffering` counts stopped mismatches only (`null` if Docker cannot be read); no stopped ids are returned. `agents.runningDiffering` lists only running mismatches as `{ id, name }`, from fresh container inspection; `[]` on Docker failure. An individual inspect failure (for example removal during Recreate) is skipped without losing other rows. No secret environment values are exposed.

Top-level `startedAtMs` is the server start timestamp in epoch milliseconds (`REV4A_STARTED_AT`),
or `null` for a direct development server. The Remote access page waits for it to change to
confirm a restart before offering Recreate.

`GET /api/agents/[id]/open-control-ui` answers `503` and requests a sync when Domain mode is configured and the managed route is unavailable. In direct mode it answers a plain-text `409` with the SSH tunnel when the agent's port is open only on the server and the request host is not loopback. `PUT /api/config/env` answers `400` for a `REV4A_LISTEN` or `REV4A_AGENT_PORTS_LISTEN` that is not empty, `all`, `local` or a non-wildcard IP. Wildcard IP spellings, including expanded and IPv4-mapped IPv6 forms, are refused.

---

### `GET /api/system/remote-access` / `PUT /api/system/remote-access` (1.29.0)

**Auth:** browser cookie or bearer token; normal cross-origin write protection applies.
GET returns `{ settings: { REV4A_LISTEN, REV4A_AGENT_PORTS_LISTEN, REV4A_TRUSTED_PROXIES }, startupSettings: { REV4A_LISTEN, REV4A_AGENT_PORTS_LISTEN, REV4A_TRUSTED_PROXIES } }`
with no-store and no secrets. Settings come from the file/current inherited environment;
startupSettings is the boot environment, including the server's trusted-proxy matcher setting.
Comparing both retains proxy-only restart prompts after a UI reload. No write on read.

PUT takes `{ preset: 'local' | 'direct' | 'domain', location: { protocol, hostname, port? },
proxyConfirmed?: boolean, edits: Record<string, string> }`. The browser location supplies
UX lockout guards (it is not an authorization boundary): local is allowed only on localhost,
localhost., 127.0.0.1 and ::1/[::1]. Other 127.x hosts receive a canonical reconnect URL with
their browser port. Domain always requires `proxyConfirmed: true`, including HTTPS hostnames;
the modal explains the required loopback or Docker host bridge target. Direct is always allowed.
The server computes edits itself, appends only missing loopback proxy entries for domain,
and compares them with the reviewed `edits` (409 on a stale/mismatched confirmation).
It delegates to `lib/env-edit.ts`, the same validation, line preservation and atomic 0600 write
path as Config; explicitly selected settings are persisted even if inherited values match.
Success is `{ status: 'ok', updated: string[] }`. Malformed JSON and invalid input/guards return 400;
ambiguous files return 409; read/write errors return 500. PUT never restarts or recreates.

## System volumes

### `GET /api/system/orphan-volumes`
Docker volumes named `agent-*-data` that no container uses, in any state (also a volume Rev4a did not make, which is why Delete asks for confirmation) (read from `GET /containers/json?all=1` on every call). Never lists `rev4a-*` or any other volume. A volume whose agent is busy (recreate, update, restore, edit, backup; `agentBusyReason`) is left out; one whose agent's latest recreate is not `done`, or latest update is not `done`/`rolled_back` (or resolved), is listed with `keptReason` and no Delete (an **edit** that failed or was interrupted keeps its volume the same way).

**Auth:** browser cookie or bearer token

**Response** `{ "volumes": [{ "name": "agent-agent_1a2b3c4d-data", "sizeBytes": 597688320, "sizeMeasuredAt": 1792660800, "createdAt": "2026-10-22T09:12:00Z" }] }`, newest first. Sizes come from volume rows in the daemon's latest complete `docker_storage` reading in `metrics.db`. `sizeBytes` is rounded to the nearest MiB and expressed in bytes, or is `null` when the size is unknown. `sizeMeasuredAt` is the Unix timestamp in seconds at the start of the storage pass, or `null` when that reading has no row for the volume, no storage reading is available, or Docker created the volume at or after the second the pass started (a new volume under an old name). The list and creation times come from `GET /volumes`, cached for 5 minutes and invalidated after a delete. Docker reads time out after 10 s, and concurrent volume-list reads share one request. The route returns `502` if Docker cannot be read.

### `DELETE /api/system/orphan-volumes/<name>`
Remove one volume. The name must match `agent-<name>-data` (`400` otherwise), the containers are read again (`409` if one, even stopped, mounts it), the volume must exist (`GET /volumes/<name>`, `404`), the agent must not be busy and its last recreate/update must have finished (`409`, checked last, right before the removal), and `docker volume rm` runs without `-f`. Nothing deletes an orphan by itself; this runs on a click in the System page. Response `{ "success": true }`; the removal is logged. `500` with the error text when Docker fails to remove it.

## Backups migration

### `GET /api/system/backups-migration`
State of the move of backups from the legacy Docker volume `rev4a-backups` to `<data>/backups` (started at
every Rev4a start, in the background; see ARCHITECTURE).

**Auth:** browser cookie or bearer token

**Response:**
```json
{ "status": "pending", "reason": null, "moved": 0, "remaining": 0, "current": null, "skipped": [] }
```
`volumeRemoved` (optional, additive) is `true` once the legacy volume is known to be gone; only then do backup listing, reading and deleting skip asking Docker, so they keep working with Docker down.
`skipped` lists `{ name, reason }` of files whose copy did not verify: they stay in the volume while the other files
are still moved (the run then ends `stopped` with those names in `reason`).
`status` is `pending` (not started, or the volume still exists), `running`, `done` (nothing left to move: the volume is removed, or kept because a container still uses it or it holds other files) or
`stopped` with a `reason` (not enough free space (the file plus 1 GiB of headroom, the data folder can be on another filesystem than Docker), a copy that did not verify, Docker not answering, files
of a busy agent, files that exist in both places with different sizes, a leftover temporary copy in the backups folder that could not be removed). `*.partial` leftovers of older releases are deleted from the volume so it can empty.
While it is `running`, `DELETE /api/agents/[id]/backup?file=` answers `409` (`Backups are being moved to the data folder; try again when it ends`) and deletes nothing, and the automatic pruning of old backups skips and catches up at the next run (a file removed mid-copy would otherwise be copied back). Deleting an agent still removes its backups; in the rare case it runs while a copy of one of its files is in flight, that file can reappear in the folder and is listed there. A stopped migration resumes at the next start (after `Docker did not answer` it also retries by itself every 5 minutes); nothing is deleted before a verified copy.
The System page shows a one-line notice while it is not `done`.

---

## System Health

### `GET /api/system-health`
Aggregated checks of the runtime, cron jobs and usage cost, with recommendations. It
does not report CPU, RAM or disk (those are in `GET /api/metrics`). Its `runtime.heartbeat`
check ("Daemon heartbeat") reads the age of the newest machine metrics sample in
`metrics.db`: it shows the daemon is alive, not that the session collector ingests —
the two run on separate timers. A `metrics.db` that cannot be read makes this one check
say so; it does not fail the others.

The cron check shares the per-agent 60-second cron cache with `GET /api/crons`.
Once a result has been loaded for a container, the check returns it while a
refresh runs, including after a mutation invalidates the Crons page's entry.
Before a container has a retained result, the check waits for the shared read.
Failed or malformed cron reads raise a warning.

**Auth:** browser cookie or bearer token

**Response:**
```json
{
  "health": "ok",
  "checks": [
    { "id": "runtime.sessions", "label": "Runtime sessions", "health": "ok", "value": 1, "details": "last session activity 3m ago", "source": "runtime" }
  ],
  "recommendations": [
    { "id": "cost.review-usage-based", "severity": "warning", "source": "cost", "title": "High spend today", "details": "…", "actionHref": "/costs", "dismissible": true, "createdAt": "2026-09-26T10:00:00.000Z" }
  ],
  "generatedAt": "2026-09-26T10:00:00.000Z"
}
```

Checks: `runtime.sessions`, `runtime.heartbeat`, `runtime.errors24h`
("Failed runs (24h)": the failure events of the last 24 hours — the `events` rows whose
`type` is `fail`, `spawn_timeout` (the two types older installs hold, from the previous host poll) or
`session_failed` (the session collector); it also counts failed cron runs and failed sessions; the
`events.ts` column is in milliseconds and any count above zero is a warning that raises the
`runtime.review-errors` recommendation),
`cost.usageBasedToday` ("Spent today": the agents' spend today, UTC day, from `costs.db`;
a warning above $10 or with calls without a price, each with its recommendation,
`cost.review-usage-based` / `cost.unpriced-calls`), `cron.jobs`. `health` (overall and per check) is `"ok"` /
`"warning"` / `"error"`; a recommendation's `severity` is `"info"` / `"warning"` /
`"critical"`. `generatedAt` and `createdAt` are ISO strings.

---

## Crons

### `GET /api/crons`
List of scheduled cron jobs from every running Docker container with the `AGENT_ID` label (via `docker exec openclaw cron list --json`). There is no host source: Rev4a never calls an `openclaw` binary on the host.

The per-agent list has a 60-second freshness TTL and is shared with
`GET /api/system-health`. A successful toggle or delete invalidates the
affected container's entry. The next Crons request waits for the updated list.

Every job includes `containerName` and `source: "container"` fields, plus `agentName`: the agent's display name (the container's `AGENT_NAME`), or `null` when the agent has none. The page labels tabs, pills and the detail by `agentName` and shows `containerName` only as a secondary detail. The names come from `lib/agent-names.ts` (one cached `docker inspect` for all containers).

`rev4aAgentId` is the trusted Docker `AGENT_ID` from discovery, used for Rev4a navigation. It is
separate from OpenClaw's internal `agentId` (often `main`); an upstream field cannot override it.
Older consumers can ignore the additive field. The Crons view recognizes the exact latest-run
missing-inference-account refusal and provides native settings/account-reference guidance.

**Auth:** Bearer or browser cookie

**Query params:** `status=1` (optional) answers `{ "jobs": [...], "dockerUnavailable": false, "errors": [{ "container", "agentName", "error" }] }` instead of the bare array, so a caller can tell an empty list from "Docker is not reachable" (`dockerUnavailable: true`) or an agent that did not answer (one entry in `errors`). The Crons page uses it and shows a banner. `GET /api/system-health` raises no "No enabled cron detected" in either case.

**Response:**
```json
[
  {
    "id": "c1b3e47f-...",
    "name": "atlas-weekly-report",
    "schedule": "0 9 * * 1",
    "enabled": true,
    "source": "container",
    "agentId": "main",
    "rev4aAgentId": "atlas",
    "containerName": "openclaw-atlas",
    "agentName": "Atlas",
    "computedNextRunAtMs": 1749600000000
  }
]
```

### `PATCH /api/crons/[id]`
Update a cron job. Only the `enabled` field can be patched.

`containerName` is required and must be one of the agent containers Docker lists; the job id must match `^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$`. Otherwise the call fails with 400 (`Invalid job id` or `Unknown agent`), before anything is executed in a container; 502 `Docker is not reachable` when the container list cannot be read. The same checks apply to `DELETE /api/crons/[id]` and `GET /api/crons/runs`.

**Auth:** Bearer or browser cookie

**Body:**
```json
{
  "enabled": false,
  "containerName": "openclaw-atlas"
}
```

**Response:**
```json
{
  "id": "c1b3e47f-...",
  "enabled": false
}
```

### `DELETE /api/crons/[id]`
Remove a cron job permanently from its agent container. `containerName` is required as a query parameter; without a valid one the call fails with 400.

**Auth:** Bearer or browser cookie

**Query params:**
- `containerName` (required) — Docker container name of the agent that owns the job

**Response:**
```json
{ "ok": true }
```

**Error (404):** `{ "error": "Job ... not found" }`
**Error (502):** `{ "error": "Failed to remove cron job in container ..." }`

### `GET /api/crons/runs`
Run history for a specific cron job. Queries the container's gateway via `openclaw cron runs --id <jobId> --limit <limit>`.

**Auth:** Bearer or browser cookie

**Query params:**
- `containerName` (required) — Docker container name
- `jobId` (required) — cron job UUID
- `limit` (optional, default 20, max 100) — number of recent runs to return

**Response:**
```json
{
  "entries": [
    {
      "ts": 1784820036635,
      "jobId": "7a607208-...",
      "action": "finished",
      "status": "error",
      "error": "Channel is required ...",
      "runAtMs": 1784820025581,
      "durationMs": 11046,
      "model": "deepseek/deepseek-flash",
      "usage": { "input_tokens": 15872, "output_tokens": 597 }
    }
  ]
}
```

On gateway-connection failure:
```json
{ "error": "Cannot connect to container gateway for runs", "entries": [] }
```
(HTTP 502)

---

## Memory & Context

### `GET /api/memory-context`
The Context page. Read-only; no file contents are ever returned.

**Auth:** browser cookie

Without `agent`: the agent containers for the selector, `{ "agents": [{ "container", "label", "running" }], "dockerAvailable": true }` (`dockerAvailable: false` and an empty list when Docker cannot answer).

With `?agent=<container>`: one read inside that container (a constant `node -e` script, argv only). The answer is cached 30 s per agent; `fresh=1` skips the cache.

**Response:**
```json
{
  "agent": "agent_8ba21f83",
  "files": [
    { "name": "SOUL.md", "path": "SOUL.md", "exists": true, "chars": 25000, "injected": 20000, "truncated": true },
    { "name": "MEMORY.md", "path": "MEMORY.md", "exists": true, "chars": 1200, "injected": 1200, "truncated": false,
      "optional": true, "note": "Only when present; left out in sub-agent, cron, group and channel sessions" }
  ],
  "totals": { "injected": 21200, "cap": 60000, "chars": 26200, "truncatedFiles": 1, "linkedFiles": 0 },
  "other": [{ "name": "TOOLS.md", "path": "TOOLS.md", "chars": 800 }],
  "limits": { "perFile": { "value": 20000, "source": "default" }, "total": { "value": 60000, "source": "config" } },
  "memory": { "linked": false, "files": [{ "name": "dreaming/2026-10-20.md", "path": "memory/dreaming/2026-10-20.md", "size": 3100, "mtimeMs": 1792500000000 }], "truncated": false },
  "rules": { "path": ".rev4a/AGENTS.md", "exists": true, "size": 900, "linked": false }
}
```
`files` lists the injected files in injection order (AGENTS, SOUL, IDENTITY, USER, BOOTSTRAP, MEMORY); `other` lists TOOLS.md and HEARTBEAT.md when present (not injected, not counted); `chars` is null for a missing file or a symlink (never followed: such a file has `linked: true`, its `injected` is unknown and counted in `totals.linkedFiles`, and the total leaves it out). A whitespace-only file injects 0. A linked file reports `injected: 0` in the JSON (the page shows "unknown" for it). A prompt file larger than 8 MB is not read: `chars` then holds its size in bytes. A symlinked `memory/` or `.rev4a` folder is not read (`memory.linked`, `rules.linked`). `injected` applies the per-file cap, then the total cap: the file that crosses the total cap is cut to the characters that remain, later files get 0. `limits` come from the agent's `openclaw.json` (`agents.entries.<id>` over `agents.defaults`, keys `bootstrapMaxChars` and `bootstrapTotalMaxChars`) or the OpenClaw defaults (`source`: `config` or `default`). `memory.files` are the newest 200 files under `memory/` by mtime (walked to depth 3, at most 20000 entries visited); `memory.truncated` is true when more exist, the walk was cut or folders lie deeper. Sub-agent sessions only inject AGENTS.md (OpenClaw system-prompt docs). `agents.entries.main` is the entry id on real agents.

The figures are approximate for agents on the native Codex harness: there OpenClaw routes SOUL.md, IDENTITY.md and USER.md differently and does not paste MEMORY.md on every turn. The separate `rules` object describes the shared file delivered through agent guidance or the compatibility hook.

**Errors:** 400 invalid or unknown agent; 500 `Could not read the context` (an unexpected failure); 502 agent not running, no answer in time or unreadable output; 503 Docker not available.

---

## Workspace

Full design, decisions, and usage guide at [WORKSPACE.md](WORKSPACE.md).

### `GET /api/workspace?action=list`
List the agent workspaces: every Docker container with an `AGENT_ID` label, running or stopped. There is no host workspace.

**Auth:** Bearer token or the `rev4a_token` browser cookie

**Response:**
```json
{
  "workspaces": [
    { "id": "container-agent_8ba21f83", "label": "Giuanmuzzziins", "type": "container",
      "path": "/root/.openclaw/workspace/", "containerName": "agent_8ba21f83", "running": true,
      "readOnlyPaths": ["/root/.openclaw/workspace/.rev4a"] }
  ],
  "dockerAvailable": true
}
```
`readOnlyPaths` lists the read-only mounts inside the workspace root (`[]` when none or when the inspect fails).
When Docker is not available the answer is still 200: `{ "workspaces": [], "dockerAvailable": false }`.

### `GET /api/workspace?workspace=<id>`
List files in a workspace, read a file, or return a recursive tree payload.

**Auth:** any auth method

**Query params:** `workspace` (optional, defaults to the first running agent, else the first agent in the list; `400 No agent workspace available` when there is none), `path` (optional, inside `/root/.openclaw/workspace`), `tree=1`, `list=1`, `hidden=1`, `stat=1` (optional)

**Response (directory):** folders first, then by name.
```json
{
  "workspace": "container-agent_8ba21f83",
  "label": "Giuanmuzzziins",
  "path": "/root/.openclaw/workspace",
  "type": "container",
  "files": [
    { "name": "skills", "isDirectory": true, "isFile": false },
    { "name": "SOUL.md", "isDirectory": false, "isFile": true }
  ]
}
```

**Response (file):** same structure with `content` (the exact text, UTF-8, nothing trimmed) instead of `files`, plus `size` and `mtimeMs` (whole seconds, as milliseconds). `tail`, `offset`/`length`, `info=1` and `download=1` are described next.

**Additions (WS-3).** All are additive; every existing field and status is unchanged.

- `stat` now reports the mtime too (`stat -c '%F|%s|%Y'`): whole seconds, so every `mtimeMs` below is a multiple of 1000. The text read response (`&path=<file>`) adds `size` and `mtimeMs` (taken from the stat just before the read, so a file that changes during the read shows up as a conflict, never as a false match).
- **Tail:** `&path=<file>&tail=<bytes>` (empty value: 262144; 1 to 2097152) returns the last bytes. **Range:** `&offset=<n>&length=<m>` (`length` 1 to 2097152). Either answers `200 { workspace, label, path, type, content, size, mtimeMs, offset, length, truncated }` for any text file whatever its size (no 413 in these modes). The window is cut on UTF-8 boundaries: a partial character at the start (when `offset` > 0) and at the end (when the window stops before the end of the file) is dropped, and `offset`/`length` are the byte position and size of what is really returned; `truncated` is true when that is not the whole file. Invalid UTF-8 inside the window answers 415; a partial character at the very end of the file counts as invalid. Bad numbers, or `tail` together with `offset`/`length`, answer 400.
- **Info:** `&path=<file>&info=1` answers `200 { path, size, mtimeMs, kind: "text" | "binary" | "empty", label? }` from the first 4 KiB: a NUL or invalid UTF-8 is `binary`; `label` names a format from its magic number (SQLite database, ZIP archive, ZIP (Office document) for docx/xlsx/pptx by extension, gzip archive, tar archive, PDF document, PNG, JPEG, GIF and WebP image, ELF executable, WebAssembly module, MP4 video, MP3 audio) and is left out for anything else. A directory or special file is 400.
- **Download:** `&path=<file>&download=1` answers the exact bytes of any regular file up to 50 MiB with `Content-Type: application/octet-stream`, `Content-Disposition: attachment; filename*=UTF-8''<encoded basename>`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`. Same confinement, large-read limiter (503) and statuses as raw mode; 413 over 50 MiB. No extension check.
- **Read-only roots:** `action=list` adds `readOnlyPaths: string[]` to each workspace (read-only bind mounts inside the workspace root, from `docker inspect`, e.g. `/root/.openclaw/workspace/.rev4a`; `[]` when the inspect fails), and the `tree=1` entries inside one carry `readOnly: true` (the key is absent elsewhere).
- **Save conflict:** `PUT` accepts an optional `expectedMtimeMs` (the `mtimeMs` from the read). When the file exists and its mtime (whole seconds) differs, nothing is written and the answer is `409 { error: "The file changed on the agent since you opened it", mtimeMs }`. When the file no longer exists, nothing is written either and the answer is `409 { error: "The file was deleted on the agent since you opened it", deleted: true }`. The comparison runs inside the container's write script, before anything is created (a refused save makes no folder) and again as the last step before the rename, so the only window left is a change in the same second as the one the page saw (a precision of one second). Without `expectedMtimeMs` a save is exactly as before. A successful `PUT` answers `{ ok: true, mtimeMs }`, the mtime printed by the write script itself after the rename; if that is missing, the answer is `{ ok: true }` only and the page says the conflict check is off until the file is reopened.

**Additions (WS-5).** Both are additive; `tree=1` and every existing field and status are unchanged. The Workspace page no longer uses `tree=1`.

- **Folder listing:** `&list=1[&path=<dir>][&hidden=1]` answers `200 { workspace, label, path, type, entries, truncated }` for ONE level of a folder (the root when `path` is left out). `entries` are `{ name, path, relPath, type: "file" | "directory", size, mtimeMs, isDirectory, isFile, readOnly? }` (`relPath` is relative to the workspace root; `size` is 0 for a folder; `readOnly: true` only inside a read-only mount), folders first, then by name (the tree's comparator). Dot-entries are left out of every folder, not only the root, unless `hidden=1` (so a nested `.env` needs "Show hidden files"), except the root of a read-only mount (`.rev4a`), which is always listed. `node_modules`, `.git` and the like are listed as folders. At most 5,000 entries (cut after sorting, so folders come first); `truncated` is `true` when there were more. The folder goes through the same confinement as every path (400 / 403); a missing folder is 404 and a file is 400 `That path is not a directory`. The listing is one constant `find` (`-mindepth 1 -maxdepth 1 -printf '%y|%s|%T@|%f\0'`) with the folder as an argument.
- **Stat:** `&path=<file>&stat=1` answers `200 { path, size, mtimeMs, kind: "file" | "directory" | "other" }` from one `stat`, with no content read. The page polls it every 10 s to notice a file the agent changed.

**Errors** are always `{ "error": "..." }` with a real status: `400` unknown workspace id or bad path ·
`403` path outside the workspace root (after `..` and symlinks) · `404` file not found ·
`409` save conflict (PUT with `expectedMtimeMs`) · `413` file over 2 MiB (`File too large to open here (<size>, limit 2 MB)`; not for tail, range, info or download) ·
`415` not valid UTF-8 (`Not a UTF-8 text file: it cannot be opened or edited here`; the bytes are read exactly, as base64) ·
`502` the agent is not running (`Agent <label> is not running`) or did not answer in time · `503` Docker not available. Also: `400 Use tail, or offset with length, not both`, `400 expectedMtimeMs must be a number` (PUT), `415 No preview for this file type` (raw mode, checked before the file is looked up) and `502 Could not check whether the location is writable` (PUT, when `docker inspect` of the container fails).

### `GET /api/workspace?workspace=<id>&path=<file>&raw=1`
Raw mode: the exact bytes of a file the browser can show with its own viewer or player (the Workspace page opens images, SVG, PDF, audio and video this way). Read-only; nothing here edits or saves.

**Auth:** any auth method (the page's cookie also works for `<img>` and `<iframe>`).

**Response:** `200` with the file's bytes and these headers: `Content-Type` from the extension map below (unknown: `application/octet-stream`), `X-Content-Type-Options: nosniff`, `Content-Disposition: inline; filename*=UTF-8''<encoded basename>`, `Cache-Control: no-store`, and for SVG also `Content-Security-Policy: sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'`.

**Served types (lowercase extension):** png `image/png` · jpg, jpeg `image/jpeg` · gif `image/gif` · webp `image/webp` · avif `image/avif` · bmp `image/bmp` · ico `image/x-icon` · svg `image/svg+xml` · pdf `application/pdf` · mp3 `audio/mpeg` · wav `audio/wav` · ogg, oga `audio/ogg` · m4a `audio/mp4` · flac `audio/flac` · aac `audio/aac` · mp4, m4v `video/mp4` · webm `video/webm` · mov `video/quicktime` · ogv `video/ogg`. Any other extension answers `415` `No preview for this file type` (checked on the requested path and on the path after symlinks), so the mode cannot pull arbitrary files such as `.env`.

**Errors** are JSON `{ "error": "..." }`, as above: `400` bad id or path, or the path is a directory or not a regular file · `403` outside the workspace root · `404` not found · `413` over 50 MiB (`File too large to open here (<size>, limit 50 MB)`) · `415` type not served · `502` the agent is not running, did not answer in time, or the file changed while it was read · `503` Docker not available, or two files over 8 MiB are already being opened (`Another large file is being opened: try again in a moment`; a large read holds about 3.3x the file in memory). There is no Range support.

### `PUT /api/workspace`
Write content to a workspace file. Exactly `content` is written (no newline added), atomically, with the file's mode kept.

**Auth:** any auth method

**Body:** `{ "workspace": "container-agent_8ba21f83", "path": "/root/.openclaw/workspace/test.md", "content": "hello" }`

**Optional field:** `expectedMtimeMs` (see the save conflict above).

**Response:** `{ "ok": true, "mtimeMs": 1750000000000 }`

**Errors:** as above, plus `409` (`expectedMtimeMs` given and the file changed, or was deleted: then `deleted: true`; nothing is written), `423` when the target is in a read-only mount (the Rev4a rules at `/root/.openclaw/workspace/.rev4a`)
and `400` when the body is not valid JSON, `workspace`, `path` or `content` is not a string, or the path is a directory. If the temporary file's byte count differs from the expected UTF-8 size, the API returns `500` with `{"error":"The save did not complete. The file on the agent is unchanged. Try again."}`. A save cut by the host-side exec timeout returns `502` ("Agent … did not answer in time") instead; the in-container check still keeps the previous file.

---

## Provider keys and credentials

Provider API keys are read with `GET /api/gateway/provider` and set with
`POST /api/gateway/provider` — documented in `docs/dev/PROVIDERS.md`, which is the
only file carrying that endpoint's request bodies. `PUT` toggles a model, not a
key. The keys are stored in `<REV4A_DATA_DIR>/data/provider-keys.json`.
Third-party service credentials are managed under `/api/credentials`
(documented below) and stored in `credentials.db`.

There is no `/api/vault` route. A credential reaches only the agents it is switched on for
(`/api/credentials/[id]/assignments`).

Full key management documentation at [PROVIDERS.md](PROVIDERS.md).

---


## Containers

### `GET /api/containers`
Every Docker container, running or stopped, with its identity and network details. What a
running container consumes lives in `GET /api/metrics/containers`. The list can be up to 3 seconds old; the
network details are read live.

**Auth:** browser cookie or Bearer

**Response:** a bare array —
```json
[
  { "id": "a1b2c3d4e5f6", "name": "openclaw-atlas", "image": "openclaw-agent-base:2026.9.3",
    "status": "Up 3 hours", "state": "running", "ports": "0.0.0.0:3731->3000/tcp",
    "ip": "172.18.0.2", "agentId": "agent_atlas", "displayName": "Atlas", "created": null }
]
```

- `name` is the daemon's `primaryName` (the name with one leading slash) — the same key the
  metrics store and the `/system?agent=` link use.
- `displayName` is the agent's `AGENT_NAME`, read from the inspect. If an inspect fails, the
  row still comes from Docker's list (`ip` and `displayName` then `null`): a container is
  never dropped, and never renamed, because one call failed.

The container list is the only container route. There is no logs endpoint and no
action endpoint: logs are read through the terminal WebSocket, and lifecycle
operations on agent containers go through `/api/agents/[id]/lifecycle`.

---


## Version & WebSocket

### `GET /api/version`
Return the installed Rev4a version, read from `package.json`.

**Auth:** `rev4a_token` cookie or `Authorization: Bearer <REV4A_TOKEN>`

**Response:**
```json
{ "version": "1.4.0" }
```

**Fallback:** `{ "version": "0.0.0" }` if `package.json` cannot be read.

### `GET /api/terminal-ws` (WebSocket)

The container terminal. A WebSocket upgrade on the dashboard's own port, handled by
`server.js` (not a Next.js route) and forwarded to `terminal-ws-server.js` on
127.0.0.1:3741 (`TERMINAL_WS_PORT`).

**Auth:** browser cookie only (`rev4a_token`), and `Origin` must equal the host — no bearer.

**Query:** `id` — the container name or id; `session` — a UUID naming the shell, so a
reconnect with the same value resumes it (up to 2 minutes after a drop); `resume=1` — the
page is reconnecting to a shell it had: if that shell is gone the server closes with
`4002` instead of starting a new one.

**Refused at the handshake**, in this order: `404` any other upgrade path, `403` Origin
not the addressed host (`Host` or `X-Forwarded-Host`), `401` no or bad cookie, `400` bad
container name, `503` Rev4a not started with `rev4a serve` (no terminal secret),
`502`/`504` the terminal server refused or did not answer.

**Messages:** client → server: keystrokes as text, or `{"type":"resize","cols":n,"rows":n}`;
server → client: terminal output. Close codes (`4001` shell exited, `4002` idle, or a resume
found the shell gone, `4003` opened in another tab, `4404` no container, `4409` stopped,
`4410` no shell, `4429` too many shells, `4500` PTY failed) are listed in [CONTAINER-TERMINAL.md](../CONTAINER-TERMINAL.md#close-codes).

---


## Plugins

Plugins are read per agent, from inside the agent's container. Nothing runs on the host.

### `GET /api/plugins`
The agent containers for the page's selector.

**Auth:** browser cookie

**Response:** `{ "agents": [ { "container": "agent_2a3c3a07", "label": "Atlas", "running": true } ], "dockerAvailable": true }`. With Docker down: `{ "agents": [], "dockerAvailable": false }`.

### `GET /api/plugins?agent=<container>`
The plugins of one running agent. The route runs `openclaw plugins list --json` in the container through `dockerExec` (argv, 60 s limit; it needs no gateway), parses it with `lib/agent-plugins.ts` and caches the result per container for about 60 s. Concurrent requests for one container share a single CLI run; if every waiting request is dropped (the page switched agent) the run is cancelled. `fresh=1` (the Reload and Retry buttons only) skips the cache and joins only a run started after the request arrived. Log lines before or after the JSON are ignored, a repeated plugin id keeps its first entry, descriptions are cut at 500 characters and the list at 2,000 entries.

**Auth:** browser cookie

**Response:** `{ "agent": "agent_2a3c3a07", "plugins": [ { "id": "file-transfer", "name": "File Transfer", "version": "1.0.0", "description": "...", "enabled": true, "status": "loaded", "origin": "bundled", "tools": 3, "hooks": 1, "channels": [], "providers": [] } ], "truncated": false }`, enabled plugins first, then by name. `truncated` is `true` when the list was cut at 2,000 entries.

**Errors** (short messages; the CLI's own output is only logged on the server): `400` invalid or unknown agent; `500` "Could not list plugins" for any other failure; `502` the agent is stopped, did not answer in time, returned an unreadable list, or runs an OpenClaw that cannot list plugins ("update the agent"); `503` Docker is not available.

### `POST /api/plugins`, `PUT /api/plugins`
`405 { "error": "Not available yet" }`. Enabling and disabling plugins is not available yet.

---

## Skills

Skill discovery across three sources:
- **Shared:** skills in `~/.config/rev4a/shared/shared-skills` on the VPS host (global, available to all agents)
- **Workspace:** skills in `<workspace>/skills` inside each agent container (discovered via `docker exec`)
- **Bundled:** skills shipped with OpenClaw (read-only)

### `GET /api/skills`
List all available skills from all sources. Shared skills whose name starts with `rev4a-` are Rev4a's own and carry `"managed": true`; the page shows them read-only. Workspace skills carry `agentName`, the agent's display name (`AGENT_NAME`), or `null` when it has none; the page labels by it and shows `containerName` as a secondary detail.

**Auth:** browser cookie

**Response:**
```json
{
  "skills": [
    {
      "name": "code-review",
      "type": "shared",
      "path": "~/.config/rev4a/shared/shared-skills/code-review",
      "skillMdPath": "~/.config/rev4a/shared/shared-skills/code-review/SKILL.md",
      "hasSkillMd": true,
      "description": "Systematic code review patterns...",
      "version": "1.0"
    },
    {
      "name": "my-custom-skill",
      "type": "workspace",
      "agentId": "atlas",
      "containerName": "openclaw-atlas",
      "agentName": "Atlas",
      "path": "/root/.openclaw/workspace/skills/my-custom-skill",
      "skillMdPath": "/root/.openclaw/workspace/skills/my-custom-skill/SKILL.md",
      "hasSkillMd": true,
      "description": "Custom agent skill"
    }
  ]
}
```

### `GET /api/skills/save?path=<path>[&containerName=<name>]`
Read a SKILL.md file. For container skills, pass `containerName`.

**Auth:** browser cookie

**Response:** `{ "content": "---\nname: my-skill\n..." }`

### `POST /api/skills/save`
Write a SKILL.md file. Supports shared directory and container workspaces.

**Auth:** browser cookie

**Body:**
```json
{
  "skillPath": "/root/.openclaw/workspace/skills/my-skill/SKILL.md",
  "content": "---\nname: my-skill\n...",
  "containerName": "openclaw-atlas"
}
```
- `containerName` is required for container skills, omitted for shared/host skills
- Bundled skills are read-only
- A container skill is written to a unique temporary file beside `SKILL.md`.
  Rev4a checks the UTF-8 byte count, applies the original mode (0600 for a new
  file), and renames the temporary file over the target. The content travels
  on stdin and the path is passed as an argument. The skill directory is
  created when missing. A `SKILL.md` that is a symlink or not a regular file is
  refused (the save answers with the error `target is a symlink` or `target is not
  a regular file`) instead of written through. A `containerName` that fails to match
  `^[a-zA-Z0-9][a-zA-Z0-9_.-]*$` returns **400** `Invalid containerName`.
- A shared path under a `rev4a-*` directory is refused with **403** `Rev4a's own skills are managed by Rev4a and cannot be edited` (the check ignores case: `Rev4a-x` is refused too)
- `skillPath` and `content` must be strings, else **400**

**Response:** `{ "ok": true, "saved": "..." }`

### `POST /api/skills/promote`
Copy a skill from an agent's workspace to the shared skills directory, making it available to all agents.

**Auth:** browser cookie

**Body:**
```json
{
  "containerName": "openclaw-atlas",
  "skillName": "my-custom-skill"
}
```

**Response:**
```json
{
  "ok": true,
  "skillName": "my-custom-skill",
  "agentId": "atlas",
  "containerName": "openclaw-atlas",
  "destPath": "~/.config/rev4a/shared/shared-skills/my-custom-skill/SKILL.md",
  "overwritten": false,
  "extraCopied": 0,
  "skipped": [],
  "skippedCount": 0
}
```

- `overwritten`: `true` if a shared skill with the same name already existed
- `extraCopied`: number of additional files (beyond SKILL.md) copied from the skill directory
- `skipped`: up to **50** extra filenames omitted because they are unsafe, exceed a limit, cannot be read or cannot be safely written. Names are returned as JSON strings (control characters are escaped); a name longer than 120 characters is cut to 120 followed by `…`, so the response stays small. Promotion still succeeds for the remaining files.
- `skippedCount`: total number of omitted extra-file entries, including those beyond the 50-name response sample. Listings are scanned iteratively; at most 200 safe names are retained for copying, and later entries are counted without being read.
- The Skills page reports partial promotion with the skipped count and filename sample;
  an ellipsis indicates more omitted entries than the returned sample.
- The folder listing (`ls -1p`) is limited to 1 MiB: over it the promote answers **413** and writes nothing; any other listing failure answers **502** and writes nothing (it is never treated as "no extra files").
- Extra filenames must be plain names of at most 255 UTF-8 bytes: empty names, `.`, `..`, `/`, `\\`, NUL, CR and LF are rejected. `....` and `..env` are allowed. The listing is `ls -1p` without `-a`, so dot-files are never listed or copied. Folders are not copied: they are reported in `skipped` (as `name/`).
- Each file is limited to **1 MiB (1,048,576 bytes)**, inclusive. An oversized `SKILL.md` returns **413** before any host writes; an oversized extra is skipped. At most **200** safe extra-file reads are attempted (failed and oversized reads count); later names are skipped.
- Every host write checks that its resolved path is inside the skill directory and that the directory's current real path is inside the shared skills root's real path. Symlink directories (including nested skill-name components), regular files in place of directories, and symlink or non-regular file destinations are refused: **403** for the skill directory or `SKILL.md`, or `skipped` for an extra. Dangling symlinks are refused too. Files are opened with `O_NOFOLLOW` before writing through the descriptor, so a final-file symlink introduced after the checks is also refused without truncating its target. Existing regular files can still be overwritten.
- The skill name is validated against `^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\/[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$`
- Container must have an `AGENT_ID` Docker label
- While the same skill is being promoted, a second request answers **409** `"<skill>" is already being promoted`: two at once would mix the files of two agents. A delete of that skill (from any agent or from the shared skills) and a save of its shared `SKILL.md` answer **409** `"<skill>" is being promoted; try again when it has finished` until the promotion ends. A promotion started while the same skill is being deleted answers **409** `"<skill>" is being deleted; try again when it has finished`. Nested names count as the same folder both ways (`team` and `team/tool`). The claims are in memory (`lib/skill-promote-claims.ts`)
- A `skillName` starting with `rev4a-` is refused with **403** `"rev4a-…" is reserved for Rev4a's own skills: rename the skill first`
- `containerName` must match `^[a-zA-Z0-9][a-zA-Z0-9_.-]*$` (promote, and delete when given), else **400** `Invalid containerName`

### `DELETE /api/skills/delete`
Delete a skill from shared skills directory or from an agent's workspace.

**Auth:** browser cookie

**Body (shared skill):**
```json
{
  "skillName": "my-custom-skill"
}
```

**Body (workspace/container skill):**
```json
{
  "skillName": "my-custom-skill",
  "containerName": "openclaw-atlas"
}
```

**Response:**
```json
{
  "ok": true,
  "skillName": "my-custom-skill",
  "deleted": true,
  "from": "shared"
}
```

- `from` is either `"shared"` or `"workspace"`
- Bundled skills cannot be deleted (read-only)
- The skill name is validated against the same regex as promote
- A shared `rev4a-*` skill (Rev4a's own) is refused with **403** `Rev4a's own skills are managed by Rev4a and cannot be deleted`; workspace skills are not affected
- While the same skill, or one inside or around it (`team` and `team/tool`), is being promoted, answers **409** and deletes nothing. The delete holds the same claim until it ends: a promotion, another delete or a shared save of that skill meanwhile answers **409** `"<skill>" is being deleted; try again when it has finished` (see promote)

---

## Assistant (PULSE)

### `POST /api/assistant`
Chat with the built-in AI assistant (PULSE).

**Auth:** browser cookie

**Body:**
```json
{
  "message": "What can I do on the Agents page?",
  "page": "/agents",
  "model": "deepseek/deepseek-flash",
  "history": []
}
```

| Field     | Type                    | Required | Description                                      |
|-----------|-------------------------|----------|--------------------------------------------------|
| `message` | string                  | yes      | The user's question                              |
| `page`    | string                  | no       | Current page path (used for contextual prompts)  |
| `model`   | string                  | no       | AI model to use (e.g. `deepseek/deepseek-flash`) |
| `history` | `{role, content}[]`     | no       | Recent conversation history (up to 10 messages)  |

**Response:** `text/event-stream` (Server-Sent Events)

PULSE streams the assistant response as SSE chunks. Each chunk follows the
[OpenAI streaming format](https://platform.openai.com/docs/api-reference/chat/streaming):
```text
data: {"choices":[{"delta":{"content":"Hello"},"index":0}]}

data: {"choices":[{"delta":{"content":"! How can"},"index":0}]}

data: [DONE]
```

**Errors:** JSON `{ "error": "..." }` with the appropriate HTTP status code.

**Notes:**
- PULSE routes the request **directly to the upstream provider** (not via the local Provider Gateway), using the API key from `<REV4A_DATA_DIR>/data/provider-keys.json`.
- The system prompt is built dynamically based on `PAGE_CONTEXT` (hardcoded in the route handler) — no database access.
- PULSE does **not** have access to live data; she only knows page descriptions and navigation links.

---

## Credentials

### `GET /api/credentials`
List all stored credential profiles and the provider registry.

**Auth:** browser cookie or bearer token

**Response:** `{ profiles: CredentialProfile[], providers: CredentialProviderDef[] }`

Secrets are never returned here. Cloudflare profiles include the profile status object documented below and a grant summary in `secretMasked`.

Each entry in a provider's `fields` may carry `docsUrl` and `docsLabel`, pointing at the page where that specific value is created. The provider-level `docsUrl` is the general one shown on the card; the field-level pair is what the add/edit form renders next to the input it is asking you to fill.

### `POST /api/credentials`
Create a new credential profile.

**Auth:** browser cookie or bearer token

**Body:** `{ providerId: string, label: string, secret: Record<string, string> }`

**Response:** `{ id: string }` (201)

For `cloudflare`, send `{ providerId: "cloudflare", label }`. Permissions are chosen on Cloudflare during sign-in.

A provider can check its fields on save: for `mongodb` the `uri` (trimmed) must start with `mongodb://` or `mongodb+srv://`, else **400** `{ error }` and nothing is stored (`validateSecret()` in `lib/credentials/providers.ts`). A missing or blank `uri` is **400** `Connection string is required`; a `uri` that is not a string (a number, an object, `null`) is the same 400 as a bad value, never a server error.

### `GET /api/credentials/[id]`
Get a single credential profile (no secret returned).

**Auth:** browser cookie or bearer token

### `PATCH /api/credentials/[id]`
Update label and/or secret of a credential. A changed secret is re-delivered to the agents it is switched on for; agents where that failed are listed in `redeliveryFailed`. A nonempty `githubTokenRemains: string[]` lists the affected assignment agent IDs (container names) when successful GitHub re-delivery may have left a previous token on disk. An unreadable profile counts because Rev4a cannot rule out a previous token.

**Auth:** browser cookie or bearer token

**Body:** `{ label: string, secret: Record<string, string> }`

A filled-in field is checked like on create (400 on a bad value, including a `uri` that is not a string); a blank or `null` field keeps the stored one and is not checked.

Re-delivery runs two agents at a time. The route declares `maxDuration = 300` for serverless platforms; self-hosted Rev4a does not enforce it.

Secret fields are **merged** onto the stored payload, not substituted for it:
only the fields carrying a non-empty value are written, and every blank field
keeps whatever is already stored. This matters for the one two-field provider,
Trello, where rotating the `token` alone must leave `apiKey` intact — both are
required by the REST delivery. An empty `secret` (every field blank) therefore
updates the label only.

When the merge changes the stored payload, `last_synced_at` is reset to `NULL`, then each
agent the credential is switched on for is delivered again (same path as `PUT
.../assignments`): a success sets `last_synced_at` and the profile status again and writes a
`sync` audit entry; a failure sets the status to `error` and is kept as the assignment's
`lastError`. Agents where it failed are listed in `redeliveryFailed` (200 either way).
Agents the credential is not switched on for keep the previous value until switched on.

For Cloudflare, send `{ label }`. To change granted permissions, reconnect the profile.

### `DELETE /api/credentials/[id]`
Delete a credential and its secret permanently. For providers other than Cloudflare, returns **409** while the credential is switched on for any agent or a switch-off is still pending.

Cloudflare deletion clears local tokens and assignment hashes, ends open streams and revokes Rev4a's grant before agent config cleanup. It returns `{ ok: true, warning? }`. If cleanup is pending for an unavailable agent, the profile remains `not-connected` so credential re-apply can clean up later. Retry Delete after cleanup. A revocation failure still clears the vault and adds recovery instructions to the warning.

**Auth:** browser cookie or bearer token

### `GET /api/credentials/[id]/assignments`
Every agent with this credential's assignment.

**Auth:** browser cookie or bearer token

**Response:** `{ native: boolean, agents: { container, agentId, displayName, running, codex, assignment: Assignment | null }[] }` where `Assignment = { profileId, agentId, enabled, mode: 'env'|'protected', syncedAt, lastError, pendingRemoval }`. `native` means this credential's provider has a native delivery implementation in Rev4a; it does not assert that the agent's OpenClaw version supports it or that a delivery succeeded. One row per agent, stopped ones included, plus a row for every assignment whose container no longer exists. `codex` is true when the agent's model (the `main` entry of `agents.list`, else `agents.defaults.model`) runs on the ChatGPT (Codex) runtime. `enabled: false` with `pendingRemoval: false` is a switched-off row, or one replaced by another profile of the same provider; `pendingRemoval: true` means the last switch-off failed and the token may still be on the agent (`lastError` says why). No secret is returned.

### `PUT /api/credentials/[id]/assignments`
Switch the credential on or off for agents.

**Auth:** browser cookie or bearer token

**Body:** `{ agent: string, enabled: boolean, mode?: 'env'|'protected', held?: boolean, intentOnly?: boolean }` or `{ assignments: [...] }` (1 to 100). `held` and `intentOnly` must be booleans when supplied, else 400. On switch-off, `held: true` is a hint that the page saw this credential in the container. It allows removal without an enabled row unless another credential of the same provider is recorded as delivered on that agent. `intentOnly: true` with `enabled: false` only clears Rev4a's own setting and runs nothing in the container. Use it when the agent holds another credential of the same provider. A row with a removal pending refuses `intentOnly`. `protected` is reserved and returns a per-agent error. `{ agent, forget: true }` drops the row of an agent that no longer exists (409 while the container still exists). Except for Cloudflare switch-off, a container write answers **409 with nothing written** when the agent is stopped or busy with a job (`Not running — start the agent to change its credentials` / `Busy: <reason> — try again when it finishes`); `intentOnly` and `forget` run no container command and bypass this check. `enableAssignment`/`disableAssignment` apply the same refusal as a per-container error (so the legacy sync routes report it in `results`). Background re-apply after create, recreate, update, edit, restore, rollback, start and restart does not go through this check. The route declares `maxDuration = 300` for serverless platforms; self-hosted Rev4a does not enforce it.

**Response:** `{ results: { container, status: 'ok'|'error', error?: string, warning?: string, keptOther?: boolean, skipped?: boolean, githubTokenRemains?: true }[], agents: [...] }` (same `agents` as GET). When the changes were made but only the final read of the rows failed, the answer is still 200 with `{ results, refreshFailed: true }` and no `agents`; the caller re-reads with GET. A delivery failure is a per-agent result and the assignment's `lastError`, not an HTTP error. 404 for an unknown credential or, when enabling, an unknown agent. Errors never contain secret values. A GitHub change can carry `githubTokenRemains: true` if a previous token may remain in a retired profile until the next Gateway restart. On switch-off the flag can also accompany an error if the identity was retired before a later removal step failed.

Set top-level `"rows": false` on either body form to skip building the agent rows and return only
`{ results }`. Omit `rows` or send `true` for the default response. A non-boolean value returns 400.

Delivery and removal errors omit CLI stderr from both the per-agent result and
`lastError`. A token mismatch is reported with the fixed text
`gateway token mismatch`, a timeout the CLI reports itself with `command timed out`, and any
other output with `command output hidden`.

Stored-token providers need OpenClaw 2026.9.0 or newer to switch on (Trello and MongoDB need 2026.9.9: Trello's image ships the `jq` its skill requires, MongoDB is the only release it was verified on); an older agent returns a per-agent version refusal without creating an enabled assignment or changing a prior assignment. A success updates `last_synced_at` and the profile status and writes a `sync` audit entry. A failed delivery sets the error status without changing `last_synced_at`, which records the last successful delivery. A successful result can carry a delivery note in `warning`, such as when MongoDB uses a user-installed `mongosh`.

**Slow OpenClaw reloads.** Credential config patches and secrets reloads each request a
150-second deadline (`OPENCLAW_RELOAD_TIMEOUT_MS`), on enable, disable, MongoDB rollback
and background re-apply. The two GitHub managed setup steps each use a 60-second
Gateway RPC timeout and a 90-second exec timeout. If GitHub configure reports a
failure, Rev4a checks for a new profile whose on-disk PAT matches the saved credential.
Other native steps default to 30 seconds. MongoDB retains its five-minute install and
60-second skill-check ceilings.
After a stored-token config-patch timeout, Rev4a reads `/root/.openclaw/openclaw.json` directly with
`cat` (up to 5 seconds, no Gateway call). If every patched value matches, it continues
with the remaining delivery steps; unrelated config keys are ignored and a `null` patch
requires that key to be absent. An absent, unreadable, incomplete or mismatching file
returns **"The agent is still applying the change (OpenClaw is slow to reload); try again
in a minute."** No patch is resubmitted during this recovery. A secrets reload timeout
cannot be confirmed from the file and returns **"The secrets reload could not be
confirmed (OpenClaw is slow to reload); try again in a minute."** These errors appear
in the per-agent result and `lastError`, with no raw timeout text or secret values.

One switch can take a few minutes on a slow agent, longer when MongoDB must install
mongosh or the agent config lock is queued. Self-hosted Rev4a does not enforce the
route's serverless `maxDuration = 300`; there is no request-wide delivery deadline.
Delivery holds the agent config lock until the result is settled. GitHub late confirmation
has its own 15-second deadline. The UI keeps the active row in a loading state (switch spinner or action-button
spinner) and sibling actions disabled until the request settles.

Once the background startup provider sync settles, a repair checks running agents for enabled assignments
whose `last_error` contains "timed out or was killed" or "exit 137" (the old 30-second
kill). One agent at a time it waits for the agent's Gateway (up to 2 minutes, else the next
start retries), switches each such credential on again through the Switch's own path (a success
supersedes the other credential of that provider; two timed-out credentials of one provider are
left alone, with a log line asking to choose in Credentials) and logs
`[rev4a] Credentials re-applied after a timeout: <agent>` or a failure line per agent.
It never waits for delivery during dashboard startup. Success clears `last_error`, so
the next start skips the repaired assignment. Startup repair also checks enabled GitHub
assignments with the previous `failed — command output hidden` error. A background
timer makes up to six retries for transient switch-on errors, subject to readiness,
ownership and assignment checks. Stopped agents retain their usual
start-time re-apply.

The same pass checks native credential assignments whose `last_error` contains "gateway token
mismatch" (case-insensitive). OpenClaw 2026.10 refused CLI calls that used the old token from the container
environment. Rev4a now reads the current token inside the container through `lib/gateway-cli.ts`.
Once the Gateway is ready, Rev4a checks ownership before taking the agent config lock and again
under the lock before each mismatch repair. It logs a skip if the agent is busy or unavailable,
or if ownership cannot be verified. Under the lock it re-reads each assignment and proceeds only
if the row still has the mismatch error and is either switched off with a pending removal or
switched on, respectively.

Pending removals run before mismatched switch-ons. If another enabled credential of the same
provider has a recorded delivery (`synced_at`), Rev4a clears the pending mark without touching
the container. If another enabled credential of the same provider has no recorded delivery and
failed for a reason other than the token mismatch, or the provider of an enabled sibling cannot be
read, the removal is not retried and Rev4a logs `[rev4a] Credential removal not retried on <agent>:
another credential of the same service is switched on; finish it in Credentials`. A sibling that
failed on the same token mismatch does not block it: it is the switch-on this pass handles next.
The lifecycle re-apply uses the same native removal steps.

A mismatched switch-on uses the same delivery and recording steps as the Switch and runs only
if it uses `env` mode and is the sole enabled assignment of its provider on that agent. Rev4a
logs a skip if any same-provider sibling is switched on, regardless of its delivery state or error,
or still has a pending removal (a switch-on would clear that removal's mark).
When the same provider had a timed-out switch-on at selection, Rev4a logs that it left the
mismatched switch-on to the timeout repair, which follows its usual rules and supersedes the
mismatch on success; when those timed-out switch-ons are themselves ambiguous, it logs the
same-service skip instead. Both startup repairs run once per Rev4a start.

Known limit: lifecycle jobs (update, recreate, restore, backup) do not take the agent config lock.
A job that claims the agent after the repair's last ownership check, while its commands run, can
overlap with it, as it can with a Switch made from the page.

Rev4a logs `[rev4a] Credentials repaired after a token mismatch: <agent>` when a repair succeeds
and no attempt on that agent fails. If a repair fails or the Gateway never becomes ready, it logs
`[rev4a] Credentials after a token mismatch are still failing: <agent>`. These outcome and skip
lines contain no exception text. A row whose error changes to another failure is left for the
usual lifecycle re-apply or for the user to switch on the credential to keep or choose
**Retry removal** in Credentials.

Two providers are delivered without a secret-store environment entry, because that cannot work: OpenClaw reserves `GH_TOKEN`/`GITHUB_TOKEN` (a store `env` entry for them is dropped before any command runs), so GitHub goes through OpenClaw's **managed GitHub identity** — a one-use `github-setup-<hex>` handoff plus `tools.github.configure` (`mode: managed`); and the Vercel CLI ignores a token-only environment (it forces the account default team), so Vercel is written as the CLI's own `auth.json` + `config.json {currentTeam}` with an accessible team discovered from the Vercel API (`lib/credentials/managed.ts`). Each managed-mode `tools.github.configure` call writes a new profile, so an automatic GitHub delivery (lifecycle re-apply, retry, startup repair, a secret edit re-delivery) whose token is already the agent's active managed identity is skipped; a switch-on from `PUT /api/credentials/[id]/assignments` (the Switch and Redeliver) or the legacy `POST /api/credentials/[id]/sync` passes `userRequested` and always delivers, so it can replace a profile OpenClaw finds corrupt: Rev4a compares `hashToken(token)` with the 12-character digest read from the current profile inside the container, and on a match writes no handoff, calls no RPC and logs `[credentials] GitHub identity on <agent> already holds this token; nothing delivered`. The result is the same `ok` as a delivery. Any doubt (unreadable config, no profile, failed or slow read, different digest) delivers as before. A replaced or switched-off token's profile stays on the agent volume until that agent's next Gateway restart (OpenClaw removes retired profiles then); only revoking the token on GitHub revokes it at once. The delivery's Gateway CLI calls include config patches, secret-store writes and removals, reloads and GitHub RPCs. They use the token in `/root/.agent-token` when present and the container's `OPENCLAW_GATEWAY_TOKEN` otherwise.

Before removing anything on an ordinary switch-off, Rev4a re-reads assignments under the agent lock. If the row being switched off is not itself switched on and either delivered or seen on the agent (`held`), and another credential of the same provider is enabled with a non-null `syncedAt` on that agent, Rev4a ignores `held` and runs no removal in the container. It records an existing row as switched off, clearing `pendingRemoval` and `lastError` (a failed write is a per-agent error). A missing row stays absent. The result is `ok` with `keptOther: true` and a warning that names the delivered credential with its service (`Supabase credential “<label>”`) and says only Rev4a's setting was cleared; the page then keeps that credential shown on the agent. A row that is itself enabled is removed when it is recorded as delivered or the page sent `held` (a switch-on that timed out after landing), even when a sibling also claims delivery: its token may be the one on the agent. A replaced row is never enabled, so a stale page's `held` cannot remove the credential that replaced it. If the label is unavailable, the warning says “Another <service> credential”. This path skips the `desync` audit entry.

When native removal runs, Rev4a tries every supported step (each `rm`, the skill entry, the reload) even when one fails. Any failure leaves a row in `pendingRemoval` with `lastError`, including a failed `held: true` removal with no previous row. The removal is retried when Rev4a re-applies the agent's config, and the credential cannot be deleted meanwhile. A successful removal writes a `desync` audit entry.

For `cloudflare`, Enable requires a connected profile and has no additional OpenClaw version floor. It refuses another enabled Cloudflare assignment or a foreign server named `cloudflare`. It can replace a Rev4a entry whose profile has no enabled assignment, including one with pending removal. The assignment writes the current Rev4a proxy URL and its own bearer to OpenClaw. A stale delivery returns `skipped: true` if switch-off supersedes it. Cloudflare switch-off bypasses the stopped or busy **409** preflight. It removes the assignment digest and cuts open streams before waiting for the agent config queue. It leaves foreign servers in place with `keptOther: true` and a warning. Failed cleanup is reported in the HTTP **200** per-agent results and stays pending for lifecycle reapply or manual retry. Reapply also removes restored Rev4a entries that have no enabled assignment.

### `POST /api/credentials/[id]/cloudflare/connect`

Start or replace a ten-minute OAuth sign-in. Returns `{ authorizeUrl, pasteBack, attempt }`. The opaque attempt ID binds Cancel to this sign-in. HTTPS and loopback HTTP use a direct redirect to this Rev4a. Other HTTP origins use `http://127.0.0.1:3740/api/credentials/cloudflare/callback` for paste-back.

**Auth:** browser cookie or bearer token

### `GET /api/credentials/cloudflare/callback`

Complete sign-in with `code`, `state` and optional `iss`. The single-use state authenticates the request. The route checks it against the saved hash and verifies the issuer when supplied. Returns a no-store HTML result without reflecting query parameters. If a replacement grant is saved, Rev4a attempts to revoke the previous grant and adds a line to the HTML if that revocation fails.

If Rev4a cannot save a new or refreshed grant, it attempts to revoke it. When Cloudflare does not confirm revocation and Rev4a cannot save the warning, the server log includes the manual revocation instructions.

### `POST /api/credentials/[id]/cloudflare/finish`

Complete paste-back with `{ url }`. The full address must be at most 4 KB and match the pending redirect origin and path. Returns the profile status body on success, with `previousRevokeFailed: true` if revocation of the previous grant failed. Returns **400** for invalid or expired input or **502** if the exchange fails.

**Auth:** browser cookie or bearer token

### `POST /api/credentials/[id]/cloudflare/cancel`

**Auth:** browser cookie or bearer token

**Body:** `{ attempt: string }` using the opaque ID returned by Connect or pending Status. Rev4a clears pending sign-in only when the attempt matches. A stale Cancel leaves a newer attempt alone. Returns the profile status body with `alreadyConnected: true` if the submitted attempt already saved the current grant. Missing or malformed attempt IDs return **400**. An unreadable vault key returns **409** with key recovery instructions.

### `GET /api/credentials/[id]/cloudflare/status`

Returns `{ state, summary, scopes, pending, connectedAt?, attempt?, pendingUntil?, pasteBack?, message?, revokeWarning? }`. State is `not-connected`, `connected` or `needs-reconnect`. An unsaved rotated grant reports `needs-reconnect`. A pending sign-in includes the attempt ID and deadline in Unix milliseconds. An unreadable vault payload includes key recovery instructions in `message`. An unconfirmed revocation includes manual instructions in `revokeWarning`. The dashboard polls every three seconds until the sign-in deadline, retries transient failures and rereads status on focus or when the page becomes visible.

**Auth:** browser cookie or bearer token

### `POST /api/credentials/[id]/cloudflare/disconnect`

Revoke Rev4a's grant, clear the local OAuth tokens and pending sign-in, and switch off all assigned agents. Unavailable agents keep pending config cleanup. Returns `{ ok: true, warning? }` with any pending cleanup or revocation failure. Cloudflare retains the shared Cloudflare MCP Server entry in Connected Applications.

**Auth:** browser cookie or bearer token

### `POST | GET | DELETE /api/provider/mcp/cloudflare/[profileId]`

Streamable HTTP proxy for the fixed Cloudflare MCP endpoint. The assignment bearer gates access. For defense in depth, the proxy requires a loopback or private socket peer, a client key equal to the peer's key, and `Host: host.docker.internal` when `server.js` supplies the peer header. A network check failure returns **403**. If the peer header is absent (without `server.js`, as in `next dev`), authentication uses the bearer alone. A LAN client that knows a valid bearer can pass the check. Disconnect and Delete close the profile to the proxy before they wait for its lock. An invalid bearer or a bearer revoked by switch-off returns **401**. Only a recognized bearer can receive the disabled assignment **403** or disconnected profile **409**. An upstream **401** after one refresh and retry also returns **409**. Request bodies larger than 4 MB return **413**. Cloudflare's **403** passes through unchanged. Rev4a forwards MCP session and protocol headers and streams the response.

### `GET /api/credentials/assignments?agent=<container>`
Every assignment (enabled, switched off, removal pending, failed; optionally of one agent) with the credential `label`, `providerId` and `providerLabel` (the service name, e.g. `GitHub`; the id when the provider is unknown), plus `agentsRead` (false when Docker did not answer: the two lists below are then empty and say nothing about the agents), `knownAgents`: the containers that exist, running or stopped, and `agents`: per known agent `{ container, agentId, displayName, running, busy }` (`agentId` is the id the lifecycle route takes) (`displayName` is the `AGENT_NAME` env or null; `busy` is the reason from `agentBusyReason` while an update, recreate, restore, edit, backup or memory-limit change owns the agent, else null). Reads the vault database and one `docker ps`/`inspect`; never execs into an agent.

**Auth:** browser cookie or bearer token

### `POST /api/credentials/[id]/sync`
Kept for older clients: enables the credential on agent containers.
Cloudflare returns **400** here. Use the profile Connect and assignment Switch routes.

**Auth:** browser cookie or bearer token

**Body (optional):** `{ containers?: string[] }` — if omitted, every agent container carrying an `AGENT_ID` label.

**Response:** `{ results: { container: string, status: 'ok'|'error', error?: string, githubTokenRemains?: true }[] }`

Each container is handled as `PUT .../assignments` with `enabled: true`. Containers outside `containers` are not touched.

### `DELETE /api/credentials/[id]/sync`
Switch the credential off on a single container.

**Auth:** browser cookie or bearer token

**Body:** `{ container: string }` — required.

**Response:** `{ ok: true }`, or 502 `{ error }` when the entries could not be removed.

Removes the provider's secret store entries and skill entry where applicable.
GitHub switch-off drops the managed override (`tools.github.configure`, `mode: inherit`),
and Vercel switch-off removes the Vercel `auth.json`/`config.json`.
The agent's own GitHub, Supabase, Trello and Notion login files are preserved.
`last_synced_at` stays untouched; the audit entry is `desync`.

### `GET /api/credentials/detect`
Live-detect which credentials are actually present inside agent containers.

**Auth:** browser cookie or bearer token

**Optional query parameters**

- `agent=prometheus` filters to a single running container. An unknown or stopped container returns 404.
- `logins=0` skips `gh auth status`, `vercel whoami` and `supabase projects list`. The response
  omits `vercelLoggedIn`, `vercelUser`, `vercelTeam`, `supabaseLoggedIn`, `supabaseLinked`
  and `supabaseProjectRef`. It includes `githubLoggedIn` only when a managed identity proves it,
  and `githubUser` only when that identity supplies a login. Omission means the login was not
  checked. Omitting `logins` keeps the full probe and response.

On the production host the local probe took 1.8–2.0 seconds per container. The three
login CLI calls added 5–7 seconds and the old Cloudflare CLI read took 10–17 seconds
per container. These timings vary by host. The local-only probe allows 15 seconds per
container, and the full probe allows 25 seconds. Callers should run detection in the background.

**Response:**
```json
{
  "agents": [
    {
      "container": "prometheus",
      "agentId": "prometheus",
      "displayName": "Prometheus",
      "githubLoggedIn": true,
      "githubUser": "Flame0510",
      "githubCliInstalled": true,
      "vercelLoggedIn": false,
      "vercelUser": "",
      "vercelTeam": "",
      "vercelCliInstalled": true,
      "supabaseLoggedIn": true,
      "supabaseLinked": false,
      "supabaseProjectRef": "",
      "supabaseCliInstalled": true,
      "trelloLoggedIn": false,
      "trelloCliInstalled": false,
      "notionLoggedIn": false,
      "mongoshVersion": "2.13.0",
      "mongoshForeign": false,
      "codex": false,
      "toolsMdHasMarkers": true,
      "matchedProfiles": [
        { "profileId": "cred_xxx", "providerId": "github-pat", "label": "GitHub" }
      ],
      "installedProviders": ["github-pat"],
      "credentials": [
        { "providerId": "github-pat", "present": true, "profileId": "cred_xxx", "profileIds": ["cred_xxx"], "method": "github-identity", "login": "Flame0510" },
        { "providerId": "trello", "present": false, "profileId": null, "profileIds": [], "method": null }
      ]
    }
  ]
}
```

`credentials` has one entry per provider. Stored-token switches use detection when available, with
the assignments table as a fallback. `present` is true when the agent
holds a credential of that provider through Rev4a's delivery (the secret store, the managed GitHub identity or the Vercel CLI files), `false` when the container was read and holds none of those (a CLI login the agent made itself, such as `gh auth login`, or a file an old Rev4a before 1.17.0 wrote, is not counted),
and `null` when it could not be read for that provider: the secret store failed to open (Trello, Notion, Supabase, MongoDB
only: a locked or corrupt database or a read error) or the in-container script did not finish (every provider). An older database without `secret_store_entries` is a successful empty store read.
A `null` is never "holds nothing": the page then shows Rev4a's own setting with a note. A managed GitHub
profile id with no `hosts.yml` of its own is `present: false` (the identity cannot authenticate). `method` is `store` (OpenClaw secret store: Trello,
Notion, Supabase, MongoDB), `github-identity` (the managed GitHub identity, read from its private profile),
`vercel-files` (the Vercel CLI files) or `oauth-mcp` (Cloudflare). For stored tokens, `profileId`
is the stored credential whose token hash equals the one the agent holds (`profileIds` lists every match);
null with `present: true` means the agent holds a token no stored credential accounts for. `login` is
the GitHub login when known. The response never contains a token or a hash.

For Cloudflare (`method: "oauth-mcp"`), `present` indicates that `mcp.servers.cloudflare.url`
matches a profile's Rev4a proxy URL on any port. Both probe modes read the authored entry
from `/root/.openclaw/openclaw.json` and emit a URL only when it matches the Rev4a proxy
pattern. A missing or null entry counts as absent. An unreadable file, invalid strict JSON
(including JSON5 syntax), a `$include` key anywhere or a Cloudflare URL containing
`${` requires an effective-config read. When Cloudflare profiles exist, Rev4a falls back
to `openclaw config get` for that agent (up to 20 seconds). If the fallback fails,
`present` is null. Detection uses the matched profile ID in `matchedProfiles`.
The Cloudflare switch uses assignment intent, so a stale configured entry can be detected
while its switch is off.

An agent whose probe failed is returned in its place as
`{ "container", "agentId", "error" }` — none of the fields above are present, so
consumers must check `error` first.

The primary credential probe reads each container with a **single** `docker exec` running one script that
emits NUL-delimited key/value pairs; containers are probed concurrently. The
script reads the credential files directly and the parsing happens in
JavaScript. Three CLI calls run last and may feed display fields — `githubUser`,
`vercelUser`, `vercelTeam`, and the `githubLoggedIn` / `vercelLoggedIn` /
`supabaseLoggedIn` flags, along with `supabaseLinked` and `supabaseProjectRef`,
which are read only when `supabaseLoggedIn` is true.
`githubLoggedIn` and `githubUser` also read the managed GitHub identity when present.
`supabaseLoggedIn` follows
the **exit status** of `supabase projects list`, not the text it prints, so a
failure whose wording is unfamiliar still reads as not logged in.
`vercelLoggedIn` likewise needs `vercel whoami` to exit 0 with a plain username
(one line, no spaces, not starting with `>`, `Error` or `Vercel CLI`); the hint a
logged-out CLI prints ("> Run `vercel deploy --temporary` … `vercel login` to log
in.") is not a user, and gives `vercelLoggedIn: false`, `vercelUser: ""`.
`mongoshForeign` is false for a symlink whose own link text names the managed
package directory or a path inside it, with relative text resolved against
`/root/.local/bin`. An outside launcher, including one that reaches the managed
package through a separate symlink, reports `mongoshForeign: true`. The probe reads
`mongoshVersion` from the managed package only when the launcher resolves to an
executable regular file. A broken managed link reports an empty version and can
be repaired at switch-on. Detection never runs `mongosh`. Malformed credential
payloads and payloads with invalid shapes are logged with a fixed message and
skipped during hash matching. SQLite errors return HTTP 500. `trelloLoggedIn` and `notionLoggedIn` come from the secret store and
survive a probe cut short. The three calls reach the network from inside the
container, so a completion sentinel is emitted before them: a probe cut short
during them still yields valid token matching, with those display fields empty.

The probe reads `~/.openclaw/state/openclaw.sqlite` (`secret_store_entries`),
`~/.openclaw/openclaw.json` (`agents.entries.main.tools.github.profileId`),
`~/.openclaw/credentials/github/agents/*/<profileId>/hosts.yml` for the managed GitHub identity,
`~/.local/share/com.vercel.cli/auth.json` and `config.json`,
`/data/supabase/config.toml`, `~/.local/bin/mongosh` (launcher metadata),
`~/.local/lib/node_modules/mongosh/package.json` (version only), plus TOOLS.md
markers at `/root/.openclaw/workspace/TOOLS.md`. A managed GitHub identity contributes to
`githubLoggedIn` even when its token matches no stored profile. `trelloCliInstalled` reports
whether the Trello CLI is installed. It is false on the 2026.9.9 image, whose bundled Trello skill
uses `curl` and `jq`. The detect route allows up to 300 seconds for its container probes.

`matchedProfiles` is determined by SHA256-hashing the token installed in the container
and comparing it against the hashed token of each stored profile in the vault.
Only exact token matches produce a match — no heuristics, no broad profile-level guesses.

`installedProviders` lists every provider holding a token, matched or not. A
provider present there but absent from `matchedProfiles` holds a credential no
stored profile accounts for — an edited-but-not-resynced credential, one
installed by hand, or the remains of a deleted profile.

### `POST /api/credentials/[id]/reveal`
Return the raw secret payload. Every call is written to `credential_audit_log`, which no route or view reads.
Use sparingly.

Cloudflare returns **404** from Reveal. The card and profile status endpoint describe the grant through the summary and scope names.

**Auth:** browser cookie or bearer token

For providers that support Reveal, `credential_secrets.payload` in `credentials.db` holds raw JSON.

**Response:** `{ secret: Record<string, string> }`

---

## Subscriptions

ChatGPT (Codex) accounts and Claude (Pro/Max) plans per agent. Both live in the agent's own
volume. Rev4a does not store sign-in credentials. Quota readings for pace are recorded in
[subscription usage history](DATABASE.md#subscription_usage_samples--subscription-quota-history).
All routes need auth. Mutating routes answer **409** when the agent
is busy (update, recreate, restore, edit, backup, a subscription login of either provider or a
subscription disconnect running), stopped, or already doing a subscription change. A login that
is starting or waiting keeps the agent busy for up to the code lifetime: stop, start, restart,
recreate, update, edit, model save and token rotation answer 409 (or skip the agent) until the
login ends or is cancelled.

The read routes `GET /api/subscriptions`, `GET /api/subscriptions/models` and
`GET /api/subscriptions/usage` accept an optional `provider=<id>` query parameter, resolved by
`providerFromParam` in `lib/subscription-providers.ts` (the one registry of subscription
providers: `openai`, "ChatGPT (Codex)", and `anthropic`, "Claude (via Claude Code)"). Missing or
empty means the default provider (`openai`), so every existing request gets the same answer as
before. An unknown value answers **400** `{ "error": "Unknown subscription provider" }`. The
Claude routes and answers are documented under [Claude](#claude-claude-code) below. The list form
of `GET /api/subscriptions` announces both providers, in display order (`openai` first, then
`anthropic`), so the page renders both accordions.

Every status, model and login answer of the subscription routes carries `Cache-Control: no-store`:
a status can change between two reads, and the login answers carry a link and an account email.

Status is read with **one `docker exec <container> node -e <script>`** inside the agent (about 0.5 s): the script opens `~/.openclaw/state/openclaw.sqlite` read-only, reads the profile store selected by OpenClaw’s `auth.sharedStore` marker and reads `agents.defaults.model` from `openclaw.json`, and prints one JSON line with only `id, type, provider, email, expiresAt, plan` per profile and the model. `access`, `refresh` and `accountId` are never copied: the tokens do not leave the container. Missing `node:sqlite`, the state database or its `config_machine_state` table produces "This agent is not on a supported OpenClaw version (2026.12.x or 2026.10.x). Update it first." for a confirmed unsupported image (the list of supported lines comes from `lib/agent-versions.json`). If the image is supported or its version cannot be determined, the reason is `the agent is still starting`. A read that fails gets "Could not read this agent's subscription status: <reason>". `<reason>` is one fixed phrase, never the agent's own text: `state database locked`, `state database unreadable`, `auth store location unreadable`, `profile store unreadable`, `timed out`, `the read was cut off (timed out)`, `the container is not running`, `the agent answered in an unexpected format`, `the agent is still starting` or `the read failed`. There is no CLI fallback. A failed read is retried by the server up to twice (after 1 s, then 2 s), never an answer that was read; a timeout (12 s per read) is retried once at most and a stopped container not at all, so the worst case is about 27 s and a non-timeout failure costs at most 3 s. How each route answers: `GET /api/subscriptions?agentId=` is **200** with the message in `agent.error`; `POST /api/subscriptions/openai/login` answers **409** (unsupported) or **503** (failed read); a login that ended while the agent could not be read finishes as `failed` with "The login may have succeeded but the agent could not be read: <reason>. Reload to check."; `PUT /api/gateway/agent` with a subscription model answers **409** or **503**; the disconnect job (`POST /api/subscriptions/openai/logout`, then `GET`) ends `failed` with that message when its first read fails, and with "Could not read the subscription status from this agent." when a later check fails. The lookup of accounts behind the models and usage reads reads each agent once, without retries (a failing agent is skipped). The page shows a Retry button next to such a row error. The page therefore loads in steps: the agent list, then one status per row in parallel, then the models. The container list behind these routes is cached 5 s, and the email-to-agent lookup used by the models and usage reads 60 s (dropped by a connect or disconnect).

### `GET /api/subscriptions`
The agent list, at once, from docker ps and inspect only (no exec into any agent). **Query:** optional `provider=<id>` (default `openai`; unknown → **400** `{ "error": "Unknown subscription provider" }`), and `agentId=<id>` for one agent. **Response:** `{ providers: [{ id: "openai", name: "ChatGPT (Codex)", agents: [{ agentId, name, container, running }] }, { id: "anthropic", name: "Claude (via Claude Code)", agents: [...] }] }`. One entry per registry provider that has a server implementation, in registry order (`openai` first, then `anthropic`), so the page renders both accordions. `name` is the agent's display name (its `AGENT_NAME`); `container` is the container name.

### `GET /api/subscriptions?agentId=<id>`
One agent's status, read live. **Query:** `agentId` and the optional `provider=<id>` (default `openai`; unknown → **400** `{ "error": "Unknown subscription provider" }`). An unsupported or unreadable agent is a row with `error` set to the same messages (not an HTTP error). **Response:** `{ agent: { agentId, name, container, running, connected, email, plan, expiresAt, usesSubscription, primary, fallbacks, error }, action }`. `plan` is the ChatGPT plan, capitalised ("Plus", "Pro"), null when unknown. `action` is the agent's running or last disconnect job (or null), so a reloaded page resumes a running one. A stopped agent has `running: false` and unknown status. With `provider=anthropic` the row additionally carries `claude: { state, installed, version }` and `action` is the Claude logout job only; see [Claude](#claude-claude-code).

The additive `agent.profileReferences` array lists all relevant ChatGPT OAuth profiles as
`{ id, email, plan, expiresAt }`. API-key and other-provider profiles are excluded; access/refresh
tokens, account IDs and authorization grants are never returned. It is read-only reference metadata,
not an account selection or adoption result. Older clients may ignore it; newer clients tolerate its
absence from older responses.

### `GET /api/subscriptions/models`
**Query.** Optional `provider=<id>` (default `openai`, unknown → **400** `{ "error": "Unknown subscription provider" }`).
**Response.** `{ models: [{ key, name, contextWindow }], error, pending, readAt }`.
Rev4a finds a connected agent through the cached status read and shares one `openclaw models list`
call per account and subscription generation. A list is fresh for 10 minutes. A request can reuse it
until it reaches 60 minutes of age and trigger a background refresh. If that refresh fails, the last
list stays available and background retries wait 10 minutes. A missing or expired list makes the request
wait for the read. A connect or disconnect invalidates both providers' lists. `readAt` is the oldest
read time in epoch milliseconds among the lists that supplied a returned model after deduplication.
It is null when no model was returned.

Right after Connect, OpenClaw installs the Codex plugin and hot-reloads its config (about a minute).
Until then, the agent lists no model. Empty lists are never cached and carry `pending: true`, including
when another account contributes models or reports an error. Available models are cached independently
while pending accounts retry. With no available models the Subscriptions page shows "Loading ChatGPT
models…" and the MODEL section keeps "Loading subscription models…", both asking again every 5 s
for at most 3 minutes. Independent deadline timers abort fetch and body reads at that limit, keep
partial models and publish a retry message. With `provider=anthropic` the answer lists the models of
the connected Claude plans that Claude Code can run (`available: true` only). See [Claude](#claude-claude-code).

**Agent scope.** Pass `agentId=<id>` with either provider to get only the models
of the account connected to that agent. The route returns **400** for an invalid
agent id or provider, **404** for an unknown agent, **409** for an unsupported
OpenClaw version, and **503** when Docker is unreachable or the agent's subscription
status cannot be read, and **500** ("Could not read the models") for any other
failure. These responses carry `{ error }`. HTTP **200** can also
carry an error with `models: []` and `pending: false`. A disconnected agent reports
`"This agent is not connected."` and a failed model-list read reports
`"Could not read the model list from a connected agent."`.
The scoped read uses the same account cache. If the account has no reported
email, it caches by container. `pending` reflects only the requested account.

### `GET /api/subscriptions/usage`
**Query parameters.** Use `email=<account>` for one account and `refresh=1` to wait for a quota read
that starts after the request arrives. Any Claude fallback probe used for the read must also start
after the request. For `provider=anthropic`, `terms=1` selects the Haiku-only terms check
used by **Check again** and model setup. It joins any in-flight probe for that account and reuses
the latest result if the probe started less than 10 seconds ago. Otherwise it starts a probe,
even during the ordinary three-minute failure cooldown. Requests with `terms=1` and
`Sec-Fetch-Site: cross-site` receive **403** with `{ "error": "Cross-site request refused" }`.
CLI requests may omit the header.
The optional `provider=<id>` defaults to `openai`. An unknown provider returns **400**
with `{ "error": "Unknown subscription provider" }`. A known provider without usage limits
returns **400** with `{ "error": "This subscription provider has no usage limits" }`.

**Response.** `{ accounts: [{ email, plan, windows: [{ label, usedPercent, resetAt, pace }], updatedAt, readAt, stale, refreshing, insights? }], errors: [{ email, message, code? }] }`.
`usedPercent` is 0–100. `resetAt` is an ISO string or null when unknown. `updatedAt` is
the provider's ISO timestamp for ChatGPT (nullable) and the server's for Claude. `readAt`
is the server read time in epoch milliseconds. `stale` marks a retained reading past its
three-minute freshness window or after a refresh failed. `refreshing` is true while a quota
read runs for the account (a background refresh, or a manual Refresh from another client).
Each window's `pace` is null for an unrecognized duration, non-finite usage, a missing or invalid reset,
an elapsed reset or a reset more than five minutes beyond the window length. Otherwise it contains
`{ state, expectedPercent, reservePercent, runsOutAt, basis }`. States are `early`, `limit`,
`runs-out`, `above`, `on-pace` and `reserve`. `expectedPercent` is the rounded percentage of
time elapsed, with elapsed time floored at zero during clock skew. `reservePercent` is expected
minus used, so positive means a reserve. `runsOutAt`
is an ISO timestamp when the rate projects exhaustion before reset, or null. `basis` is `linear`
or `recent`. The rate uses the observation time (`updatedAt`, but never later than the server read time, which
is used when `updatedAt` is unavailable), while elapsed time for `expectedPercent` and time left use the response clock.
See [Provider usage pace](PROVIDERS.md#subscription-usage-pace).
Usage is read from one running connected agent per account with a known email. Both providers share
quota reads per account and subscription generation. Readings are fresh for 3 minutes and can answer
while a refresh runs until they reach 30 minutes of age. If a refresh fails, the last good reading is
kept as stale if it is still under 30 minutes old when the failure arrives. The next background attempt
waits 3 minutes. A forced request still reports the error. A missing or expired reading makes the
request wait for the read unless there is already a failure cached within the three-minute cooldown. A connect
or disconnect drops cached Claude quota readings. ChatGPT readings stay, because the quota belongs
to the account, but a ChatGPT failure cached before the change is not served. Claude's terms register keeps
the account's last answer, and a probe of the previous generation that finishes after the change
cannot update it.

- **ChatGPT** reads `openclaw status --usage --json` with an in-container `timeout 120`
  (11 to 50 s on a slow host). Labels are OpenClaw's own, such as "5h" and "Week".
- **Claude** reads `claude -p /usage` locally with zero plan tokens, using JSON output,
  strict MCP configuration, no settings sources and no saved session.
  Labels are "5 hours", "Week", and "Week · <Model>" when Claude Code reports a per-model
  limit. A successful local read includes `insights`, an array of up to two periods of advice,
  empty when Claude Code has none. Each entry has
  `{ period, requests, sessions, items: [{ percent, text }], top: [{ label, text }] }`.
  The counts can be null. Advice is approximate and comes from the source agent's machine.
  ChatGPT and Haiku fallback results omit `insights`.

`/usage` cannot see Anthropic's terms notice, so Claude keeps a separate in-memory terms answer per
account, from the most recent real call (Haiku probe or connect check; a late answer never overwrites a
newer one). Rev4a uses Haiku on the first read after server start (unless a connect check already
answered for the account), every 30 minutes after a
"not required" answer, and at most once per 60 seconds while a notice is pending. A
`terms=1` check or a failed `/usage` read also uses Haiku. Ordinary reads share a probe in
flight, reuse answered probes for 60 seconds, and wait three minutes after a failed probe.
An ordinary request with usable cached quotas answers while a terms check is pending.
Once the check reports a terms notice, the next request hides that account and returns the notice.

The probe detects `[ACTION REQUIRED]` with `Consumer Terms` or `review the updated terms` in
stderr (case-insensitive) and parses quota windows from `rate_limit_event`. An inner timeout
counts as a failure even if the command printed an event. After all accounts answer, a notice
held in the register supplies `code: "terms-required"` and the message "Anthropic asks this
account to accept its updated terms before Claude can answer. Sign in at claude.ai with this
account and accept them." For a `terms=1` check, a failed probe, an explicitly requested email
without a running source, or a superseded notice with no quota windows returns "Could not check
the Anthropic terms for this account. Try again." without a code. A failed check leaves the
previous register entry in place.

When a `terms=1` check returns quota windows, the response omits advice. The windows fill an
absent or failed quota cache entry and preserve a successful cached reading. Ordinary Claude
quota failures return "Could not read the Claude usage limits." without a code.
Neither command reads a credential file in Rev4a.
Rev4a does not accept terms for the user or drive the interactive notice, because Anthropic's
Consumer Terms §3.7 forbid automated access and Claude Code requires account flows to complete through Anthropic's own flow.

### `POST /api/subscriptions/openai/login`
**Body:** `{ "agentId": "atlas" }`. Starts the device-code login (waits for the agent's Gateway to be ready, then runs `openclaw models auth login --provider openai --device-code` inside the container). **Response:** `{ login }` with `state` `starting`. 409 when the agent is stopped, busy, already connected, or not on a supported OpenClaw version ("This agent is not on a supported OpenClaw version (2026.12.x or 2026.10.x). Update it first."); 503 when its subscription status cannot be read ("Could not read this agent's subscription status: <reason>"). Every login answer carries `Cache-Control: no-store` (the body holds the device code). When a login is already running for the agent, the same `{ login }` is returned with 200 (a second tab or a reopened dialog resumes it), also for a login that has just connected and whose CLI is still finishing. `expiresAt` in the login is epoch milliseconds. A busy login lasts at most 60 s readiness + 900 s + 60 s tail; after 1020 s the job counts as expired.

On OpenClaw 2026.10.x the command talks to the Gateway. The login shell exports the
token from `/root/.agent-token` when present and otherwise inherits the container's
`OPENCLAW_GATEWAY_TOKEN`.

### `GET /api/subscriptions/openai/login?agentId=<id>`
**Response:** `{ login }`, or `{ login: null }` when there is none: `{ agentId, state, url, code, expiresAt, email, error }`, `state` one of `starting`, `waiting`, `connected`, `failed`, `expired`, `cancelled`. The job is in memory; a dashboard restart loses it.

### `DELETE /api/subscriptions/openai/login?agentId=<id>`
Cancels the login, including the process inside the container. **Response:** `{ login }` with the job as it stands (`cancelled`, or its final state if it had already ended), `{ login: null }` when there is none.

### `POST /api/subscriptions/openai/logout`
**Body:** `{ "agentId": "atlas" }`. Starts the disconnect as a background job and answers **202** `{ job }` at once. The job reverts the subscription primary and drops the remaining `openai/*` fallbacks in `agents.defaults.model` and the `main` entry of `agents.list`. When a subscription primary has no replacement, the job removes its `model` key. The model summary reports `health: 'unset'` when there is no effective primary.

The job plans both model changes from one status read (which also gives the profile IDs) under the per-agent config lock, writes them in one `openclaw config patch --stdin` and verifies them with one config read-back. It then sends one `models.authLogout` RPC to the running agent's Gateway with `provider: 'openai'` and the IDs of the matching ChatGPT (OAuth) profiles in `profileIds`. The command runs with a 60-second in-container timeout. With no matching profiles, the job skips the RPC. A failed call or a response that fails to confirm every requested removal ends the job with "The agent could not sign out. Try again." The job reads the profiles back and fails with "The sign-out did not complete. Try again." if one remains. After confirming the removals, it stops the agent's Codex runtime processes (best effort, no restart). An API-key `openai:` profile is left alone. The route answers **409** when the agent is stopped, busy or already has a subscription change running.

### `GET /api/subscriptions/openai/logout?agentId=<id>`
**Response:** `{ job }`, `{ job: null }` when there is none: `{ agentId, kind: "logout", state, error }`, `state` `running` then `done` or `failed`. In memory, one per agent, kept 30 minutes after it ends; while it runs the agent counts as busy.

### Claude (Claude Code)

`provider=anthropic` is a Claude (Pro/Max) plan used through Claude Code inside the agent. Anthropic's
terms decide the shape of the flow: the sign-in happens in Anthropic's own page, Claude Code exchanges
the code and keeps the tokens in the agent's volume, and Rev4a never collects, stores or intermediates
a Claude credential. The code the operator pastes is written **once** to the stdin of the running
`claude auth login` process and dropped; it is never stored in a job, never logged, never echoed in an
answer or an error (a refused code is a `400` with "Invalid code" and nothing else). No route reads
`/root/.claude/.credentials.json` or `/root/.claude.json`, and there is no setup-token method.

Status is read with one `docker exec <container> node -e <script>` inside the agent: it checks
`/root/.local/bin/claude`, runs `claude --version` and `claude auth status --json` (each under a 15 s
timeout) and reads `agents.defaults.models` and `agents.defaults.model` from `openclaw.json`, printing
one JSON line with only `loggedIn`, `authMethod`, `email`, `orgName`, the plan (`subscriptionType` or
`planTier`, capitalised) and `loginExpiresAt` — plus the installed version and the model runtime ids.
`claude auth status --json` holds no token; only those keys are copied out regardless. An agent whose
image is not on a supported OpenClaw line gets a row with `error` set to the same message as ChatGPT,
"This agent is not on a supported OpenClaw version (2026.12.x or 2026.10.x). Update it first." (**200**, not an HTTP
error: the read is `GET /api/subscriptions?agentId=<id>&provider=anthropic`); a failed read puts "Could not read this agent's
subscription status: <reason>" in the row's `error` (same fixed reasons as ChatGPT). When
`claude auth status` itself fails (a timeout, a non-JSON answer), the row's `error` is
"Could not read Claude Code's sign-in state" instead of looking like a plain sign-out.

The state is one of `not-installed` (Claude Code is missing), `signed-out`, `route-off` (signed in, but
`anthropic/*` does not use Claude Code), `connected` (signed in with `authMethod` `claude.ai`, route on,
not expired) or `needs-reconnect` (route on, signed out or expired). A sign-in with another method
(a Console/API account) is not a Claude plan: with the `anthropic/*` rule on it is `needs-reconnect`
(the operator must sign in again with a Claude plan), and with the rule off it is `signed-out`. In both
cases the row's `error` says exactly "Claude Code is signed in with an API account, not a Claude plan."

### `GET /api/subscriptions?agentId=<id>&provider=anthropic`
**Response:** `{ agent, action }`, where `agent` is the usual row (`agentId`, `name`, `container`,
`running`, `connected`, `email`, `plan`, `expiresAt`, `usesSubscription`, `primary`, `fallbacks`,
`error`) plus `claude: { state, installed, version }`, and `action` is the agent's `claude-logout` job
(running or last, or null) — never the ChatGPT one. `connected` is true exactly when `state` is
`connected`; `usesSubscription` is true when the primary starts with `anthropic/` (a `rev4a/anthropic/…`
proxy model does not count). `profileReferences` is empty. A stopped agent is `running: false` with
`claude.state` `not-installed` and nothing read from it.

### `GET /api/subscriptions/models?provider=anthropic`
**Response.** `{ models: [{ key, name, contextWindow }], error, pending, readAt }`.
The shared model cache rules apply to `openclaw models list --provider anthropic --json`. Rev4a
keeps entries with `available: true`, which Claude Code can run. An empty list is never cached and
makes the answer `pending: true`.

### `POST /api/subscriptions/anthropic/login`
**Body:** `{ "agentId": "atlas" }`. Starts Anthropic's own sign-in through Claude Code. When
`/root/.local/bin/claude` is missing it first installs Claude Code with Anthropic's installer
(`curl -fsSL https://claude.ai/install.sh | bash`, bounded by `timeout 900`), then runs
`timeout 600 script -e -qfc "/root/.local/bin/claude auth login" /dev/null` with stdin piped. **Response:** `{ login }`
with `{ agentId, state, url, email, plan, error, termsRequired }`, `state` one of `starting`, `installing`, `waiting`,
`verifying`, `connecting`, `connected`, `failed`, `expired`, `cancelled`. `url` is Anthropic's link and
is shown only when it starts with `https://claude.com/cai/oauth/authorize?` or
`https://claude.ai/oauth/authorize?`, is at most 2048 characters and carries no whitespace or control
character: any other link is dropped. When a login is already running for the agent, the same `{ login }`
is returned with 200. 409 when the agent is stopped, busy, already connected, or not on a supported
OpenClaw version; 503 when its status cannot be read. The job is in memory, one per agent; a dashboard
restart loses it, and the in-container `timeout` bounds the orphaned process.

`termsRequired` is an additive boolean, false by default. After the route, sandbox setting,
lean tools and context cap are applied, the job finishes `connected` and then runs the Haiku probe
once in the background (in-container `timeout 60`, host exec deadline with grace). A terms notice
sets `termsRequired` to true on the already connected job, which a dialog that stopped polling at
`connected` usually does not see: the page's first-model setup asks the usage route with `terms=1`
instead, which joins this probe (up to 75 s). Every probe failure is non-fatal and logged without
details. No credential file is read and the terms screen is never driven.
The log names only the container. The connect check writes to the same in-memory register used
by [subscription usage](#get-apisubscriptionsusage). Existing connected accounts can surface
the notice on a scheduled or explicit terms check, including when the local quota read succeeds.

### `GET /api/subscriptions/anthropic/login?agentId=<id>`
**Response:** `{ login }`, `{ login: null }` when there is none. It carries no code and no token, only the
link and the outcome. A job that has not finished 900 + 600 + 60 = 1560 s after it started counts as
expired (its agent stops being busy).

### `DELETE /api/subscriptions/anthropic/login?agentId=<id>`
Cancels the login, including the `claude auth login` process inside the container (found through
`/proc`; the images have no `ps`). An installer already running keeps its own `timeout 900` and
does not start a login afterwards. Once the code has been submitted (`verifying`, `connecting`) it
changes nothing: the job finishes on its own (connected or failed) and is returned as it stands.
The terms probe runs only after `connected`, outside the job's active states, so cancelling never
reaches it.
**Response:** `{ login }` with the job as it stands (`cancelled`, its final state if it had already
ended, or `verifying`/`connecting` after the code), `{ login: null }` when there is none.

### `POST /api/subscriptions/anthropic/login/code`
**Body:** `{ "agentId": "atlas", "code": "<the code Claude Code shows>" }`. Writes the code to the
waiting process's stdin (the code followed by a carriage return) and answers `{ login }` with state
`verifying`. The body is never logged. `400` `{ "error": "Invalid code" }` when the code is not a string
of 8 to 512 characters from `A-Z a-z 0-9 . _ ~ # + / = -`, or when it contains any control character
(a newline would feed the process a second line); surrounding spaces are dropped. `409` when no login of
the agent is waiting for a code or one has already been submitted. On exit 0 the job reads
`claude auth status --json`: when it says a Claude plan is signed in, the job writes
`{"agents":{"defaults":{"models":{"anthropic/*":{"agentRuntime":{"id":"claude-cli"}}}}}}` with
`openclaw config patch --stdin`, reads it back and reports `connected` (with the account email and plan);
otherwise it reports `failed` with a clear message. A wrong code exits 1 and the job reports
Anthropic's own sentence ("That code wasn't accepted. …"). `timeout` (124) or the job deadline reports
`expired`. After enabling the route and applying lean tools, the job attempts the default context cap.
A context cap failure is logged and the connection still completes.

### `GET /api/subscriptions/anthropic/context?agent=<id>`

Requires authentication and a running agent. Returns
`{ supported, reason?, version, value, defaultCap, models: [{ id, contextTokens, contextWindow }] }`.
`version` is the OpenClaw package version or `null`. The models are the adapter full rows and
static models with a native window above 200000. `contextWindow` is the native window and
`contextTokens` is the stored cap or `null`. `value` is the common cap, `"mixed"` when
these settings differ (including unset rows), or `null` when no cap is set. `defaultCap`
is 300000. Unsupported responses include an empty model list and one of `not-claude`,
`unsupported-version`, `unknown-version`, `replace-mode`, `include`, `invalid-shape`,
`custom-fields` or `catalogue-missing`.

### `PUT /api/subscriptions/anthropic/context`

Send `{ "agent": "atlas", "value": 300000 }` with one of 200000, 300000, 400000, 500000 or
1000000. The save serializes with subscription changes and applies the selected value to every
model in the GET inventory. Saving 1000000 lifts an earlier cap on a model with a native 1M
window. The response is the same status shape as GET and reflects the confirmed settings.

Both endpoints use `Cache-Control: no-store` and return errors as `{ error }`. Invalid input
returns 400 and a missing agent returns 404. A stopped agent or a save that conflicts with
the configuration or another operation returns 409. When read-back finds that eligibility,
the OpenClaw version or the expected rows changed, Save returns 409 with `{ error, reason }`.
The reason is an availability code above, `version-changed` or `rows-changed`. A read or save
that cannot be verified because the config read fails returns 502, and unreachable Docker returns 503.

### `POST /api/subscriptions/anthropic/logout`
**Body:** `{ "agentId": "atlas" }`. Starts the disconnect as a background job and answers **202**
`{ job }` at once. The job reverts the `anthropic/` models in `agents.defaults.model` and in the `main`
entry of `agents.list`, removing the `model` key when a subscription primary has no replacement.
When the agent's sign-in finished less than about 70 s earlier, the job first waits (at most 75 s,
still `running`) for the terms probe that sign-in started, so `claude -p` never overlaps the sign-out.
The model reverts and the removal of the Claude Code runtime rule (the `anthropic/*` key is sent as
`null`; when it was the only key `models` itself is nulled, so no empty `models` object is left
behind) are planned from one status read under the config lock and written in ONE
`openclaw config patch --stdin`, verified by one config read-back. The job then runs
`timeout 60 /root/.local/bin/claude auth logout` when Claude Code is installed, and reads the status
back. Rev4a accepts the CLI status after exit 0 or 1 with no signal or execution
error and a JSON object containing a boolean `loggedIn`. The job succeeds when
the read-back shows Claude Code is missing or explicitly signed out. A read-back
with `loggedIn: true` gives "The sign-out did not complete. Try again." When the
read-back shows Claude Code is installed and the CLI sign-in state is unreadable,
the job reports "Could not confirm the sign-out. Try again." When the overall
read-back fails or lacks a boolean `installed`, it reports "Could not read the
subscription status from this agent."
The binary stays: it is the runtime the agent uses again on the next connect. 409 when the agent is
stopped, busy (a running login included) or already has a subscription change running.

### `GET /api/subscriptions/anthropic/logout?agentId=<id>`
**Response:** `{ job }`, `{ job: null }` when there is none: `{ agentId, kind: "claude-logout", state,
error }`, `state` `running` then `done` or `failed`. In memory, one per agent across both providers,
kept 30 minutes after it ends; while it runs the agent counts as busy.
Polling returns HTTP **200**, including on failure, with `job.state: "failed"`
and the failure message in `job.error`.

Both disconnect jobs write all their config changes in one `openclaw config patch --stdin`
(none when nothing needs to change). The patch allows up to 150 s (`OPENCLAW_RELOAD_TIMEOUT_MS`).
The job reads the config back once, still under the config lock. If every planned change is there
(intended primary and fallbacks, removed `model` key, removed Claude rule), the job can continue
even after a patch error or timeout. A failed verification leaves the
job in `failed` with "The agent is still applying the change or refused it. Check
again in a minute." after a patch failure, or "The model change did not apply as
expected. Check the agent panel." after a reported patch success.

### `PUT /api/gateway/agent` and subscription models
A model id sent as `subscription:openai/<id>` is stored as the bare `openai/<id>` (a ChatGPT subscription model) and one sent as `subscription:anthropic/<id>` as the bare `anthropic/<id>` (a Claude subscription model). Without the prefix every id still gets `rev4a/`, so a Rev4a catalogue model named `openai/…` or `anthropic/…` stays `rev4a/<provider>/…`. A marked id must match `^subscription:(openai|anthropic)/[A-Za-z0-9_-][A-Za-z0-9._-]*$`, otherwise `400` (a slash, a space, a leading dot — so `.`, `..` and `.x` — or an empty id is refused). When the body carries a `subscription:openai/…` id the route reads the agent's ChatGPT sign-in first: `409` "This agent is not connected to a ChatGPT subscription." if there is none, `503` if the status cannot be read. For `subscription:anthropic/…` it reads the Claude state: allowed when `claude.state` is `connected` with no error; `409` with the unsupported-version message on an OpenClaw line Rev4a does not support; `503` with the row's error when the state could not be read (or Claude Code is signed in with an API account); otherwise `409` "This agent is not connected to a Claude subscription.". When `fallbacks` is omitted the stored ones are kept as they are (a stored bare `openai/<id>` or `anthropic/<id>` is not re-prefixed). A primary or fallback can therefore be a bare subscription model; the agent list shows it as "<id> · ChatGPT" or "<id> · Claude", with the `NO FALLBACK` warning when it has no fallback.

The [model save endpoint](#put-apigatewayagent) documents the stdin write, 15 s
timeout and `verify` response fields for PUT.

The MODEL section sends `PUT /api/gateway/agent` with `{ containerName, model, fallbacks }` when an operator saves a model. Each of `model` and the entries of `fallbacks` is either a Rev4a catalogue id (stored as `rev4a/<id>`) or a `subscription:<provider>/<id>` mark (stored as the bare `<provider>/<id>`), in any combination. The MODEL section reads the agent's connections from `GET /api/subscriptions?agentId=` (ChatGPT) and `GET /api/subscriptions?agentId=<id>&provider=anthropic` (Claude) and the models from `GET /api/subscriptions/models` and `GET /api/subscriptions/models?provider=anthropic`, offering the "ChatGPT subscription" and "Claude subscription" groups only when the matching plan is connected. The first-model setup dialog picks from the scoped catalogue using `agentId` and saves with `onlyIfUnset: true`.

---

## Diagnostics

### `GET /api/debug`
Whether the three auth-related environment variables are set. Booleans only —
no value, masked or otherwise, is returned.

**Auth:** browser cookie or bearer token

**Response:** `{ "hasPassword": true, "hasJwtSecret": true, "hasToken": false }`

### `GET /api/envcheck`
A fixed list of environment keys, for diagnostics: `REV4A_PASSWORD`, `REV4A_TOKEN`,
`REV4A_JWT_SECRET`, `REV4A_ALERTS_ENABLED`, `REV4A_DB`,
`PROVIDER_DEEPSEEK_API_KEY`, `NODE_ENV`. It is not a dump of the process environment:
keys outside that list are never returned.

The four secrets — `REV4A_PASSWORD`, `REV4A_TOKEN`, `REV4A_JWT_SECRET` and
`PROVIDER_DEEPSEEK_API_KEY` — are reported as `set` or `not set` only. No part of their
value is returned, not even a prefix. The other keys return their value, or `(not set)`
when missing or empty.

**Auth:** browser cookie or bearer token

**Response:**
```json
{
  "REV4A_PASSWORD": "set",
  "REV4A_TOKEN": "not set",
  "REV4A_JWT_SECRET": "set",
  "REV4A_ALERTS_ENABLED": "1",
  "REV4A_DB": "(not set)",
  "PROVIDER_DEEPSEEK_API_KEY": "set",
  "NODE_ENV": "production"
}
```

### `GET /api/update-check`
Installed version against the latest published one.

**Auth:** browser cookie or bearer token

**Query params:** `check=1` queries the registry; without it the answer comes
from local state only.

**Response:** `{ "installed": "1.4.2", "latest": "1.5.0", "updateAvailable": true, "publishing": false, "package": "rev4a", "log": "update.log" }`

When `npm view` finds a different version, the server fetches its version manifest
from the public npm registry and sends a `HEAD` request to the HTTPS URL in `dist.tarball`.
A manifest `404` or a tarball `404` or `403` sets `publishing: true` and
`updateAvailable: false`. `publishing` is `false` otherwise. If the check is inconclusive,
the different version is still offered.

The cache keeps a missing tarball result for 60 seconds and other results for 15 minutes. Requests that arrive during a refresh share it. When `npm view` fails or prints nothing, the last known version is served and the next try waits 1, 2, 4, 8, then 15 minutes, until one succeeds; an expired missing result no longer hides the update.
Both flags are recomputed against the installed version on each request, including a
cache hit.

`installed` is `null` when `package.json` cannot be read — during an update npm rewrites
it, and a transient failure must not look like a version. With `installed` unknown,
`latest` is `null` and both flags are `false`. `installed` is
never a placeholder like `0.0.0`. `log` is the file name, in the Rev4a data directory,
where the update's output is written.

### `POST /api/update-check`
Run `rev4a update` as a detached background process. The server stays up through the
install and build. At the end, `rev4a restart` writes `.restart-flag` for the supervisor
and gives its watcher time to act. The fallback only signals the server from `server.pid`
in the same directory when its current OS start time matches the record.
`rev4a serve` then brings the child back on the new binary. The connection drops while
the page waits for the server to answer again.

The child's output goes to `update.log` under `<REV4A_DATA_DIR>/data` (or
`~/.config/rev4a/data` by default) — the update restarts the process that spawned
it, so that file is the only record of what happened. The endpoint creates the
directory if needed and reports a failure if it cannot start the updater.

**Auth:** browser cookie or bearer token

**Response:** `{ "success": true, "message": "...", "log": "update.log" }`, or `409`
`{ "success": false, "error": "An update is already running." }` when an update is in
progress (another tab, or one started from a terminal).

The route claims the update before it spawns anything: it checks for a running update and
writes `starting` (this server's pid, a unique `claim` token) in one synchronous step with
no await in between, so two simultaneous requests cannot both start an updater (the loser
gets the `409`). The child gets the claim in `REV4A_UPDATE_CLAIM`, so `rev4a update` does
not refuse its own run; once the child exists its pid replaces the server's, but only if the
state on disk still carries the same claim. A spawn error marks the claimed run `failed`.
`rev4a update` started from a terminal refuses while another update is in progress.
`rev4a update` then writes the rest (see `GET /api/update-status`).

The banner records what it asked for, polls `/api/update-status` until the version the
server runs moves (or two and a half minutes pass), reloads, and on the next mount either confirms
"Updated to vX" or reports that the update did not complete and points at the log.

### `GET /api/update-status`
Where the running update is, for the "Updating Rev4a" screen that every tab shows. Cheap and
local: one small file and the tail of `update.log`, no network.

**Auth:** browser cookie or bearer token

**Response:**
```json
{ "running": true, "phase": "installing", "from": "1.13.2", "to": "1.14.0",
  "startedAt": 1790000000000, "updatedAt": 1790000004000, "error": null,
  "version": "1.13.2", "logTail": ["…last 20 lines of update.log…"] }
```

- `phase` is `starting`, `installing`, `building`, `restarting`, `done` or `failed`
  (`null` when there is no recent update). `running` is true in every phase but `done`
  and `failed`. `error` is set when `phase` is `failed`.
- The state is `update-state.json` in the Rev4a data directory (`<REV4A_DATA_DIR>/data`),
  written by `rev4a update` (lib/update-state.js). A state older than 30 minutes, or
  written more than 5 minutes in the future (a clock that stepped back), counts as no update. A state whose updater process is gone while it was starting, installing or building
  reads as `failed` (a crash or a kill). `restarting` is resolved only by the server process itself
  (`server.js` sets `REV4A_SERVER_PID`; a `rev4a update` started later from a shell never
  resolves it): done once a server that started
  after it answers *and runs the target version*; a server that started on another version
  turns it into `failed` ("Rev4a restarted on X, not Y"). The updater has exited by then on
  purpose, so its pid is not checked in that phase; a `restarting` no server has picked up
  after 5 minutes turns `failed` ("Rev4a did not restart within 5 minutes…"), whoever reads it.
- `version` is the version this server process runs, recorded once by `server.js` when it
  started (`REV4A_RUNNING_VERSION`, with `REV4A_STARTED_AT`). It is not `package.json` on
  disk: npm replaces that before the build and the restart, while the old server still
  answers. The screen and the banner treat "the new version answers" as this value being
  readable and different from the version the update started from.
- `logTail` is the output of this run only (terminal control codes removed): the lines after
  the marker the dashboard writes to `update.log` when it starts the run
  (`[<iso>] rev4a update <startedAt>, started from the dashboard`, with the state's
  `startedAt`), at most 20. It is `[]` when there is no such marker: an update started from a
  shell writes to its terminal, not to `update.log`. The "update process stopped" error
  points at `update.log` or the terminal the update was started from. Output has
  secrets redacted (each line cut at 500 characters first): the value after a
  secret-looking name (`NAME=value`, `NAME: rest of line`, quoted JSON keys; names with a
  token / secret / password / credential / cookie / authorization part, or ending in key /
  auth / pass — `author` or `keyv` are left alone), `--…password|token|secret|key` flags,
  `Bearer` / `Basic` values, `token` followed by a long value, `npm_…`, `sk-…`, GitHub
  (`ghp_…`, `github_pat_…`), GitLab (`glpat-`), Slack (`xox…-`), AWS (`AKIA…`) and Google
  (`AIza…`) keys, JWTs, and URL credentials (`user:pass@`, `:pass@` or a token alone before
  `@`) become `[redacted]`.
  `error` is redacted the same way.

#### Updates block writes
While an update is in progress, every mutating API request (`POST`, `PUT`, `PATCH`,
`DELETE`) answers `503` `{ "error": "Rev4a is updating", "phase": "installing" }` with a
`Retry-After` header. The guard is in `proxy.ts`, the one place every request passes, so a
new route is covered without anyone remembering to. Exempt: `/api/auth/*` (sign in and out),
`/api/update-check`, `/api/update-status` and `/api/provider/*` (the agents' provider
proxy keeps working during the update). Reads and page loads are not blocked.

### `POST /api/alerts/snooze`
Snoozes the spend and loop alarms of one agent: the daemon keeps evaluating it and does not alert until the snooze ends. Stored in `events.db` `alert_state` (`spend-snooze:<agent>`), so it survives a restart.

**Auth:** browser cookie or Bearer

**Body:** `{ "agent": "writer", "hours": 24 }` — `agent` is an agent id, a container name or `vendor:<name>` (the alarm's `scope`); `hours` is optional (default 24, at most 720).

**Response:** `{ "ok": true, "agent": "writer", "until": 1790876025355 }` (`until` in milliseconds).

**Errors:** `400` for an invalid `agent` or `hours`; `500` when the database cannot be written.

### `GET /api/alerts/smoke`
Send a test alert, to verify the Telegram alerting path end to end.

**Auth:** browser cookie or bearer token

**Query params:** `stale=0` skips the staleness check.

**Response:** `{ "ok": true, "stale": true, "result": {…}, "dryRun": false }` —
`dryRun` is `true` when `REV4A_TELEGRAM_BOT_TOKEN` or `REV4A_TELEGRAM_CHAT_ID`
is unset, meaning nothing was actually sent.

**Errors:** `403` when smoke alerts are disabled.

---

## Error Format

All errors return JSON:
```json
{ "error": "description of what went wrong" }
```

Common status codes: `400` bad request, `401` unauthorized, `404` not found, `500` server error, `503` Rev4a is updating (mutating requests only, see `GET /api/update-status`).

## OpenClaw compatibility safeguards

Create (`POST /api/agents/create`) and Update refuse resource admission before lifecycle mutation.
For exact 2026.10.10 and 2026.12.3 a finite cap must be at least 4096 MiB; no cap remains unlimited and no global
default changes. Unknown/insufficient Docker capacity is explicit (Create:409; Update refusal:409).
Running containers and concurrent requests share a conservative planning budget; this is not a
universal native-host minimum. Older 9.3/9.9 operator-selected caps remain supported.

Update verification preserves cron identity/ownership and accepts only the exact evaluated upstream
retirement. Update views/history add `cronRepair` for separate legacy failure audit evidence; original
`verification`, failure and timestamps remain available. `retiredCronJobs` and `convertedCronJobs` (heartbeat jobs OpenClaw 2026.11.5+ moved to Automations: same id and agent, declaration key dropped) are additive verification
metadata. The retirement-aware repair also handles later bounded panel retries when startup
verification could not reach the Gateway. Original failure evidence is preserved.

Update views/history add nullable `cronAccountAdoption`: `{ associated, noBindingNeeded,
alreadyAssociated, skipped, failed, note }`. `noBindingNeeded` is additive and absent on older stored
results. `associated` requires verification of the saved binding to the intended account after
restoring the model. Routes without a binding increment `noBindingNeeded`; the Agents note says
**no binding needed (model left/restored)**. After successful 9.x -> 2026.10.10 verification, the explicit migration policy
adopts affected ChatGPT/Codex cron jobs only when exactly one OAuth profile is connected. It uses
native `cron.update` with revision preconditions, then restores each original model (NULL/Default
retains primary and fallback inheritance). It never changes schedules, delivery or enabled state.
Zero/multiple profiles leave jobs unchanged with guidance. Adoption failures are reported without
failing Update; a failed cleanup of a temporary model override is explicitly flagged for review.

Restore GET adds `phase`, `recoveryFile` and `preflight` (NULL on old rows). A legacy `done` row
without readiness evidence is not proof of a healthy Gateway and is shown as such in the panel.

Rollback reclaims the exact ended latest update in an immediate transaction after its asynchronous
backup/container checks. A competing lifecycle claim, changed status or superseding update returns409
before the rollback worker is scheduled. It never reactivates an arbitrary historical row.
Legacy `done` Restore rows receive an unverified-readiness warning; this is operator review guidance,
not a startup audit or an automatic reconstruction of historical restore success.

### `POST /api/agents/[id]/restore/resolve`

Manually resolve an `unresolved` restore after operator confirmation in Agents > Backups.
**Auth:** `requireAuthJWT` (dashboard cookie or configured Bearer token).
**Body:** `{ "restoreId": 123 }` — a positive safe integer matching the latest unresolved row.

Selects containers with Docker's label filter for both `rev4a.restore.agent=<id>` and
`rev4a.restore.id=<restoreId>`, verifies ownership, stops/removes only those helpers and confirms
absence before releasing the reservation. No mount-based selection, agent stop/removal or automatic
restart/extraction occurs. Cold-backup helpers have no restore label and are left untouched.
No labelled container is a valid resolved result. The retained row records `status: interrupted`,
`phase: manually_resolved`, the outcome and completion time; the operator must still review
partial data before starting the agent or restoring the recovery backup.

**Response:** `{ "resolved": true, "restore": { ... } }` (200).
**Errors:** 400 invalid agent/body; 401 unauthenticated; 409 stale/non-unresolved row, duplicate
action, unreachable Docker or unconfirmed cleanup; 500 unexpected failure. Failed cleanup retains
`unresolved` and the pinned source; retry explicitly once Docker is available. A stale row ID
cannot resolve a newer restore.

Startup only marks active restores interrupted for review; an extraction interrupted by a server
restart becomes unresolved and names its helper. Existing unresolved and historical rows are not
scanned or cleaned up automatically. Cron-account journal entries are per update so rollback and
re-upgrade do not skip adoption; pending exact model pins can be repaired without a native binding.
A new Update supersedes earlier unfinished journals in the same transaction as its lifecycle claim.
Adoption runs under that claim. Background repair only considers the latest update's journal,
acquires an exclusive claim for that agent and skips busy agents until the next retry. Superseded
journals are never reconciled.
