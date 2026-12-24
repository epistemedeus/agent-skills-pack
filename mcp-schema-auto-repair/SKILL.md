---
name: mcp-schema-auto-repair
description: Use when an MCP server's tools/list output fails Claude, ChatGPT, or MCP Store-Gate checks (missing titles or descriptions, open inputSchema objects, top-level oneOf, anyOf, or allOf, missing annotations, em or en dashes), or when its RFC 9728 Protected Resource Metadata has resource or authorization_servers drift, missing bearer_methods_supported, or missing scopes_supported. Repairs local JSON files and live MCP or PRM URLs and lists every change made.
---

# mcp-schema-auto-repair

Repairs MCP `tools/list` tool definitions and RFC 9728 Protected Resource Metadata in one command, and returns the repaired JSON plus a structured `changes[]` list of every fix.

## Commands

~~~bash
mcp-schema-auto-repair repair-tools <file-or-url> [--out <file>] [--in-place] [--strict] [--json] [--timeout <ms>]
mcp-schema-auto-repair repair-prm <file-or-url> [--resource <url>] [--issuer <url>] [--scopes <csv>] [--out <file>] [--json] [--timeout <ms>]
mcp-schema-auto-repair --help
mcp-schema-auto-repair --version
~~~

## repair-tools

Input can be a local JSON file in any of these shapes, or a remote MCP Streamable HTTP URL:

- `{ "result": { "tools": [ ... ] } }` (JSON-RPC `tools/list` response)
- `{ "tools": [ ... ] }`
- `[ ... ]` (raw tool array)

A remote URL receives JSON-RPC `initialize`, `notifications/initialized`, and `tools/list` with `X-Pilot-QA: 1`, keeps the `Mcp-Session-Id`, follows `nextCursor` pagination, and parses both `application/json` and `text/event-stream` responses. The output shape matches the input shape.

Repairs applied to every tool:

| Area | Repair |
|---|---|
| `title` | Added from `name` when missing (`get_user_orders` becomes `Get User Orders`, `searchWeb` becomes `Search Web`) |
| `description` | Added from the title when missing or blank |
| `inputSchema` | Root set to `type: "object"` with `properties: {}` and `additionalProperties: false`; nested object schemas, array `items`, `$defs`, and combinator branches closed recursively |
| Top-level `oneOf`, `anyOf`, `allOf` | Flattened into the root object; branch properties merged, `allOf` requirements unioned, `oneOf` and `anyOf` requirements kept when shared by every branch |
| `required` | Converted to an array and reduced to unique names that exist in `properties` |
| `annotations` | `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` added or completed from the tool name verb: `get`, `list`, `read`, `search`, `check`, `fetch` and similar read verbs give `readOnlyHint: true`; `delete`, `remove`, `drop`, `purge` and similar give `destructiveHint: true`; existing boolean hints are kept |
| Dashes | Em dashes and en dashes in `title`, `description`, and schema descriptions replaced with a plain hyphen |

Output fields: `status` (`clean`, `repaired`, `needs_repair`, `unrepairable`), `shape`, `tool_count`, `change_count`, `changes[]` (`tool`, `path`, `action`, `before`, `after`, `reason`), `issues[]`, `remaining[]`, `probes[]`, `written`, and `repaired`.

`--out <file>` writes the repaired JSON. `--in-place` overwrites a local input file. `--strict` exits 1 when the input needed any repair, which works as a CI gate.

## repair-prm

Input can be a local PRM JSON file, a PRM URL, or an MCP URL. For a URL, the tool reads the document directly, follows `resource_metadata` from a 401 `WWW-Authenticate` challenge, then tries the path-aware and root `/.well-known/oauth-protected-resource` URLs, all with `X-Pilot-QA: 1`.

Repairs applied:

| Field | Repair |
|---|---|
| `resource` | Lowercase scheme and host, default port stripped, bare origin trailing slash trimmed, explicit path kept exactly; derived from `--resource` or the URL when missing |
| `authorization_servers` | Non-empty array of normalized HTTPS identifiers without trailing-slash drift; filled from `--issuer` or the resource origin when empty |
| `bearer_methods_supported` | Set to `["header"]` |
| `scopes_supported` | Present as a non-empty array; set from `--scopes` when given, otherwise existing scopes or `["mcp:read"]` |

Output fields: `status`, `change_count`, `changes[]`, `issues[]`, `resource`, `prm_url`, `www_authenticate` (the exact `Bearer resource_metadata="...", scope="..."` value that matches the repaired PRM), `fetched_from`, `probes[]`, `written`, and `repaired`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Clean, or repaired cleanly |
| 1 | Invalid input, remote error, unrepairable tool entry, or `--strict` found repairs |
| 2 | CLI usage error |

## Examples

~~~bash
# Repair a saved tools/list response and write the result
node cli.mjs repair-tools tools-list.json --out tools-list.fixed.json --json

# Repair a live MCP server's tools in place of a file
node cli.mjs repair-tools https://example.com/mcp --out remote-tools.fixed.json

# CI gate: fail when the schemas need repair
node cli.mjs repair-tools tools-list.json --strict

# Repair PRM and get the matching challenge
node cli.mjs repair-prm https://example.com/mcp --issuer https://auth.example.com --scopes mcp:read,mcp:write --json
~~~

## Workflow

1. Run `repair-tools <file-or-url> --json` and review `changes[]`.
2. Write the result with `--out` or `--in-place` and publish the repaired tool definitions.
3. Run `repair-tools` again and confirm `status: "clean"`.
4. Run `repair-prm` on the PRM or MCP URL and serve `repaired` with the printed `www_authenticate` challenge.
