---
name: x402-bazaar-price-scout
description: Read-only x402 price scout. Sends one unpaid request to one or many HTTP 402 endpoints, decodes the x402 v1 JSON body and v2 PAYMENT-REQUIRED header quotes, checks v1/v2 parity, payTo, and the Base USDC asset, and compares each quote with the 1000 atomic Base USDC market floor as an exact multiple and market tier (AT_FLOOR, COMPETITIVE, PREMIUM, OVERPRICED). Fleet mode ranks endpoints by price and reports min, median, max, and the cheapest URL. Use to compare x402 prices before an agent picks where to buy.
---

# x402-bazaar-price-scout

Compare live x402 quotes across endpoints against the 1,000 atomic Base USDC market floor (0.001 USDC) and find the cheapest clean quote in one command.

## When to use

- Before an agent chooses among several paid x402 endpoints.
- To see how far a quote sits above the 1,000 atomic Base USDC market floor.
- To confirm the v1 JSON body and the v2 `PAYMENT-REQUIRED` header quote the same price, payee, and asset.
- To spot placeholder `payTo` addresses or a wrong USDC asset contract across a fleet of endpoints.

## Run

```bash
node cli.mjs https://x402-paywall-proxy-production.up.railway.app/api/paid
```

Scout a fleet and keep every quote at or below 20x the floor:

```bash
node cli.mjs https://api.example.com/a https://api.example.com/b --max-multiple 20 --sort price --json
```

Scout a list of URLs from a file:

```bash
node cli.mjs --urls-file ./urls.txt --sort url
```

## Usage

```
x402-bazaar-price-scout <url...> [--urls-file <path>] [--floor-atomic <n>] [--max-multiple <x>] [--method GET|POST] [--timeout <ms>] [--sort price|multiple|url] [--json]
```

| Option | Effect |
|---|---|
| `<url...>` | One or more HTTPS endpoints (http is accepted for localhost mocks) |
| `--urls-file <path>` | Adds URLs from a file, one per line (`#` comments allowed) or a JSON array |
| `--floor-atomic <n>` | Market floor in atomic Base USDC, default `1000` |
| `--max-multiple <x>` | Exit 1 when any quote is above this multiple of the floor |
| `--method GET\|POST` | Probe method, default GET |
| `--timeout <ms>` | Per-request timeout, default 15000 |
| `--sort price\|multiple\|url` | Result order, default `price` (cheapest first, unquoted last) |
| `--json` | Print the JSON report |

Each probe is one unpaid request carrying `X-Pilot-QA: 1` and no payment headers, so scouting spends nothing.

## What it reads

- **x402 v1:** the JSON response body `accepts[]` offer (`maxAmountRequired` or `amount`).
- **x402 v2:** the base64 JSON `PAYMENT-REQUIRED` header (or `X-PAYMENT-REQUIRED`) `accepts[]` offer.
- The exact-scheme offer on Base is picked first. `base` and `eip155:8453` count as the same network.
- Extracted fields: `atomicAmount` (BigInt math), `usdcAmount` (exact 6-decimal string), `network`, `asset`, `payTo`, `facilitator`, and the optional Stripe card checkout `buy_url`.
- When both v1 and v2 are present, parity compares amount, `payTo`, asset, network, and scheme.

## Market floor and tiers

The floor is 1,000 atomic Base USDC (0.001 USDC, 6 decimals), asset `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` on `eip155:8453`. The multiple is `atomicAmount / floor`, computed exactly with BigInt.

| Quote (atomic Base USDC) | Multiple | Tier |
|---|---|---|
| up to 1,000 (0.001 USDC) | up to 1.0x | `AT_FLOOR` |
| up to 10,000 (0.010 USDC) | up to 10.0x | `COMPETITIVE` |
| up to 50,000 (0.050 USDC) | up to 50.0x | `PREMIUM` |
| above 50,000 | above 50.0x | `OVERPRICED` |

