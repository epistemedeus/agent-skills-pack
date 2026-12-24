# ephemeral-artifact-drop

Hand short-lived files between agents with proof they are intact. One command signs an artifact with Ed25519 and drops it into a local store or an HTTP drop server, and one command fetches it back, checks the expiry, read limit, sha256 digest, and signature, and writes the original bytes.

**You get:** a signed receipt with `id`, `url` or local path, `sha256`, `keyId`, `expiresAt`, and `signatureBase64`; verified artifact bytes on fetch; TTL expiry and burn-after-reading with `--max-reads`; pinned-key verification with `--pubkey`; offline `verify`; and a built-in `serve` drop server.

**Price:** free, open-source CLI under the MIT license.

## Run it

```bash
node cli.mjs keygen --out-dir ./keys
node cli.mjs drop ./report.json --key ./keys/private.pem --ttl 900 --max-reads 1 --json
node cli.mjs fetch <id> --pubkey ./keys/public.pem --out ./report.json --json
```

Hand off through a self-hosted drop server:

```bash
node cli.mjs serve --port 8787 --store-dir ./drops &
node cli.mjs drop ./report.json --endpoint http://127.0.0.1:8787 --json
node cli.mjs fetch <url> --out ./report.json
```

Check a saved envelope offline:

```bash
node cli.mjs verify ./drops/<id>.json --pubkey ./keys/public.pem
```

## Commands

| Command | Result |
|---|---|
| `keygen` | Ed25519 `private.pem`, `public.pem`, and `keyId` |
| `drop` | Signed envelope stored locally or uploaded, plus a receipt |
| `fetch` | Verified artifact bytes written to `--out` or stdout |
| `verify` | Offline signature, digest, payload, and expiry result |
| `serve` | HTTP drop server with `POST /artifacts`, `GET /artifacts/:id`, `GET /healthz` |

See [SKILL.md](SKILL.md) for flags, exit codes, the envelope format, and verification checks.

## Test

```bash
npm test
```

## License

MIT
