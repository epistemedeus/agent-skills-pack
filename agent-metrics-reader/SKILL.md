---
name: agent-metrics-reader
description: Poll /api/metrics across one or more Railway or HTTP services and summarize external agent traffic versus internal QA traffic as a table or JSON report. Use when checking whether a deployed service is receiving real external calls, comparing external share across services, or gating on a minimum external request count.
---

# agent-metrics-reader

Polls `GET /api/metrics` on one or more services in parallel and reports external traffic versus internal QA traffic per service and in total. Zero dependencies, Node 22 built-ins only. Each poll sends `X-Pilot-QA: 1` so the read itself is counted as QA by Plan 40 services.

## When to run it

- You deployed a service to Railway and want to know how many external agent calls it received versus internal QA calls.
- You monitor several services and want one table with totals and external share.
- A workflow should fail when a service is down or when aggregate external traffic is below a target (`--min-external`).

## Commands

```bash
node cli.mjs poll <url1> [url2 ...] [--services <services.json>] [--token <bearer>] [--timeout <ms>] [--min-external <n>] [--json]
node cli.mjs --help
node cli.mjs --version
```

A base URL such as `https://svc.up.railway.app` gets `/api/metrics` appended. A URL that already ends in `/api/metrics` is used as is.

## Flags

| Flag | Meaning | Default |
| --- | --- | --- |
| `--services <file.json>` | JSON array, or `{ "services": [...] }`, of URL strings or `{ "name", "url", "token" }` objects | None |
| `--token <bearer>` | Bearer token sent as `Authorization` (falls back to `METRICS_TOKEN`); a per-entry `token` in the services file wins | None |
| `--timeout <ms>` | Per-service timeout | `5000` |
| `--min-external <n>` | Exit `1` when aggregate external requests across healthy services are below `n` | None |
| `--json` | Print the JSON report instead of the table | Off |

## Supported metrics shapes

- Nested buckets: `external` / `qa` (also `internal`, `synthetic`, `smoke`) as numbers or objects with `requests`, `calls`, `unique_callers`, `errors`, `p95_ms`, `uptime_sec`.
- Containers: `traffic: { external, qa }`, `counts: { external_requests, qa_requests }`, `breakdown`, `by_source`.
- Flat: `external_requests` / `qa_requests`, `externalRequests` / `qaRequests` / `totalRequests`, `total_requests`.
- Plan 40 native: StoreGate `total_external_checks`, `unique_hosts_scanned`, `uptime_s`; Agent-Spec-Diff `total_requests` with `qa_excluded: true`; Receipt-Oracle `total_requests` plus `qa_requests_excluded`. When QA was excluded at record time, `total_requests` counts as external and reported QA requests are added to the total.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | All services healthy and external traffic meets `--min-external` |
| `1` | One or more services unreachable or failing (HTTP error, 401/403, timeout, invalid JSON), or aggregate external traffic below `--min-external` |
| `2` | Usage error (no targets, unknown flag, unreadable services file) |

## JSON output schema

```json
{
  "ok": true,
  "polledAt": "2026-12-24T08:51:00.000Z",
  "totals": {
    "services": 2, "healthy": 2, "failing": 0,
    "totalRequests": 250, "external": 200, "qa": 50,
    "externalSharePct": 80, "qaSharePct": 20, "errors": 3,
    "minExternal": null, "belowMinExternal": false
  },
  "services": [
    {
      "name": "service-a",
      "url": "https://service-a.up.railway.app",
      "metricsUrl": "https://service-a.up.railway.app/api/metrics",
      "ok": true,
      "status": "ok",
      "httpStatus": 200,
      "latencyMs": 42,
      "error": null,
      "service": "service-a",
      "totalRequests": 150, "external": 120, "qa": 30,
      "externalSharePct": 80, "qaSharePct": 20, "errors": 2,
      "uniqueCallers": 17, "p95Ms": 84, "uptimeSec": 3600,
      "qaExcluded": false, "shape": "nested.traffic"
    }
  ]
}
```

`status` is one of `ok`, `http-error`, `unauthorized`, `timeout`, `unreachable`, `invalid-json`, `invalid-url`.

## Examples

```bash
node cli.mjs poll https://storegate.up.railway.app https://spec-diff.up.railway.app
node cli.mjs poll --services services.json --json
node cli.mjs poll https://svc.up.railway.app --token "$METRICS_TOKEN" --min-external 10 --json
```
