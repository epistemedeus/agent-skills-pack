---
name: claude-connector-preflight
description: Preflight a Claude Connector in one command. Checks OAuth 2.1 discovery (RFC 9728 Protected Resource Metadata, RFC 8414 or OIDC authorization server metadata, trailing-slash drift, PKCE S256, Dynamic Client Registration), runs the Streamable HTTP MCP lifecycle (initialize, Mcp-Session-Id, notifications/initialized, tools/list, DELETE teardown), and verifies tool title, description, inputSchema with additionalProperties false, and the four boolean annotations. Reports READY or BLOCKED with rule IDs and fixes.
---

# claude-connector-preflight

Run one read-only preflight of a remote MCP server and learn whether it is ready to connect as a Claude Connector, with the exact fix for every blocker.

## When to run it

- Before submitting or connecting a remote MCP server as a Claude Connector.
- After changing OAuth metadata, session handling, tool names, titles, descriptions, annotations, or input schemas.
- In CI, to keep a connector ready on every change.
- Offline, against a recorded JSON fixture of the endpoint and its OAuth metadata.

## Requirements

Node.js 22 or newer. Zero npm dependencies.

## Commands

```bash
node cli.mjs check <url-or-fixture> [--token <bearer>] [--timeout <ms>] [--json]
node cli.mjs --help
node cli.mjs --version
```

| Argument or flag | Meaning |
|---|---|
| `<url-or-fixture>` | Streamable HTTP MCP endpoint URL, or a path to a local JSON fixture |
| `--token <bearer>` | Bearer access token. On a protected endpoint (401), the lifecycle and tool checks run with `Authorization: Bearer <token>` |
| `--timeout <ms>` | Per-request timeout, default 10000 |
| `--json` | Print the structured JSON readiness report instead of text |

The preflight sends read-only requests: an `initialize` POST, metadata GETs, `notifications/initialized`, `tools/list` (following `nextCursor`), and `DELETE` for session teardown. JSON and SSE (`text/event-stream`) responses are both parsed.

## How the stages run

1. Transport: the endpoint URL is checked for HTTPS. Local HTTP on localhost, 127.0.0.1, or ::1 passes for local testing.
2. OAuth: the unauthenticated `initialize` decides the path. A 401 starts OAuth discovery. Any other status marks OAuth as not required for open access and continues to the lifecycle.
3. Lifecycle: `initialize`, session capture, `notifications/initialized`, `tools/list`, and `DELETE` when a session was issued. On a protected endpoint without `--token`, the lifecycle and tool stages are skipped and the verdict rests on OAuth discovery.
4. Tools: every tool returned by `tools/list` is checked for title, description, schema, and annotations.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | READY (warnings allowed) |
| 1 | BLOCKED, at least one error finding |
| 2 | Usage or runtime error, such as a missing argument, unknown flag, unreadable or invalid fixture, or unreachable endpoint |

## Rule IDs

| ID | Stage | Check | Failure severity |
|---|---|---|---|
| CC-HTTPS | transport | Endpoint, resource_metadata, authorization server, and OAuth endpoints use HTTPS, or local HTTP on loopback | error |
| CC-OAUTH-401 | oauth | A 401 carries `WWW-Authenticate: Bearer` with `resource_metadata` (missing resource_metadata is a warning and PRM is found via well-known URLs) | error or warning |
| CC-PRM | oauth | RFC 9728 PRM is discoverable JSON with `resource` and a non-empty `authorization_servers` | error |
| CC-PRM-SLASH | oauth | PRM `resource` exactly matches the connector URL, with no trailing-slash drift | error |
| CC-AS | oauth | RFC 8414 or OIDC metadata is discoverable, `issuer` matches the advertised authorization server exactly, and authorization_endpoint and token_endpoint are present | error |
| CC-AS-PKCE | oauth | `code_challenge_methods_supported` includes `S256` | error |
| CC-DCR | oauth | `registration_endpoint` is advertised as an absolute HTTPS URL (loopback HTTP passes for local testing) | error |
| CC-INIT | lifecycle | `initialize` returns HTTP 2xx with a `protocolVersion` date string and `serverInfo` name and version | error |
| CC-SESSION | lifecycle | `Mcp-Session-Id`, when issued, is visible ASCII and accepted on later requests. A stateless server passes | error |
| CC-NOTIF | lifecycle | `notifications/initialized` is accepted with 200, 202, or 204 | error |
| CC-TOOLS | lifecycle | `tools/list` returns a `result.tools` array over JSON or SSE | error |
| CC-DELETE | lifecycle | `DELETE` with the session ID answers 200, 204, or 405 | warning |
| CC-TITLE | tools | Every tool has a non-empty top-level `title` and a non-empty `description` | error |
| CC-ANNOT | tools | Every tool declares boolean `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` | error |
| CC-SCHEMA | tools | Every `inputSchema` has `type: "object"`, every object schema including nested ones sets `additionalProperties: false`, and tool names are unique | error |

