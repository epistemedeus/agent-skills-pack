# agent-metrics-reader

See real external agent traffic next to internal QA traffic for every Railway or HTTP service in one table. Poll one service or a whole fleet, and get per-service and total external share in seconds.

## What Arrives

- An ASCII summary table with one row per service plus a `TOTAL` row: Service, Status, Latency ms, Total, External, QA, External %, Errors.
- A structured JSON report with `{ ok, polledAt, totals, services }` via `--json`.
- Native support for the Plan 40 `/api/metrics` field names (StoreGate, Agent-Spec-Diff, Receipt-Oracle) and common nested or flat metrics shapes.
- Bearer token auth, per-service timeouts, a services JSON file, and a `--min-external` traffic threshold.
- A standalone Agent Skill (`SKILL.md`) and a zero-dependency Node 22 CLI.

## Price

Free open-source CLI and Agent Skill under the MIT license.

## Next Action

Run it against your services:

```bash
node cli.mjs poll https://your-service.up.railway.app --min-external 1
```
