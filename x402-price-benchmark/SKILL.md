---
name: x402-price-benchmark
description: Read-only benchmark of an x402 endpoint's exact Base USDC atomic quote against December 2026 Bazaar price percentiles (p10 to p95) or live catalog percentiles. Reports the estimated percentile rank and a BUDGET, COMPETITIVE, PREMIUM, or OUTLIER tier, checks payTo for placeholder addresses, and enforces optional percentile and USDC caps. Use before an agent pays an x402 endpoint or when pricing one.
---

# x402-price-benchmark

Benchmark an x402 endpoint's Base USDC quote against December 2026 Bazaar price percentiles. The CLI sends one unpaid request to the endpoint, or reads a saved 402 fixture or a direct atomic amount. It reads the x402 v2 `PAYMENT-REQUIRED` base64 header first, then the v1 JSON `accepts[]` body, and selects the exact-scheme offer in Base USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` on `base` or `eip155:8453`. Every probe carries `X-Pilot-QA: 1`.

## When to run it

1. Before an agent pays an x402 endpoint, to see where its price sits in the market.
2. When pricing a new x402 endpoint, to choose a competitive Base USDC amount.
3. When comparing prices within one category: `audit`, `data`, `inference`, or `compute`.
4. When enforcing a spend policy with `--max-percentile` or `--max-usdc`.
5. When a fresh Bazaar catalog is available, to benchmark against live percentiles with `--catalog`.

## Commands

```bash
node cli.mjs bench --url <endpoint> [--method GET|POST] [options]
node cli.mjs bench --fixture <file.json> [options]
node cli.mjs bench --atomic <integer> [options]
node cli.mjs --help
node cli.mjs --version
```

## Flags

| Flag | Meaning |
|---|---|
| `--url <endpoint>` | Send one unpaid request and read the HTTP 402 challenge |
| `--fixture <file.json>` | Read a saved 402 response `{status, headers, body}` or a bare challenge object |
| `--atomic <integer>` | Benchmark a direct atomic USDC amount, 6 decimals |
| `--method GET\|POST` | Probe method for `--url`, default GET |
| `--category <name>` | `all`, `audit`, `data`, `inference`, or `compute`, default `all` |
| `--catalog <file-or-url>` | Compute live percentiles from a Bazaar catalog array instead of the built-in table |
| `--max-percentile <num>` | Exit 1 when the estimated percentile is above this value, 0 to 100 |
| `--max-usdc <num>` | Exit 1 when the quote is above this USDC amount, for example `0.05` |
| `--timeout <ms>` | Request timeout in milliseconds, default 15000 |
| `--json` | Print the JSON report |

Provide exactly one source: `--url`, `--fixture`, or `--atomic`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | PASS: valid Base USDC quote, at or below p90, and within every cap |
| 1 | FAIL: OUTLIER above p90, `--max-percentile` or `--max-usdc` exceeded, placeholder or malformed `payTo`, non-402 status, or no valid Base USDC quote |
| 2 | Usage or runtime error, such as a missing source, unknown flag, or unreachable host |

## Benchmark tiers

| Tier | Range |
|---|---|
| `BUDGET` | quote at or below p25 |
| `COMPETITIVE` | quote above p25, up to p75 |
| `PREMIUM` | quote above p75, up to p90 |
| `OUTLIER` | quote above p90 |

## December 2026 Bazaar reference percentiles

Atomic USDC integers with 6 decimals, stored in `lib.mjs`. Override them with `--catalog`.

| Category | p10 | p25 | p50 | p75 | p90 | p95 |
|---|---|---|---|---|---|---|
| all | 1000 | 5000 | 10000 | 50000 | 100000 | 250000 |
| audit | 10000 | 25000 | 50000 | 100000 | 250000 | 500000 |
| data | 1000 | 2500 | 10000 | 25000 | 50000 | 100000 |
| inference | 5000 | 10000 | 25000 | 75000 | 200000 | 500000 |
| compute | 10000 | 50000 | 100000 | 250000 | 500000 | 1000000 |

## Percentile method

- The estimated percentile rank runs from 0 to 100. It is linearly interpolated between the anchor points (0, 0), (p10, 10), (p25, 25), (p50, 50), (p75, 75), (p90, 90), and (p95, 95). Above p95 it rises toward 100.
- `--catalog` accepts a JSON array of Bazaar entries, or an object with `items`, `resources`, `data`, `entries`, `listings`, or `results`. Each entry contributes its first exact-scheme Base USDC `accepts[]` amount, or a plain atomic number. Catalog percentiles use linear interpolation and round half up to atomic units.

## Checks

| Code | What it confirms |
|---|---|
| `PB-402-STATUS` | The endpoint answered HTTP 402 |
| `PB-402-QUOTE` | The challenge carries an exact-scheme Base USDC offer with a valid atomic amount |
| `PB-PAYTO` | `payTo` is a well formed EVM address and not a `0x0000` or `0x742d` placeholder |
| `PB-OUTLIER` | The quote is at or below p90 |
| `PB-MAX-PERCENTILE` | The estimated percentile is within `--max-percentile` |
| `PB-MAX-USDC` | The quote is within `--max-usdc` |

## JSON output

```json
{
  "tool": "x402-price-benchmark",
  "version": "1.0.0",
  "verdict": "PASS",
  "exitCode": 0,
  "mode": "live",
  "source": "url:https://api.example.com/paid (GET)",
  "category": "all",
  "readOnly": true,
  "paymentHeadersSent": false,
  "quote": {
    "atomic": "50000",
    "usdc": "0.05",
    "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "network": "eip155:8453",
    "payTo": "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee",
    "payToIsTreasury": true,
    "x402Version": 2,
    "decodedFrom": "v2 PAYMENT-REQUIRED header",
    "httpStatus": 402
  },
  "benchmark": {
    "label": "December 2026 Bazaar reference percentiles",
    "source": "builtin",
    "sampleSize": null,
    "percentiles": {
      "p10": { "atomic": "1000", "usdc": "0.001" },
      "p25": { "atomic": "5000", "usdc": "0.005" },
      "p50": { "atomic": "10000", "usdc": "0.01" },
      "p75": { "atomic": "50000", "usdc": "0.05" },
      "p90": { "atomic": "100000", "usdc": "0.1" },
      "p95": { "atomic": "250000", "usdc": "0.25" }
    }
  },
  "percentileRank": 75,
  "tier": "COMPETITIVE",
  "caps": { "maxPercentile": null, "maxUsdcAtomic": null, "maxUsdc": null },
  "findings": []
}
```

A usage error with `--json` prints `{"tool": "x402-price-benchmark", "version": "1.0.0", "verdict": "ERROR", "exitCode": 2, "error": "..."}`.

## Test

```bash
npm test
```
