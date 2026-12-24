# x402-buyer-preflight

Know whether an x402 payment challenge is safe to pay before your agent spends. One command checks that the v1 JSON body and the v2 `PAYMENT-REQUIRED` header quote the same price, payee, and Base USDC asset, validates the payee address and facilitator, and shows the price as a multiple of the 1,000 atomic USDC market benchmark.

**You get:** a `SAFE_TO_PAY` or `DO_NOT_PAY` verdict with exit code, six named rule results, the exact atomic USDC quote, the benchmark multiple and classification, and a JSON report with `--json`.

**Price:** free, open-source CLI under the MIT license.

## Run it

```bash
node cli.mjs check --url https://api.example.com/paid --max-benchmark-multiple 10 --json
```

Check a saved 402 response offline:

```bash
node cli.mjs check --fixture ./examples/clean-402.json
```

Pay only a known payee and stay under a USDC cap:

```bash
node cli.mjs check --url https://api.example.com/paid --allow-payto 0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee --max-usdc 0.01
```

## Rules

| Rule | What it confirms |
|---|---|
| `BUY-402` | HTTP 402 with the x402 v1 body and the v2 `PAYMENT-REQUIRED` header |
| `BUY-PARITY` | v1 and v2 agree on amount, `payTo`, asset, and network |
| `BUY-PAYTO` | `payTo` is a valid, non-placeholder EVM address and matches `--allow-payto` |
| `BUY-ASSET` | Asset is Base USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` on Base |
| `BUY-FACILITATOR` | Facilitator uses HTTPS and is on the trusted allowlist |
| `BUY-BENCHMARK` | Quote is within `--max-atomic`, `--max-usdc`, and `--max-benchmark-multiple` |

## Benchmark multiple (USDC)

| Quote (atomic USDC) | Multiple | Classification |
|---|---|---|
| 1,000 (0.001 USDC) | 1.0x | `AT_BENCHMARK` |
| 10,000 (0.010 USDC) | 10.0x | `MODERATE` |
| 50,000 (0.050 USDC) | 50.0x | `PREMIUM` |
| above 50,000 | above 50.0x | `HIGH_MULTIPLE` |

See [SKILL.md](SKILL.md) for flags, exit codes, and the JSON output format.

## Test

```bash
npm test
```

## License

MIT
