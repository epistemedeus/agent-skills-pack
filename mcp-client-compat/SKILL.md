---
name: mcp-client-compat
description: Check an MCP server (live read-only Streamable HTTP endpoint or local JSON fixture) against Claude Connectors, ChatGPT Apps, Cursor, and Cline client rules in one command. Reports a per-client compatibility matrix with PASS or FAIL, a 0 to 100 score, finding counts, and each finding with its rule ID and fix.
---

# mcp-client-compat

Run one read-only probe of an MCP server and learn whether Claude Connectors, ChatGPT Apps, Cursor, and Cline will accept its tools, with the exact fix for every blocker.

## When to run it

- Before listing or connecting a remote MCP server in Claude Connectors, ChatGPT Apps, Cursor, or Cline.
- After changing tool names, titles, descriptions, annotations, or input schemas.
- In CI, to keep a server compatible with all four client ecosystems on every change.
- Offline, against a recorded JSON fixture of initialize and tools/list responses.

## Requirements

Node.js 22 or newer. Zero npm dependencies.

## Commands

```bash
node cli.mjs check <url-or-fixture> [--clients claude,chatgpt,cursor,cline] [--timeout <ms>] [--json]
node cli.mjs --help
node cli.mjs --version
```

| Argument or flag | Meaning |
|---|---|
| `<url-or-fixture>` | Streamable HTTP MCP endpoint URL, a fixture JSON with recorded responses, or a fixture JSON with a `url` (or `endpoint`) field to probe |
| `--clients` | Comma-separated subset of `claude`, `chatgpt`, `cursor`, `cline`. Default: all four |
| `--timeout <ms>` | Per-request timeout, default 10000 |
| `--json` | Print the structured JSON report instead of text |

The probe sends read-only JSON-RPC calls (`initialize`, `notifications/initialized`, `tools/list`) and follows `nextCursor` pagination. JSON and SSE (`text/event-stream`) responses are both parsed. When initialize issues an `Mcp-Session-Id`, later requests replay it.

## Offline fixture format

Compact form:

```json
{
  "url": "https://mcp.example.com/mcp",
  "protocolVersion": "2025-06-18",
  "serverInfo": { "name": "example", "version": "1.0.0" },
  "tools": []
}
```

Recorded form, with `status`, `headers`, and `body` per exchange:

```json
{
  "url": "https://mcp.example.com/mcp",
  "initialize": { "status": 200, "headers": { "content-type": "application/json" }, "body": { "jsonrpc": "2.0", "id": 1, "result": {} } },
  "toolsList": { "status": 200, "headers": { "content-type": "application/json" }, "body": { "jsonrpc": "2.0", "id": 2, "result": { "tools": [] } } }
}
```

An `exchanges` array of recorded responses is also accepted. A 401 is recorded as `"initialize": { "status": 401, "headers": { "www-authenticate": "..." } }`.

## Examples

```bash
node cli.mjs check https://mcp.example.com/mcp
node cli.mjs check https://mcp.example.com/mcp --clients cursor,cline --json
node cli.mjs check ./fixture.json --json
```

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Compatible across the selected clients (warnings allowed) |
| 1 | Compatibility blockers found for at least one selected client |
| 2 | Usage or runtime error, such as a missing argument, unknown flag, unknown client, unreadable or invalid fixture, or unreachable endpoint |

## Client matrix rules

### Claude Connectors

| ID | Check |
|---|---|
| CLAUDE-001 | Endpoint uses HTTPS. Local HTTP on localhost, 127.0.0.1, or ::1 passes for local testing. A fixture without a URL reports a warning |
| CLAUDE-002 | `initialize` returns HTTP 2xx with a JSON-RPC 2.0 result |
| CLAUDE-003 | `initialize` result has a `protocolVersion` date string |
| CLAUDE-004 | `initialize` result has `serverInfo.name` and `serverInfo.version` |
| CLAUDE-005 | Every tool has a non-empty top-level `title` |
| CLAUDE-006 | Every tool has `annotations` with boolean `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` |
| CLAUDE-007 | A 401 response carries `WWW-Authenticate: Bearer` with `resource_metadata` (RFC 9728) |

