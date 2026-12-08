---
name: rev4a-credential-service
description: Evaluate OpenClaw support and Rev4a delivery for a new Credentials service. Use for "new credential", "add a service to Credentials", "does OpenClaw support <service>", "credential service evaluation", and "CONN-<n>" cards about a service.
---

# Evaluate a new Credentials service

Follow the steps in order. Use the existing delivery patterns in [services.md](references/services.md)
and record the outcome in the [report template](references/report-template.md).

## Rules

1. Use only throwaway `oc-eval-*` agents for the live spike, on a test instance isolated from the
   owner's agents. Get the owner's approval for the test resources.
2. Keep secret values out of argv, command output, logs, and reports. Feed values to the secret
   store on stdin. The static checker reads published packages and Rev4a source files.
3. Verify before claiming support. Cite the published package or Rev4a source as `file:line`.
   Cite vendor URLs and record sanitized live results. Treat keyword matches as leads.
4. Get the owner's approval for image changes, publishing, tracker cards, and commits.

## 0. Scope

Start with the use cases. List the resources and operations the agent needs and identify which are
read-only, which can go through a REST API, and which require the CLI. For Cloudflare, DNS can use
MCP or curl; Workers and Pages deploy workflows may need Wrangler. Scope tool access, model
inference, and OpenClaw artifact storage separately.

Record the token type, the environment names the official CLI and SDKs read, and the minimum
resource scopes to recommend in the Credentials hint. Describe the blast radius of a leaked or
misused token, such as write access to production DNS. A shared Rev4a skill must ask the user before
destructive calls such as delete or overwrite. Identify the HTTPS API hosts for protected delivery.

Check whether the vendor publishes an official remote MCP server and whether it accepts a static
token or requires OAuth. Cite vendor URLs for these facts and pass the server URL with `--vendor-mcp`.

## 1. Static check

From the worktree root, run the checker on the newest supported release, then repeat with
`--all-supported`. Pass environment names and binary names only.

```bash
S=skills/rev4a-credential-service/scripts
node "$S/service-check.mjs" --service cloudflare --env CLOUDFLARE_API_TOKEN,CLOUDFLARE_ACCOUNT_ID \
  --bins curl,jq,wrangler --vendor-mcp https://mcp.cloudflare.com/mcp --vendor-mcp-auth both \
  --api-hosts api.cloudflare.com --offline --work /tmp/rev4a-cloudflare-newest
node "$S/service-check.mjs" --service cloudflare --env CLOUDFLARE_API_TOKEN,CLOUDFLARE_ACCOUNT_ID \
  --bins curl,jq,wrangler --vendor-mcp https://mcp.cloudflare.com/mcp --vendor-mcp-auth both \
  --api-hosts api.cloudflare.com --all-supported --offline --work /tmp/rev4a-cloudflare-supported
```

Use `--openclaw <version>` to pin a single release and `--repo <dir>` to inspect another Rev4a
checkout. The shared cache lives under `$REV4A_UPGRADE_WORK/releases` when set. Override it with
`--packages <dir>`. Each entry has `openclaw-<version>/package` and an
`openclaw-<version>.complete` marker. Omit `--offline` to allow registry downloads. Record skipped
versions as gaps. Reports go side by side under `--work` or the shared `run` directory, outside Git.
Exit codes are 0 for a report, 1 for a usage or environment error, and 2 for an untrustworthy result.
Use the published paths from a successful run. Two writers for the same service and work
directory cannot publish at once. Use a separate `--work` directory for independent runs. Incomplete cache entries are moved aside with a timestamp before replacement.

**Known limits.** A model-provider match ends tool evaluation early, and simultaneous writers sharing a package cache can displace an entry.

`--vendor-mcp` accepts comma-separated URLs. Use `--vendor-mcp-auth token|oauth|both` and
`--api-hosts host1,host2` for the vendor evidence from step 0. OpenClaw documentation describes
what to try live. A missing doc leaves a gap. An env list verdict covers only the extracted lists.

Use `--cli-npm <pkg[@ver]>` for registry metadata and add `--measure-install` to measure the
installed dependency tree in a temporary directory, with npm lifecycle scripts disabled. Record
the platform and version. Compare installed sizes for image decisions. Both measurements show as
unchecked in offline mode.

## 2. Choose the delivery pattern

1. **Plugin contracts.** Send model-provider scope (`providers` in the manifest or its contracts)
   to Gateway. Treat `storageProviders` as a separate feature. For a vendor with several products,
   continue evaluating the scoped service operations independently of those plugin routes.
2. **Bundled skill.** Deliver env and enable the skill. Use `via: apiKey` for one env variable
   declared as `primaryEnv`, `via: env` for multiple env variables or an env requirement with
   no `primaryEnv`, and `via: none` for a skill that only needs binaries. Set `minVersion` to
   the oldest supported version from which the same binding and env names work and the images meet
   each release's `bins` and `anyBins` requirements. Check historical image contents and live eligibility.
