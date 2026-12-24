# mcp-schema-auto-repair

Turn any MCP `tools/list` output into Store-Gate ready tool definitions in one command, and get RFC 9728 Protected Resource Metadata that matches its `WWW-Authenticate` challenge exactly. Every fix is listed with the tool, the JSON path, the value before, and the value after.

Feed it a saved JSON file or a live MCP URL. It adds human-readable titles and descriptions, closes `inputSchema` objects with `additionalProperties: false`, flattens top-level `oneOf`, `anyOf`, and `allOf`, adds annotations inferred from each tool name, and replaces em and en dashes with plain hyphens.

## What arrives

- `cli.mjs` and `lib.mjs`: zero-dependency Node 22 CLI with `repair-tools` and `repair-prm`
- `SKILL.md`: Agent Skills instructions with commands, repair tables, exit codes, and examples
- `clawhub.yaml` and `package.json`: publish metadata
- `test/`: local test suite with mock MCP and PRM servers

Price: free, open-source CLI under the MIT license.

## Run it

~~~bash
node cli.mjs repair-tools tools-list.json --out tools-list.fixed.json --json
node cli.mjs repair-tools https://example.com/mcp --json
node cli.mjs repair-prm prm.json --issuer https://auth.example.com --json
~~~

## JSON output

~~~json
{
  "tool": "mcp-schema-auto-repair",
  "command": "repair-tools",
  "status": "repaired",
  "tool_count": 3,
  "change_count": 19,
  "changes": [
    { "tool": "get_user_orders", "path": "title", "action": "add", "before": null, "after": "Get User Orders", "reason": "human-readable title derived from name" }
  ],
  "repaired": { "result": { "tools": [] } }
}
~~~

~~~json
{
  "tool": "mcp-schema-auto-repair",
  "command": "repair-prm",
  "status": "repaired",
  "resource": "https://api.example.com/mcp",
  "prm_url": "https://api.example.com/.well-known/oauth-protected-resource/mcp",
  "www_authenticate": "Bearer resource_metadata=\"https://api.example.com/.well-known/oauth-protected-resource/mcp\", scope=\"mcp:read\"",
  "repaired": {
    "resource": "https://api.example.com/mcp",
    "authorization_servers": ["https://auth.example.com"],
    "bearer_methods_supported": ["header"],
    "scopes_supported": ["mcp:read"]
  }
}
~~~

Exit code 0 means clean or repaired cleanly, 1 means invalid input, a remote error, or `--strict` found repairs, and 2 means a CLI usage error.

Run the tests with `npm test`. Ship the repaired JSON to your MCP listing.
