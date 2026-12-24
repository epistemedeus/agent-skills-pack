---
name: mcp-store-gate
description: Run a pre-submission gate on an MCP server before listing it in the Claude Connectors Directory, ChatGPT Apps or MCP Store, or the Official MCP Registry. Probes the Streamable HTTP endpoint with initialize and tools/list, checks tool annotations, descriptions, input schemas, names, latency, 401 resource_metadata challenges, and validates server.json. Reports pass or fail with rule IDs, fixes, a 0 to 100 score, and exit codes.
---

# mcp-store-gate

Check an MCP server against store and registry submission requirements and get a precise list of fixes before you submit.

## When to run it

- Before submitting a remote MCP server to the Claude Connectors Directory.
- Before submitting an app or MCP server to ChatGPT Apps or the MCP Store.
- Before publishing a `server.json` to the Official MCP Registry.
- In CI on every change to a server's tool definitions or manifest.

## Requirements

Node.js 22 or newer. Zero npm dependencies.

## Commands

```bash
node cli.mjs check <url-or-fixture> [--target all|claude|chatgpt|registry] [--manifest <path>] [--json] [--timeout <ms>]
node cli.mjs --help
node cli.mjs --version
```

| Argument or flag | Meaning |
|---|---|
| `<url-or-fixture>` | MCP endpoint URL, a fixture JSON file with a `url` (or `endpoint`) field, or a `server.json` path |
| `--target` | `all` (default), `claude`, `chatgpt`, or `registry` |
| `--manifest` | Path to `server.json` or a listing manifest, validated alongside the endpoint |
| `--json` | Print the structured JSON report instead of text |
| `--timeout <ms>` | Per-request timeout, default 10000 |
| `--latency-budget <ms>` | ChatGPT response latency budget, default 5000 |

Target behavior:

- `all`: runs Claude and ChatGPT checks when an endpoint is given, plus registry checks when a manifest is given through `--manifest` or as the positional `.json` file.
- `claude` and `chatgpt`: need an endpoint URL or a fixture with a URL.
- `registry`: validates the manifest only.

The gate sends read-only JSON-RPC calls (`initialize`, `notifications/initialized`, `tools/list`) and follows `nextCursor` pagination. JSON and SSE (`text/event-stream`) responses are both parsed.

## Examples

```bash
node cli.mjs check https://mcp.example.com/mcp --manifest ./server.json
node cli.mjs check https://mcp.example.com/mcp --target claude --json
node cli.mjs check ./server.json --target registry
node cli.mjs check ./fixture.json
```

## Exit codes

| Code | Meaning |
|---|---|
| 0 | All checks passed (warnings allowed) |
| 1 | One or more checks failed |
| 2 | Usage or runtime error, such as a missing argument, unknown flag, unknown target, or unreadable file |

## Rule IDs

### Claude target

| ID | Check |
|---|---|
| CLAUDE-001 | Endpoint uses HTTPS. Local HTTP on localhost, 127.0.0.1, or ::1 passes in test mode |
| CLAUDE-002 | `initialize` returns HTTP 2xx with a JSON-RPC 2.0 result |
| CLAUDE-003 | `initialize` result has a `protocolVersion` date string |
| CLAUDE-004 | `initialize` result has `serverInfo.name` and `serverInfo.version` |
| CLAUDE-005 | `tools/list` returns a tools array whose entries have names |
| CLAUDE-006 | Every tool has `annotations` with boolean `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` |
| CLAUDE-007 | A 401 response carries `WWW-Authenticate: Bearer` with `resource_metadata` (RFC 9728). A compliant 401 ends the live probe with a pass, because tools cannot be listed without credentials |
| CLAUDE-008 | Listing manifest privacy policy URL is valid HTTPS, when a listing manifest is provided |
| CLAUDE-009 | Listing manifest support URL is valid HTTPS, when a listing manifest is provided |

A registry `server.json` passed as the manifest is checked for listing URLs only when it declares privacy or support keys.

### ChatGPT target

| ID | Check |
|---|---|
| CHATGPT-001 | Every tool has a non-empty `description` of at most 1024 characters |
| CHATGPT-002 | Every `inputSchema` has `type: "object"` and a `properties` object |
| CHATGPT-003 | Every key in `required` exists in `properties` |
| CHATGPT-004 | Every tool name matches `^[a-zA-Z0-9_-]{1,64}$` |
| CHATGPT-005 | The slowest MCP response stays within the latency budget (default 5000 ms) |

### Official MCP Registry target

| ID | Check |
|---|---|
| REG-001 | `server.json` is supplied and parses as a JSON object |
| REG-002 | `name` matches `^[a-z0-9-]+(\.[a-z0-9-]+)+/[a-zA-Z0-9._-]+$` |
| REG-003 | `version` is semver |
| REG-004 | `description` is non-empty |
| REG-005 | At least one `packages` or `remotes` entry |
| REG-006 | Every `packages` entry has a known `registryType`, an `identifier`, and a transport of stdio, streamable-http, or sse |
| REG-007 | Every `remotes` entry has type streamable-http or sse and an https URL |
| REG-008 | Warning when `server.json` exceeds the 4096-byte registry cap |

## JSON output schema

```json
{
  "ok": true,
  "score": 100,
  "target": "all",
  "input": "https://mcp.example.com/mcp",
  "endpoint": "https://mcp.example.com/mcp",
  "manifest": "./server.json",
  "summary": { "checks": 18, "passed": 18, "errors": 0, "warnings": 0 },
  "findings": [
    {
      "id": "CLAUDE-006",
      "target": "claude",
      "severity": "error",
      "message": "Tools without complete annotations: get_weather (missing annotations)",
      "remediation": "Add annotations with boolean readOnlyHint, destructiveHint, idempotentHint, and openWorldHint to every tool."
    }
  ]
}
```

- `ok`: true when no finding has severity `error`.
- `score`: percentage of checks passed, rounded to an integer.
- `findings`: failed and warning checks only. Severity is `error` or `warning`.

## Library use

```js
import { runGate } from "./lib.mjs";
const report = await runGate({ input: "https://mcp.example.com/mcp", target: "all", manifest: "./server.json" });
```

## Tests

```bash
npm test
```
