# Rev4a Credentials delivery patterns

The provider definitions are in `lib/credentials/providers.ts:36` and the skill bindings in
`lib/credentials/native.ts:54`. Managed delivery is implemented in
`lib/credentials/managed.ts`. On-demand CLI installation is implemented in
`lib/credentials/mongodb.ts:23`.

| Provider | Delivery | Skill and version notes | Agent sees the secret? |
|---|---|---|---|
| `github-pat` | OpenClaw managed GitHub identity. Exec blocks `GH_TOKEN`. | Bundled `github` via `none`. The image includes `gh`. | No plaintext env delivery. OpenClaw consumes the one-use handoff and stores the PAT in its private `gh` profile (`lib/credentials/managed.ts:7`, `:242`). This describes delivery, with the PAT still stored on the agent volume. |
| `trello` | `TRELLO_API_KEY` and `TRELLO_TOKEN` | Bundled `trello` via `env`. Minimum `2026.9.9` for jq. | Yes, in env. |
| `vercel` | Vercel CLI's own `auth.json` and `config.json` | The image includes the Vercel CLI. | Yes, in the agent's CLI auth file (`lib/credentials/managed.ts:325`). |
| `supabase` | Env only, `SUPABASE_ACCESS_TOKEN` | The image includes the Supabase CLI. | Yes, in env. |
| `notion` | `NOTION_API_TOKEN` | Bundled `notion` via `apiKey`. | Yes, in env. |
| `mongodb` | `REV4A_MONGODB_URI`. `MONGODB_URI` is in `blockedOverrideOnlyKeys`. | Shared `rev4a-mongodb` via `apiKey`. Minimum `2026.9.9`. First switch-on installs `mongosh` under `/root/.local`. | Yes, in env. |

Use `rev4a-skills/rev4a-mongodb/SKILL.md:1` for the shared skill's
`metadata.openclaw.requires` and `primaryEnv` shape.

## Evaluations

### Cloudflare — 2026-12-08 (CONN-9)

- OpenClaw `2026.12.3` bundles no skill about Cloudflare. The word appears in the
  `control-ui`, `ordercli`, and `visualize` skill files.
- The bundled `cloudflare` plugin provides R2 storage for OpenClaw artifacts. Its docs list
  `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `OPENCLAW_STORAGE_PASSPHRASE`.
  `dist/extensions/cloudflare/openclaw.plugin.json:2`, `docs/plugins/cloudflare.md:35`.
- `cloudflare-ai-gateway` is an external model provider for the Gateway page. Its docs list
  `CLOUDFLARE_AI_GATEWAY_API_KEY`.
  `docs/plugins/reference/cloudflare-ai-gateway.md:17`, `docs/providers/cloudflare-ai-gateway.md:17`.
- `visitor-access` manages Cloudflare Access visitor grants and is source checkout only.
  `docs/plugins/reference/visitor-access.md:18`.
- The package's exec policy lists neither `CLOUDFLARE_API_TOKEN` nor
  `CLOUDFLARE_ACCOUNT_ID` as blocked. `dist/host-env-security-XxlhcwKq.mjs:3`.
- The image includes curl and jq. A prior install of Wrangler `4.171.1` measured about
  295 MB with its dependencies, including workerd, esbuild and `@cloudflare/*`. The registry
  unpacked size was 9.2 MB. Vercel's registry unpacked size was about 1.4 MB.

| Candidate | Coverage and exposure |
|---|---|
| A. Env + shared `rev4a-cloudflare` skill | Curl and jq from `2026.9.9`. The agent can read the env token. Scope write access to the resources the agent must manage and confirm destructive operations. |
| B. Vendor MCP server | The API MCP server at `https://mcp.cloudflare.com/mcp` exposes about 2,500 API endpoints through two Code Mode tools. **Static token: not viable on 2026.12.3** (live 2026-12-08: `Bearer ${CLOUDFLARE_API_TOKEN}` reached the server literally, a SecretRef in the header was rejected). **OAuth: viable** — `openclaw mcp login cloudflare` produced the consent link (dynamic client registration accepted; `mcp login` also exists on 2026.10.10); default scopes `user:read account:read offline_access` are read-only, the server offers 405 scopes (e.g. `dns-records.write`, `workers-scripts.write`) to request with `oauth.scope`; the redirect goes to the agent's `127.0.0.1:3000`, so Rev4a needs a paste-back or a routed `gateway.publicOrigin`. **End to end verified 2026-12-08** (owner signed in on a throwaway agent with port 3000 published on the Mac's loopback: "You're connected" with no paste-back): tokens only in `state/openclaw.sqlite` (`mcp_oauth_stores`, mode 0600), none in `openclaw.json` or env; MCP tools are deferred — `tool_search` finds `cloudflare__whoami`, `search`, `execute`, `docs`, and `dispatch_action` with id `mcp:cloudflare:cloudflare__whoami` returned the signed-in user (a direct call by name is refused). Not yet checked: 2026.9.x. |
| C. Protected mode using secret egress | The OpenClaw 12.x route is documented in the checked `2026.12.3` package. Rev4a has yet to implement it. Check older releases and test HTTPS substitution for `api.cloudflare.com`. `docs/gateway/secrets/secret-store-and-egress.md:23`, `:55`, `:153`. |

Cloudflare documents the server and its token and OAuth routes in its [MCP server docs](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/) and describes API coverage in the [Code Mode announcement](https://blog.cloudflare.com/code-mode-mcp/).

Owner (2026-12-08): the agent should do whatever the token or sign-in allows; no Wrangler in the
image (Wrangler 4.171.1 has no `dns` or `zone` commands). Pending for CONN-9: OAuth Connect flow
(B) vs env + skill (A), and C as its own card. For DNS, scope the token to
the required zones and read or edit permissions. A write token can change production DNS. Evaluate
on-demand Wrangler if Workers or Pages deploys require it.
