# solana-usdc-escrow-check

Know in one command whether a Solana escrow really holds the expected USDC. Check mint authenticity, token account state, owner, delegate and close authority safety, and the exact minimum USDC balance with read-only Solana JSON-RPC, and get a VERIFIED or FAILED verdict with every check listed.

## What arrives

- A zero-dependency Node 22 CLI, `solana-usdc-escrow-check`, that inspects a wallet owner or a single token account.
- Mint verification against the Solana USDC mint `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` with 6 decimals, which catches look-alike USDC tokens.
- Exact BigInt balance math to 6 decimals, cross-checked with `getTokenAccountBalance`.
- Escrow safety flags `--forbid-delegate` and `--forbid-close-authority`, plus `--expected-owner` to bind the account to the right wallet.
- Live checks against any Solana JSON-RPC URL, or offline checks against a saved JSON fixture.
- JSON output with `ok`, `verdict`, `checks`, `balanceUsdc`, and `accounts`, plus exit codes 0 VERIFIED, 1 FAILED, 2 error.
- An Agent Skill (`SKILL.md`) that tells agents when and how to verify an escrow.
- A test suite with a local mock Solana JSON-RPC server.

## Price

Free and open source under the MIT license.

## Next action

```bash
node cli.mjs check --token-account <base58-ata> --min-usdc 100 --expected-owner <base58-pubkey> --forbid-delegate --forbid-close-authority --json
```

Run the tests with `npm test`.
