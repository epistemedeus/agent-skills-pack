---
name: evm-token-safety-check
description: Check an EVM token on Base or Ethereum before swapping, pricing, or accepting it. Confirms the address is a deployed ERC-20 contract, decodes name, symbol, decimals and totalSupply, detects EIP-1967 upgradeable proxies, and verifies active DexScreener pairs, liquidity and 24h volume. Use when an agent needs a read-only token liquidity and contract sanity verdict.
---

# evm-token-safety-check

Get a PASS or SAFETY_FAIL verdict for any Base or Ethereum token in one command. The CLI sends read-only JSON-RPC calls (`eth_getCode`, `eth_call`, `eth_getStorageAt`) and one DexScreener GET, runs six rule checks, and lists every result.

## When to run it

1. Before swapping into a token, to confirm it is a real ERC-20 contract with active liquidity.
2. Before pricing a token from DEX data, to confirm the pairs are on the expected chain and carry enough liquidity.
3. Before accepting a token as payment or collateral, to catch EOAs, empty supplies, and thin markets.
4. When a token may be an upgradeable proxy whose logic can change.
5. Offline, against a saved JSON fixture of RPC and DexScreener responses, for repeatable reviews.

## Run

```bash
node cli.mjs check 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 --chain base --json
node cli.mjs check <token-address> --chain ethereum --min-liquidity 50000 --min-volume-24h 10000 --forbid-proxy --json
node cli.mjs check <token-address> --fixture ./token-fixture.json --json
```

Installed as a binary, the same commands run as `evm-token-safety-check check ...`.

## Flags

| Flag | Meaning |
|---|---|
| `--chain base\|ethereum` | Target chain (`eth` is accepted for ethereum). Default `base`. |
| `--min-liquidity <num>` | Minimum total DexScreener pair liquidity on the target chain. Default 10000. |
| `--min-volume-24h <num>` | Minimum total 24h volume across pairs on the target chain. Default 0. |
| `--forbid-proxy` | Treat an EIP-1967 upgradeable proxy as a failure instead of a warning. |
| `--rpc <url>` | JSON-RPC URL. Defaults: base `https://mainnet.base.org`, ethereum `https://ethereum-rpc.publicnode.com`, or `EVM_RPC_URL`. |
| `--dex-url <url>` | DexScreener API base URL. Default `https://api.dexscreener.com`, or `DEXSCREENER_BASE_URL`. |
| `--fixture <file.json>` | Offline mode using recorded RPC and DexScreener responses. |
| `--timeout <ms>` | Request timeout. Default 15000. |
| `--json` | Structured JSON output. |

## Rules

| Rule | Pass condition |
|---|---|
| `EVM-ADDR` | The address is `0x` plus 40 hex characters and is not the zero address. A bad address exits 2. |
| `EVM-CODE` | `eth_getCode` returns bytecode, so the address is a deployed contract and not an EOA. |
| `EVM-ERC20` | `symbol()` decodes as a dynamic string or bytes32, `decimals()` is in 0..18, and `totalSupply()` is greater than zero. `name()` is decoded and reported. |
| `EVM-PROXY` | The EIP-1967 implementation slot `0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc` is read. A set implementation is reported as a warning, or fails when `--forbid-proxy` is set. |
| `DEX-PAIRS` | DexScreener lists at least one pair for the token on the target chain. |
| `DEX-LIQ` | Total pair liquidity on the target chain is at least `--min-liquidity`, and total 24h volume is at least `--min-volume-24h`. |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | PASS: every rule passed |
| 1 | SAFETY_FAIL: EOA or undeployed address, failed ERC-20 sanity checks, zero pairs, low liquidity or volume, or forbidden proxy |
| 2 | Usage error or RPC / DexScreener error |

## JSON output schema

`check --json`:

```json
{
  "ok": true,
  "verdict": "PASS",
  "exitCode": 0,
  "chain": "base",
  "token": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  "sources": { "rpc": "<rpc url or fixture>", "dexscreener": "<dex url or fixture>" },
  "contract": {
    "hasCode": true, "codeSize": 1234,
    "name": "USD Coin", "nameEncoding": "string",
    "symbol": "USDC", "symbolEncoding": "string",
    "decimals": 6, "totalSupplyRaw": "1000000000000000", "totalSupply": "1000000000.000000"
  },
  "proxy": { "slot": "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc", "implementation": null, "isUpgradeableProxy": false },
  "market": {
    "pairCount": 2, "topLiquidity": 25000000, "totalLiquidity": 28000000, "volume24h": 41000000,
    "minLiquidity": 10000, "minVolume24h": 0,
    "pairs": [{ "dexId": "aerodrome", "pairAddress": "0x...", "baseSymbol": "USDC", "quoteSymbol": "WETH", "liquidity": 25000000, "volume24h": 40000000, "priceNative": "0.0003" }]
  },
  "checks": [{ "id": "EVM-CODE", "ok": true, "message": "..." }],
  "warnings": [],
  "readOnlyMethods": ["eth_getCode", "eth_call", "eth_getStorageAt"]
}
```

On exit 2 with `--json`, the output is `{ "ok": false, "verdict": "ERROR", "exitCode": 2, "error": { "kind": "usage" | "rpc", "message": "..." } }`.

## Fixture format

```json
{
  "rpc": {
    "eth_getCode": "0x6080604052",
    "eth_call": {
      "0x06fdde03": "<name() return hex>",
      "0x95d89b41": "<symbol() return hex>",
      "0x313ce567": "<decimals() return hex>",
      "0x18160ddd": "<totalSupply() return hex>"
    },
    "eth_getStorageAt": { "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc": "0x0000..." }
  },
  "dexscreener": { "pairs": [{ "chainId": "base", "liquidity": { "usd": 12000000 }, "volume": { "h24": 8000000 } }] }
}
```

A missing or `null` `eth_call` entry is treated as a contract revert.

## Test

```bash
npm test
```
