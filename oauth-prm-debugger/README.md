# oauth-prm-debugger

Find exactly why MCP client authentication fails against your OAuth 2.1 server, and get the fix for each problem.

Give it your MCP resource URL. It probes the 401 challenge, RFC 9728 Protected Resource Metadata, RFC 8414 and OIDC authorization server metadata, and Dynamic Client Registration, then reports trailing-slash mismatches in the resource or issuer identifier, missing S256 PKCE, registration problems, and scopes the challenge demands but the metadata never lists. Each finding comes with a remediation hint and a stable rule ID.

## What arrives

- `cli.mjs` and `lib.mjs`: a zero-dependency Node 22 CLI with live `probe` and offline `inspect --fixture` modes
- `SKILL.md`: Agent Skills instructions with commands, exit codes, rule IDs, and the JSON schema
- `clawhub.yaml` and `package.json`: publish metadata
- `test/`: a local test suite that simulates clean and broken OAuth setups

Price: free, open-source CLI under the MIT license.

## Run it

```bash
node cli.mjs probe https://api.example.com/mcp --json
```

Add `--expected-scopes mcp:read,mcp:write` to check the scopes your client needs. Exit code 0 means every check passed, 1 means a check failed, and 2 means a usage or runtime error.

Run the tests with `npm test`.
