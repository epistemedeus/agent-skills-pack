---
name: oauth-prm-jwks-inspector
description: Inspect the full OAuth discovery chain of an MCP server or protected API, from the 401 Bearer challenge to RFC 9728 Protected Resource Metadata, RFC 8414 or OpenID Connect authorization server metadata, and the JWKS signing keys. Validates every JWK and optionally verifies a JWT against the fetched keys. Use when an agent connects an MCP client, debugs OAuth login failures, audits signing keys, or checks a bearer token before trusting it.
---

# oauth-prm-jwks-inspector

Get a PASS or FAIL verdict for an OAuth protected resource in one command. The CLI follows the discovery chain end to end, checks every identifier and key, and prints each check with a clear message.

## When to run it

1. Before connecting an MCP client, to confirm the server advertises RFC 9728 metadata, S256 PKCE, and Dynamic Client Registration.
2. When OAuth login fails, to spot trailing-slash drift between the resource URL and the PRM `resource`, or between the listed authorization server and its `issuer`.
3. When auditing signing keys, to confirm every JWK is an RSA, EC, or OKP public key with a unique `kid`, no private parameters, and a clean `node:crypto` import.
4. When checking a bearer token, to verify its signature, `kid`, `alg`, `exp`, `iss`, and `aud` against the live JWKS.

## Run

```bash
node cli.mjs https://mcp.example.com/mcp --json
node cli.mjs https://mcp.example.com/.well-known/oauth-protected-resource/mcp --json
node cli.mjs https://auth.example.com/.well-known/oauth-authorization-server --json
node cli.mjs https://auth.example.com/jwks.json --token "$JWT" --json
```

Installed as a binary, the same commands run as `oauth-prm-jwks-inspector ...`.

## Input

The `<url>` can be any of these:

| Input | What happens |
|---|---|
| Protected resource or MCP endpoint | Sends GET, then POST initialize when GET is not 401, reads `WWW-Authenticate: Bearer resource_metadata`, and follows the chain. |
| PRM URL | Starts at the PRM document and derives the expected resource from the well-known path. |
| Authorization server metadata URL | Starts at the metadata document and continues to the JWKS. |
| JWKS URL | Validates the key set directly. |

Every request carries `X-Pilot-QA: 1` and follows up to 5 redirects.

## Checks

| Check | PASS when |
|---|---|
| CHALLENGE | The 401 Bearer challenge carries `resource_metadata`. A missing pointer is a warning and well-known discovery continues. |
| PRM | A PRM document is found at `resource_metadata`, the path-aware `/.well-known/oauth-protected-resource/<path>`, or the root location. |
| PRM_RESOURCE | PRM `resource` equals the resource identifier exactly. Trailing-slash drift fails. |
| AS_LIST | PRM `authorization_servers` lists at least one issuer. |
| AS_ISSUER | Metadata `issuer` equals `authorization_servers[0]` exactly. |
| AS_PKCE | `code_challenge_methods_supported` includes `S256`. |
| AS_DCR | `registration_endpoint` is present. |
| AS_JWKS_URI | `jwks_uri` is present. |
| JWKS | Every key has `kty` RSA, EC, or OKP, a unique `kid`, no `HS256` or `none` alg, no private parameters (`d`, `p`, `q`, `dp`, `dq`, `qi`, `k`), valid public parameters, and imports with `createPublicKey({ key, format: "jwk" })`. A missing or non `sig` `use` is a warning. |
| TOKEN | With `--token`, the JWT matches a key by `kid` and `alg`, the signature verifies (RS, PS, ES, EdDSA), `exp` is in the future, `iss` equals the AS issuer, and `aud` includes the resource. |

Authorization server metadata is looked up at the RFC 8414 path-aware and root locations and the OpenID Connect path-appended, path-aware, and root locations.

## Flags

| Flag | Meaning |
|---|---|
| `--token <jwt>` | Verify a compact JWT against the fetched JWKS. |
| `--timeout <ms>` | Per request timeout. Default 10000. |
| `--json` | Print the full report as JSON. |
| `--help` | Show help. |
| `--version` | Show version. |

## Output

Text mode prints one line per check and a final `verdict: PASS` or `verdict: FAIL`. JSON mode prints `mode`, `challenge`, `prm`, `authorizationServer`, `jwks`, `token`, `checks`, and `verdict`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | PASS |
| 1 | FAIL |
| 2 | Usage error |
