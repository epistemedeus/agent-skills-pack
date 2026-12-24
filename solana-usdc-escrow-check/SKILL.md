---
name: solana-usdc-escrow-check
description: Verify a Solana USDC escrow or balance with read-only JSON-RPC before releasing work or settling. Checks mint authenticity (EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v, 6 decimals), token account state, owner, delegate and close authority safety, and an exact minimum USDC balance. Use when an agent must confirm that USDC is really held in an escrow or wallet on Solana.
---

# solana-usdc-escrow-check

Confirm in one command that a Solana account really holds the expected USDC. The CLI reads token accounts with the read-only JSON-RPC methods `getAccountInfo`, `getTokenAccountsByOwner`, and `getTokenAccountBalance`, applies six rule checks, and returns VERIFIED or FAILED with every check listed.

## When to run it

1. Before releasing delivered work, to confirm the escrow token account holds at least the agreed USDC amount.
2. Before settling or accepting a Solana USDC payment, to confirm the mint is the real USDC mint and not a look-alike token.
3. When an escrow counterparty could have set a delegate or close authority on the token account.
4. When confirming that a token account belongs to the expected wallet.
5. Offline, against a saved JSON fixture of RPC responses, for audits and repeatable reviews.

## Run

```bash
node cli.mjs check --owner <base58-pubkey> --min-usdc 100 --json
node cli.mjs check --token-account <base58-ata> --min-usdc 100 --expected-owner <base58-pubkey> --forbid-delegate --forbid-close-authority --json
node cli.mjs check --token-account <base58-ata> --fixture ./rpc-fixture.json --json
```

Installed as a binary, the same commands run as `solana-usdc-escrow-check check ...`.

## Flags

| Flag | Meaning |
|---|---|
| `--owner <pubkey>` | Wallet owner. Lists its USDC token accounts with `getTokenAccountsByOwner` filtered by the USDC mint and sums them. When none exist, it lists all SPL token accounts to tell an empty wallet from one holding only look-alike tokens. |
| `--token-account <ata>` | One token account. Reads it with `getAccountInfo`. |
| `--min-usdc <num>` | Minimum USDC balance required, up to 6 decimals. Default 0. |
| `--expected-owner <pubkey>` | Require the token account owner (wallet authority) to equal this key. |
| `--forbid-delegate` | Fail when a USDC token account has an active delegate. |
| `--forbid-close-authority` | Fail when a USDC token account has a close authority set. |
| `--rpc <url>` | Solana JSON-RPC URL. Default `SOLANA_RPC_URL`, then `https://api.mainnet-beta.solana.com`. |
| `--fixture <file.json>` | Offline mode using recorded RPC responses. |
| `--timeout <ms>` | RPC timeout. Default 15000. |
| `--json` | Structured JSON output. |

Provide exactly one of `--owner` or `--token-account`.

## Rules

| Rule | Pass condition |
|---|---|
| `SOL-ADDR` | Every supplied address matches `^[1-9A-HJ-NP-Za-km-z]{32,44}$` and decodes to 32 bytes. |
| `SOL-MINT` | The inspected token account uses mint `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` with 6 decimals and is owned by the SPL Token program. In owner mode, at least one USDC account exists, and non-USDC token accounts are left out of the balance. |
| `SOL-STATE` | Every USDC token account state is `initialized`. `frozen` or a missing state fails. |
| `SOL-BAL` | The USDC balance, summed with exact BigInt atomic math (6 decimals), is at least `--min-usdc`. The balance is cross-checked with `getTokenAccountBalance`. |
| `SOL-OWNER` | The token account owner equals `--expected-owner` when given, and in owner mode equals `--owner`. |
| `SOL-ESCROW-AUTH` | With `--forbid-delegate`, no active delegate. With `--forbid-close-authority`, no close authority set. Delegate and close authority are always reported. |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | VERIFIED: every rule passed |
| 1 | FAILED: insufficient balance, wrong mint, frozen account, owner mismatch, or unsafe authority |
| 2 | Usage error or RPC error |

## JSON output schema

`check --json`:

```json
{
  "ok": true,
  "verdict": "VERIFIED",
  "exitCode": 0,
  "mode": "token-account",
  "target": "<address>",
  "source": "<rpc url or fixture>",
  "usdcMint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "decimals": 6,
  "balanceAtomic": "100000000",
  "balanceUsdc": "100.000000",
  "minUsdc": "100.000000",
  "expectedOwner": null,
  "checks": [{ "id": "SOL-MINT", "ok": true, "message": "..." }],
  "accounts": [{
    "address": "<ata>", "exists": true, "isTokenAccount": true,
    "mint": "<mint>", "isUsdcMint": true, "owner": "<wallet>",
    "state": "initialized", "decimals": 6,
    "amountAtomic": "100000000", "amountUsdc": "100.000000",
    "delegate": null, "delegatedAmountAtomic": null,
    "closeAuthority": null, "programOwner": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
  }],
  "notes": [],
  "rpcMethods": ["getAccountInfo", "getTokenAccountBalance"]
}
```

On exit 2 with `--json`, the output is `{ "ok": false, "verdict": "ERROR", "exitCode": 2, "error": { "kind": "usage" | "rpc", "message": "..." } }`.

## Fixture format

```json
{
  "getAccountInfo": { "<address>": { "result": { "value": { } } } },
  "getTokenAccountsByOwner": { "<owner>": { "result": { "value": [] } } },
  "getTokenAccountBalance": { "<ata>": { "result": { "value": { "amount": "100000000", "decimals": 6 } } } }
}
```

Each entry can be a full JSON-RPC response (`{ "result": ... }` or `{ "error": ... }`) or the bare `result`.

## Test

```bash
npm test
```
