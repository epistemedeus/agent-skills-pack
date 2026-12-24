# mcp-store-gate

Know before you submit: mcp-store-gate checks your MCP server against the Claude Connectors Directory, ChatGPT Apps and MCP Store, and Official MCP Registry requirements in one run, and tells you exactly what to fix.

## What arrives

- A pass or fail verdict with a 0 to 100 score.
- A finding for every failed rule, with its rule ID, severity, the observed problem, and the fix.
- Human-readable text output, or structured JSON with `--json` for CI and agents.
- Exit codes built for pipelines: 0 pass, 1 fail, 2 usage or runtime error.
- A zero-dependency Node 22 CLI plus `SKILL.md` so coding agents can run the gate themselves.

## Price

Free and open source under the MIT license.

## Run it

```bash
node cli.mjs check https://your-mcp-server.example/mcp --manifest ./server.json
```

Target one store:

```bash
node cli.mjs check https://your-mcp-server.example/mcp --target claude
node cli.mjs check https://your-mcp-server.example/mcp --target chatgpt --json
node cli.mjs check ./server.json --target registry
```

Run the test suite:

```bash
npm test
```

Full command reference, rule IDs, and JSON schema: [SKILL.md](SKILL.md).
