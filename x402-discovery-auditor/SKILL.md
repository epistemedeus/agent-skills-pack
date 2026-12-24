---
name: x402-discovery-auditor
description: Audit a domain, paid x402 endpoint, or local snapshot for x402 Bazaar discovery readiness. Reads /.well-known/x402 and sends one unpaid request (X-Pilot-QA: 1) to every listed paid endpoint, then checks the v2 PAYMENT-REQUIRED header, extensions.bazaar { info: { input, output }, schema }, the v1 body accepts[].outputSchema.input, v1/v2 quote parity on amount, payTo, asset, and network, valid non-placeholder payTo, the Base USDC asset on eip155:8453 or base, and the separate Stripe USD buy_url. Returns a 0 to 100 score, pass/warn/fail findings, and a PASS or FAIL verdict. Use before listing an x402 service in the Bazaar or after changing its 402 responses.
---

# x402-discovery-auditor

Score any x402 service for Bazaar discovery readiness in one unpaid command: a 0 to 100 score, every finding, and a PASS or FAIL verdict.

## When to use

- Before submitting an x402 API to the Bazaar or another agent marketplace.
- After changing a 402 response, price, payTo, or bazaar extension.
- To confirm `/.well-known/x402` lists the same prices and payTo that the live 402 responses quote.
- To audit a captured 402 response saved as a JSON snapshot, offline.

## Run

```bash
node cli.mjs https://x402-micro-fetch-production.up.railway.app
```

Audit one paid endpoint:

```bash
node cli.mjs https://x402-micro-fetch-production.up.railway.app/read --json
```

Audit a local snapshot:

```bash
node cli.mjs ./snapshot.json
```

## Usage

```
x402-discovery-auditor <url-or-file> [--method GET|POST] [--timeout <ms>] [--json] [--help] [--version]
```

| Argument or flag | Effect |
|---|---|
| `<url-or-file>` | A domain (`https://api.example.com`), a `/.well-known/x402` URL, a paid endpoint URL, or a local JSON snapshot |
| `--method GET\|POST` | Probe method for paid endpoints. Default: each method listed in `/.well-known/x402`, or GET |
| `--timeout <ms>` | Per-request timeout, default 15000 |
| `--json` | Print the JSON report |
| `--help` | Show usage |
| `--version` | Print `0.9.0` |

A domain target reads `/.well-known/x402` and probes every listed endpoint with its listed method. A paid endpoint target probes that endpoint and reads the domain's `/.well-known/x402`. Every probe is one unpaid request with `X-Pilot-QA: 1` and no payment headers, so an audit spends nothing. Up to 25 listed endpoints are probed per run.

## Snapshot files

| Format | Contents |
|---|---|
| Bundle | `{ "wellKnown": {...}, "challenges": [{ "url", "method", "status", "headers", "body" }] }` |
| Capture | `{ "url", "method", "status", "headers", "body" }`: one captured HTTP 402 response |
| Listing | A `/.well-known/x402` document |

## Checks

| Check | Pass when |
|---|---|
| `well-known-x402` | `GET /.well-known/x402` returns HTTP 200 JSON |
| `well-known-endpoints` | The listing names at least one paid endpoint |
| `well-known-pricing` | Every listed endpoint names a positive atomic amount, a valid payTo, Base USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, and network `base` or `eip155:8453` |
| `paid-endpoints-probed` | At least one unpaid 402 challenge was audited |
| `listing-live-consistency` | Listed amount and payTo match the live 402 quote |
| `stripe-buy-url` | An https Stripe `buy_url` priced in USD is published, separate from the USDC quote (warn when absent) |
| `http-402` | The unpaid request returns HTTP 402 |
| `v2-payment-required` | The base64 `PAYMENT-REQUIRED` header decodes to x402 v2 with `accepts[]` |
| `bazaar-extension` | `extensions.bazaar` has `info.input`, `info.output`, and `schema`, and `info` conforms to `schema` |
| `v1-output-schema` | The v1 body `accepts[]` carries `outputSchema.input` (warn when `discoverable` is not true) |
| `quote-parity` | v2 header and v1 body agree on amount, payTo, asset, and network |
| `payto` | Every payTo is a valid EVM address and not a `0x0000...`, zero, burn, or `0x742d...` placeholder |
| `asset-network` | Every offer prices in Base USDC on `base` or `eip155:8453` |

