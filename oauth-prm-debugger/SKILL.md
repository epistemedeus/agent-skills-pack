---
name: oauth-prm-debugger
description: Use when an MCP client or agent cannot authenticate to an OAuth 2.1 protected MCP server or API, to debug RFC 9728 Protected Resource Metadata, RFC 8414 or OIDC authorization server metadata, RFC 7591 Dynamic Client Registration, trailing-slash identifier mismatches, and scope alignment.
---

# oauth-prm-debugger

Finds why OAuth discovery fails for an MCP server or OAuth 2.1 API and prints the exact fix for each failing rule. Read-only: it sends unauthenticated GET and POST requests and never registers a client or requests a token.

## When to run it

- An MCP client reports an authorization, discovery, issuer, or audience error.
- A client says the server does not support PKCE or S256.
- Dynamic Client Registration fails or the client cannot obtain a client ID.
- Tokens are issued but rejected, which often traces to a trailing slash in the resource or issuer identifier.
- A 401 challenge asks for scopes the authorization server does not advertise.

## Commands

```bash
node cli.mjs probe <resource-url> [--json] [--timeout <ms>] [--expected-scopes <s1,s2>]
node cli.mjs inspect --fixture <path.json> [--json] [--expected-scopes <s1,s2>]
node cli.mjs --help
node cli.mjs --version
```

- `probe` sends an unauthenticated GET to the resource URL, and a JSON-RPC `initialize` POST if the GET does not return a Bearer challenge. It then follows `resource_metadata`, the path-aware `/.well-known/oauth-protected-resource<path>`, and the root `/.well-known/oauth-protected-resource`. For each `authorization_servers` entry it tries RFC 8414 path-aware and root metadata, then the OIDC `openid-configuration` variants.
- `inspect` runs the same checks offline on recorded responses.
- `--json` prints the full report as JSON.
- `--timeout <ms>` sets the per-request timeout for probe (default 10000).
- `--expected-scopes <s1,s2>` adds scopes the client needs to the demanded set.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | All checks passed (warnings allowed) |
| 1 | One or more checks failed |
| 2 | Usage or runtime error, such as a bad argument, unreadable fixture, or unreachable resource |

## Diagnostic rules

| ID | Check | Fails when |
|---|---|---|
| PRM-001 | 401 with Bearer challenge | Unauthenticated request gets no 401 Bearer `WWW-Authenticate` |
| PRM-002 | `resource_metadata` in challenge | Warns when absent; fails when present but not an absolute http(s) URL |
| PRM-003 | PRM discovery | No PRM JSON found, or the advertised `resource_metadata` URL does not serve it |
| PRM-004 | PRM structure | `resource` or `authorization_servers` missing or malformed; warns on absent `scopes_supported` or `bearer_methods_supported` |
| PRM-005 | PRM `resource` match | PRM `resource` differs from the requested URL, including a trailing-slash mismatch |
| AS-001 | AS metadata discovery | No RFC 8414 or OIDC metadata JSON found for an issuer |
| AS-002 | Issuer exact match | Metadata `issuer` differs from the `authorization_servers` entry, including trailing-slash drift |
| AS-003 | PKCE S256 | `code_challenge_methods_supported` is absent or lacks `S256` |
| AS-004 | Endpoints and `code` | `authorization_endpoint` or `token_endpoint` missing, or `response_types_supported` lacks `code` |
| DCR-001 | Registration advertised | `registration_endpoint` absent |
| DCR-002 | Registration reachable | `registration_endpoint` is not HTTPS (loopback excepted), returns 404, 410, or 5xx, or is unreachable |
| SCOPE-001 | PRM scope alignment | A scope from the challenge or `--expected-scopes` is missing from PRM `scopes_supported` |
| SCOPE-002 | AS scope alignment | A demanded scope is missing from an authorization server's `scopes_supported` |

Every failing or warning check carries a `remediation` string with the fix.

## JSON output schema

```json
{
  "tool": "oauth-prm-debugger",
  "version": "1.0.0",
  "mode": "probe | fixture",
  "resource_url": "https://api.example.com/mcp",
  "ok": false,
  "exit_code": 1,
  "summary": { "pass": 11, "warn": 0, "fail": 2, "skip": 0 },
  "challenge": { "method": "GET", "status": 401, "attempts": [], "www_authenticate": "Bearer ...", "scheme": "Bearer", "params": { "resource_metadata": "...", "scope": "..." } },
  "prm": { "url": "...", "source": "resource_metadata | path-aware | root", "resource": "...", "authorization_servers": ["..."], "scopes_supported": ["..."], "bearer_methods_supported": ["header"] },
  "authorization_servers": [{ "issuer": "...", "metadata_url": "...", "metadata_source": "...", "issuer_in_metadata": "...", "registration_endpoint": "...", "scopes_supported": ["..."] }],
  "scopes": { "demanded": ["..."], "expected": [], "challenge": ["..."], "prm_supported": ["..."], "as_supported": { "<issuer>": ["..."] } },
  "checks": [{ "id": "PRM-005", "title": "...", "status": "pass | warn | fail | skip", "severity": "error | warn", "message": "...", "remediation": "...", "details": {} }]
}
```

## Fixture format

```json
{
  "resource_url": "https://api.example.com/mcp",
  "responses": {
    "https://api.example.com/mcp": { "status": 401, "headers": { "www-authenticate": "Bearer resource_metadata=\"https://api.example.com/.well-known/oauth-protected-resource/mcp\"" } },
    "https://api.example.com/.well-known/oauth-protected-resource/mcp": { "status": 200, "body": { "resource": "https://api.example.com/mcp", "authorization_servers": ["https://auth.example.com"] } }
  }
}
```

Keys are URLs, or `"POST <url>"` / `"GET <url>"` to separate methods. `body` may be a JSON object or a string. URLs missing from the fixture answer 404.

## Workflow

1. Run `node cli.mjs probe <resource-url> --json`.
2. If exit code is 1, apply each `remediation` in order: fix identifiers first (PRM-005, AS-002), then PKCE and endpoints (AS-003, AS-004), then registration and scopes.
3. Re-run the probe and confirm exit code 0.
