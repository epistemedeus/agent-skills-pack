# x402-mpp-preflight

Know whether an HTTP 402 payment challenge is safe to pay before your agent spends a single unit. Get an ALLOW or BLOCK verdict with the normalized price, currency, payee, and every finding.

## What arrives

- A zero-dependency Node 22 CLI, `x402-mpp-preflight`, that reads x402 v1/v2, MPP, and L402 challenges from a live URL or a saved fixture.
- Checks for currency match, spend cap, price drift, payee format, payee swap, `buy_url` and resource safety, and expiry.
- JSON output with `verdict`, `protocol`, `challenge`, and `findings`, plus exit codes 0 ALLOW, 1 BLOCK, 2 error.
- An Agent Skill (`SKILL.md`) that tells agents exactly when and how to run the preflight.
- A test suite with local mock 402 servers.

## Price

Free and open source under the MIT license.

## Next action

```bash
node cli.mjs check --url https://api.example.com/paid --currency USDC --max-amount 0.05 --json
```

Run the tests with `npm test`.
