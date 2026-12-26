# Gateway Page

> **Last updated:** 2026-12-26

The Gateway page (`/gateway`) is the control panel for provider configuration:
API keys and the model catalogue offered to every agent container. It does not
assign models to agents.

The Gateway aggregates multiple upstream AI providers (DeepSeek, OpenAI, Anthropic,
Kimi, GLM, Qwen, and others) behind a single Rev4a provider. API-key models use
`rev4a` and route through the proxy at `/api/provider/v1/`. Subscription models
use the connected account in each agent.

---

## Overview

```
Gateway Page  → Manage provider API keys, enable/disable models, push sync
Agent detail  → Change the primary model and fallbacks of one agent
```

The Gateway page is system configuration: which providers are wired up and which
models the fleet is offered. Assigning a model to one agent is that agent's
configuration, so it lives in the agent's detail panel (`app/agents/ModelSection.tsx`)
and not here.

The Gateway reads and writes `/root/.openclaw/openclaw.json` through `docker exec`
on running agents and `docker cp` on stopped, paused, or created agents.

---

## Providers

Lists all AI providers from `models.config.json` in the project root. Each provider
row shows:

- Provider name and label
- Configured API key (masked)
- Enable/disable toggles per model
- ADD / CHANGE / REMOVE KEY buttons

### Provider Key Storage

> **Where these files actually live.** Both sit under the Rev4a data directory,
> `REV4A_DATA`, which defaults to `~/.config/rev4a/` and moves with
> `REV4A_DATA_DIR`. Neither is in the repository. They are nested differently and
> this catches people out, including while writing this document:
>
> | file | full path |
> |---|---|
> | provider keys | `<REV4A_DATA_DIR>/data/provider-keys.json` |
> | model overrides | `REV4A_DATA/model-overrides.json` |
>
Provider API keys are stored in `<REV4A_DATA_DIR>/data/provider-keys.json`:

```json
{
  "deepseek": "sk-...",
  "openrouter": "sk-...",
  "rev4a": "<gateway key>"
}
```

The `rev4a` entry is the shared root key. Agent containers authenticate with their
own HMAC-derived proxy token; unsynced legacy clients may still use the shared key. See [`PROVIDERS.md`](PROVIDERS.md).

