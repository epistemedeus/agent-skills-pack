---
name: agent-receipt-verify
description: Verify Ed25519 signed delivery receipts (compact EdDSA JWS, Agent-Receipt-Oracle envelopes, batch responses, generic signed envelopes) offline against any /.well-known/jwks.json keyset, a single JWK, or an SPKI PEM key. Use when an agent receives a signed receipt and must confirm the signature, kid, payload hash, and freshness before trusting it.
---

# agent-receipt-verify

Confirm that a signed delivery receipt is authentic, intact, and current. The CLI selects the key by the `kid` in the JWS protected header or receipt, verifies the Ed25519 signature with `node:crypto`, and returns VALID or INVALID with every check listed.

## When to run it

1. After receiving a receipt from Agent-Receipt-Oracle (`POST /api/verify` or a batch response) and before acting on its VERIFIED, MISMATCH, or INCOMPLETE verdict.
2. When a provider publishes its signing keys at `/.well-known/jwks.json` and hands you a signed delivery receipt.
3. When storing, forwarding, or auditing a receipt that another agent handed you.
4. When checking that the delivered payload you hold matches the hash inside the signed receipt.
5. Before trusting a keyset, to confirm it publishes valid OKP Ed25519 keys with `kid` and `x`.

## Run

```bash
node cli.mjs verify --receipt ./receipt.json --jwks ./jwks.json --json
node cli.mjs verify --receipt ./receipt.json --jwks https://oracle.example/.well-known/jwks.json --json
node cli.mjs verify --receipt - --jwks ./oracle-pub.pem --payload ./delivered.json --now 2026-12-24T12:00:00Z --json
node cli.mjs jwks-check https://oracle.example/.well-known/jwks.json --json
```

Installed as a binary, the same commands run as `agent-receipt-verify verify ...`. Save a fetched `jwks.json` once and verify offline afterwards.

## Flags

| Flag | Meaning |
|---|---|
| `--receipt <path>` | Receipt file, or `-` for stdin. Compact EdDSA JWS, Agent-Receipt-Oracle response (`{ jws, receipt, hashes }`), batch response (`{ receipts, summary_jws }`), or generic envelope (`{ payload, signature }`). |
| `--jwks <src>` | Local `jwks.json`, cached JWKS JSON, single JWK, SPKI PEM public key, or an http(s) `/.well-known/jwks.json` URL fetched with a read-only GET. |
| `--payload <path>` | Delivered payload. Compared with `payload_sha256`, `artifact_sha256`, `body_sha256`, or `hashes.delivered_sha256` in the signed receipt (raw bytes or canonical JSON). |
| `--now <iso>` | Clock for `issued_at` and `expires_at` checks. Default: current UTC time. |
| `--json` | Structured JSON output. |

## Checks

- Ed25519 signature over the JWS signing input (compact JWS, Oracle envelopes) or over canonical JSON with sorted keys (generic envelopes).
- `kid` from the JWS protected header or receipt is found in JWKS `keys[]`; a `kid` with the `aro-` prefix must equal `aro-` plus the first 16 characters of the RFC 7638 thumbprint of the key.
- JWS header `kid` agrees with the receipt `kid`.
- Attached `receipt`, `hashes.receipt_sha256`, `receipt_id`, `verdict`, and `semantic_diff` agree with the signed JWS payload.
- `issued_at` is not in the future (5 minute skew), `expires_at` is after `--now`, and `ttl_seconds` has not elapsed.
- Payload hash matches `--payload` when provided.
- Batch responses: every signed item receipt and the summary JWS verify, and the summary `receipt_sha256s` match the items.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | VALID: signature valid, key and kid match, receipt current |
| 1 | INVALID: bad signature, tampered content, unknown or wrong kid, wrong key, or expired |
| 2 | Usage or parse error |

## JSON output schema

`verify --json`:

```json
{
  "ok": true,
  "verdict": "VALID",
  "format": "oracle-envelope",
  "checks": [{ "id": "signature", "ok": true, "message": "Ed25519 signature valid over JWS signing input" }],
  "receiptId": "rcpt_...",
  "keyId": "aro-...",
  "issuedAt": "2026-12-24T09:09:19.600Z",
  "receiptVerdict": "VERIFIED",
  "keySource": "./jwks.json",
  "keyTransport": "file",
  "checkedAt": "2026-12-24T09:10:00.000Z"
}
```

`format` is one of `oracle-envelope`, `compact-jws`, `batch`, or `generic`. Batch results add `items` and `summary`, each with their own `checks`. `keyTransport` is `file` or `http`.

`jwks-check --json`:

```json
{
  "ok": true,
  "verdict": "VALID",
  "source": "./jwks.json",
  "format": "jwks",
  "keyCount": 1,
  "ed25519Count": 1,
  "keys": [{ "index": 0, "kid": "aro-...", "ed25519": true, "ok": true, "thumbprintKid": "aro-...", "issues": [] }],
  "checks": [{ "id": "ed25519_keys", "ok": true, "message": "1 OKP Ed25519 key(s) found in jwks" }]
}
```

## Test

```bash
npm test
```
