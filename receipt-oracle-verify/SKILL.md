---
name: receipt-oracle-verify
description: Verify Ed25519 signed Agent-Receipt-Oracle delivery receipts (compact JWS envelopes, batch responses) and generic signed receipt envelopes fully offline with Node 22 crypto. Use when an agent receives a signed delivery receipt and must confirm the signature, key, payload hash, expiry, and kid before trusting the verdict.
---

# receipt-oracle-verify

Confirm that a signed delivery receipt is authentic and intact, fully offline. The CLI reads Agent-Receipt-Oracle responses (`{ jws, receipt, hashes }`, batch `{ receipts, summary_jws }`, or a bare compact JWS) and generic envelopes (`{ payload, signature }`), checks the Ed25519 signature with `node:crypto`, and returns VALID or INVALID with every check listed.

## When to run it

1. After receiving a receipt from Agent Receipt Oracle (`POST /api/verify`, `verify_delivery_receipt`, or a batch response) and before acting on its VERIFIED, MISMATCH, or INCOMPLETE verdict.
2. When storing, forwarding, or auditing a receipt that another agent or provider handed you.
3. When checking that the delivered payload you hold matches the hash inside the signed receipt.
4. When a receipt carries `expires_at` or `issued_at` and you need to confirm it is current.

## Run

```bash
node cli.mjs verify --receipt ./receipt.json --pubkey ./oracle-jwks.json --json
```

With the delivered payload and a fixed clock:

```bash
node cli.mjs verify --receipt ./receipt.json --pubkey ./oracle-pub.pem --payload ./delivered.json --now 2026-12-24T12:00:00Z --json
```

Sign a local receipt for tests or offline workflows:

```bash
node cli.mjs sign --payload ./payload.json --privkey ./private.pem --out ./receipt.json
node cli.mjs sign --payload ./payload.json --privkey ./private.pem --format oracle --out ./oracle-receipt.json
```

Installed as a binary, the same commands run as `receipt-oracle-verify verify ...`. The oracle public key is published at `/.well-known/jwks.json` on the oracle host; save it once and verify offline afterwards.

## Flags

| Flag | Meaning |
|---|---|
| `--receipt <path>` | Receipt file, or `-` for stdin. |
| `--pubkey <path\|key>` | Public key file or inline key: SPKI PEM, JWK JSON, JWKS JSON, raw 32-byte base64 or base64url, or 64-char hex. |
| `--payload <path>` | Delivered payload. Compared with `payload_sha256`, `artifact_sha256`, `body_sha256`, or `hashes.delivered_sha256` (raw bytes or canonical JSON). |
| `--now <iso>` | Clock for `issued_at` and `expires_at` checks. Default: current UTC time. |
| `--json` | Structured JSON output. |
| `--format generic\|oracle` | `sign` output shape. Default generic. |
| `--kid <id>`, `--issued-at <iso>`, `--expires-at <iso>`, `--out <path>` | `sign` options. |

## Checks

- Ed25519 signature over the JWS signing input (oracle) or over canonical JSON with sorted keys (generic).
- Attached `receipt`, `hashes.receipt_sha256`, `receipt_id`, `verdict`, and `semantic_diff` agree with the signed JWS payload.
- `kid` matches the JWK `kid`, or the RFC 7638 thumbprint kid (`aro-...`) for PEM and raw keys; JWS header kid matches receipt kid.
- `issued_at` is not in the future (5 minute skew), `expires_at` is after `--now`, and `ttl_seconds` has not elapsed.
- Payload hash matches `--payload` when provided.
- Batch responses: every item receipt and the summary JWS verify, and the summary `receipt_sha256s` match the items.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | VALID: signature valid and payload intact |
| 1 | INVALID: verification failed, tampered, wrong key, or expired |
| 2 | Usage or parse error |

## JSON output schema

```json
{
  "ok": true,
  "verdict": "VALID",
  "format": "oracle-envelope",
  "checks": [{ "id": "signature", "ok": true, "message": "Ed25519 signature valid over JWS signing input" }],
  "receiptId": "rcpt_...",
  "keyId": "aro-...",
  "issuedAt": "2026-12-24T08:51:34.541Z",
  "receiptVerdict": "VERIFIED",
  "checkedAt": "2026-12-24T08:52:49.326Z"
}
```

`format` is one of `oracle-envelope`, `oracle-jws`, `oracle-batch`, or `generic`. Batch results add `items` and `summary`, each with their own `checks`.

## Test

```bash
npm test
```
