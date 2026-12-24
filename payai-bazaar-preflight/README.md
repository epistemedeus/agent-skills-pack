# payai-bazaar-preflight

Get a PASS or FAIL verdict on any x402 v1 or v2 HTTP 402 response and its PayAI Bazaar listing before your agent pays.

**What arrives:** a zero-dependency Node 22 CLI and Agent Skill that sends one unpaid request, or reads a saved 402 fixture, then checks the `PAYMENT-REQUIRED` header and JSON body, the v2 `extensions.bazaar` discovery block, the v1 `outputSchema.input` schema, the Base USDC asset and network, the `payTo` address, your `--allow-payto` pin, your `--max-usdc` cap, the https card `buy_url` fallback, and stale catalog quotes against the live quote. Results print as JSON or text with exit code 0 for PASS and 1 for FAIL.

**Price:** free, open-source CLI under the MIT license.

## Run it

```bash
node cli.mjs check --url https://api.example.com/paid --catalog ./catalog-entry.json --max-usdc 0.05 --json
```

Offline from a saved response:

```bash
node cli.mjs check --fixture ./examples/dual-402.json --catalog ./examples/catalog-entry.json --json
```

## Checks

| Rule | What it confirms |
|---|---|
| `BAZAAR-402` | HTTP 402 with an x402 challenge in the header or body |
| `BAZAAR-V2-EXT` | `extensions.bazaar` carries `info.input`, `info.output`, and `schema` |
| `BAZAAR-V1-SCHEMA` | v1 `outputSchema.input` is present and well formed |
| `BAZAAR-ASSET` | Base USDC contract `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` on Base |
| `BAZAAR-PAYTO` | Valid, non-placeholder `payTo`, matching your pin |
| `BAZAAR-DRIFT` | Live quote matches the catalog entry |
| `BAZAAR-CAP` | USDC amount is within your cap |
| `BAZAAR-FALLBACK` | Card `buy_url` uses https, with card pricing kept separate from USDC amounts |

See [SKILL.md](SKILL.md) for flags, exit codes, and the JSON output format.

## Test

```bash
npm test
```

## License

MIT
