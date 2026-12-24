---
name: mcp-oauth-autofix
description: Use when an MCP server needs OAuth 2.1 discovery, or a client fails to authenticate because RFC 9728 Protected Resource Metadata, RFC 8414 authorization server metadata, S256 PKCE, Dynamic Client Registration, or the WWW-Authenticate challenge is missing or has trailing-slash drift. Generates drop-in metadata and ready-to-paste FastMCP, Express, and Cloudflare Worker patches, and diagnoses a live endpoint with the exact fix.
---

# mcp-oauth-autofix

Produces the exact OAuth 2.1 discovery documents and framework code an MCP server needs, and audits a live MCP endpoint or PRM URL, returning the corrected metadata and patch when something is off.

## Commands

~~~bash
mcp-oauth-autofix generate --resource <https://api.example.com/mcp> --issuer <https://auth.example.com> [--framework fastmcp|express|cloudflare-worker|all] [--scopes <a,b>] [--dcr-endpoint <url>] [--out-dir <dir>] [--dry-run] [--json]
mcp-oauth-autofix diagnose <prm-or-mcp-url> [--framework fastmcp|express|cloudflare-worker] [--issuer <url>] [--scopes <a,b>] [--dcr-endpoint <url>] [--out-dir <dir>] [--timeout <ms>] [--json]
mcp-oauth-autofix --help
mcp-oauth-autofix --version
~~~

## generate

Normalizes identifiers deterministically: scheme and host lowercased, default ports removed, a bare origin written without a trailing slash, and any other path kept exactly as written. The PRM `resource`, the AS `issuer`, the PRM `authorization_servers` entry, and `resource_metadata` in the challenge therefore agree byte for byte.

Output files (written to `--out-dir`, or printed when `--dry-run` is set or no `--out-dir` is given):

| File | Contents |
|---|---|
| `oauth-protected-resource.json` | RFC 9728 PRM: `resource`, `authorization_servers`, `scopes_supported`, `bearer_methods_supported: ["header"]` |
| `oauth-authorization-server.json` | RFC 8414 metadata: `issuer`, `authorization_endpoint`, `token_endpoint`, `registration_endpoint`, `response_types_supported: ["code"]`, `grant_types_supported`, `code_challenge_methods_supported: ["S256"]` |
| `www-authenticate.txt` | Exact `WWW-Authenticate: Bearer resource_metadata="...", scope="..."` value |
| `fastmcp_oauth_patch.py` | Starlette routes for the path-aware and root well-known URLs plus `BearerChallengeMiddleware` that adds the challenge to every 401; `install_oauth(app)` |
| `express-oauth-patch.mjs` | `mountOAuthMetadata(app)`, `oauthMetadataMiddleware`, `requireBearerAuth`, `wwwAuthenticate` |
| `cloudflare-worker-oauth.mjs` | `withOAuth(handler)` fetch wrapper serving both well-known routes and returning the 401 challenge; default export works standalone |

Well-known paths follow RFC 8615 insertion: resource `https://api.example.com/mcp` maps to `/.well-known/oauth-protected-resource/mcp`, and the root `/.well-known/oauth-protected-resource` is served too.

## diagnose

Sends unauthenticated GET and JSON-RPC `initialize` POST requests with `X-Pilot-QA: 1`, reads the 401 challenge, follows `resource_metadata` and the path-aware and root PRM URLs, then loads RFC 8414 or OIDC metadata for the advertised issuer.

| ID | Issue |
|---|---|
| PRM-001 | Unauthenticated request gets no 401 Bearer challenge |
| PRM-002 | Bearer challenge lacks `resource_metadata` |
| CHAL-001 | `resource_metadata` has trailing-slash drift or points elsewhere |
| PRM-003 | PRM not found |
| PRM-004 | PRM lacks `resource` or `authorization_servers` |
| PRM-005 | PRM `resource` differs from the resource URL, including trailing-slash drift |
| AS-001 | Authorization server metadata not found |
| AS-002 | Issuer mismatch between PRM `authorization_servers` and AS `issuer`, including trailing-slash drift |
| AS-003 | `code_challenge_methods_supported` missing or lacks `S256` |
| AS-004 | `authorization_endpoint`, `token_endpoint`, or `code` response type missing |
| DCR-001 | `registration_endpoint` missing |
| DCR-002 | `registration_endpoint` is not https |
| SCOPE-001 | Challenge scope missing from PRM `scopes_supported` (warning) |

The report always includes `fix` with the corrected PRM, AS metadata, challenge, and framework patches. Existing authorization and token endpoints from the live AS metadata are kept in the fix.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | OK: files generated, or diagnose found no errors |
| 1 | diagnose found one or more errors |
| 2 | Usage or runtime error: bad URL, unknown framework, unknown option, unreachable target |

## JSON output schema

generate:

~~~json
{
  "tool": "mcp-oauth-autofix",
  "version": "1.0.0",
  "command": "generate",
  "ok": true,
  "exit_code": 0,
  "dry_run": false,
  "out_dir": "/path/to/out",
  "written": ["/path/to/out/oauth-protected-resource.json"],
  "frameworks": ["fastmcp", "express", "cloudflare-worker"],
  "resource": "https://api.example.com/mcp",
  "issuer": "https://auth.example.com",
  "scopes": ["mcp:read", "mcp:write"],
  "prm_url": "https://api.example.com/.well-known/oauth-protected-resource/mcp",
  "prm_paths": ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"],
  "as_metadata_url": "https://auth.example.com/.well-known/oauth-authorization-server",
  "as_paths": ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"],
  "dcr_endpoint": "https://auth.example.com/register",
  "www_authenticate": "Bearer resource_metadata=\"...\", scope=\"...\"",
  "prm": {},
  "authorization_server": {},
  "files": { "<filename>": "<contents>" }
}
~~~

diagnose:

~~~json
{
  "tool": "mcp-oauth-autofix",
  "version": "1.0.0",
  "command": "diagnose",
  "target": "https://api.example.com/mcp",
  "resource_url": "https://api.example.com/mcp",
  "ok": false,
  "exit_code": 1,
  "summary": { "errors": 2, "warnings": 0 },
  "challenge": { "method": "GET", "status": 401, "www_authenticate": "Bearer ...", "params": {} },
  "observed": { "prm_url": "...", "prm": {}, "issuer_in_prm": "...", "as_metadata_url": "...", "authorization_server": {} },
  "probes": [{ "url": "...", "method": "GET", "status": 401, "error": null }],
  "issues": [{ "id": "AS-003", "severity": "error", "message": "...", "fix": "..." }],
  "fix": {
    "resource": "...",
    "issuer": "...",
    "prm_url": "...",
    "as_metadata_url": "...",
    "www_authenticate": "Bearer ...",
    "prm": {},
    "authorization_server": {},
    "frameworks": ["fastmcp", "express", "cloudflare-worker"],
    "files": { "<filename>": "<contents>" }
  },
  "written": []
}
~~~

## Workflow

1. For a new server, run `generate` with your resource and issuer, write to `--out-dir`, and paste the patch for your framework.
2. For an existing server, run `diagnose <mcp-url> --json`. On exit code 1, apply `fix.files` or mount the framework patch.
3. Run `diagnose` again and confirm exit code 0.