## Checks per endpoint

| Check | Clean when |
|---|---|
| HTTP 402 | The endpoint answers HTTP 402 with an x402 quote |
| Parity | v1 body and v2 header agree on amount, `payTo`, asset, network, and scheme |
| `payTo` | A valid EVM address with a correct EIP-55 checksum, not a `0x0000...`, zero, burn, or `0x742d...` placeholder |
| Asset | Base USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` on Base with scheme `exact` |
| Max multiple | The quote is at or below `--max-multiple` when it is set |

The Base USDC treasury address is `0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee`; quotes that pay it are marked `(Base USDC treasury)`.

## Fleet summary

`fleet` reports `count`, `quoted`, `clean`, `minAtomic`, `medianAtomic` (average of the two middle quotes for an even count), `maxAtomic`, `cheapestUrl`, and the tier counts.

## Example output

```
x402-bazaar-price-scout 1.0.0: CLEAN  1/1 clean, 1 quoted
floor: 1000 atomic Base USDC (0.001000 USDC)  sort: price

HTTP  ATOMIC      USDC  MULTIPLE  TIER     STATUS  URL
402    20000  0.020000     20.0x  PREMIUM  CLEAN   https://x402-paywall-proxy-production.up.railway.app/api/paid

https://x402-paywall-proxy-production.up.railway.app/api/paid
  payTo: 0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee (Base USDC treasury)  network: eip155:8453
  asset: 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
  parity: v1 body and v2 header agree
  card checkout (USD): https://samedaydesk.com/first-use-report

fleet: count 1, quoted 1, min 20000, median 20000, max 20000 atomic USDC
cheapest: https://x402-paywall-proxy-production.up.railway.app/api/paid at 20000 atomic USDC (0.020000 USDC)
tiers: AT_FLOOR 0, COMPETITIVE 0, PREMIUM 1, OVERPRICED 0
```

The card checkout link is a Stripe option priced separately from the USDC quote and is printed on its own line.

## JSON report

```json
{
  "tool": "x402-bazaar-price-scout",
  "version": "1.0.0",
  "exitCode": 0,
  "verdict": "CLEAN",
  "readOnly": true,
  "paymentHeadersSent": false,
  "floor": { "atomic": "1000", "usdc": "0.001000", "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "network": "eip155:8453" },
  "maxMultiple": null,
  "sort": "price",
  "fleet": { "count": 1, "quoted": 1, "clean": 1, "minAtomic": "20000", "medianAtomic": "20000", "maxAtomic": "20000", "cheapestUrl": "...", "tiers": { "AT_FLOOR": 0, "COMPETITIVE": 0, "PREMIUM": 1, "OVERPRICED": 0 } },
  "results": [
    {
      "url": "...", "httpStatus": 402, "quoted": true, "ok": true,
      "atomicAmount": "20000", "usdcAmount": "0.020000", "multiple": "20.0", "tier": "PREMIUM",
      "network": "eip155:8453", "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      "payTo": "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee", "payToIsTreasury": true, "facilitator": null,
      "stripeFallback": { "buyUrl": "https://samedaydesk.com/first-use-report", "currency": "USD" },
      "v1": { "version": 1, "source": "JSON body", "amount": "20000" },
      "v2": { "version": 1, "source": "PAYMENT-REQUIRED header", "amount": "20000" },
      "parity": { "compared": true, "match": true, "mismatches": [] },
      "issues": []
    }
  ]
}
```

A usage error with `--json` prints `{"tool": "x402-bazaar-price-scout", "version": "1.0.0", "verdict": "ERROR", "exitCode": 2, "error": "..."}`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Every endpoint quoted cleanly, within `--max-multiple`, with valid `payTo` and asset |
| 1 | An endpoint breached `--max-multiple`, failed a parity, asset, or `payTo` check, or returned non-402 |
| 2 | Usage error |

## Test

```bash
npm test
```
