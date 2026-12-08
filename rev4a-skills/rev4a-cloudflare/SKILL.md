---
name: rev4a-cloudflare
description: Use the connected Cloudflare MCP server to work with Cloudflare resources.
metadata: {"openclaw":{"requires":{"config":["mcp.servers.cloudflare"]}}}
---

Cloudflare is connected through the `cloudflare` MCP server. Find its tools with `tool_search` using `cloudflare` as the query. Use `tool_describe` to inspect the tool and `dispatch_action` to call it.

The OAuth grant decides what works. When a call is refused for a missing permission, tell the user which permission is missing and which preset to choose on the Credentials page. Use Read for inspection, Edit for its listed write permissions, or Custom to request a specific scope the presets lack.

Before deleting or overwriting anything, including DNS records, Workers, Pages projects, buckets or databases, tell the user what would change, ask for confirmation, and wait for a yes. Never try to obtain or print Cloudflare tokens.
