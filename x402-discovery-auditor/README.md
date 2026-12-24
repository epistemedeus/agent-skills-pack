# x402-discovery-auditor

Score any x402 service for Bazaar discovery readiness in one unpaid command. You get a 0 to 100 score, a list of pass, warn, and fail findings for `/.well-known/x402` and every paid endpoint, and a PASS or FAIL verdict with a matching exit code.

## Install

```bash
git clone https://github.com/epistemedeus/agent-skills-pack
cd agent-skills-pack/skills/x402-discovery-auditor
npm test
```

Node 22 or newer. Zero dependencies.

## Use

```bash
node cli.mjs https://x402-micro-fetch-production.up.railway.app
node cli.mjs https://x402-micro-fetch-production.up.railway.app/read --json
node cli.mjs https://x402-micro-fetch-production.up.railway.app --method POST
node cli.mjs ./snapshot.json --json
```

Live result on x402-micro-fetch: `PASS  score 100/100  (62 pass, 0 warn, 0 fail)`, 8 unpaid 402 challenges audited at 1000 atomic USDC (0.001000 USDC) to the Base USDC treasury `0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee`.

## What it checks

- `/.well-known/x402` returns JSON and lists paid endpoints with atomic Base USDC prices and a valid payTo.
- Each paid endpoint answers the unpaid probe with HTTP 402.
- The v2 `PAYMENT-REQUIRED` header decodes and carries `extensions.bazaar` with `info.input`, `info.output`, and a `schema` that `info` conforms to.
- The v1 body `accepts[]` carries `outputSchema.input` with `discoverable: true`.
- The v2 header and v1 body agree on amount, payTo, asset, and network.
- payTo is a real address, never a `0x0000...` or `0x742d...` placeholder.
- Every offer prices in Base USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` on `eip155:8453` or `base`.
- The Stripe `buy_url` is an https USD checkout, reported on its own line apart from the USDC quote.
- The listing matches the live quotes on amount and payTo.

## JSON output

```bash
node cli.mjs https://x402-micro-fetch-production.up.railway.app --json
```

```json
{
  "tool": "x402-discovery-auditor",
  "version": "0.9.0",
  "mode": "domain",
  "score": 100,
  "counts": { "pass": 62, "warn": 0, "fail": 0 },
  "verdict": "PASS",
  "exitCode": 0,
  "endpoints": [{ "method": "GET", "url": ".../read", "httpStatus": 402, "atomicAmount": "1000", "score": 100 }],
  "stripeFallback": { "buyUrl": "https://samedaydesk.com/first-use-report", "currency": "USD" },
  "findings": [{ "id": "well-known-x402", "scope": "well-known", "status": "pass", "weight": 10, "message": "GET /.well-known/x402 returned HTTP 200 JSON for service x402-micro-fetch" }]
}
```

## Exit codes

| Code | Meaning |
|---|---|
| 0 | PASS |
| 1 | FAIL |
| 2 | Usage error |

## Next step

Fix every failing finding, rerun the audit, and list the service once it returns PASS.
