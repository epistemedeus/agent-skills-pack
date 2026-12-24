# mcp-traffic-funnel

See your agentic conversion funnel and settled revenue across MCP services in one command. Point it at any `/api/metrics` endpoint or saved JSON snapshot and get discovery, initialize, tools/list, tools/call, paid 402 challenges, and settled payments with step-to-step conversion rates.

**What arrives:** a zero-dependency Node 22 CLI and Agent Skill that normalizes the metrics shapes used by Plan 40 services such as storegate-live-api, agent-spec-diff, agent-receipt-oracle, mcp-oauth-shim, and x402-paywall-proxy. It separates external traffic from qa_excluded traffic, builds per-service and aggregate funnels, and prints a revenue ledger with each currency on its own row. Output comes as a table, Markdown, or JSON. Live reads send the `X-Pilot-QA: 1` header so funnel reads stay out of external traffic counters.

**Price:** free, open-source CLI under the MIT license.

## Run it

```bash
node cli.mjs report https://agent-spec-diff-production.up.railway.app https://x402-paywall-proxy-production.up.railway.app
```

Markdown for reports:

```bash
node cli.mjs report https://storegate-live-api-production.up.railway.app --format markdown
```

JSON with a traffic threshold:

```bash
node cli.mjs report https://agent-receipt-oracle-production.up.railway.app --format json --min-external 100
```

Offline from a saved snapshot:

```bash
node cli.mjs report ./snapshots/metrics.json
```

## Revenue ledger

Each currency is summed and printed on its own row.

| Currency | Precision |
|---|---|
| USD | 2 decimals |
| USDC | 6 decimals, exact atomic BigInt math |
| XNO | 6 decimals |
| sats | whole units |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Report built and threshold met |
| 1 | Threshold not met, or a source answered with an HTTP error or invalid JSON |
| 2 | Usage error, missing snapshot file, or unreachable source |

## Test

```bash
npm test
```

License: MIT.
