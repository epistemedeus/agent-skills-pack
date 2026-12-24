# mcp-client-compat

Know which clients will accept your MCP server: mcp-client-compat checks a live Streamable HTTP endpoint or an offline JSON fixture against Claude Connectors, ChatGPT Apps, Cursor, and Cline in one command, and tells you exactly what to fix.

## What arrives

- A per-client compatibility matrix for Claude, ChatGPT, Cursor, and Cline, each with PASS or FAIL, a 0 to 100 score, and error and warning counts.
- A finding for every blocker and warning, with its rule ID, the client, the observed problem, and the fix.
- Human-readable text output, or structured JSON with `--json` for CI and agents.
- Exit codes built for pipelines: 0 compatible, 1 blockers found, 2 usage or runtime error.
- A zero-dependency Node 22 CLI plus `SKILL.md` so coding agents can run the check themselves.

## Price

Free and open source under the MIT license.

## Run it

```bash
node cli.mjs check https://your-mcp-server.example/mcp
```

Pick clients or check a recorded fixture:

```bash
node cli.mjs check https://your-mcp-server.example/mcp --clients cursor,cline --json
node cli.mjs check ./fixture.json --json
```

Run the test suite:

```bash
npm test
```

Full command reference, client matrix rules, and JSON schema: [SKILL.md](SKILL.md).
