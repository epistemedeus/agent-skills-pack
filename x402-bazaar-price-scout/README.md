# x402-bazaar-price-scout

See what every x402 endpoint charges before your agent buys. One command scouts one or many HTTP 402 endpoints, reads the v1 JSON body and v2 `PAYMENT-REQUIRED` header quotes, and shows each price as an exact multiple of the 1,000 atomic Base USDC market floor (0.001 USDC), ranked cheapest first.

**You get:** a comparison table with atomic price, USDC price, floor multiple, and market tier (`AT_FLOOR`, `COMPETITIVE`, `PREMIUM`, `OVERPRICED`) for every endpoint, v1/v2 parity, `payTo`, and asset checks, a fleet summary with min, median, max, and the cheapest URL, and a JSON report with `--json`.

**Price:** free, open-source CLI under the MIT license.

## Run it

```bash
node cli.mjs https://x402-paywall-proxy-production.up.railway.app/api/paid
```

Compare a fleet and cap the multiple:

```bash
node cli.mjs https://api.example.com/a https://api.example.com/b --max-multiple 20 --json
```

Scout a list from a file:

```bash
node cli.mjs --urls-file ./urls.txt --sort price
```

## Market tiers (USDC)

| Quote (atomic Base USDC) | Multiple of floor | Tier |
|---|---|---|
| up to 1,000 (0.001 USDC) | up to 1.0x | `AT_FLOOR` |
| up to 10,000 (0.010 USDC) | up to 10.0x | `COMPETITIVE` |
| up to 50,000 (0.050 USDC) | up to 50.0x | `PREMIUM` |
| above 50,000 | above 50.0x | `OVERPRICED` |

## Checks

| Check | What it confirms |
|---|---|
| HTTP 402 | The endpoint answers with an x402 quote |
| Parity | v1 body and v2 header agree on amount, `payTo`, asset, and network |
| `payTo` | A valid EVM address, not a `0x0000...` or `0x742d...` placeholder |
| Asset | Base USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` on Base |

The live reference endpoint pays the Base USDC treasury `0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee`.

See [SKILL.md](SKILL.md) for flags, exit codes, and the JSON output format.

## Next step

Run `node cli.mjs <your x402 urls>` and buy from the cheapest endpoint marked `CLEAN`.

## Test

```bash
npm test
```

## License

MIT
