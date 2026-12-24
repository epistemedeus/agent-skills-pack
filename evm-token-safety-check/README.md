# evm-token-safety-check

Know in one command whether a Base or Ethereum token is a real, liquid ERC-20 contract before you swap, price, or accept it. Get a PASS or SAFETY_FAIL verdict with every check listed, from read-only public JSON-RPC and the DexScreener API.

## What arrives

- A zero-dependency Node 22 CLI, `evm-token-safety-check`, for Base and Ethereum tokens.
- Contract checks: deployed bytecode (not an EOA), decoded `name()`, `symbol()` (dynamic string and bytes32), `decimals()` in 0..18, and `totalSupply()` above zero.
- EIP-1967 upgradeable proxy detection, reported as a warning or enforced with `--forbid-proxy`.
- Market checks from DexScreener: active pairs on the target chain, total and top pair liquidity against `--min-liquidity`, and 24h volume against `--min-volume-24h`.
- Live checks against public RPCs, or offline checks against a saved JSON fixture.
- JSON output with `verdict`, `contract`, `proxy`, `market`, and `checks`, plus exit codes 0 PASS, 1 SAFETY_FAIL, 2 error.
- An Agent Skill (`SKILL.md`) that tells agents when and how to check a token.
- A test suite with local mock JSON-RPC and DexScreener servers.

## Price

Free and open source under the MIT license.

## Next action

```bash
node cli.mjs check 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 --chain base --json
```

Run the tests with `npm test`.