3. **Official remote MCP.** Prefer it when the vendor offers one: the vendor maintains the tools and
   the token's permissions decide what the agent can do.
   - **OAuth sign-in.** Cloudflare (CONN-9, Rev4a 1.41.0) is the existing pattern. Rev4a registers
     a client and connects once per profile, stores the grant encrypted in its vault, and proxies
     the vendor MCP server to assigned agents. OpenClaw uses a streamable HTTP MCP server with a
     Rev4a assignment bearer. Test vendor registration, permission choices, token rotation, and
     revocation. Test both direct callbacks and paste-back to the profile.
   - **Static token**: only when the checked version lists `mcp.servers.*.headers` as a SecretRef
     surface. Verified live on 2026.12.3 (2026-12-08): `Bearer ${VAR}` in an MCP header is NOT
     resolved from a secret-store env entry (the Gateway sent the placeholder literally) and a
     SecretRef there is rejected (`Invalid`). The doc's `${VAR}` substitution reads only the Gateway
     process environment, so the token would sit in `openclaw.json` or the container environment.
   Check every supported version and use the next viable candidate where MCP delivery is unavailable.
4. **Required CLI.** Use it if it is in the image. An installed tree of about 20 MB or less
   is an image candidate if broadly useful, with an owner decision and an image release. For
   larger CLIs, use the MongoDB first switch-on install under `/root/.local`.
5. **REST API.** If the scoped operations work through curl and jq, deliver env and a shared
   `rev4a-<service>` skill in `rev4a-skills/`. The jq floor is `2026.9.9`
   (`lib/credentials/native.ts:44`). Verify REST coverage and binary availability live.

**Why env alone works for Supabase.** Its CLI is already in the image and reads
`SUPABASE_ACCESS_TOKEN`. Env alone works when a tool the agent already uses reads the variable.
A service without that tool needs a way for the agent to use the credential.

**Secret exposure.** Env makes the token readable by the agent. If OpenClaw documents the
secret egress proxy and the API hosts are known, consider protected mode as an independent
owner decision. Rev4a reserves `AssignmentMode 'protected'` and has yet to implement it
(`lib/credentials/native.ts:14`). A `secret` store entry gives Gateway-hosted exec a sentinel.
The Gateway proxy substitutes the plaintext only for the bound HTTPS hosts. Certificate-pinned
clients may require `bypassHosts`, which prevents substitution on those connections.

**Exec policy.** For a blocked name, use a `REV4A_<SERVICE>_*` name the skill or tool can consume,
as MongoDB does, or use managed identity or file delivery as GitHub and Vercel do. Verify the
effective exec environment for the chosen route.

## 3. Spike on throwaway agents

On the newest version, feed a least-privilege test value from a secure source into
`openclaw secrets store set <NAME> --kind env --value-file -`. From the agent's OpenClaw exec tool,
make a harmless, read-only API call. Have the tool read the env value internally and return only a
sanitized indicator of success. For managed delivery, exercise the tool through the proposed
identity or files. Verify eligibility with `openclaw skills info <skill> --json` when a skill
applies. Record the version, status and eligibility.

For MCP, `mcp probe` and `mcp doctor --probe` are offline-only: they refuse while the Gateway runs.
The Gateway connects MCP servers only during an agent turn, so test with a turn. Without a real
model, point a throwaway container at a local fake OpenAI-compatible model and a local fake MCP
server. Check its `Authorization` header against a fixture inside the server and report only
whether it matched. Run CLI calls against the running Gateway with its token from
the environment, never in argv. For the Rev4a OAuth pattern, start sign-in from a test profile and
ask the owner to complete consent. Assign the test agent, check tool discovery in a turn, and run
one harmless read. Then switch off the agent, disconnect the profile and verify revocation. The
[Cloudflare evaluation](references/services.md#cloudflare--2026-12-08-conn-9) records the dated direct OpenClaw experiment. MCP tools are deferred on 2026.12.3: the model gets `tool_search`, `tool_describe`
and `dispatch_action`, and calls a found tool with `dispatch_action` and its search id (for
example `mcp:cloudflare:cloudflare__whoami`); a direct call by name is refused. Script the fake
model to do exactly that, count tool results only after the last user message (the session keeps
history), and redact identities in what you print.
For protected mode, check that exec receives a sentinel, a harmless request to a bound host works,
and a request to an unbound test host is refused. Record sanitized outcomes only.

Repeat on an older supported version at the proposed floor. If a supported version falls below the
floor, confirm that switch-on explains the minimum version. Revoke the test credential and clean
up the authorized test resources. Record any unverified steps.

## 4. Rev4a touchpoints for the implementation card

- `lib/credentials/providers.ts` for fields and help, `native.ts` for `NATIVE_PROVIDERS`, the
  skill binding and `minVersion`, and `detect.ts` and `delivery.ts` for detection and delivery.
- Follow `lib/credentials/managed.ts` for managed delivery or `mongodb.ts` for on-demand installs.
- Check `app/credentials/PageClient.tsx` and add a skill under `rev4a-skills/<skill>` if needed.
- Extend the relevant `scripts/test-credentials-*` tests and the `test:credentials` script in
  `package.json` as applicable.
- Update `docs/REV4A.md`, `docs/ARCHITECTURE.md`, `docs/dev/API-REFERENCE.md`, and `docs/rag/` as
  applicable to the shipped behavior.

## 5. Report and card

Use the [report template](references/report-template.md). Include static evidence, live results and
gaps, the chosen pattern and owner decisions, and all five upgrade-safety answers from AGENTS.md
§2.2c. Finish with a card brief covering scope, touched files, acceptance checks and release notes.