See [Gateway key startup seeding](PROVIDERS.md#gateway-key-startup-seeding)
for how `rev4a serve` provisions the shared key. To offer API-key models, add
an upstream API key. Agents can be created before any upstream keys are saved.
To rotate the Gateway key, select **Generate**, then **Save** to replace it
and sync the fleet.

**Use an API key** in the agent's setup dialog opens `/gateway?agent=<id>`.
After any successful key save, **Back to the agent's model** opens
`/agents?agent=<id>#model-section`, where you can choose and save a primary.

### Sync Flow

If startup could not seed a missing Gateway key, the sync still reports the
missing key when agents exist or Docker cannot be reached. When Docker confirms
there are no agents, the sync reports `No agent containers to sync.`

The startup provider sync runs in the background while the dashboard starts
accepting connections. Agents use their previous provider block until their
write succeeds. Fleet sync reads and writes the agent files asynchronously and processes up
to three agents at a time. One run is active per dashboard process. Calls made
during it wait for the same follow-up run and receive its result. A key save or
model toggle thus waits for a run that starts after the change was saved.
Model toggle requests check Docker and save in arrival order. Once a toggle
is saved, the next request can proceed while the first awaits its sync result.

When a provider key is saved, a model toggle is changed, Sync All is pressed, Rev4a
starts, or a time-of-day price changes (see [Costs](#costs-openclaw-prices-every-call)),
the Gateway:

1. **Reads** `models.config.json` and the overrides, and keeps the models that are
   enabled and whose provider has a key. If the file cannot be read and no earlier
   read succeeded, the sync stops here and reports `configError`
2. **Builds** a `models.providers.rev4a` config block (without `rev4a/` prefix on
   model IDs), each model carrying the `cost` in force now
3. **Lists** every container with the `AGENT_ID` Docker label, **running or
   not**. Stopped agents are included so that starting one later does not bring
   back an old catalogue. A listing that hits the Docker client deadline is an
   error, including when the client exits successfully with some or no output
4. **Reads** each container's `/root/.openclaw/openclaw.json` — through
   `docker exec` when running, through `docker cp` otherwise (stopped, paused, created), since `exec`
   cannot reach them. An unreadable file, invalid JSON, or empty object stops
   the sync for that container. It is reported in `sync.failed` and its file is left intact
5. **Writes** the file back with only `models.providers.rev4a` replaced. For a
   running container, `docker exec` streams the config to a unique
   `.openclaw.json.XXXXXX` file beside the target. Rev4a checks the UTF-8 byte
   count, applies the target's mode, and renames the complete file over it for
   hot reload. An incomplete stream leaves the previous file available. For a
   stopped, paused, or created container, Rev4a stages the file with its original
   mode, uses `docker cp`, and reads the result back to verify the bytes. If the
   read-back shows a damaged file, Rev4a copies back the original bytes, verifies
   the restoration, and reports the sync failure. A copy that left the file
   unchanged, or a file that cannot be read back, is reported without a second
   copy: a non-atomic restore could tear a file that was intact. These containers apply a
   verified update when started or resumed
6. **Removes a copied key** on running containers: see [The Gateway key copied into an auth profile](#the-gateway-key-copied-into-an-auth-profile)
7. **Sets aside a leftover `auth-profiles.json`** on running agents with a supported or retired version, once the entrypoint and
   OpenClaw's doctor have ended: doctor did not import it, and while it is there OpenClaw can refuse every reply or
   stop during startup, over and over. It is renamed to `auth-profiles.json.rev4a-<ms>` in the same folder, never
   deleted (`lib/agent-legacy-auth.ts`). An agent that restarts in a loop recovers at its next restart; one that runs
   but does not reply needs a restart. An agent still starting is left for the next sync, with a log line. OpenClaw's
   `models.json` is left alone: no supported version reads provider settings from it
8. **Does NOT restart** the gateway

Steps 4–7 run in order inside each agent's `openclaw.json` write queue
(`lib/agent-config-lock.ts`), as does `patchRev4aProvider`: a credential, subscription, Telegram or
model write to the same agent waits its turn instead of racing the sync and losing an update.
The sync takes an initial snapshot of active jobs and backups. It also checks
current lifecycle claims and cold backup state inside the queue before reading
and before writing. An agent skipped by these checks appears
in `sync.failed`. The outcome lists follow Docker's discovery order.

### The Gateway key copied into an auth profile

OpenClaw's Doctor copies a plain `models.providers.rev4a.apiKey` into an auth profile in the
state database: `rev4a:default` (type `api_key`), then `rev4a:models-json` when it runs again
with another key. The step is in every release Rev4a knows (2026.9.3 to 2026.12.3) and in 2026.12.10.
The entrypoint runs Doctor whenever the image's OpenClaw version differs from the one it last
recorded: after an update, a restore of an archive from an older version, or a missing or failed
marker write. A user can also run it by hand. A stored profile is tried before the config key, so
an agent with a copy kept sending it. A rotated Gateway key reached openclaw.json but not the key
the agent sent, and a backup restored onto another agent kept sending the source agent's key.

Two parts fix it:

- **`auth: "api-key"`** in the `rev4a` block (`buildRev4aProviderConfig`). OpenClaw then uses
  the config key before any stored profile (`shouldPreferExplicitConfigApiKeyAuth`). Every
  supported release accepts the field, and so does 2026.12.10. It travels with the block, so every write applies it:
  create, update, edit, recreate, restore, and the fleet sync, including stopped agents through
  `docker cp`. Installs already hit are repaired by the startup sync after the update. A session
  pinned to the profile by hand (`model@rev4a:default`) would still use it, and the next point
  removes that profile.
- **Removing the copy** (`lib/agent-rev4a-profile.ts`), so the secret does not stay in a second
  place. Rev4a owns the `rev4a` provider and never makes an auth profile for it, so every
  `rev4a` profile is removed with OpenClaw's own `gateway call models.authLogout`, by profile
  id. Never with `credentialType: "api_key"`, which would also strip the key from openclaw.json.
  The call rewrites openclaw.json (it drops the profile's `auth.profiles` entry), so it runs
  inside the agent's config lock. It runs at the end of `patchRev4aProvider` (so after every
  update, edit and recreate; a new agent has no copy, so create normally skips it), after a successful restore, and in every fleet sync for
  each running agent after its file is written. The check is one short `node` read of the
  profile store; the OpenClaw CLI starts only when a copy is there and the Gateway answers
  ready (a Gateway still starting is left for the next sync). Only plain profile ids are sent
  (at most 20). Best effort: `[rev4a] <agent>: removed the copy of the Gateway key …` is logged
  when it works, a warning when it does not, and the next sync tries again. Skipped on 2026.9.3,
  whose `models.authLogout` removes only `oauth` and `token` profiles by id (`auth: "api-key"`
  alone applies there), and on an agent whose version Rev4a cannot read. A copy in a secondary
  OpenClaw agent's own store (a container with several agents) is not seen; the config key
  still wins there. The first sync after updating Rev4a starts the CLI once on each running
  agent that carries a copy (a few seconds each, three agents at a time).

A restore now also calls `patchRev4aProvider` once the restored Gateway is ready and the restore
is marked done: the archive brings the Gateway key and the catalogue it was taken with.
`patchRev4aProvider` does nothing when the install has no Gateway key (subscription-only).

### Agent proxy identity (proxy metering)

`buildRev4aProviderConfig(version, agentId)` writes `apiKey: r4a1.<agentId>.<mac>`,
derived from the shared key without a per-agent server-side store. The proxy
meters the authenticated token id after known-agent resolution; the header cannot
override it. Ids outside the known set meter as `unknown`. The known set is the
historical `agent_cost_sources` table, not a live-container list: a deleted id
retained there still receives attribution, just like a legacy header naming it.
The token lives in the container removed on deletion; deletion does not revoke a
copied token. Without an agent id, the generic block keeps the shared key. Rotate
the root to revoke every agent token; the next sync supplies fresh tokens to
running agents (and stopped containers too). Shared-key and `REV4A_API_KEY` callers
retain legacy header metering.

The `rev4a` block also carries `headers: { "x-rev4a-agent": "<AGENT_ID of that container>" }`
(`buildRev4aProviderConfig(version, agentId)`; one value per container, from the AGENT_ID label, the
container name when it has none; `patchRev4aProvider` reads the same label, so every path writes the same id).
OpenClaw sends it for compatibility with older Rev4a readers and the upgrade skill.
The background startup sync, Sync All and per-agent patch (create, update, edit, recreate) write both
token and header. Sync All already includes stopped containers too; agents skipped
or missed keep their old shared key and continue on the legacy path until synced.
See [PROVIDERS.md](PROVIDERS.md#sec-20-update-and-rollback-notes) for update, backup
and verified `v1.24.0` rollback behavior (successful startup sync restores shared
keys for running and stopped agents; skipped/failed agents need a later sync/patch).

### Costs: OpenClaw prices every call

Every model in the `rev4a` block carries a `cost` — `{ input, output, cacheRead,
cacheWrite }` in $ per 1M tokens, from `priceAt()` in `lib/model-pricing.ts`. That is the
field OpenClaw's own cost accounting reads from `openclaw.json`, so each
agent prices every call, session and day itself, with the cache split out, and shows it in
its own Control UI too. Rev4a computes no cost: the daemon reads OpenClaw's figures into
`costs.db` and the Costs page (`/costs`) shows them (see
[DATABASE.md](DATABASE.md#costs-database-costsdb)).

- **No price, no `cost`.** A model without an entry in `model-pricing.json` or with a
  dynamic router price (`-1`, OpenRouter Auto) gets none, and OpenClaw counts its calls
  as "missing cost" rather than $0. The Costs page lists them, by model.
- **Free models** (all-zero price) are written with $0.000001 per 1M tokens for every
  rate: OpenClaw treats an all-zero `cost` as no price and would count every call as
  unpriced. A billion tokens come to $0.001.
- **Unknown cache rate.** An entry without `cacheRead` falls back to the input rate
  (cached tokens priced as if the cache gave no discount); one without `cacheWrite` to
  1.25 × the input rate — vendors that bill cache writes apart charge more than input
  (Anthropic's five-minute cache: 1.25×), and the ones that report no cache writes never
  use it. These fallbacks avoid treating an unknown cache rate as free, but can differ
  from what a vendor bills. `refresh:pricing` writes published OpenRouter cache rates;
  the file currently has cache-read rates for 107 models and cache-write rates for 44 of
  184 entries. Direct vendors are filled by hand from their pricing page.
- **Time-of-day prices.** DeepSeek bills half its rates off-peak (peak 01:00–04:00 and
  06:00–10:00 UTC, Monday–Friday). `PRICE_SCHEDULES` in `lib/model-pricing.ts` holds
  that schedule; `priceAt()` writes the rate of the moment, and
  `lib/price-schedule-sync.ts` starts once the background startup provider sync
  settles and checks at most every
  minute — and exactly at a change due within the minute — whether the bands in force
  differ from the ones last written, and runs a full sync when they do; a sync that
  missed an agent is retried every 5 minutes, at most 3 times for one band — an agent busy
  with an update or recreate writes the prices itself when it finishes, and one in an edit, a
  restore or a subscription sign-in gets a fleet sync once that ends; the
  bands count as written after any sync, since a sync that misses one agent writes all the
  others — and a new change is written at once, whatever retry was pending. A check rather than one timer to the next
  change: a timer fires late after the machine sleeps, a check a minute after it wakes
  (simulated: asleep 01:05–05:00 UTC across the 04:00 change → synced at 05:00). OpenClaw keeps the cost it recorded at call
  time, so a later change of rate does not reprice a call (verified with a real call,
  priced off-peak and read again after the switch to peak). Chinese public holidays,
  which DeepSeek bills off-peak all day, are priced as peak — a small overestimate.
  Where the band is visible: the Costs page header (a pill with the time of the next
  change), the agent panel's COSTS section (Rates now), and the Gateway page — a
  band-priced model's row carries a PEAK / OFF-PEAK chip next to its price, and that price
  is the rate in force now (off-peak it shows half the list price), refreshed just after
  each change while the page stays open (`nextPriceChangeMs`).
- **Calls made before a model had a price** are priced by OpenClaw when read, at the
  rate in force then; OpenClaw reindexes its transcripts after a price change, which is
  why a read can briefly answer `cacheStatus: refreshing`.

### Model ID Convention

Inside `models.providers.rev4a.models`, model IDs are stored **without** the
`rev4a/` prefix:

```json
{
  "models": {
    "providers": {
      "rev4a": {
        "baseUrl": "http://host.docker.internal:3740/api/provider/v1",
        "api": "openai-completions",
        "apiKey": "***",
        "auth": "api-key",
        "models": [
          { "id": "deepseek/deepseek-flash", "name": "DeepSeek Flash" },
          { "id": "deepseek/deepseek-v4-pro", "name": "DeepSeek V4 Pro" }
        ]
      }
    }
  }
}
```

OpenClaw automatically prefixes model IDs with the provider name at runtime,
producing `rev4a/deepseek/deepseek-flash`. The `mode` field is **not** set —
OpenClaw defaults to merging config models with auto-discovered models.

### Model Catalogue

The model catalogue lives in [`models.config.json`](../../models.config.json) at the project root.
This file is **tracked in the repository** and serves as the default model configuration
for anyone cloning the project. It defines all known models across all providers:

```json
{
  "models": [
    { "id": "openai/gpt-5.6-sol", "name": "GPT-5.6 Sol", "provider": "openai", "enabled": true },
    { "id": "openai/gpt-5.6-terra", "name": "GPT-5.6 Terra", "provider": "openai", "enabled": true },
    { "id": "openai/gpt-5.6-luna", "name": "GPT-5.6 Luna", "provider": "openai", "enabled": true },
    { "id": "openai/gpt-5.5", "name": "GPT-5.5", "provider": "openai", "enabled": true },
    { "id": "openai/gpt-5.4", "name": "GPT-5.4", "provider": "openai", "enabled": true },
    { "id": "openai/gpt-5.4-mini", "name": "GPT-5.4 Mini", "provider": "openai", "enabled": true },
    { "id": "anthropic/claude-fable-5", "name": "Claude Fable 5", "provider": "anthropic", "enabled": false },
    { "id": "anthropic/claude-opus-5", "name": "Claude Opus 5", "provider": "anthropic", "enabled": false },
    { "id": "anthropic/claude-sonnet-5", "name": "Claude Sonnet 5", "provider": "anthropic", "enabled": false },
    { "id": "groq/llama-3.3-70b-versatile", "name": "Llama 3.3 70B (Groq)", "provider": "groq", "enabled": false },
    { "id": "kimi/kimi-k3", "name": "Kimi K3", "provider": "kimi", "enabled": true },
    { "id": "glm/glm-5.2", "name": "GLM-5.2", "provider": "glm", "enabled": false },
    { "id": "qwen/qwen3.7-plus", "name": "Qwen 3.7 Plus", "provider": "qwen", "enabled": true }
  ]
}
```

Only enabled models for providers with a configured API key are synced to agent
containers.

Provider display names come from `lib/provider-labels.ts`: the Gateway's cards and the
details modal read the same map, so a provider is never called two things in one page.

### Model details (the details modal)

The Gateway model row has a **⋯ Details** button opening `ModelDetailsModal`
(`app/gateway/ModelDetailsModal.tsx`), fed by `GET /api/models/details?id=`. Three
sources, each one labelled in the modal:

| Source | File | Nature |
|---|---|---|
| Identity, enabled, modality, deprecation | `models.config.json` | curated by hand |
| Price | `model-pricing.json` | refreshed for `openrouter/*`, hand for direct vendors |
| Description, specs, benchmarks | `model-details.json` | **generated**, never hand-edited |

For a scheduled vendor, the modal labels the static rate as a list price; the Gateway
row shows the rate in force and its peak/off-peak band.

`npm run refresh:pricing` (script `scripts/refresh-model-pricing.mjs`) fetches the
OpenRouter catalogue once and writes both the prices and `model-details.json`:
description, release date (`created`), context and the provider's own limit, max output,
tokenizer, instruct type, knowledge cutoff, Hugging Face id, reasoning (mandatory, default
and supported efforts), supported parameters, and the benchmarks OpenRouter publishes
(design arenas with elo/rank/win-rate, Artificial Analysis indices).

**Size and architecture** come from a second source: for every entry with a
`hugging_face_id` the script asks the Hugging Face API (`safetensors.total` and the
per-dtype breakdown, the task, the languages, downloads and likes) **and the model's
`config.json`** — the API's summary config is reduced, the raw file is what carries the
architecture. That covers the **open-weight** models (DeepSeek, GLM, Kimi, Qwen, Llama,
StepFun…); a closed model has no card, so it gets no `params` and no `hf` block, and the
modal hides those rows rather than estimating. `--no-hf` skips the lookups.

Stored per model in an `hf` object: the architecture class and type, the mixture of
experts (`experts`, per token, shared), layers, hidden size, attention heads (and KV
heads, since MQA/GQA change what serving costs), vocabulary, the model's own max context,
whether it has a **vision encoder** (multimodal models nest their language model under
`text_config` and the encoder under `vision_config`), the precision (`fp8`,
`compressed-tensors`…) and the weight mix by dtype, the task, the languages and the
popularity. For a mixture-of-experts model the card's number is the **total**; an *active*
count is a derivation, so the modal shows the facts (experts, per token) and the curated
`info.params` free text can add the vendor's own "355B total, ~32B active". A direct entry is
matched through the vendor alias map (`glm` → `z-ai`, `kimi` → `moonshotai`) for the data
only — **its price stays the vendor's own**, and the modal says which is which.

Anything OpenRouter does not publish is curated in the catalogue as an optional `info`
block, and every number there carries its source:

```json
"info": {
  "params": "~1.8T MoE (active ~40B)",
  "docUrl": "https://docs.z.ai/guides/vlm/glm-5.3-flash",
  "knowledgeCutoff": "2026-03",
  "benchmarks": [ { "name": "SWE-bench Verified", "value": 78.4, "source": "https://…", "asOf": "2026-08-26" } ],
  "notes": "Native multimodal; 3x the coding-plan quota."
}
```

No generated field ever replaces a curated one silently: prices are separate files, and the
modal shows the generated part's date (`asOf`).

### Curating an `info` block

Nothing here is estimated, and every number carries its source and date. The workflow has
three steps, one command each:

```bash
npm run info:suggest -- <model id> …   # candidate facts from the model card (read-only)
# the maintainer, or a worker agent asked to follow the same contract, proposes the block
npm run info:verify  -- proposals.json   # the gate: refuses what the card does not support
```

- `scripts/model-info-suggest.mjs` prints the card's size sentences, its benchmark tables
  (headers included) and its doc links, so the reading is a lookup rather than a hunt.
- `scripts/model-info-verify.mjs` checks a proposal against the card: `evidence` present,
  every number in `params` in the card text, every benchmark value in a row named after it
  **under the column that names this model** (never a sibling variant), and `docUrl` when
  asked with `--check-links`. It exits non-zero on a rejected proposal.
- The proposal contract is what makes this safe: one JSON object per model with an
  `evidence` entry per field, the verbatim line, the column used and the card's own date.
  A worker that skips the evidence — or takes a value from a variant's column — is caught
  here, not in the catalogue. Benchmarks that a card states only for a sibling
  (`-Max`, `-Base`, `-HighSpeed`) are dropped.

---

## Per-agent model assignment

Lives in the agent detail panel, not on this page. `app/agents/ModelSection.tsx`
reads `GET /api/agents/[id]/model` for the current primary and fallbacks, and the
enabled catalogue from `GET /api/models`, which returns only models whose provider
has a configured API key in `<REV4A_DATA_DIR>/data/provider-keys.json`. Note this page does
**not** apply that filter — `GET /api/gateway/provider` returns the whole catalogue
so you can add a key and enable its models in one pass. The filter is applied by
`/api/models` and by the sync.

Saving calls `PUT /api/gateway/agent`, which writes the container's
`openclaw.json`:

- `agents.defaults.model`, and the entry in `agents.list` whose `id` is `main` —
  found by id, not by position, and skipped entirely if no such entry exists. The
  primary is stored as `rev4a/<provider>/<model>`
- `fallbacks` omitted and `fallbacks: []` are different requests: omitted leaves the
  container's existing list untouched, `[]` clears it. The Model panel is the only
  UI that sets them; the create wizard does not
- Rev4a streams the new config into a unique temporary file beside
  `openclaw.json`. It checks the byte count and applies the target's mode before
  renaming the temporary file over it. It reads back the saved model and fallbacks
  while still holding the config lock
- **no restart** — `agents` is in OpenClaw's hot-reload column, so the write
  applies on the agent's next turn. Current OpenClaw reads the configuration per
  message; the Control UI picks the change up at once.

The agent list shows each agent's current model as a chip, fed by
`GET /api/agents/models-summary`. The red states are split by remedy, because they
look alike and need different actions:

- `NOT IN CATALOGUE` — the id is gone from the catalogue: pick another model;
- `NOT ENABLED` — it exists but is not offered, and the proxy refuses it: pick another model;
- `OUT OF SYNC` — the gateway offers the agent's primary, but this container's synced
  copy does not have it: run Sync All.

Amber `DEPRECATED` marks a working model on a retired name. All of these describe the
primary model; a neutral `NO FALLBACK` is the one chip about the fallback list, shown
when it is empty. Every agent gets them, stopped ones included (read from the volume
with `docker cp`). The agent's Model panel repeats the red and amber distinction in
its warning.

---

## Subscription models and proxy models

An agent's primary is either a **proxy model** (`rev4a/<provider>/<model>`, served by the Rev4a provider proxy from the catalogue on the Gateway page) or a **subscription model** (a bare `openai/<id>`, served by the ChatGPT (Codex) account the agent is signed in to, or a bare `anthropic/<id>`, served through Claude Code by the operator's Claude plan — Experimental; see the Subscriptions page and [ARCHITECTURE.md](../ARCHITECTURE.md)). A primary can therefore be a bare `openai/<id>` subscription model. The agents list shows it as "<id> · ChatGPT" (or "<id> · Claude") (some ids are also proxy models, which keep their plain name), with no chip of its own, and with the `NO FALLBACK` warning when it has no fallback (it goes silent at the usage limit). The `subscription:` mark of the save and its checks are in [API-REFERENCE.md](API-REFERENCE.md); a save with no `fallbacks` keeps stored bare `openai/<id>` refs unchanged. Subscription models are not in the catalogue and are not synced: the sync writes `models.providers.rev4a` only and never touches `agents.defaults.model`. The catalogue also has ids that start with `openai/` (reached through OpenRouter); those are stored as `rev4a/openai/<id>`, and the `rev4a/` prefix is what tells the two apart. `PUT /api/gateway/agent` takes `subscription:openai/<id>` or `subscription:anthropic/<id>` for the subscription kind (the Claude one only when the agent's Claude state is connected); the panel marks a bare `openai/<id>` only when `<id>` uses the characters `A-Za-z0-9._-`, and any other id (for example a legacy `openai/gpt-4o:free`) is saved as `rev4a/...` as before. The agent panel's MODEL section offers both kinds in every picker, the primary and each fallback, as groups: "Rev4a proxy" (the catalogue), "ChatGPT subscription" and "Claude subscription" (the models each account offers, shown only when the agent is connected to it). Any combination is allowed: a subscription primary with proxy fallbacks, a proxy primary with a subscription fallback, several of each. When an agent has no primary or fallbacks, connecting a subscription on the Subscriptions page sets its first model from that account.

**Safety net.** When the operator picks a subscription model as primary while the fallback list is empty, the panel pre-fills the previous primary as the first fallback before saving (with the note "Used when the ChatGPT subscription reaches its usage limit", or "Used when the Claude subscription reaches its usage limit." when the chosen primary is a Claude model); the operator can remove it. So an agent that uses a subscription model normally has its previous proxy model as `fallbacks[0]`: if the subscription's usage limit is reached, OpenClaw falls back to it by itself and the call goes through the proxy (and is metered there). Choosing a Rev4a model as primary in the agent panel replaces a subscription primary; that is an explicit choice, and the agent stays connected. Disconnecting on the Subscriptions page puts the agent back on its own model first.

On Disconnect, Rev4a reads the config under the per-agent config lock and writes the defaults model, the
replacement `agents.list` when `main` changes, and the Claude route removal when needed in
one `openclaw config patch --stdin`. A single config read-back decides whether the changes applied,
even after an exec timeout. The sign-out runs after verification. If the config already needs no
changes, Rev4a goes straight to sign-out.

## API Endpoints

### `PUT /api/gateway/provider`

Enables or disables a single model in the catalogue, then syncs every agent.
Only writes `models.providers.rev4a` — does NOT touch model references.

**Body:** `{ "modelId": "deepseek/deepseek-flash", "enabled": true }` — both
required. Missing either returns `400`; an unknown `modelId` returns `404`.
If the model disappears from the catalogue before the save, the route returns `409` and skips sync.
If Docker cannot be reached the toggle is refused with `503` and nothing is saved.

**Response:** `status` reports the toggle, saved before the sync runs; `sync`
reports whether every agent received it. An optional `warning` names the damaged
overrides file that was set aside. The page shows the warning on the model row
and refreshes the provider list so every switch reflects the saved settings.
```json
{
  "status": "ok",
  "modelId": "deepseek/deepseek-flash",
  "enabled": false,
  "provider": "deepseek",
  "sync": { "ok": true, "activeModels": 2, "total": 2,
            "synced": ["agent_2a3c3a07", "agent_9253eee3"], "stopped": [], "failed": [],
            "summary": "Synced 2 of 2 agent(s)." }
}
```

The sync can have different outcomes.

- **Docker unreachable** — refused before anything is written: `503`, nothing saved,
  the switch keeps its previous setting.
- **An agent under a cold backup** is skipped: writing its config while tar reads the
  volume would put a half-changed file in the archive. It is listed in `sync.failed`
  with the reason; the next sync catches it up.
- **Some containers fail once Docker answers** — the toggle stands and `sync.failed`
  lists them; the page shows it in amber, and an agent whose primary is affected shows
  `OUT OF SYNC`. Rolling
  the override back would not restore consistency, because the containers that did
  receive the change would keep it.

Full shape in
[API-REFERENCE.md](API-REFERENCE.md).

### `PUT /api/gateway/agent`

Updates the primary model and fallbacks of a single agent container.

**Body:**
```json
{
  "containerName": "openclaw-atlas",
  "model": "deepseek/deepseek-flash",
  "fallbacks": ["deepseek/deepseek-v4-pro"]
}
```

Omit `fallbacks` to keep the container's current list; send `[]` to clear it.

**Response:** what was written, prefixed.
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

Full semantics in [API-REFERENCE.md](API-REFERENCE.md).

### `GET /api/gateway/provider`

Returns current provider configuration state.

Add `?summary=1` for a cheap variant — `{ provider, label, configured }` only,
skipping the live-pricing fetch. Used by the agents page, which needs nothing
more than "is any provider configured" and shouldn't block on a network call to
OpenRouter to find out.

**Response:**
```json
{
  "providers": [
    {
      "provider": "deepseek",
      "label": "DeepSeek",
      "configured": true,
      "baseUrl": "https://api.deepseek.com",
      "models": [
        {
          "id": "deepseek/deepseek-flash",
          "name": "DeepSeek Flash",
          "enabled": true,
          "pricing": { "input": 0.05, "output": 0.10 },
          "pricingLive": true,
          "modality": "text->text"
        }
      ]
    }
  ]
}
```

`pricing` is USD per 1M tokens. `-1 / -1` means the model routes dynamically
(OpenRouter Auto) — the UI renders "Dynamic" and shows "varies" for
capabilities rather than concrete icons.

#### Live pricing

`model-pricing.json` is maintained by hand and drifts — 16 of 79 OpenRouter
entries were wrong when this was added, one understating the real cost ~8x.
`lib/openrouter-pricing.ts` overlays the live catalogue on top of it and sets
`pricingLive: true` on the models it covers, which the UI marks with a `LIVE`
pill.

- Endpoint: `GET https://openrouter.ai/api/v1/models` — public, no API key,
  CDN-cached, never billed.
- Scope: **only** models whose provider is `openrouter`. The same model sold
  direct (openai, anthropic, google…) has different rates, so applying
  OpenRouter's price there would show the wrong vendor's number.
- Cache mirrors what the endpoint itself declares: `max-age=300` for
  freshness, `stale-if-error=3600` as the upper bound past which a stale
  entry is dropped in favour of the static file. Failures back off for a
  minute instead of retrying on every request.
- Skipped entirely when OpenRouter isn't configured, so callers that only
  read `configured` (the agents page) don't wait on a network round trip.
- `modality` is **not** taken from upstream. `sync.ts` provisions agent
  containers from the curated `models.config.json` value, so a different
  capability set in the UI would advertise inputs the container never
  accepted. (`moonshotai/kimi-k3` currently differs: `text+image` curated
  vs `text+image+video` upstream.)

---

## Config Page (`/config`)

A companion page at `/config` that allows editing environment variables and
triggering a server restart.

### `PUT /api/config/env`

Update environment variables on the VPS host.

**Body:** `{ "env": { "REV4A_PASSWORD": "newpass", ... } }`

**Response:** `{ "status": "ok", "updated": ["REV4A_PASSWORD"] }`

### `POST /api/config/restart`

Restart all Rev4a services after answering (1.29.0). The shared helper detects this process in
`system.slice/rev4a.service` with `INVOCATION_ID`, then reloads and restarts the system unit
(direct `systemctl` as root, `sudo -n` otherwise). A refused restart falls back to the restart
flag when `REV4A_SUPERVISED=1`. Other supervised installs use the flag directly; a user
systemd unit alone does not qualify. Direct `next dev` returns 409, "Restart Rev4a by hand to apply".

**Response:** `{ "status": "ok", "restarting": true, "mode": "systemd" | "supervisor" }`.
The wizard uses this authenticated endpoint at Finish; Setup restart retains its `.env` password check.

---

## Key Design Decisions

1. **No `mode: 'replace'`** — The `mode` field is not written to the provider
   config. OpenClaw uses its default merge behavior, combining config models with
   auto-discovered models from the provider API.

2. **Model IDs without `rev4a/` prefix in config** — Inside
   `models.providers.rev4a.models`, model IDs do NOT include the `rev4a/`
   prefix. OpenClaw adds it automatically at runtime.

3. **Provider keys in `<REV4A_DATA_DIR>/data/provider-keys.json`** — The Gateway
   page manages the stored keys and rotates the Gateway key.

4. **No gateway restart after model sync** — The sync module writes `models.providers`
   to the file directly without restarting the gateway.

   The model `input` list follows each agent's OpenClaw version
   (`lib/agent-versions.json`, resolved by `containerVersion()`): every listed version accepts
   `text | image | audio | video`, an older release may accept less, and one unknown
   value makes it discard the whole generated catalogue
   (`model catalog load issue`). That is why a version that is no longer supported stays in the
   table, under `retired`.

5. **The image seeds openclaw.json** — The entrypoint resolves the auth token and
   starts the gateway with `--allow-unconfigured`. The create route
   (`POST /api/agents/create`) writes Control UI, system rules, shared skills, model and
   provider settings in one write after the gateway is ready.
   Before the gateway starts, the entrypoint runs `openclaw doctor --fix --non-interactive`
   when `/root/.openclaw/.rev4a-doctor-version` is missing or differs from the running
   version. New volumes inherit the defaults and run doctor on first boot to initialize
   per-agent state. Volumes from Rev4a 1.38.0 or earlier also run it once on their first
   boot with the new image. A successful run records the version in the new marker and
   in `.last-version` for older images. The entrypoint then fills in any missing image
   defaults. It includes the legacy heartbeat default only when
   `/opt/rev4a-image/heartbeat-config` records that OpenClaw accepted it at build time.
   See [REV4A.md](../REV4A.md#agent-templates).

6. **Model setup after gateway readiness** — Create waits for the gateway to finish
   starting, then writes the Control UI origin policy (`gateway.controlUi`), the rules hook,
   the shared skills directory, the model and the provider block in one file write, so it
   normally starts no `openclaw config patch` (each is a full CLI start, slow on a busy host). The
   runtime config pass after create, recreate, update or edit checks the saved
   policy, rules delivery config and shared skills directory before patching. The rules step
   accepts the bootstrap hook or Rev4a's enabled `agent-guidance` entry. Rev4a verifies the
   plugin load and switches carriers in the background. When a patch times out, the
   file is read again, and a setting that is there counts as applied. The other timed-out
   runtime config steps are retried in the background once the Gateway is ready.
   Retries wait for active lifecycle jobs, including update verification, for
   up to 10 minutes of busy waiting. Success requires a config read that confirms
   all three settings. Otherwise the logs identify the last known missing settings
   or report that readiness or lifecycle ownership prevented the retry.
   A create with a model writes its primary and fallbacks.
   A create with `noModel: true` leaves `agents.defaults.model` absent. When the
   shared Rev4a key exists, the same write carries the provider block from
   `rev4aProviderBlock()`. `patchRev4aProvider()` (`openclaw config patch --stdin`) runs at create
   only when that write did not carry the block, and after recreate, update, edit and restore; a
   timeout there is a failure only if the block is not in the file after five reads, 2 seconds apart. Both build
   the block while they hold the agent's config lock, so they never replace a newer key or catalogue. If the key
   is unavailable during create, a successful sync after the key becomes
   available writes the block.
   Rev4a's config patch callers use `gatewayCliArgv` to read the current Gateway token inside
   the container, so provider sync and subscription patches work after an Agents token rotation.
   Nothing is restarted: the Gateway watches `openclaw.json` and reloads it by itself, and
   `gateway.controlUi` is hot-applied (`openclaw gateway restart` does nothing inside a
   container, so the route no longer runs it). The Gateway sync (`PUT /api/gateway/provider`)
   never touches model references — only `models.providers` is synced.

   From image build 7209169 (OpenClaw 2026.12.3), the entrypoint's default check and
   `rev4a-gateway-auth` share a reader for the saved `openclaw.json`. It tries
   strict JSON first and uses OpenClaw's own JSON5 parser if that fails. Gateway
   auth still uses `--token` when the saved config sets its own auth or is
   unreadable. A readable JSON5 config without its own auth can use
   `OPENCLAW_GATEWAY_TOKEN`.

   Subscription setup reads the catalogue of the account connected to the target
   agent (`GET /api/subscriptions/models?provider=<id>&agentId=<id>`). Scoped and
   provider-wide requests share the account read. The list is fresh for 10 minutes
   and can be served under 60 minutes old while a request refreshes it in the background.
   The response carries the list's `readAt` in epoch milliseconds, or null when no
   models contributed. An empty list stays pending and is tried again on the next poll.
   The setup sends `onlyIfUnset: true` when saving so a primary selected in another session wins.
   `PUT /api/gateway/agent` verifies the agent's sign-in for the requested
   provider. The setup dialog and the Subscriptions page pick from the agent's own catalogue, since the
   save route does not verify that the account offers the exact model.

---

## Subscription runtimes (`anthropic/*` → Claude Code)

A Claude (Pro/Max) plan is used through **Claude Code** installed inside the agent, not through an
API key and not through the Rev4a proxy. OpenClaw only routes `anthropic/*` models to it when the
agent's configuration says so, and that rule is the one runtime key the subscription writes next to
the model refs:

```json
{ "agents": { "defaults": { "models": { "anthropic/*": { "agentRuntime": { "id": "claude-cli" } } } } } }
```

`POST /api/subscriptions/anthropic/login/code` writes it with `openclaw config patch --stdin` after
Claude Code reports a `claude.ai` sign-in, and reads the config back before continuing with
sandbox settings, lean tools and the context cap. Disconnect removes exactly that key: `{ "agents": { "defaults": { "models": { "anthropic/*": null } } } }`, or
`{ "agents": { "defaults": { "models": null } } }` when `anthropic/*` is the only key, so no empty
`"models": {}` is left behind. Other model keys are never touched. Rev4a does not use OpenClaw's
`models auth login --provider anthropic`: that method is offline-only and refused while the Gateway
runs.

The rule matters only for the bare subscription references: a `rev4a/anthropic/<id>` model goes
through the Rev4a proxy as before, exactly like `openai/<id>` vs `rev4a/openai/<id>`. Removing the
rule and reverting the model refs share one patch before Claude Code signs out. A full status read
before the patch supplies its inputs, a config-only read checks the patch, and a final status read
confirms sign-out. The Claude Code binary stays in `/root/.local/bin`, in the agent's data volume, for
the next connect.

**Updated Anthropic terms (BUG-23).** A Claude plan can be signed in and routed correctly while
Anthropic blocks every answer pending acceptance of updated terms. Connect reports success after
the config steps and starts the fixed Haiku probe in the background. First-model setup joins that
account's running probe through the terms endpoint and allows 75 seconds for its answer.
Usage reads quotas with the local, zero-token `claude -p /usage` command. Quotas are fresh for three minutes per account. A good reading under 30 minutes old
can answer while a request refreshes it in the background or during a three-minute failure
cooldown. Terms answers live in a separate in-memory register. Rev4a probes with Haiku on the
first read after server start,
every 30 minutes after a "not required" answer, and at most once per 60 s while a notice is
pending. Ordinary reads wait three minutes after a failed probe. A failed `/usage` read also
uses the shared Haiku probe for quotas. A forced quota refresh uses only probes started after
the request. Ordinary reads with usable quotas answer while a terms check runs. **Check again**
sends `terms=1`, which joins any in-flight probe and can start a new one every 10 s per account.
The register supplies `code: "terms-required"` while the notice is pending. An inconclusive
explicit check returns a check error and leaves the prior notice visible.
A terms notice adds `termsRequired: true` to the connected job view. A probe failure leaves the
sign-in connected.
The dialog and Subscriptions usage block offer **Open claude.ai** and **Check again** for that account;
opening the site starts checks every 15 seconds while the dashboard tab is visible, for at most
5 minutes. The agent's MODEL line warns too, using its existing 60-second usage poll.
Rev4a does not accept terms for the user or automate the interactive notice, because Anthropic's
Consumer Terms §3.7 forbid automated access and Claude Code requires Anthropic's own account flow.
The operator signs in with the affected account at claude.ai and accepts there.

**Lean tools on Claude runs (FEAT-27.1).** On `claude-cli` turns OpenClaw sends every tool definition on every turn (measured 78.0k prompt tokens for a fresh Sonnet session answering "OK", 61.7k with the list below); Codex and embedded runtimes already defer tools. Rev4a therefore writes a default list of switched-off tools into `tools.byProvider.anthropic.deny` of `/root/.openclaw/openclaw.json`; it affects only runs whose provider is `anthropic` (the Claude plan), never other models. The list (`CLAUDE_LEAN_TOOLS_DENY` in `lib/claude-lean-tools.ts`): devices and screens an agent container does not have (`computer, mobile_ui, nodes, node_inference, presence, screen, talk_voice`), OpenClaw UI pieces (`canvas, theme, dashboard, portal, terminal, show_widget`), duplicates of Claude Code's own file tools (`file_fetch, file_write, dir_fetch, dir_list`), Codex-only goal and plugin features (`create_goal, get_goal, update_goal, intent, codex_plugins`), and meeting transcripts plus the OpenClaw setup helper (`transcripts, openclaw`). Everything else stays on on purpose (exec/process/fs, message, automations/cron, sessions/subagents/agents, web, memory, browser, pdf, tts, image tools, progress_card, skill_workshop, gateway, secrets, conversations). It is written **only when the key is absent**: any existing value, even `[]`, is an operator's or agent's choice and is never touched (`decideLeanTools` is the pure decision; a `tools` shape it does not understand counts as present). Connect runs it right after the IS_SANDBOX step (`ensureLeanClaudeTools`, one hold of the config lock for read, patch and read-back, 150 s patch timeout, the read-back decides); a failure only logs a warning. Agents connected earlier get it once at dashboard startup from `instrumentation.ts` (`repairLeanClaudeToolsAtStartup`: running agents only, one at a time, not awaited; it runs in the Next.js server because the config lock lives there, not in the daemon). An agent stopped during that pass gets the default at a later dashboard start while running, or at Claude connect; starting the agent alone does not run this repair. The agent may switch a tool on (and off again) itself: its Rev4a rules (`rev4a-rules/AGENTS.md`) name this list as the one part of the config it may change, and a patch takes effect from its next turn with no restart. Disconnect leaves the list in place (it applies only to anthropic runs). To remove it: the agent, or `openclaw config patch` with `deny` set to `[]`; older Rev4a versions ignore the key and OpenClaw keeps honouring it.

**OpenClaw config defaults (FEAT-37b).** Rev4a applies missing OpenClaw tool settings once per agent, regardless of model
provider. Add new tool defaults to the single list in `lib/openclaw-defaults.ts`. Each row has a stable `id`, a
config `path` (array of keys), a JSON `value` (no nulls, which a merge patch interprets as deletion), and a `why`.
Optional `openclaw: { since, until }` bounds are inclusive and exclusive, respectively. Optional `when(config)`
guards the write. Rev4a uses the container's `org.opencontainers.image.version` label and logs skips on unknown or
out-of-range versions without recording those rows. The label must be a whole OpenClaw version (`2026.12.3`, optionally
`-N`); a label with other text around it (`ThirdParty/2026.12.3`, `2026.9.3-beta.1`) counts as unknown (`labelVersion`). The image entrypoint still owns image defaults such as DuckDuckGo,
compaction, pruning and heartbeat. Claude lean tools, the Claude context cap and Create wizard resource prefills are separate.

Rev4a keeps existing values. A non-object parent or an `$include` along the path makes the row opaque: another file
may provide the value, so Rev4a neither writes nor records it and logs it with the version skips. Hand-edited JSON5 is
skipped, not rewritten. Under the per-container config
lock, Rev4a inspects the container once for its immutable id and OpenClaw version label, and every later command
targets that id: a container recreated under the same name is judged by its own version and is never patched by a check
that inspected the old one (that check fails; only the dashboard startup pass retries it). The Gateway readiness
wait, Create and the config lock still use the container name. It reads the config and marker together in one exec (raw
framing; the config limit is 1 MiB as for a plain `cat`, and the read-back allows what the patch adds; each file is opened
once and at most its limit plus one byte is read, and a FIFO, directory or device fails the read; the marker is capped at 32 KiB, and a marker that would grow past it keeps only the rows
still declared), sends at most one merged patch for missing rows, and verifies patched keys by reading back from disk. Rows already present and rows confirmed by read-back are recorded in
`/root/.rev4a/openclaw-defaults.json`, an atomically replaced mode-0600 file in the agent volume. A recorded row is
never re-added, even if the config key is deleted. Only a missing marker reads as empty: restoring
an old backup without it gives missing, applicable rows their one-time defaults again. An unreadable or oversized marker,
or one that is not a JSON object with an `applied` object (empty, truncated, another shape), fails the check with no patch
and no marker write, since it may hold an opt-out; Create then leaves the defaults to the next check. Entries with an
invalid id are dropped when the marker is read; a recorded id with an odd timestamp stays recorded and its timestamp is
replaced by `unknown`. Config and marker are two
files, not one transaction: if the marker cannot be saved after a patch, Rev4a logs that the row was applied but not
recorded, and the next check records it if the value is still there (a key deleted before that check gets the default
once more). Row ids must be unique and paths disjoint (no path inside another); a test enforces it. Warnings omit config text.

- Create puts all applicable defaults in its single config write and records them in the marker right after it, under
  the same lock (best-effort: if that fails, the post-create runtime hook records what it still finds).
- Recreate, update and edit while running queue the `applyRuntimeConfig` follow-up; Start and Restart queue it
  directly. It polls the busy claim every 15 seconds and stops retrying ten minutes after it started, wall clock: the
  Gateway wait (up to 120 seconds, repeated if a new claim appears) and the config lock wait count too, but the limit is
  checked between attempts, so a Gateway wait or check already started when it passes still runs to its end. It rechecks for claims
  just before patching. One wait runs per container: a Start, a Restart or a runtime follow-up that lands while it waits
  joins it (and gets one shared fresh attempt if that wait ends without checking: Gateway never ready, or busy too long); one that lands once its check has started (queued for or holding the config lock) gets one follow-up check after
  it, shared by every such caller. A Start or Restart that answers 200 does not mean the default was delivered; failures, including a
  Gateway that never gets ready, only log a warning. Claims use the AGENT_ID label; the readiness wait and the
  config lock use the container name, which can differ on legacy agents; the check itself runs on the inspected id.
- Dashboard startup queues a background pass over running agents, two at a time (on a test machine, 25 simulated agents whose
  patch takes 3 seconds, like the real CLI, finished in 47 seconds; a real fleet was not timed). Ten minutes after the first pass finishes it checks once more
  the agents that were busy or whose check failed, named in the log line; an invalid config or marker, an
  unsupported version or an opaque row is not retried there (the next Start, Restart, recreate or dashboard start checks
  again). If Docker cannot list the agents at startup, one full pass runs ten minutes later. Stopped agents get new
  defaults when they start from Rev4a.

The first row is `browser.noSandbox: true` (OpenClaw `2026.9.3` or newer). It lets Chromium run as root when installed;
the image does not ship Chromium. Rev4a skips the write when OpenClaw's plugin policy keeps the Browser plugin from
loading (`plugins.enabled: false`, `browser` in `plugins.deny`, a non-empty `plugins.allow` without `browser`, or
`plugins.entries.browser.enabled: false`), since the change could restart the Gateway; an `$include` or a non-object
value on that policy makes the row opaque. With the plugin enabled and hybrid reload the change applies without restarting; with reload off
it waits for a restart. This default disables Chromium's own process sandbox, so the agent container is the isolation
boundary. To opt out, set `browser.noSandbox` to `false`, or delete the key after the row is recorded. Rev4a 1.51.2 and older
ignore the marker and the key, and OpenClaw still honors the config value; 1.52.0 and later read the same marker and
keep a recorded opt-out. Only `false` is an opt-out that every Rev4a
version respects: the unreleased FEAT-37 code on `main` before this change did not read the marker and would add a
deleted key back.

Two more rows (FEAT-38) raise OpenClaw's attachment caps so agents can send build outputs such as an Android APK, both on
OpenClaw `2026.9.9` or newer (the keys are in that version's schema): `agents.defaults.mediaMaxMb: 100` (OpenClaw's
default is 20 MB; channels without their own cap inherit it) and `channels.telegram.mediaMaxMb: 50`, Telegram's Bot API
upload limit, so a bigger file fails at once with a clear error instead of after a 100 MB upload (OpenClaw's own
Telegram default is 100 MB, `TELEGRAM_DEFAULT_MEDIA_MAX_MB`, and the channel cap wins over the global one, so this row
lowers Telegram from 100 to 50). The Telegram row applies only when `channels.telegram` is an object, the agent's own
`agents.defaults.mediaMaxMb` is not below 50 (the channel key would raise it for Telegram) and no `apiRoot` is set on
the channel or an account (a self-hosted Bot API server takes far bigger files); otherwise the row is skipped and not
recorded, and connecting
Telegram from Rev4a (`setTelegramConfig` in `lib/channelManager.ts`) queues `ensureOpenClawDefaultsWhenReady` after the
config lock is released, so the cap arrives without a restart. Changing `mediaMaxMb` restarts the channel runtimes once
(Telegram reconnects in a few seconds). Measured on 2026.12.3: a 56 MB zip reached the dashboard chat with the 100 MB cap
and is downloaded over HTTP, not through the WebSocket. What the caps do not change, both hardcoded in OpenClaw: a file
the user uploads in the dashboard chat travels base64 in a WebSocket frame capped at 25 MiB (about 19 MB of file), and
local files an agent sends must sniff as an image, audio, video, PDF, Office document, archive or plain text, so a raw
`.apk` is always refused (`HostReadMediaTypeError`); the system rules (`rev4a-rules/AGENTS.md`, "Sending Files to the
User") tell agents to zip packages and share a link for anything over the caps. Telegram bots also cannot download user
files over 20 MB. The same `agents.defaults.mediaMaxMb` also raises the staging limit for files that come in (OpenClaw's
sandbox docs), and channels without their own cap (Mattermost, Nextcloud Talk) accept incoming files up to it, and OpenClaw reads a file it sends fully into memory, so a send near the cap needs that much memory for a
moment: on a 2 GB agent already near its limit a 100 MB send can run out. To opt out, set either key to another value, or delete it after the row is recorded. An agent on an OpenClaw older
than 2026.9.9 keeps 20 MB; the defaults pass logs that once per check as an info line, not a warning.

**Manual compaction (BUG-22).** OpenClaw runs a manual compaction ("Compact" in the Control UI,
`openclaw sessions compact <key>`) of a Claude Code session as a one-shot Claude Code run with
bypassPermissions, and Claude Code refuses that as root unless `IS_SANDBOX=1` is in its environment
(agents run as root in their container; normal turns use a live session and are not affected).
OpenClaw starts Claude Code with `--setting-sources user`, so Rev4a puts the variable in the agent's
`/root/.claude/settings.json` (data volume), whose `env` object Claude Code applies at every start:
`{ "env": { "IS_SANDBOX": "1" } }`. `lib/claude-sandbox-env.js` owns it: `ensureSandboxEnv` merges the
key into the file and never overwrites it (other keys and other `env` variables are kept; a file that is
not a JSON object, or whose `env` is not an object, is left alone), and one fixed `node -e` script
writes it atomically, keeping the file's mode (a new file is 0600). The pure helper and the script share one literal ES2019 source (`ENSURE_SANDBOX_ENV_SRC`); the script binds it to a fixed name so production bundling cannot rename the function it calls. Connect runs it right after the
route is written and a failure only logs a warning (the agent is still connected; only manual
compaction would fail). Agents connected before that get the same step from the daemon: one pass, 45 s
after start and then every 10 min, reads each running agent's `openclaw.json` and, where `anthropic/*`
routes through Claude Code, runs the script once per container per daemon process (a failed exec is
retried on the next pass; it logs `[claude] IS_SANDBOX=1 set in <container>'s Claude Code settings`
when it writes, and once per container when it keeps failing). It does not depend on `costs.db`. Disconnect leaves the key in place: it is harmless
without the route. No restart is needed.

---

## Maintaining the model catalogue

Follow `skills/rev4a-models-update/SKILL.md` in the repository for the update workflow and subscription model checks.

Two files, both tracked in the repo, both maintained by hand:

| File | Holds |
|---|---|
| `models.config.json` | the catalogue: id, name, provider, `enabled`, `modality`, deprecation flags |
| `model-pricing.json` | price per 1M tokens, keyed by the same ids |

They drift, because upstream catalogues change without telling anyone. Refresh
them on a schedule that suits you, and always before shipping a release.

### Where the truth lives

Use the direct vendor's official models, pricing and deprecation pages for the
API and region the proxy calls. Open each page before recording a figure. Use a
direct vendor's list API to cross-check account availability when a key is
available. OpenRouter publishes its catalogue and rates through its public API.

```bash
# OpenRouter: ids, prices and input modalities for every model, no auth
curl -s https://openrouter.ai/api/v1/models

# DeepSeek: optional cross-check of model names visible to this key
curl -s https://api.deepseek.com/models -H "Authorization: Bearer $DEEPSEEK_KEY"
```

The OpenRouter payload carries `pricing.prompt`, `pricing.completion`,
`pricing.input_cache_read` and `pricing.input_cache_write` (multiply by 1e6 for per-million figures), and
`architecture.input_modalities`, so prices and modalities can be checked in the
same pass. The refresh preserves model ID suffixes such as `:batch`, `:free` and
`:extended` when matching rows, including when it tries alternate version separators.
OpenRouter's top-level rates can reflect the current UTC window. The refresh uses
the peak rate row at the shortest context tier for scheduled models. When the
schedule does not identify a peak, it keeps the bundled price and prints
`time-windowed, review by hand`. [OpenRouter pricing overrides](https://openrouter.ai/docs/guides/overview/models#pricing-overrides)

For direct-provider prices, use the provider's Standard rates at the shortest
published context tier. Record promotion end dates and published cache discounts.
For scheduled pricing such as DeepSeek's, record the **peak** rates, and
the cache-hit rate as `cacheRead` (`cacheWrite` is the input rate for a vendor that
bills a cache miss as ordinary input); the off-peak discount is applied by
`PRICE_SCHEDULES` in `lib/model-pricing.ts`, which is where a schedule change goes.
These prices are what every agent's OpenClaw computes its costs with (see
[Costs](#costs-openclaw-prices-every-call)).

### What to check, in order

1. **Models that no longer exist upstream.** Confirm the withdrawal and flag the
   existing ID. For an existing OpenRouter ID with an empty public endpoints
   response, set `deprecated: true`, preserve its enabled default and list the ID
   for the assignment audit. The empty response leaves account availability and
   formal retirement unverified.
2. **Prices that drifted.** Compare every `openrouter/*` entry against the live
   API; direct providers against their pricing page.
3. **Modalities.** `architecture.input_modalities` is authoritative. Compare the
   *set*, not the string: `text+image` and `image+text` are the same thing, and
   rewriting one into the other produces a diff full of noise.
4. **New models worth carrying.** Check for alternate spellings of the same model
   and confirm the proxy's Chat Completions compatibility. Confirm the exact IDs
   to enable or disable and any default selection or picker-order change with the
   maintainer before editing the catalogue.
5. **Retired names.** Mark them, do not remove them yet.

### The deprecation lifecycle

Upstream sometimes retires a model *name* while keeping it working, redirected to
a successor and billed at the successor's rates.

Handle it in two releases:

```json5
// release N — flag it and preserve its enabled default.
{ "id": "provider/retired-model", "deprecated": true }

// release N+1 or later — disable the default or remove the ID after an assignment audit.
```

The gap between the two releases is what gives anyone using it a chance to move.
Removing in one step turns a warning into an outage.

`deprecated` surfaces in two places: a `DEPRECATED` chip on the agent card, and a
`(deprecated)` tag on the option in the primary and fallback pickers of the
agent's Model panel. The tag rides on the option label, so a native select keeps
showing it once the model is chosen.

There is no field for the successor: the redirect is the provider's, and nothing here
acts on it. Where the successor matters, say so in prose.

Do **not** encode deprecation in `name`. The name is the model's name; the flag
renders itself, and putting it in both produces `DeepSeek V4 Flash (legacy →
Flash) (deprecated)`.

Keep the ID and its enabled default in the first deprecation release. Audit
primaries, fallbacks and job pins before disabling a default or removing an ID
in a later release. An agent whose primary model leaves the catalogue
fails on its next turn, and with an empty fallback list it fails hard. The agent
cards surface this — `NOT IN CATALOGUE` in red — but only after the fact.

### Policy vs availability

See the [default-enabled policy in the model catalogue update skill](../../skills/rev4a-models-update/SKILL.md#decisions-to-confirm-with-the-maintainer) for choosing and reviewing bundled defaults.

`enabled` expresses **what this deployment should offer**, not what exists. Both
DeepSeek direct and OpenRouter carry the DeepSeek models; this deployment uses
the direct provider, so the OpenRouter copies ship disabled.

User toggles live separately in `<data dir>/model-overrides.json` and win over
`enabled`. Saving a toggle at its bundled default removes that override.
Saves write and sync a private (0600) temporary file in the same directory, then rename
it atomically over the overrides file: the data directory must be writable, and a
symlink at the path is replaced by a regular file. A save killed before the rename can
leave a small `model-overrides.json.<pid>.<hex>.tmp` file; nothing reads it, and it can
be deleted.

Each catalogue read checks the file afresh. A missing, empty or whitespace-only
file means there are no overrides. For invalid or unreadable files, each process
logs once when it enters that state and uses its last good copy, or the bundled
defaults if it has no copy. Catalogue reads leave the file alone.

A toggle sets aside invalid JSON and non-object JSON as
`model-overrides.json.corrupt-<time>`, then applies the toggle against the last good
copy this process read (the choices the Gateway page shows), or against the bundled
defaults when it has none; the warning says which. JSON objects retain their boolean model overrides. The backup is a copy of the
damaged file, which stays at its path until the new file is
renamed over it, so a crash at any point leaves it in place and the next start still
reports it. If the file changes between the read and the set-aside, nothing is saved.
If reading, setting aside or writing the file fails, the save returns an error, skips
fleet sync and removes the backup copy it made.

### After editing

- both files must stay valid JSON, and every `enabled` model needs a price entry
- remove pricing rows for ids you removed from the catalogue — orphans accumulate
- read the catalogue only through `lib/model-catalogue.ts`: `loadModelsConfig()` for
  the catalogue with overrides, `loadOfferedModels()` for what the deployment offers,
  `isModelOffered()` to decide whether to serve a request. Nothing else in the app
  reads `models.config.json`; `scripts/refresh-model-pricing.mjs` rewrites it offline,
  and the backup and restore scripts copy it
- if the file cannot be read, the last copy this process read successfully is used;
  with no earlier copy the sync refuses to push. Orphan overrides are pruned only
  when a toggle is saved against a freshly read catalogue

## Spend and loop alarms

The daemon evaluates four alarm rules after each costs pass from the proxy metering (`proxy_usage_hourly`), the vendor balance (`vendor_balance`) and the session copy (`agent_sessions`): a session near its model's context window, a failing retry loop, a day of spend out of proportion, and money leaving a USD provider account outside Rev4a. Alarms only. Rules, thresholds (`REV4A_SPEND_*`), snooze and delivery are in [REV4A.md](../REV4A.md#spend-and-loop-alarms). The proxy leaves a `proxy-metering-gap` marker next to `costs.db` when it pauses its metering (`markMeteringGap` in `lib/proxy-usage.js`), so a gap is never read as zero.

## Automation account adoption on OpenClaw 2026.10.10

Legacy LLM automations using stored inference accounts can report `Automation has no recorded
inference account.` after the evaluated 2026.9.3/2026.9.9 upgrade. The Update confirmation explains
this step; the Crons detail view recognizes that exact latest-run error and opens the native
automation settings. Command automations do not need an inference account.

Model inheritance and account authority are separate. A job can follow the agent model and its
configured fallbacks while retaining its selected account. A compatible fallback uses that account;
changing an interactive default does not authorize another account or billing route.

After a successful 9.x -> 2026.10.10 Update, Rev4a applies the owner-selected migration policy:
exactly one connected ChatGPT/Codex OAuth profile permits best-effort association of affected
cron jobs through native `cron.update` model/profile selection. A second native update restores
the previous model: Default jobs inherit the primary and fallbacks, and explicit models remain
explicit. Existing bindings and native-runtime jobs are skipped. The Agents result records counts
and failures. Before selecting the temporary model, Rev4a durably records the job's original model
(Default/NULL, empty or explicit), temporary pin and account reference in its own DB. An unfinished
record is reconciled before an already-bound job is treated as complete. Lost native responses
therefore remain repairable across passes and restarts; startup and 60-second background retries
restore recorded pins without adopting new jobs. Each repair re-reads the account/model and uses
a fresh `expectedConfigRevision`; operator changes are preserved. Only confirmed restoration marks
the journal finished. Journals are keyed by agent container, update ID and job ID; a rollback
followed by re-upgrade gets a new journal and adopts restored unbound jobs again. OpenClaw
10.10's `captureCronUpdatedInferenceBinding` does not create a new binding for CLI execution.
A lost-response pin on that route is reconciled from the exact journaled temporary model with
a fresh revision, even without a binding; a different bound account or operator model is preserved.
A changed connected-account count does not prevent a recorded pin repair.
Each new Update supersedes all unfinished earlier journals of that agent in the transaction that
claims the update. Adoption runs under that claim. Background repair considers only the latest
update's journal and takes an exclusive lifecycle claim; if another operation (including a cold
backup) owns the agent it skips the pass and retries later. Startup clears stale repair claims
without starting their containers. Superseded journals are never reconciled.
The Agents result counts **associated** only after the saved `inferenceBinding` is verified for
the intended account. Only a route established before mutation by OpenClaw's CLI-runtime resolver
reports **no binding needed (model left/restored)** without a binding and increments
`noBindingNeeded`, preserving Default or the original explicit model. An absent binding and an
unchanged model on other routes do not prove success: the journal remains pending and selection
is retried under a fresh revision. Rejected retries count as failed, never repaired.
No schedule, delivery account or enabled state changes. Zero/multiple accounts
remain unchanged. Read-only metadata checks use `job_json.inferenceBinding` because OpenClaw
removes that field from public cron responses. Mutations always use the supported RPC, with
`expectedConfigRevision`; Rev4a writes only its own journal, never the native OpenClaw DB. The 10.10 package evidence is
`docs/automation/cron-jobs/payloads.md` (Inference account continuity), `docs/cli/cron.md`
(`--clear-model`), `cron-lew_v2Zj.mjs` (account capture), and `job-mutations.worker-fr12aCYD.mjs`
(binding preservation when clearing the model).

When there are zero/multiple accounts or adoption failed:

1. Pause the automation in OpenClaw.
2. On Rev4a's Subscriptions page, find the intended account reference in that agent's connected row.
   Every ChatGPT OAuth profile is listed; choose deliberately when automatic single-account adoption did not apply.
3. In the native automation settings, choose Custom model, enter
   `<provider>/<model>@<profile-id>` with the intended model and account reference, then save.
4. To follow the agent model, choose Default and save again. To retain an explicit override,
   select its plain model again instead. Removing the temporary qualifier retains the account.
5. Verify a run, then resume only if the job was previously active.

The native delivery Account ID belongs to the channel. Inference adoption uses the model/account
reference above. If a save fails, keep the job paused and inspect the native error. A reported
failure to restore a temporary model override also needs review in the native settings.
