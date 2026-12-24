# agent-receipt-verify

Know in one command whether a signed delivery receipt is authentic. Verify Ed25519 signed Agent-Receipt-Oracle receipts and any EdDSA JWS delivery receipt offline against any `/.well-known/jwks.json` keyset, and get a VALID or INVALID verdict with every check listed.

## What arrives

- A zero-dependency Node 22 CLI, `agent-receipt-verify`, that reads compact EdDSA JWS receipts, Agent-Receipt-Oracle responses (`{ jws, receipt, hashes }`), batch responses (`{ receipts, summary_jws }`), and generic `{ payload, signature }` envelopes.
- Key sources: a local `jwks.json`, a cached JWKS JSON file, a single JWK, an SPKI PEM public key, or a read-only GET of a `https://host/.well-known/jwks.json` URL.
- Checks for the Ed25519 signature, `kid` lookup in `keys[]`, RFC 7638 thumbprint for `aro-` key ids, attached receipt and hash integrity, `--payload` SHA-256 match, and `issued_at` / `expires_at` freshness.
- `jwks-check` to confirm a keyset publishes valid OKP Ed25519 keys with `kid` and `x`.
- JSON output with `ok`, `verdict`, `checks`, `receiptId`, `keyId`, and `issuedAt`, plus exit codes 0 VALID, 1 INVALID, 2 error.
- An Agent Skill (`SKILL.md`) that tells agents when and how to verify a receipt.
- A test suite with real Ed25519 keypairs and a local `/.well-known/jwks.json` server.

## Price

Free and open source under the MIT license.

## Next action

```bash
node cli.mjs verify --receipt ./receipt.json --jwks ./jwks.json --json
```

Run the tests with `npm test`.
