# mcp-load-latency-check

Know exactly how fast and how reliable your remote MCP endpoint is. One command benchmarks any MCP URL and returns p50, p95, and p99 latency, throughput, error rate, and a PASS or FAIL verdict against your SLOs.

**You get:** a latency table with min, mean, p50, p95, p99, and max in milliseconds, requests per second, ok and error counts, the error rate, the status code histogram, named SLO checks, a PASS or FAIL verdict with exit code, and a JSON report with `--json`.

**Price:** free, open-source CLI under the MIT license.

## Run it

```bash
node cli.mjs https://storegate-live-api-production.up.railway.app/mcp --requests 3 --concurrency 1 --warmup 1
```

Gate a deploy on p95, p99, and error rate:

```bash
node cli.mjs https://mcp.example.com/mcp --requests 100 --concurrency 10 --method tools/list --max-p95-ms 800 --max-p99-ms 1500 --max-error-rate 0.01 --json
```

Benchmark the health endpoint:

```bash
node cli.mjs https://mcp.example.com/mcp --method healthz --requests 20
```

## What it measures

| Metric | Meaning |
|---|---|
| `min`, `mean`, `max` | Fastest, average, and slowest measured request in ms |
| `p50`, `p95`, `p99` | Nearest-rank latency percentiles in ms |
| `rps` | Measured requests per second |
| `ok`, `errors`, `errorRate` | Successful and failed measured requests |
| `statusHistogram` | Count per HTTP status code |
| `verdict` | PASS or FAIL against `--max-p95-ms`, `--max-p99-ms`, and `--max-error-rate` |

Probes support JSON-RPC `initialize`, `tools/list`, and `ping` over Streamable HTTP with JSON and SSE responses, plus GET `/healthz`. Every probe carries `X-Pilot-QA: 1`.

See [SKILL.md](SKILL.md) for flags, exit codes, and the JSON output format.

## Test

```bash
npm test
```

## License

MIT
