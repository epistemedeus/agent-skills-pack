---
name: ephemeral-artifact-drop
description: Sign, store, hand off, retrieve, and verify Ed25519-signed ephemeral agent artifacts with a zero-dependency Node 22 CLI. Drops a file into a local store directory or any HTTP drop server, returns a signed receipt with id, sha256, keyId, and expiry, then fetches it back with TTL and maxReads burn-after-reading enforcement while checking the sha256 digest and Ed25519 signature against the embedded or a pinned public key. Use when one agent hands a short-lived file, report, or result to another agent and the receiver needs proof the bytes are intact and came from the expected signer.
---

# ephemeral-artifact-drop

Hand a short-lived file from one agent to another with cryptographic proof. The CLI signs the artifact with Ed25519, stores the signed envelope in a local directory or uploads it to an HTTP drop server, and returns a receipt. The receiving agent fetches the artifact by id or URL, and the CLI checks expiry, read limits, the sha256 digest, and the Ed25519 signature before it writes the bytes out.

## When to run it

1. When an agent produces a report, dataset, or build output that another agent picks up later.
2. When a handoff must expire after a set time, with `--ttl`.
3. When a handoff must be read a fixed number of times, with `--max-reads 1` for burn after reading.
4. When the receiver holds the sender's public key and wants to pin verification with `--pubkey`.
5. When you want a self-hosted drop server for agents on one machine or network, with `serve`.
6. When checking a saved envelope offline, with `verify`.

## Commands

```bash
node cli.mjs keygen [--out-dir <dir>] [--json]
node cli.mjs drop <file|-> [--key <private.pem>] [--ttl <seconds>] [--content-type <mime>] [--max-reads <n>] [--endpoint <url> | --store-dir <dir>] [--json]
node cli.mjs fetch <id-or-url> [--out <file>] [--pubkey <public.pem>] [--endpoint <url> | --store-dir <dir>] [--json]
node cli.mjs verify <envelope.json> [--pubkey <public.pem>] [--payload <file>] [--ignore-expiry] [--json]
node cli.mjs serve [--port <n>] [--host <addr>] [--store-dir <dir>]
node cli.mjs --help
node cli.mjs --version
```

## Workflow

1. `keygen --out-dir ./keys` creates `private.pem` (mode 0600), `public.pem`, and a `keyId`. Share `public.pem` with receivers that pin the signer.
2. `drop report.json --key ./keys/private.pem --ttl 900 --max-reads 1 --json` signs and stores the artifact and prints the receipt with `id`, `sha256`, `keyId`, `expiresAt`, and `signatureBase64`. Without `--key`, the CLI creates an ephemeral keypair for this drop and includes its `publicKeyPem`.
3. Send the `id` (local store) or `url` (remote drop) to the receiving agent.
4. `fetch <id> --pubkey ./keys/public.pem --out report.json --json` retrieves, verifies, and writes the bytes.
5. `verify <id>.json --pubkey ./keys/public.pem` rechecks any saved envelope offline.

## Flags

| Flag | Meaning |
|---|---|
| `--out-dir <dir>` | keygen output directory, default current directory |
| `--key <private.pem>` | Ed25519 private key used by drop; omitted creates an ephemeral keypair |
| `--ttl <seconds>` | Artifact lifetime, default 3600 |
| `--content-type <mime>` | Content type, default guessed from the file extension |
| `--max-reads <n>` | Remove the artifact after n successful reads |
| `--endpoint <url>` | HTTP drop server base URL |
| `--store-dir <dir>` | Local store directory, default `$TMPDIR/ephemeral-artifact-drop` |
| `--out <file>` | fetch writes decoded bytes here; without it and without `--json`, bytes go to stdout |
| `--pubkey <public.pem>` | Pin verification to this public key; sets `pinnedKey: true` |
| `--payload <file>` | verify also requires this file to equal the signed payload |
| `--ignore-expiry` | verify reports an expired envelope as VALID while still listing the expiry check |
| `--port <n>` | serve port, default 8787; 0 picks a free port |
| `--host <addr>` | serve bind address, default 127.0.0.1 |
| `--json` | Print JSON output |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success, or verify reports `VALID` |
| 1 | `EXPIRED`, `READS_EXHAUSTED`, `NOT_FOUND`, `INVALID_SIGNATURE`, `HASH_MISMATCH`, `WRONG_KEY`, upload rejected, or network error |
| 2 | Usage error, such as a missing file, unknown flag, or invalid `--ttl` |

## Envelope format

Each artifact is one JSON envelope:

| Field | Meaning |
|---|---|
| `version` | `"1"` |
| `id` | 32 hex char random artifact id |
| `filename` | Original file name, or `stdin` |
| `contentType` | MIME type |
| `sizeBytes` | Decoded payload size |
| `sha256` | Lowercase hex sha256 of the payload bytes |
| `createdAt`, `expiresAt` | ISO 8601 UTC timestamps |
| `maxReads` | Positive integer or `null` |
| `keyId` | First 16 hex chars of sha256 of the SPKI DER public key |
| `publicKeyPem` | SPKI PEM of the signing public key |
| `payloadBase64` | Base64 payload bytes |
| `signatureBase64` | Ed25519 signature over the canonical signing payload |

The signing payload is the canonical JSON (recursively sorted keys, no whitespace) of every field except `signatureBase64`, so any change to metadata, key, or payload invalidates the signature.

## Verification checks

| Check | What it confirms |
|---|---|
| `ENV-SHAPE` | Envelope fields have the expected types |
| `ENV-PUBKEY` | Embedded `publicKeyPem` is an Ed25519 key |
| `ENV-KEYID` | `keyId` matches the embedded public key |
| `ENV-PINNED-KEY` | With `--pubkey`, the envelope `keyId` matches the pinned key |
| `ENV-SIGNATURE` | Ed25519 signature verifies against the pinned key, or the embedded key when no pin is given |
| `ENV-SHA256` | Decoded payload digest equals `sha256` |
| `ENV-SIZE` | Decoded payload length equals `sizeBytes` |
| `ENV-PAYLOAD-FILE` | With `--payload`, the external file equals the signed payload |
| `ENV-EXPIRY` | `expiresAt` is in the future |

## HTTP drop server

`serve` runs a built-in `node:http` server backed by the same local store:

| Route | Behavior |
|---|---|
| `POST /artifacts` | Accepts a signed envelope, verifies it, stores it, returns 201 with `{ id, url, sha256, keyId, expiresAt, signatureBase64 }`; 422 for a bad signature or digest, 410 when already expired |
| `GET /artifacts/:id` | Returns `{ envelope, reads, remainingReads, purged }`; 410 `EXPIRED` or `READS_EXHAUSTED`, 404 `NOT_FOUND` |
| `GET /healthz` | Returns `{ ok: true }` |

Remote `drop` sends `POST <endpoint>/artifacts` with the `X-Pilot-QA: 1` header. Remote `fetch` accepts a full artifact URL or an id plus `--endpoint`.

## Test

```bash
npm test
```
