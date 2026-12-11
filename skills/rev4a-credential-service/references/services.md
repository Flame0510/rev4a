# Rev4a Credentials delivery patterns

> **Last updated:** 2026-12-10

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
| `cloudflare` | Rev4a OAuth client and MCP proxy, one grant per profile. | CONN-9 (1.41.0). Shared `rev4a-cloudflare` skill and HTTP MCP. | The agent gets a Rev4a assignment bearer. Cloudflare tokens stay encrypted in the vault. |
| `mongodb` | `REV4A_MONGODB_URI`. `MONGODB_URI` is in `blockedOverrideOnlyKeys`. | Shared `rev4a-mongodb` via `apiKey`. Minimum `2026.9.9`. First switch-on installs `mongosh` under `/root/.local` unless a usable outside installation (2.0 or later) is already there. Rev4a uses a usable outside installation and leaves it in place. | Yes, in env. |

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
| B. Vendor MCP server | CONN-9 shipped in Rev4a 1.41.0. Rev4a handles OAuth once per profile, encrypts the grant in its vault, and proxies Cloudflare MCP to assigned agents. OpenClaw uses streamable HTTP and a Rev4a assignment bearer. The consent page offers permission choices. |
| C. Protected mode using secret egress | The OpenClaw 12.x route is documented in the checked `2026.12.3` package. Rev4a has yet to implement it. Check older releases and test HTTPS substitution for `api.cloudflare.com`. `docs/gateway/secrets/secret-store-and-egress.md:23`, `:55`, `:153`. |

**Direct OpenClaw experiment (2026-12-08).** On 2026.12.3, the Gateway sent the static bearer placeholder literally and rejected a SecretRef in MCP headers. The owner completed `openclaw mcp login cloudflare` on a throwaway agent with the agent callback port 3000 published on loopback. The grant was stored in `state/openclaw.sqlite` (`mcp_oauth_stores`, mode 0600). The default scopes were `user:read account:read offline_access`; `oauth.scope` requested additional scopes. The Gateway discovered deferred tools with `tool_search` and invoked the harmless identity check through `dispatch_action`. The login command also existed on 2026.10.10. This direct-login experiment did not cover 2026.9.x.

Cloudflare documents the server and its token and OAuth routes in its [MCP server docs](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/) and describes API coverage in the [Code Mode announcement](https://blog.cloudflare.com/code-mode-mcp/).

Owner (2026-12-08): the agent should do whatever the token or sign-in allows; no Wrangler in the
image (Wrangler 4.171.1 has no `dns` or `zone` commands). For DNS, grant the agent only the zone
and record permissions it needs. Write access can change production DNS. Evaluate
on-demand Wrangler if Workers or Pages deploys require it.
