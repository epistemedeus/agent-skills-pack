---
name: x402-mpp-preflight
description: Inspect an HTTP 402 Payment Required challenge (x402, MPP, L402) for price, currency unit, price drift, buy_url safety, expiry, and payee address, and return ALLOW or BLOCK before any payment. Use when an agent receives a 402 response or is about to pay a paid API, MCP tool, or agent endpoint.
---

# x402-mpp-preflight

Get a clear ALLOW or BLOCK verdict on an HTTP 402 payment challenge before spending a single unit. The CLI reads the challenge from a live endpoint with one unpaid request, or from a saved fixture, and reports the normalized price, currency, payee, and every finding as JSON.

## When to run it

1. An HTTP call, MCP tool call, or agent request returns 402 Payment Required.
2. Before authorizing any x402, MPP, or L402 payment.
3. When a previously seen paid endpoint may have changed price or payee.

## Run

```bash
node cli.mjs check --url https://api.example.com/paid --currency USDC --max-amount 0.05 --expected-amount 0.01 --allow-payee 0xYourPinnedPayee --json
```

From a saved 402 response:

```bash
node cli.mjs check --fixture ./challenge.json --currency USDC --max-amount 0.05 --json
```

Installed as a binary, the same commands run as `x402-mpp-preflight check ...`.

## Flags

| Flag | Meaning |
|---|---|
| `--url <url>` | Probe a live endpoint with one unpaid GET. Requires https. |
| `--fixture <path.json>` | Saved response `{ "status": 402, "url": "...", "headers": {...}, "body": ... }` or a bare challenge JSON object. |
| `--currency <USD\|USDC\|XNO\|sats>` | Currency you intend to pay in. A challenge priced in another currency is blocked. |
| `--max-amount <num>` | Spend cap, in the challenge currency. |
| `--expected-amount <num>` | Price you expect, in the challenge currency. |
| `--max-drift-pct <num>` | Upward drift allowed over the expected or baseline price. Default 0. |
| `--allow-payee <addr>` | Pinned payee. Repeatable. Any other payee is blocked. |
| `--baseline <path.json>` | Earlier JSON result from this CLI, or `{ "amount", "currency", "payTo" }`. Supplies the expected price and pinned payee. |
| `--allow-buy-host <host>` | Permit a `buy_url` on this host. Repeatable. |
| `--allow-http-localhost` | Permit http on localhost for local testing. |
| `--method <GET\|POST>` | HTTP method for `--url`. Default GET. |
| `--timeout-ms <num>` | Request timeout. Default 15000. |
| `--json` | Print the JSON result. |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | ALLOW: every check passed. |
| 1 | BLOCK: at least one block finding. Do not pay. |
| 2 | Usage or runtime error, for example a missing input, bad flag, unreadable file, or failed request. |

Act on the exit code: pay only on 0, stop on 1, and fix the input or retry on 2.

## Decision flow

1. Run `check` with `--currency` set to the currency you plan to pay in and `--max-amount` set to your spend cap.
2. Add `--expected-amount` or `--baseline` so price drift is caught.
3. Add `--allow-payee` with the payee you trust so a payee swap is caught.
4. Read `verdict`. On ALLOW, `challenge.selected` shows the exact offer that passed.

## Supported challenges

- x402 v1 and v2: `PAYMENT-REQUIRED` or `X-PAYMENT-REQUIRED` header (base64 JSON or raw JSON), and JSON bodies with `accepts[]` entries carrying `scheme`, `network`, `maxAmountRequired` or `amount`, `asset`, `payTo`, `resource`, `maxTimeoutSeconds`, and `extra`.
- MPP: `WWW-Authenticate: Payment ...` header parameters (including a base64url `request` parameter) and JSON bodies with `buy_url`, `payee`, `amount`, `currency`, `expires_at`.
- L402: `WWW-Authenticate: L402 macaroon=..., invoice=...`. The invoice amount is read in sats.

## Currencies

USD, USDC, XNO, and sats are kept strictly separate. Amounts are compared only within the same currency and are never converted. USDC amounts given in atomic units are reported twice: `amountAtomic` holds the raw micro-USDC value and `amount` holds the normalized USDC value. Atomic units are recognized when `extra.decimals` is declared, when `unit` says atomic, or when an x402 amount uses a known USDC contract as `asset` (6 decimals).

## Check IDs

| ID | Blocks when |
|---|---|
| `PAY-CHALLENGE` | The status is not 402, or no x402, MPP, or L402 challenge is present. |
| `PAY-CURR` | The currency is unknown or outside USD, USDC, XNO, sats; differs from `--currency` or the baseline currency; or a USDC integer amount has no declared decimals and could be whole or atomic. |
| `PAY-AMOUNT` | The amount is missing, negative, not a decimal, or a fractional sats value. |
| `PAY-CAP` | The normalized amount exceeds `--max-amount`. |
| `PAY-DRIFT` | The amount is above `--expected-amount` or the baseline amount by more than `--max-drift-pct`. |
| `PAY-ADDR` | The payee is missing or malformed for its rail. USDC payees are EVM addresses. XNO payees are `nano_` or `xrb_` addresses. sats payees are Lightning invoices, LNURLs, or Lightning addresses. USD payees are merchant IDs or HTTPS checkout links. |
| `PAY-ALLOW` | The payee differs from `--allow-payee` or the baseline payee (payee swap). |
| `PAY-URL` | The resource or `buy_url` is not https (http localhost passes only with `--allow-http-localhost`), carries credentials, or `buy_url` points to another origin without `--allow-buy-host`. |
| `PAY-EXP` | `expires_at` is in the past or invalid, or `maxTimeoutSeconds` is zero or negative. |

When a challenge lists several offers, the verdict is ALLOW if at least one offer passes every check, and `challenge.selected` names the cheapest passing offer. Findings on the other offers appear with severity `info`.

## JSON output schema

```json
{
  "verdict": "ALLOW",
  "ok": true,
  "protocol": "x402",
  "challenge": {
    "status": 402,
    "url": "https://api.example.com/paid",
    "version": 2,
    "sources": ["header:payment-required"],
    "offers": [
      {
        "index": 0,
        "source": "header",
        "scheme": "exact",
        "network": "eip155:8453",
        "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        "currency": "USDC",
        "amountRaw": "10000",
        "amount": "0.01",
        "amountAtomic": "10000",
        "decimals": null,
        "payTo": "0xddbeE715fEB5232aF1f2B0f07392aAA0c712E572",
        "resource": null,
        "buyUrl": null,
        "expiresAt": null,
        "maxTimeoutSeconds": 300,
        "amountBasis": "x402-usdc-contract-6-decimals"
      }
    ],
    "selected": { "index": 0, "amount": "0.01", "currency": "USDC" }
  },
  "findings": [
    { "id": "PAY-DRIFT", "severity": "block", "message": "...", "offer": 0 }
  ]
}
```

`verdict` is `ALLOW` or `BLOCK`, `ok` mirrors it, `protocol` is `x402`, `mpp`, `l402`, or null, and each finding has `id`, `severity` (`block`, `warn`, or `info`), `message`, and the `offer` index. A usage or runtime error with `--json` prints `{ "verdict": "ERROR", "ok": false, "error": "..." }` and exits 2.

## Test

```bash
npm test
```
