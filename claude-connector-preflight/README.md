# claude-connector-preflight

Know your connector is ready for Claude before you submit it: claude-connector-preflight checks OAuth 2.1 discovery, the Streamable HTTP MCP lifecycle, and Claude tool metadata in one command, and tells you exactly what to fix.

## What arrives

- A READY or BLOCKED verdict with a per-stage result for transport, OAuth, lifecycle, and tools.
- OAuth 2.1 checks: the 401 Bearer challenge with `resource_metadata`, RFC 9728 Protected Resource Metadata with exact `resource` matching, RFC 8414 or OIDC authorization server metadata with exact `issuer` matching, PKCE `S256`, and Dynamic Client Registration readiness.
- Streamable HTTP lifecycle checks: `initialize`, `Mcp-Session-Id`, `notifications/initialized`, `tools/list` with pagination, and `DELETE` session teardown, over JSON or SSE responses.
- Tool metadata checks: `title`, `description`, `inputSchema` with `additionalProperties: false`, and the four boolean annotations `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint`.
- A finding for every issue, with its rule ID, stage, the observed problem, and the fix.
- Human-readable text output, or structured JSON with `--json` for CI and agents.
- Exit codes built for pipelines: 0 READY, 1 BLOCKED, 2 usage or runtime error.
- Live checks against an endpoint URL, or offline checks against a recorded JSON fixture.
- A zero-dependency Node 22 CLI plus `SKILL.md` so coding agents can run the preflight themselves.

## Price

Free and open source under the MIT license.

## Run it

```bash
node cli.mjs check https://your-connector.example/mcp
```

Check a protected connector end to end with an access token, or check a recorded fixture:

```bash
node cli.mjs check https://your-connector.example/mcp --token "$ACCESS_TOKEN" --json
node cli.mjs check ./fixture.json --json
```

Run the test suite:

```bash
npm test
```

Full command reference, rule IDs, fixture format, and JSON schema: [SKILL.md](SKILL.md).