### ChatGPT Apps

| ID | Check |
|---|---|
| CHATGPT-001 | Every tool has a `description` of 1 to 1024 characters |
| CHATGPT-002 | Every `inputSchema` has `type: "object"` |
| CHATGPT-003 | Every object schema, including nested objects, sets `additionalProperties: false` |
| CHATGPT-004 | Every key in `required` exists in `properties`, at every object level |
| CHATGPT-005 | Every tool name matches `^[a-zA-Z0-9_-]{1,64}$` |
| CHATGPT-006 | Tool titles, descriptions, and schema descriptions contain no prompt-steering or jailbreak wording, such as "always call this tool first", "ignore previous instructions", or "do not tell the user" |

### Cursor

| ID | Check |
|---|---|
| CURSOR-001 | Tool count is 40 or fewer. 41 to 80 tools report a warning. More than 80 tools fail the tool budget |
| CURSOR-002 | Combined tool definitions JSON is at most 65536 bytes. Up to 131072 bytes reports a warning, above that fails |
| CURSOR-003 | Responses use Streamable HTTP `application/json` or SSE `text/event-stream` and carry JSON-RPC |
| CURSOR-004 | `tools/list` returns unique, non-empty tool names |
| CURSOR-005 | Session handling is clean: a stateless server needs no `Mcp-Session-Id`, and a server that issues one accepts it on `tools/list` |

### Cline

| ID | Check |
|---|---|
| CLINE-001 | The `inputSchema` root has no `$defs`, `definitions`, `oneOf`, `anyOf`, or `allOf` |
| CLINE-002 | Every `inputSchema` property declares an explicit `type` |
| CLINE-003 | Every tool has a deterministic, non-empty description, free of generated timestamps and UUIDs |
| CLINE-004 | The HTTP transport answers JSON-RPC POST requests and shows no stdio-only behavior (HTTP 405, or a stdio message in place of JSON-RPC) |
| CLINE-005 | Every response echoes the JSON-RPC request id with the same type |

### Shared

| ID | Check |
|---|---|
| TOOLS-000 | Tool definitions are available. Reported when `initialize` or `tools/list` fails, or as a warning when a compliant 401 keeps tools behind authorization |

## JSON output schema

```json
{
  "ok": false,
  "input": "https://mcp.example.com/mcp",
  "source": "live",
  "endpoint": "https://mcp.example.com/mcp",
  "clients": ["claude", "chatgpt", "cursor", "cline"],
  "toolCount": 2,
  "authRequired": false,
  "matrix": {
    "claude": { "status": "FAIL", "score": 86, "checks": 7, "passed": 6, "errors": 1, "warnings": 0 },
    "chatgpt": { "status": "PASS", "score": 100, "checks": 6, "passed": 6, "errors": 0, "warnings": 0 },
    "cursor": { "status": "PASS", "score": 100, "checks": 5, "passed": 5, "errors": 0, "warnings": 0 },
    "cline": { "status": "PASS", "score": 100, "checks": 5, "passed": 5, "errors": 0, "warnings": 0 }
  },
  "summary": { "clients": 4, "passed": 3, "failed": 1, "errors": 1, "warnings": 0 },
  "findings": [
    {
      "id": "CLAUDE-005",
      "client": "claude",
      "severity": "error",
      "message": "Tools without a top-level title: search_docs",
      "remediation": "Add a human-readable top-level \"title\" to every tool."
    }
  ],
  "checks": []
}
```

- `ok`: true when every selected client has status `PASS`.
- `source`: `live` or `fixture`.
- `matrix`: one entry per selected client. `score` starts at 100 and subtracts each error as a full check and each warning as half a check.
- `findings`: errors and warnings only. `checks`: every evaluated rule, including passes.

## Library use

```js
import { runCompat } from "./lib.mjs";
const report = await runCompat({ input: "https://mcp.example.com/mcp", clients: ["claude", "cursor"] });
```

## Tests

```bash
npm test
```
