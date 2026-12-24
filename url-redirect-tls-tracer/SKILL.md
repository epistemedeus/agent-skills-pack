---
name: url-redirect-tls-tracer
description: Trace the full HTTP redirect chain of a URL hop by hop and inspect the TLS handshake and certificate on every HTTPS hop. Detects redirect loops, HTTPS to HTTP downgrades, long chains, relative and absolute Location headers, missing Location on 3xx, and expired or expiring certificates, and returns a hop table with a PASS, WARN, or FAIL verdict. Use when an agent checks where a link lands, audits canonical or migration redirects, vets a download or payment URL, or reviews certificate health across a chain.
---

# url-redirect-tls-tracer

See exactly where a URL goes and how secure every step is. The CLI follows redirects one hop at a time, records status, Location, timing, and response headers for each hop, opens an SNI TLS handshake on every HTTPS hop, and prints a hop table with a PASS, WARN, or FAIL verdict.

## When to run it

1. Before fetching, citing, or paying at a link, to see the final URL and every hop in between.
2. When auditing site migrations, canonical URLs, or short links, to count hops and find loops.
3. When checking HTTPS hygiene, to catch HTTPS to HTTP downgrades and expired or soon to expire certificates on any hop.
4. When debugging caching or CDN behavior, to read `server`, `cache-control`, and `content-type` per hop.

## Run

```bash
node cli.mjs https://example.com --json
node cli.mjs https://example.com/old-page --max-hops 15 --warn-hops 2 --json
node cli.mjs https://example.com --method HEAD --min-tls-days 30
node cli.mjs http://localhost:8080/start --skip-tls --json
```

Installed as a binary, the same commands run as `url-redirect-tls-tracer ...`.

## Per hop record

| Field | Meaning |
|---|---|
| `hopIndex` | Zero based position in the chain. |
| `url` | URL requested for this hop. |
| `status` | HTTP status code. |
| `location` | Raw `Location` header, or null. |
| `locationType` | `relative` or `absolute` for the `Location` header. |
| `durationMs` | Time to response headers. |
| `server`, `cacheControl`, `contentType` | Response headers. |
| `tls` | For HTTPS hops: `protocol`, `cipher`, `alpn`, `subject`, `issuer`, `subjectAltName`, `validFrom`, `validTo`, `daysRemaining`, `authorized`, `authorizationError`. |

Every request carries `X-Pilot-QA: 1` and redirects are followed manually (301, 302, 303, 307, 308).

## Findings

| Code | Level | When |
|---|---|---|
| REDIRECT_LOOP | FAIL | A hop points to a URL already visited. |
| HTTPS_DOWNGRADE | FAIL | An HTTPS hop redirects to HTTP. |
| TLS_EXPIRED | FAIL | A certificate on an HTTPS hop has expired. |
| TLS_NOT_YET_VALID | FAIL | A certificate is not valid yet. |
| FINAL_STATUS | FAIL | The final response is 4xx or 5xx. |
| MAX_HOPS | FAIL | The chain exceeds `--max-hops`. |
| MISSING_LOCATION | FAIL | A 3xx response has no `Location` header. |
| BAD_LOCATION, NON_HTTP_LOCATION | FAIL | `Location` is invalid or leaves HTTP(S). |
| REQUEST_ERROR | FAIL | A hop cannot be reached. |
| LONG_CHAIN | WARN | The chain has more hops than `--warn-hops`. |
| TLS_EXPIRING | WARN | A certificate expires in fewer days than `--min-tls-days`. |
| TLS_UNTRUSTED | WARN | A certificate is not trusted by the system roots or does not match the host. |
| TLS_INSPECT_ERROR | WARN | The TLS handshake inspection did not complete. |

## Flags

| Flag | Meaning |
|---|---|
| `--max-hops <n>` | Maximum redirects to follow. Default 10. |
| `--warn-hops <n>` | Warn when the chain has more hops. Default 3. |
| `--min-tls-days <n>` | Warn when a certificate expires in fewer days. Default 14. |
| `--skip-tls` | Skip TLS handshake inspection. |
| `--method GET\|HEAD` | Request method. Default GET. |
| `--timeout <ms>` | Per request and handshake timeout. Default 10000. |
| `--json` | Print the full report as JSON. |
| `--help` | Show help. |
| `--version` | Show version. |

## Output

Text mode prints the hop table with TLS lines, the findings, the final URL, status, redirect count, total milliseconds, and `verdict`. JSON mode prints `hops`, `findings`, `redirectCount`, `locationTypes`, `finalUrl`, `finalStatus`, `totalMs`, and `verdict`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | PASS or WARN |
| 1 | FAIL |
| 2 | Usage error |
