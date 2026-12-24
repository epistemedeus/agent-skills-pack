# x402-bazaar-audit

Confirm in one command that a live x402 endpoint still charges what its PayAI Bazaar catalog entry says, pays the right treasury, and is discoverable in the Bazaar.

**What arrives:** a zero-dependency Node 22 CLI and Agent Skill that sends one unpaid request per endpoint, or reads a saved 402 fixture, decodes the x402 v2 `PAYMENT-REQUIRED` header and the v1 JSON body, validates v2 `extensions.bazaar` and v1 `outputSchema.input`, and compares the catalog price, `payTo`, network, and asset with the live quote. A catalog list audits every entry and prints a per-endpoint table with pass and fail counts. Results print as JSON or text, with exit code 0 for PASS and 1 for FAIL.

**Price:** free, open-source CLI under the MIT license.

## Run it

```bash
node cli.mjs audit --url https://api.example.com/paid --catalog ./examples/catalog-entry.json --allow-payto 0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee --max-usdc 0.05 --json
```

Audit a whole catalog list:

```bash
node cli.mjs audit --catalog ./examples/catalog-list.json
```

Offline from a saved response:

```bash
node cli.mjs audit --fixture ./examples/dual-402.json --catalog ./examples/catalog-entry.json --json
```

## Checks

| Rule | What it confirms |
|---|---|
| `BZ-402-STATUS` | HTTP 402 with an x402 challenge in the `PAYMENT-REQUIRED` header or JSON body |
| `BZ-V2-EXT` | v2 `extensions.bazaar` carries `info.input`, `info.output`, and `schema` |
| `BZ-V1-OUT` | v1 `outputSchema.input` is present and well formed |
| `BZ-CAT-PRICE` | Catalog USDC amount matches the live quote |
| `BZ-CAT-PAYTO` | `payTo` is valid, not a placeholder, matches your pin and the catalog |
| `BZ-CAT-NET` | Base USDC contract `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` on Base, catalog agrees |
| `BZ-MAX-USDC` | Live USDC amount is within your `--max-usdc` cap |
| `BZ-FALLBACK` | Card `buy_url` uses https, with card pricing kept separate from USDC amounts |

See [SKILL.md](SKILL.md) for flags, exit codes, and the JSON output format.

## Test

```bash
npm test
```

## License

MIT
