---
name: payai-bazaar-preflight
description: Read-only preflight for x402 v1 and v2 HTTP 402 responses and PayAI Bazaar listings. Validates the PAYMENT-REQUIRED header and JSON body, extensions.bazaar and outputSchema.input discovery, Base USDC asset and network, payTo safety, the https card buy_url fallback, a USDC spend cap, and stale catalog quotes against the live quote. Use before an agent pays an x402 endpoint or trusts a PayAI Bazaar catalog price.
---

# payai-bazaar-preflight

Get a PASS or FAIL verdict on an x402 HTTP 402 challenge and its PayAI Bazaar listing before any payment. The CLI sends one unpaid request to a live endpoint, or reads a saved fixture, and reports every rule result, the normalized USDC quote, the payTo address, and the card fallback as JSON or text. It never signs, never attaches payment headers, and never moves funds.

## When to run it

1. An HTTP call or MCP tool call returns 402 Payment Required and the agent is deciding whether to pay.
2. Before trusting a price copied from a PayAI Bazaar catalog entry.
3. When publishing or auditing an x402 endpoint that should be discoverable in the PayAI Bazaar.
4. When a pinned payTo treasury or a USDC spend cap must be enforced.

## Run

Live endpoint:

```bash
node cli.mjs check --url https://api.example.com/paid --catalog ./catalog-entry.json --allow-payto 0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee --max-usdc 0.05 --json
```

Saved 402 response, offline:

```bash
node cli.mjs check --fixture ./examples/dual-402.json --catalog ./examples/catalog-entry.json --json
```

Installed as a binary, the same commands run as `payai-bazaar-preflight check ...`.

## Flags

| Flag | Meaning |
|---|---|
| `--url <url>` | Probe a live endpoint with one unpaid request. Uses https, or http on localhost. |
| `--fixture <path.json>` | Saved response `{ "status": 402, "url": "...", "headers": {...}, "body": {...} }` or a bare 402 JSON body. |
| `--catalog <path.json>` | PayAI Bazaar catalog entry, such as `{ "accepts": [...] }` or `{ "amount", "payTo", "network", "asset" }`. |
| `--allow-payto <addr>` | Pinned payTo address. Repeatable. |
| `--max-usdc <num>` | Spend cap in whole USDC, up to 6 decimals. |
| `--method <GET\|POST>` | HTTP method for `--url`. Default GET. |
| `--timeout-ms <num>` | Request timeout in milliseconds. Default 15000. |
| `--json` | Print the JSON result. |

Provide exactly one of `--url` or `--fixture`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | PASS: every applicable rule passed. Safe to proceed to the payment decision. |
| 1 | FAIL: stale quote, invalid Bazaar schema, unsafe payTo, or another failed rule. |
| 2 | Usage or runtime error, such as a missing input, a bad flag, an unreadable file, or a failed request. |

## Rules

| Rule | Passes when |
|---|---|
| `BAZAAR-402` | The status is HTTP 402 and an x402 v2 `PAYMENT-REQUIRED` header (base64 JSON) and/or a JSON `accepts[]` body is present and decodable. |
| `BAZAAR-V2-EXT` | When an x402 v2 challenge is present, `extensions.bazaar` has `info.input`, `info.output`, and a JSON `schema` object. HTTP input declares `type: "http"` with a valid method, and body methods declare `bodyType` and `body`. MCP input declares `type: "mcp"`, `toolName`, and `inputSchema`. |
| `BAZAAR-V1-SCHEMA` | When an x402 v1 offer is present, each v1 `accepts[].outputSchema.input` exists with `type` and `method`, `bodyType`, `queryParams`, or `bodyFields`. |
| `BAZAAR-ASSET` | Every offer uses asset `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, network `eip155:8453` for v2 or `base` for v1, and an integer atomic amount. |
| `BAZAAR-PAYTO` | Every `payTo` is a `0x` 40-hex EVM address with a valid EIP-55 checksum when mixed case, is not a zero, `0x0000`, `0x742d`, or burn placeholder, and matches `--allow-payto` when given. |
| `BAZAAR-DRIFT` | When `--catalog` is given, the live quote matches the catalog on amount, `payTo`, network (`base` and `eip155:8453` compare equal), and asset. |
| `BAZAAR-CAP` | When `--max-usdc` is given, every offer amount, normalized from 6-decimal atomic units, is at or under the cap. |
| `BAZAAR-FALLBACK` | When a card `buy_url` is present, it uses https, the card option is priced in its own card currency, and the card price is kept separate from USDC atomic amounts. |

A rule that does not apply, such as `BAZAAR-DRIFT` with no catalog, reports `skip` and counts as passing.

## JSON output

```json
{
  "tool": "payai-bazaar-preflight",
  "version": "1.0.0",
  "verdict": "PASS",
  "exitCode": 0,
  "failedRules": [],
  "source": { "kind": "fixture", "status": 402, "url": "https://api.example.com/paid" },
  "challenge": {
    "header": "PAYMENT-REQUIRED",
    "versions": [1, 2],
    "offers": [
      { "version": 2, "sources": ["PAYMENT-REQUIRED"], "scheme": "exact", "network": "eip155:8453", "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "payTo": "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee", "amountAtomic": "50000", "amountUsdc": "0.05" }
    ],
    "selected": { "version": 2, "amountAtomic": "50000", "amountUsdc": "0.05" },
    "bazaar": { "input": { "type": "http", "method": "GET" }, "output": { "type": "json" }, "hasSchema": true },
    "fallback": { "buy_url": "https://buy.stripe.com/...", "path": "body.stripe_options.buy_url" }
  },
  "catalog": { "amountAtomic": "50000", "amountUsdc": "0.05", "payTo": "0x...", "network": "base", "asset": "0x..." },
  "rules": [ { "id": "BAZAAR-402", "status": "pass", "details": ["..."] } ]
}
```

`amountAtomic` is the integer 6-decimal USDC amount from the challenge. `amountUsdc` is the same amount in whole USDC.

## Test

```bash
npm test
```
