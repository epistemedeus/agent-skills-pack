---
name: x402-buyer-preflight
description: Read-only buyer-side pre-spend gate for HTTP 402 x402 endpoints. Sends one unpaid request or reads a saved fixture, checks that the x402 v1 JSON body and v2 PAYMENT-REQUIRED header quote the same atomic USDC amount, payTo, Base USDC asset, and network, validates payTo and the facilitator, and compares the quote with the 1000 atomic USDC market benchmark and the buyer's spend caps. Returns SAFE_TO_PAY or DO_NOT_PAY. Use before an autonomous agent pays any x402 endpoint.
---

# x402-buyer-preflight

Check an x402 payment challenge before paying it. The CLI sends one unpaid, read-only request to the endpoint with `X-Pilot-QA: 1`, or reads a saved 402 fixture. It decodes the x402 v1 `accepts[]` JSON body and the v2 base64 `PAYMENT-REQUIRED` header, runs six rules, and prints `SAFE_TO_PAY` or `DO_NOT_PAY` with the exact reason.

## When to run it

1. Before an autonomous agent pays any HTTP 402 x402 endpoint.
2. When a 402 challenge arrives from a new or unknown seller.
3. When enforcing a buyer spend policy with `--max-atomic`, `--max-usdc`, or `--max-benchmark-multiple`.
4. When the buyer only pays a known payee, with `--allow-payto`.
5. When reviewing a saved 402 response offline, with `--fixture`.

## Commands

```bash
node cli.mjs check --url <endpoint> [--method GET|POST] [options]
node cli.mjs check --fixture <file.json> [options]
node cli.mjs --help
node cli.mjs --version
```

Provide exactly one source: `--url` or `--fixture`.

## Flags

| Flag | Meaning |
|---|---|
| `--url <endpoint>` | Send one unpaid request and read the HTTP 402 challenge (https, or http on localhost) |
| `--fixture <file.json>` | Read a saved 402 response `{status, headers, body}` |
| `--method GET\|POST` | Probe method for `--url`, default GET |
| `--max-atomic <int>` | Exit 1 when the quote is above this atomic USDC amount |
| `--max-usdc <num>` | Exit 1 when the quote is above this USDC amount, for example `0.05` |
| `--max-benchmark-multiple <num>` | Exit 1 when the quote is above this multiple of 1000 atomic USDC |
| `--allow-payto <addr>` | Require `payTo` to be this address; repeatable or comma separated |
| `--allow-facilitator <url>` | Add an HTTPS facilitator to the trusted allowlist; repeatable |
| `--timeout <ms>` | Request timeout in milliseconds, default 15000 |
| `--json` | Print the JSON report |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | `SAFE_TO_PAY`: every rule passed |
| 1 | `DO_NOT_PAY`: parity mismatch, bad `payTo`, bad asset or network, bad facilitator, over cap, or not a dual v1 and v2 HTTP 402 |
| 2 | Usage or runtime error, such as a missing source, unknown flag, invalid cap, or unreachable host |

## Rules

| Rule | What it confirms |
|---|---|
| `BUY-402` | The endpoint answered HTTP 402 with both the x402 v1 JSON body `accepts[]` and the v2 `PAYMENT-REQUIRED` base64 header |
| `BUY-PARITY` | v1 `maxAmountRequired` and v2 `amount` match, and `payTo`, `asset`, `scheme`, and network match, with `base` equal to `eip155:8453`. Any difference fails, which catches a header versus body bait and switch |
| `BUY-PAYTO` | `payTo` is a 0x-prefixed 40-hex EVM address, passes the EIP-55 checksum when mixed case, is not a `0x0000` or `0x742d` placeholder, and is in `--allow-payto` when that flag is set |
| `BUY-ASSET` | `asset` is Base USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, network is `base` or `eip155:8453`, and scheme is `exact` |
| `BUY-FACILITATOR` | A facilitator named in the challenge uses HTTPS and is on the trusted allowlist: `https://facilitator.payai.network`, `https://x402.org/facilitator`, `https://api.cdp.coinbase.com/platform/v2/x402`, plus any `--allow-facilitator` |
| `BUY-BENCHMARK` | The quote is a positive atomic amount within `--max-atomic`, `--max-usdc`, and `--max-benchmark-multiple` |

## Benchmark multiple

The market benchmark is `1000` atomic USDC, which is `0.001000` USDC. The multiple is `quote / 1000`, computed with exact BigInt math.

| Quote (atomic USDC) | Multiple | Classification |
|---|---|---|
| 1000 | 1.0x | `AT_BENCHMARK` |
| 10000 | 10.0x | `MODERATE` |
| 50000 | 50.0x | `PREMIUM` |
| above 50000 | above 50.0x | `HIGH_MULTIPLE` |

- `AT_BENCHMARK`: at or below 1.0x
- `MODERATE`: above 1.0x, up to 10.0x
- `PREMIUM`: above 10.0x, up to 50.0x
- `HIGH_MULTIPLE`: above 50.0x

The classification is informational. Only a cap flag turns a high multiple into `DO_NOT_PAY`.

## JSON output

```json
{
  "tool": "x402-buyer-preflight",
  "version": "1.0.0",
  "verdict": "SAFE_TO_PAY",
  "exitCode": 0,
  "readOnly": true,
  "paymentHeadersSent": false,
  "source": "fixture:examples/clean-402.json",
  "httpStatus": 402,
  "quote": {
    "atomic": "1000",
    "usdc": "0.001",
    "payTo": "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee",
    "payToIsTreasury": true,
    "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "network": "eip155:8453"
  },
  "v1": { "version": 1, "source": "JSON body", "amount": "1000", "network": "base", "payTo": "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee" },
  "v2": { "version": 2, "source": "PAYMENT-REQUIRED header", "amount": "1000", "network": "eip155:8453", "payTo": "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee" },
  "parity": { "compared": true, "mismatches": [] },
  "benchmark": {
    "quoteAtomic": "1000",
    "quoteUsdc": "0.001",
    "benchmarkAtomic": "1000",
    "benchmarkUsdc": "0.001",
    "multiple": "1.0",
    "classification": "AT_BENCHMARK"
  },
  "caps": { "maxAtomic": null, "maxUsdc": null, "maxBenchmarkMultiple": null, "allowPayTo": [] },
  "checks": [
    { "id": "BUY-402", "status": "PASS", "detail": "..." },
    { "id": "BUY-PARITY", "status": "PASS", "detail": "...", "mismatches": [] },
    { "id": "BUY-PAYTO", "status": "PASS", "detail": "..." },
    { "id": "BUY-ASSET", "status": "PASS", "detail": "..." },
    { "id": "BUY-FACILITATOR", "status": "PASS", "detail": "...", "facilitators": [], "allowlist": [] },
    { "id": "BUY-BENCHMARK", "status": "PASS", "detail": "...", "benchmark": {} }
  ],
  "failedRules": []
}
```

A usage error with `--json` prints `{"tool": "x402-buyer-preflight", "version": "1.0.0", "verdict": "ERROR", "exitCode": 2, "error": "..."}`.

## Test

```bash
npm test
```
