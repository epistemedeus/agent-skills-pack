---
name: x402-bazaar-audit
description: Read-only live HTTP 402 audit that compares a PayAI Bazaar catalog entry or catalog list against the live endpoint quote, and validates x402 v2 extensions.bazaar and v1 outputSchema.input discovery. Flags price drift, payTo swaps, placeholder payTo addresses, wrong Base USDC asset or network, spend cap breaches, and unsafe card buy_url fallbacks. Use before an agent pays an x402 endpoint or trusts a Bazaar listing.
---

# x402-bazaar-audit

Get a PASS or FAIL verdict on whether a live x402 HTTP 402 endpoint matches its PayAI Bazaar catalog listing and meets PayAI Bazaar discovery rules. The CLI sends one unpaid request per endpoint, or reads a saved fixture. It never signs, never attaches payment headers, and never moves funds.

## When to run it

1. Before an agent pays an x402 endpoint found in the PayAI Bazaar catalog.
2. When checking whether a catalog price is stale or has drifted upward.
3. When confirming the live `payTo` still matches the catalog and the pinned treasury `0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee`.
4. When publishing an x402 endpoint that should be discoverable in the PayAI Bazaar.
5. When auditing every listing in a Bazaar catalog list at once.

## Commands

```bash
node cli.mjs audit --url <endpoint> [--catalog <file-or-url>] [options]
node cli.mjs audit --fixture <file.json> [--catalog <file-or-url>] [options]
node cli.mjs audit --catalog <catalog-list.json> [options]
node cli.mjs --help
node cli.mjs --version
```

## Flags

| Flag | Meaning |
|---|---|
| `--url <endpoint>` | Probe one live endpoint with one unpaid request. https, or http on localhost. |
| `--catalog <file-or-url>` | Catalog entry, or a list (array, `items[]`, `resources[]`). A list without `--url` or `--fixture` audits every entry against its own `resource` URL. |
| `--fixture <file.json>` | Saved response `{ "status": 402, "url": "...", "headers": {...}, "body": {...} }` or a bare 402 JSON body. |
| `--method <GET\|POST>` | HTTP method for live probes. Default GET. |
| `--allow-payto <addr>` | Pinned `payTo`. Repeatable. |
| `--max-usdc <num>` | Cap in whole USDC, for example `0.05`. |
| `--timeout <ms>` | Request timeout in milliseconds. Default 15000. |
| `--json` | Print the JSON report. |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | PASS: every applicable rule passed for every endpoint. |
| 1 | Audit failure: drift, payTo swap, invalid Bazaar schema, or another failed rule. |
| 2 | Usage or runtime error, such as a bad flag, unreadable file, or unreachable endpoint. |

## Rules

| Rule | Passes when |
|---|---|
| `BZ-402-STATUS` | The endpoint returns HTTP 402 with a base64 JSON `PAYMENT-REQUIRED` header and/or a JSON `accepts[]` body. |
| `BZ-V2-EXT` | x402 v2 `extensions.bazaar` has `info.input`, `info.output`, and a JSON `schema` object. |
| `BZ-V1-OUT` | x402 v1 `accepts[].outputSchema.input` has `type` and one of `method`, `bodyType`, `queryParams`, or `bodyFields`. |
| `BZ-CAT-PRICE` | The catalog USDC atomic amount equals the live quote. Upward drift and stale mismatches fail. Skipped when no catalog is given. |
| `BZ-CAT-PAYTO` | Every `payTo` is a valid EIP-55 EVM address, not a `0x0000` or `0x742d` placeholder, matches `--allow-payto` when pinned, and equals the catalog `payTo`. |
| `BZ-CAT-NET` | Every offer uses Base USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, network `eip155:8453` for v2 and `base` for v1, and the catalog network and asset agree. |
| `BZ-MAX-USDC` | Every live USDC amount is at or under `--max-usdc`. Skipped when no cap is given. |
| `BZ-FALLBACK` | An optional card `buy_url` uses https and carries no USDC settlement fields or atomic amounts. Skipped when no `buy_url` is present. |

## JSON output

```json
{
  "tool": "x402-bazaar-audit",
  "version": "1.0.0",
  "mode": "single | batch",
  "source": "https://api.example.com/paid",
  "verdict": "PASS | FAIL | ERROR",
  "exitCode": 0,
  "summary": { "total": 1, "passed": 1, "failed": 0, "errors": 0 },
  "results": [
    {
      "resource": "https://api.example.com/paid",
      "status": 402,
      "verdict": "PASS",
      "failedRules": [],
      "versions": [1, 2],
      "live": { "version": 2, "network": "eip155:8453", "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "payTo": "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee", "amountAtomic": "50000", "amountUsdc": "0.05" },
      "offers": [],
      "bazaar": { "input": {}, "output": {}, "hasSchema": true },
      "fallback": { "buy_url": "https://buy.stripe.com/...", "path": "body.stripe_options.buy_url" },
      "catalog": { "resource": "...", "amountAtomic": "50000", "amountUsdc": "0.05", "payTo": "...", "network": "base", "asset": "..." },
      "rules": [ { "id": "BZ-402-STATUS", "description": "...", "status": "pass | fail | skip", "details": ["..."] } ]
    }
  ]
}
```

A usage error with `--json` prints `{ "tool", "version", "verdict": "ERROR", "exitCode": 2, "error" }`.

## Examples

```bash
node cli.mjs audit --url https://api.example.com/paid --catalog ./examples/catalog-entry.json --json
node cli.mjs audit --catalog ./examples/catalog-list.json
node cli.mjs audit --fixture ./examples/dual-402.json --catalog ./examples/catalog-entry.json --max-usdc 0.05 --json
```
