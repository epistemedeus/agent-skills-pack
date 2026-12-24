# x402-price-benchmark

Know in one command whether an x402 endpoint's Base USDC price is budget, competitive, premium, or an outlier against December 2026 Bazaar price percentiles.

**What arrives:** a zero-dependency Node 22 CLI and Agent Skill that sends one unpaid HTTP 402 probe to an x402 endpoint, or reads a saved 402 fixture or a direct atomic amount. It extracts the exact atomic USDC quote (6 decimals) for Base USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` on `base` or `eip155:8453`, benchmarks it against the December 2026 Bazaar reference percentiles p10, p25, p50, p75, p90, and p95, and reports the estimated percentile rank, the tier, the `payTo` check, and any cap breach. Pass `--catalog` to compute live percentiles from any Bazaar catalog. Results print as JSON or text.

**Price:** free, open-source CLI under the MIT license.

## Run it

```bash
node cli.mjs bench --url https://api.example.com/paid --category audit --json
```

Benchmark a direct atomic amount:

```bash
node cli.mjs bench --atomic 50000
```

Use live percentiles from a Bazaar catalog:

```bash
node cli.mjs bench --fixture ./examples/v2-402.json --catalog ./examples/bazaar-catalog.json
```

## Benchmark tiers

| Tier | Range |
|---|---|
| `BUDGET` | at or below p25 |
| `COMPETITIVE` | above p25, up to p75 |
| `PREMIUM` | above p75, up to p90 |
| `OUTLIER` | above p90 |

## December 2026 Bazaar reference percentiles (USDC)

| Category | p10 | p25 | p50 | p75 | p90 | p95 |
|---|---|---|---|---|---|---|
| all | 0.001 | 0.005 | 0.010 | 0.050 | 0.100 | 0.250 |
| audit | 0.010 | 0.025 | 0.050 | 0.100 | 0.250 | 0.500 |
| data | 0.001 | 0.0025 | 0.010 | 0.025 | 0.050 | 0.100 |
| inference | 0.005 | 0.010 | 0.025 | 0.075 | 0.200 | 0.500 |
| compute | 0.010 | 0.050 | 0.100 | 0.250 | 0.500 | 1.000 |

See [SKILL.md](SKILL.md) for flags, exit codes, and the JSON output format.

## Test

```bash
npm test
```

## License

MIT
