# Credential service evaluation

## Scope

- Service, card, and specific agent operations.
- Token type, minimum scopes, CLI and SDK environment names, and vendor documentation URLs.
- Blast radius, allowed HTTPS API hosts, vendor MCP URL, and static-token or OAuth support.

## Static evidence

- OpenClaw versions inspected and gaps, with the Markdown and JSON report paths.
- Bundled skills, relevant plugins and their contracts, and matching docs. Cite `file:line`.
- Exec env verdicts and matching policy lists. Include the policy source.
- MCP header substitution and secret egress evidence by version. Record documentation gaps.
- Required image binaries and coverage by version. For a CLI, give the package version, registry
  unpacked size, and measured installed tree size and platform, or mark the measurement unchecked.
- Existing Rev4a provider ID and shared skills.

## Delivery and live results

- Ranked candidates and reasons, skill binding, proposed `minVersion`, and owner decisions.
- Secret exposure for each candidate, destination bindings, and certificate-pinning constraints.
- Throwaway agents and versions tested, sanitized read-only call results and skill eligibility.
- MCP token resolution from the store, probe status, and discovered tools. For protected mode,
  record sentinel delivery and sanitized results for bound and unbound hosts.
- Older-version behavior, cleanup, and remaining gaps.

## Upgrade safety

1. Existing data and any migration or repair.
2. First run after update, including missing files, old defaults and startup cost.
3. Older agent behavior and the supported-version floor.
4. User-visible changes and release note wording.
5. Rollback compatibility and any required backup.

## Card brief

- Outcome, scope, implementation touchpoints, and deferred work.
- Acceptance checks for delivery, first switch-on, switch-off, retries and the older version.
- Release notes and approvals needed.
