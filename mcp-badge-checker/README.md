# mcp-badge-checker

Know that every StoreGate badge in your README is live, fresh, and passing. mcp-badge-checker reads a README, fetches each status badge, and flags stale, broken, or failing badges and MCP endpoints, with the exact line number and the fix.

## What arrives

- A HEALTHY or ISSUES FOUND verdict for the README.
- A finding for every problem, with its rule ID, the README line number, the observed problem, and the fix.
- Live status, HTTP status, and age in hours for every badge found.
- Health results for MCP endpoints named by badge `target=` or `url=` parameters, plus every MCP endpoint in the README with `--probe-endpoints`.
- Human-readable text output, or structured JSON with `--json` for CI and agents.
- Exit codes built for pipelines: 0 healthy, 1 issues found, 2 usage or runtime error.
- A zero-dependency Node 22 CLI plus `SKILL.md` so coding agents can run the check themselves.

## Price

Free and open source under the MIT license.

## Run it

```bash
node cli.mjs check ./README.md
```

Check a remote README and get JSON:

```bash
node cli.mjs check https://raw.githubusercontent.com/owner/repo/main/README.md --json
```

Use a 24 hour freshness window and probe every referenced MCP endpoint:

```bash
node cli.mjs check ./README.md --max-age-hours 24 --probe-endpoints
```

Run the test suite:

```bash
npm test
```

Full command reference, rule IDs, and JSON schema: [SKILL.md](SKILL.md).
