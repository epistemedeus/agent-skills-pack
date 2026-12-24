---
name: mcp-traffic-funnel
description: Poll one or more MCP /api/metrics endpoints or local JSON snapshots and print an agentic conversion funnel (discovery, initialize, tools_list, tools_call, paid_402_challenges, settled_payments) with step-to-step conversion rates, external vs qa_excluded traffic, and a revenue ledger that lists each currency on its own row. Use to measure agent traffic and settled revenue across MCP services.
---

# mcp-traffic-funnel

Turn raw `/api/metrics` JSON into a clear agentic funnel and a revenue ledger in one command. The CLI reads live endpoints or saved snapshots, normalizes the different counter shapes used by MCP services, and prints per-service funnels plus an aggregate summary. Live reads are plain GET requests that send the `X-Pilot-QA: 1` header, so funnel reads stay out of external traffic counters.

## When to run it

1. To see how many agents move from discovery to `initialize`, `tools/list`, `tools/call`, a paid 402 challenge, and a settled payment.
2. To compare funnels across several MCP services in one report.
3. To read settled revenue per currency from metrics.
4. To check that external agent traffic clears a minimum threshold in CI or monitoring.
5. To analyze a saved metrics snapshot offline.

## Commands

```bash
node cli.mjs report <url-or-file...> [--format table|markdown|json] [--min-external <n>] [--timeout <ms>]
node cli.mjs <url-or-file...> [options]
node cli.mjs --help
node cli.mjs --version
```

A base service URL such as `https://agent-spec-diff-production.up.railway.app` gets `/api/metrics` appended. A path ending in `.json` or an existing file is read as a snapshot.

## Flags

| Flag | Meaning |
|---|---|
| `--format table` | ASCII tables, the default. |
| `--format markdown` | Markdown tables for reports and docs. |
| `--format json` | Full JSON report. `--json` is a shortcut. |
| `--min-external <n>` | Exit 1 when aggregate external traffic is below n. |
| `--timeout <ms>` | Per-request timeout. Default 10000. |

## Funnel stages

| Stage | Read from |
|---|---|
| `discovery` | `funnel.discovery`, or route counts for `/.well-known/*`, `/llms.txt`, and `/`. |
| `initialize` | `funnel.initialize`, `mcp_initialize`, or an `mcp_methods` map. |
| `tools_list` | `funnel["tools/list"]`, `mcp_tools_list`, or an `mcp_methods` map. |
| `tools_call` | `funnel["tools/call"]`, `mcp_tools_call`, an `mcp_methods` map, or the sum of `mcp_tools`. |
| `paid_402_challenges` | `challenges_402`, `deep_patch_402s`, `watch_402_issued`, `funnel["402_challenge"]`, or `by_status["402"]`. |
| `settled_payments` | `settled_payments`, `paid_x402`, `settlements`, or `funnel.paid_conversion`. |

Each stage after `discovery` shows its step conversion: stage count divided by the previous stage count, as a percentage with one decimal. It prints `-` when the previous stage is 0.

## Traffic split

`external` comes from explicit external counters, or from `total_requests` when the endpoint marks QA traffic as excluded (`qa_excluded: true` or `excludes_header`). `qa_excluded` comes from `qa_requests_excluded`, `qa_requests`, or a nested `qa` bucket.

## Revenue ledger

The ledger has one row per currency, always in this order, and each currency is summed on its own:

`USD`: card settlements, shown with 2 decimals.
`USDC`: x402 settlements, exact 6-decimal math from atomic units with BigInt.
`XNO`: shown with 6 decimals.
`sats`: whole units.

Revenue is read from a `revenue`, `payments`, or `earnings` object keyed by currency, from an array of `{ "currency": ..., "amount": ... }` items, or from flat fields such as `settled_usdc_atomic` or `revenue_usd_cents`. A currency the endpoint does not report shows amount 0 and `reported: false`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Report built, every source read, threshold met. |
| 1 | Aggregate external traffic is below `--min-external`, or a source answered with an HTTP error or invalid JSON. |
| 2 | Usage error, missing snapshot file, or unreachable source. |

## JSON output schema

```json
{
  "tool": "mcp-traffic-funnel",
  "version": "1.0.0",
  "generated_at": "ISO-8601",
  "ok": true,
  "exit_code": 0,
  "services": [
    {
      "source": "input URL or file",
      "kind": "http | file",
      "name": "service name",
      "ok": true,
      "status": "ok | http-error | invalid-json | unreachable | timeout | missing-file",
      "httpStatus": 200,
      "metricsUrl": "resolved /api/metrics URL",
      "external": 0,
      "qa_excluded": 0,
      "total_requests": 0,
      "traffic_basis": "explicit_external | total_with_qa_excluded | total_requests | none",
      "funnel": [{ "stage": "discovery", "count": 0, "step_conversion_pct": null }],
      "revenue": [{ "currency": "<code>", "amount": "<decimal string>", "settlements": 0, "reported": false }],
      "notes": []
    }
  ],
  "aggregate": {
    "sources": 1,
    "ok_sources": 1,
    "failed_sources": 0,
    "external": 0,
    "qa_excluded": 0,
    "funnel": [],
    "revenue": [],
    "min_external": null,
    "below_min_external": false
  }
}
```

## Examples

```bash
node cli.mjs report https://agent-spec-diff-production.up.railway.app
node cli.mjs report https://storegate-live-api-production.up.railway.app https://x402-paywall-proxy-production.up.railway.app --format markdown
node cli.mjs report ./snapshots/metrics.json --format json
node cli.mjs report https://agent-receipt-oracle-production.up.railway.app --min-external 100
```
