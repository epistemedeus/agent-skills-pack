# oauth-prm-jwks-inspector

Inspect the OAuth discovery chain of any MCP server or protected API in one command: RFC 9728 Protected Resource Metadata, RFC 8414 authorization server metadata, and JWKS signing keys, with optional JWT verification.

## Install

```bash
npm install
npm test
```

## Use

```bash
node cli.mjs https://mcp.example.com/mcp --json
node cli.mjs https://auth.example.com/jwks.json --token "$JWT" --json
```

The report shows the challenge, PRM, authorization server metadata, every JWK, optional token checks, and a PASS or FAIL verdict. Exit codes: 0 PASS, 1 FAIL, 2 usage error.

Zero dependencies. Runs on Node 22 or newer.

See [SKILL.md](SKILL.md) for the full check list and flags.