The score is the weighted share of passing checks, with each warning counting half. The verdict is PASS when no finding fails, otherwise FAIL. Quotes that pay the Base USDC treasury `0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee` are marked `(Base USDC treasury)`.

## Example output

```
x402-discovery-auditor 0.9.0: PASS  score 100/100  (62 pass, 0 warn, 0 fail)
target: https://x402-micro-fetch-production.up.railway.app  mode: domain
  [PASS] paid-endpoints-probed       audited 8 unpaid 402 challenge(s)
  [PASS] stripe-buy-url              Stripe USD checkout https://samedaydesk.com/first-use-report listed in 9 place(s), kept separate from the USDC quote
  [PASS] listing-live-consistency    /.well-known/x402 listing matches the live 402 quotes on amount and payTo
  [PASS] well-known-x402             GET /.well-known/x402 returned HTTP 200 JSON for service x402-micro-fetch
  [PASS] well-known-endpoints        lists 8 paid endpoint(s)
  [PASS] well-known-pricing          every listed endpoint prices in atomic Base USDC to a valid payTo on Base

GET https://x402-micro-fetch-production.up.railway.app/read  HTTP 402  1000 atomic USDC (0.001000 USDC)  score 100/100
  payTo: 0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee (Base USDC treasury)  network: eip155:8453
  [PASS] http-402                    unpaid GET returned HTTP 402
  [PASS] v2-payment-required         PAYMENT-REQUIRED header decodes to x402 v2 with 1 accepts[] offer(s)
  [PASS] bazaar-extension            extensions.bazaar { info: { input, output }, schema } present in the PAYMENT-REQUIRED header and info conforms to schema
  [PASS] v1-output-schema            v1 body accepts[].outputSchema.input present with discoverable: true
  [PASS] quote-parity                v2 header and v1 body agree on amount, payTo, asset, and network
  [PASS] payto                       payTo 0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee is valid (Base USDC treasury) across 3 offer(s)
  [PASS] asset-network               every offer prices in Base USDC 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 on Base

card checkout (USD): https://samedaydesk.com/first-use-report
```

## JSON report

```json
{
  "tool": "x402-discovery-auditor",
  "version": "0.9.0",
  "target": "https://x402-micro-fetch-production.up.railway.app",
  "mode": "domain",
  "readOnly": true,
  "paymentHeadersSent": false,
  "wellKnown": { "url": ".../.well-known/x402", "httpStatus": 200, "present": true, "listed": [{ "method": "GET", "url": ".../read" }], "score": 100 },
  "endpoints": [
    {
      "method": "GET", "url": ".../read", "httpStatus": 402,
      "atomicAmount": "1000", "usdcAmount": "0.001000",
      "payTo": "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee",
      "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "network": "eip155:8453",
      "bazaar": true, "v1Discoverable": true,
      "parity": { "compared": true, "match": true, "mismatches": [] },
      "score": 100,
      "findings": [{ "id": "http-402", "scope": "GET .../read", "status": "pass", "weight": 10, "message": "unpaid GET returned HTTP 402" }]
    }
  ],
  "stripeFallback": { "buyUrl": "https://samedaydesk.com/first-use-report", "buyUrls": ["https://samedaydesk.com/first-use-report"], "currency": "USD" },
  "findings": [],
  "score": 100,
  "counts": { "pass": 62, "warn": 0, "fail": 0 },
  "verdict": "PASS",
  "exitCode": 0
}
```

## Exit codes

| Code | Meaning |
|---|---|
| 0 | PASS: no failing finding |
| 1 | FAIL: at least one failing finding |
| 2 | Usage error |

## Test

```bash
npm test
```