PRM discovery order: the `resource_metadata` URL from the challenge, then the path-aware `/.well-known/oauth-protected-resource/<path>`, then the root `/.well-known/oauth-protected-resource`. Authorization server discovery order: RFC 8414 path-aware and root, then OIDC path-appended, path-aware, and root `openid-configuration`.

## Offline fixture format

Compact open server:

```json
{
  "url": "https://connector.example.com/mcp",
  "protocolVersion": "2025-06-18",
  "serverInfo": { "name": "example", "version": "1.0.0" },
  "sessionId": "optional-session-id",
  "tools": []
}
```

Protected server with recorded exchanges and OAuth documents:

```json
{
  "url": "https://connector.example.com/mcp",
  "initialize": { "status": 401, "headers": { "www-authenticate": "Bearer resource_metadata=\"https://connector.example.com/.well-known/oauth-protected-resource\"" } },
  "prm": { "resource": "https://connector.example.com/mcp", "authorization_servers": ["https://auth.example.com"] },
  "as": { "issuer": "https://auth.example.com", "authorization_endpoint": "https://auth.example.com/authorize", "token_endpoint": "https://auth.example.com/token", "code_challenge_methods_supported": ["S256"], "registration_endpoint": "https://auth.example.com/register" },
  "authenticatedInitialize": { "status": 200, "headers": { "mcp-session-id": "abc" }, "body": { "jsonrpc": "2.0", "id": 1, "result": { "protocolVersion": "2025-06-18", "capabilities": {}, "serverInfo": { "name": "example", "version": "1.0.0" } } } },
  "initialized": { "status": 202 },
  "toolsList": { "status": 200, "body": { "jsonrpc": "2.0", "id": 2, "result": { "tools": [] } } },
  "delete": { "status": 204 }
}
```

Each recorded exchange has `status`, `headers`, and `body` (object or string) or `bodyText`. A `documents` map from URL to recorded response overrides `prm` and `as` for specific metadata URLs. `authenticatedInitialize` is used for the `initialize` sent with `--token`.

## Examples

```bash
node cli.mjs check https://connector.example.com/mcp
node cli.mjs check https://connector.example.com/mcp --token "$ACCESS_TOKEN" --json
node cli.mjs check ./fixture.json --json
```

## JSON output schema

```json
{
  "ok": true,
  "verdict": "READY",
  "input": "https://connector.example.com/mcp",
  "source": "live",
  "endpoint": "https://connector.example.com/mcp",
  "authRequired": true,
  "tokenUsed": true,
  "sessionId": "abc",
  "toolCount": 2,
  "stages": {
    "oauth": { "status": "PASS", "errors": 0, "warnings": 0, "checks": 6 },
    "lifecycle": { "status": "PASS", "errors": 0, "warnings": 0, "checks": 5 },
    "tools": { "status": "PASS", "errors": 0, "warnings": 0, "checks": 3 },
    "transport": { "status": "PASS", "errors": 0, "warnings": 0, "checks": 1 }
  },
  "summary": { "checks": 15, "passed": 15, "errors": 0, "warnings": 0, "skipped": 0 },
  "findings": [
    {
      "id": "CC-PRM-SLASH",
      "stage": "oauth",
      "severity": "error",
      "message": "PRM resource https://connector.example.com/mcp/ differs from the connector URL https://connector.example.com/mcp by a trailing slash",
      "remediation": "Set PRM \"resource\" to exactly https://connector.example.com/mcp."
    }
  ],
  "checks": [
    { "id": "CC-HTTPS", "stage": "transport", "status": "pass", "message": "...", "remediation": null }
  ]
}
```

- `ok`: true when no finding has severity `error`.
- `verdict`: `READY` or `BLOCKED`.
- `source`: `live` or `fixture`.
- `stages.<name>.status`: `PASS`, `FAIL`, or `SKIP`.
- `findings`: errors and warnings only. `checks`: every evaluated rule, with status `pass`, `fail`, `warn`, or `skip`.

## Library use

```js
import { runPreflight } from "./lib.mjs";
const report = await runPreflight({ input: "https://connector.example.com/mcp", token: process.env.ACCESS_TOKEN });
```

## Tests

```bash
npm test
```
