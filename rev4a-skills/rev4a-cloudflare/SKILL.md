---
name: rev4a-cloudflare
description: Use the connected Cloudflare MCP server to work with Cloudflare resources.
metadata: {"openclaw":{"requires":{"config":["mcp.servers.cloudflare"]}}}
---

Cloudflare is connected through the `cloudflare` MCP server in Rev4a. Use its `search`, `execute`, `docs` and `whoami` tools. On newer OpenClaw versions, find them with `tool_search` and call them with `dispatch_action`.

Available operations depend on the permissions granted on the connected profile. If a call is refused with a 403 or missing permission, tell the user which permission is missing if known. Ask them to Reconnect the profile in Rev4a and choose more permissions on Cloudflare's page. If Rev4a says Cloudflare is switched off or the profile is not connected, relay that message to the user.

Before deleting or overwriting anything, including DNS records, Workers, Pages projects, buckets or databases, tell the user what would change, ask for confirmation, and wait for a yes. Never try to read, print or obtain tokens or the Authorization header.
