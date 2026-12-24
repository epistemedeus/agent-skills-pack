---
name: mcp-load-latency-check
description: p50, p95, and p99 latency and reliability benchmark for any remote MCP endpoint. Runs warmup plus measured JSON-RPC initialize, tools/list, or ping probes over Streamable HTTP, or GET /healthz, at a chosen concurrency, parses JSON and SSE responses, captures Mcp-Session-Id, and returns PASS or FAIL against p95, p99, and error rate SLOs. Use before launch, after a deploy, or when an MCP client feels slow or flaky.
---

# mcp-load-latency-check

Measure how fast and how reliably a remote MCP endpoint answers. The CLI sends warmup requests, then a measured batch of probes at the concurrency you choose, times each one with `performance.now()`, and prints min, mean, p50, p95, p99, max, requests per second, ok, errors, error rate, the status code histogram, and a PASS or FAIL verdict.

Every probe carries `X-Pilot-QA: 1` so QA traffic stays separate in server telemetry.

## When to run it

1. Before listing or launching a remote MCP server, to record its baseline latency.
2. After a deploy, to confirm p95 and p99 stayed inside the SLO.
3. When an agent reports slow or intermittent MCP tool calls.
4. When comparing two MCP endpoints or regions under the same load.
5. In CI, using the exit code as the gate.

## Command

```bash
node cli.mjs <mcp-url> [options]
node cli.mjs --help
node cli.mjs --version
```

## Flags

| Flag | Meaning |
|---|---|
| `--requests <n>` | Measured requests, default 10 |
| `--concurrency <c>` | Parallel requests in flight, default 2 |
| `--warmup <w>` | Warmup requests before measuring, default 1, excluded from stats |
| `--method <m>` | `initialize` (default), `tools/list`, `ping`, or `healthz` |
| `--timeout <ms>` | Per-request timeout, default 10000 |
| `--max-p95-ms <ms>` | FAIL when p95 latency is above this value |
| `--max-p99-ms <ms>` | FAIL when p99 latency is above this value |
| `--max-error-rate <r>` | FAIL when the error rate is above this value, 0 to 1 |
| `--header "K: V"` | Add a request header; repeatable |
| `--json` | Print the JSON report |

## Examples

```bash
node cli.mjs https://storegate-live-api-production.up.railway.app/mcp --requests 3 --concurrency 1 --warmup 1
node cli.mjs https://mcp.example.com/mcp --requests 100 --concurrency 10 --method tools/list --max-p95-ms 800 --max-p99-ms 1500 --max-error-rate 0.01 --json
node cli.mjs https://mcp.example.com/mcp --method healthz --requests 20
```

## How it measures

1. JSON-RPC methods (`initialize`, `tools/list`, `ping`) go out as `POST` with `Content-Type: application/json` and `Accept: application/json, text/event-stream`. Both plain JSON bodies and SSE `data:` payloads are parsed. A returned `Mcp-Session-Id` is captured and replayed on later probes, together with the negotiated `MCP-Protocol-Version`.
2. `healthz` issues `GET /healthz` on the endpoint origin.
3. Warmup requests run first with the same concurrency and stay out of every statistic.
4. Measured requests run through a fixed pool of `--concurrency` workers.
5. A request counts as ok when it returns HTTP 2xx and, for JSON-RPC, a result without an `error` member. HTTP errors, JSON-RPC errors, unparseable bodies, timeouts, and network errors count as errors.
6. Percentiles use the nearest-rank method on the measured latencies. `rps` is measured requests divided by the measured phase wall time.
7. The verdict is PASS when every SLO you set is met and at least one measured request succeeded.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | PASS: every SLO met and at least one request succeeded |
| 1 | FAIL: an SLO breach, or every measured request failed |
| 2 | Usage or invalid arguments |

## JSON report

`--json` prints `url`, `probeUrl`, `method`, `config`, `warmup`, `sessionId`, `protocolVersion`, `elapsedMs`, `rps`, `count`, `ok`, `errors`, `errorRate`, `latencyMs` (`min`, `mean`, `p50`, `p95`, `p99`, `max`), `statusHistogram`, `errorKinds`, `slos`, `sloChecks`, `breaches`, `verdict`, and `exitCode`.

## Test

```bash
npm test
```
