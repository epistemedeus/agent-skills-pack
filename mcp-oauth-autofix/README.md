# mcp-oauth-autofix

Get your MCP server's OAuth 2.1 discovery exactly right in one command: RFC 9728 Protected Resource Metadata, RFC 8414 authorization server metadata with S256 PKCE and Dynamic Client Registration, the exact `WWW-Authenticate: Bearer` challenge, and ready-to-paste patches for FastMCP, Express, and Cloudflare Workers.

Point `diagnose` at a live MCP endpoint or PRM URL. It finds a missing `resource_metadata` challenge, trailing-slash drift between resource and issuer identifiers, missing S256 PKCE, and missing Dynamic Client Registration, then hands you the corrected JSON and the framework patch that fixes it.

## What arrives

- `cli.mjs` and `lib.mjs`: zero-dependency Node 22 CLI with `generate` and `diagnose`
- Generated `oauth-protected-resource.json`, `oauth-authorization-server.json`, and `www-authenticate.txt`
- Generated `fastmcp_oauth_patch.py`, `express-oauth-patch.mjs`, and `cloudflare-worker-oauth.mjs`
- `SKILL.md`: Agent Skills instructions with commands, issue IDs, exit codes, and JSON schemas
- `clawhub.yaml` and `package.json`: publish metadata
- `test/`: local test suite with mock OAuth servers

Price: free, open-source CLI under the MIT license.

## Run it

~~~bash
node cli.mjs generate --resource https://api.example.com/mcp --issuer https://auth.example.com --framework all --out-dir ./oauth-fix
node cli.mjs diagnose https://api.example.com/mcp --json
~~~

Exit code 0 means OK, 1 means diagnose found issues and printed the fix, and 2 means a usage or runtime error.

Run the tests with `npm test`.
