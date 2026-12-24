---
name: domain-tls-dns-recon
description: Inspect any domain or URL for DNS records, SPF policy, DMARC policy, TLS certificate validity and trust, and RDAP registrar and expiration data. Returns a 0 to 100 score, a findings list, and a PASS, WARN, or FAIL verdict. Use when an agent needs to vet a domain before sending mail, trusting a site, integrating an API host, or buying or renewing a domain.
---

# domain-tls-dns-recon

Get a PASS, WARN, or FAIL verdict for any domain in one command. The CLI queries DNS (A, AAAA, MX, NS, TXT, and `_dmarc` TXT), parses SPF and DMARC, opens a TLS connection with SNI to read the certificate, reads RDAP registration data, and lists every finding.

## When to run it

1. Before trusting a website or API host, to confirm the TLS certificate is valid, trusted, and not close to expiry.
2. Before sending mail to or from a domain, to check MX, SPF terminal policy, SPF lookup count, and DMARC enforcement.
3. Before buying, renewing, or accepting a domain, to read the registrar, registration date, expiration date, and registry status from RDAP.
4. When onboarding a customer or vendor domain, to capture one structured report of its DNS, mail authentication, TLS, and registration posture.
5. Offline, against a saved JSON fixture of DNS, TLS, and RDAP data, for repeatable reviews.

## Run

```bash
node cli.mjs example.com --json
node cli.mjs https://ein.llc/pricing --min-tls-days 30 --json
node cli.mjs example.com --fixture ./domain-fixture.json --json
```

Installed as a binary, the same commands run as `domain-tls-dns-recon ...`.

## Flags

| Flag | Meaning |
|---|---|
| `--port <n>` | TLS port. Default 443, or the port in a URL input. |
| `--timeout <ms>` | Per lookup and connection timeout. Default 10000. |
| `--min-tls-days <n>` | Warn when the certificate expires in fewer days. Default 14. |
| `--skip-rdap` | Skip the RDAP lookup. |
| `--skip-tls` | Skip the TLS inspection. |
| `--skip-dns` | Skip DNS, SPF, and DMARC lookups. |
| `--rdap-url <url>` | RDAP base URL. Default `https://rdap.org`, which queries `<base>/domain/<domain>`. |
| `--connect-host <host>` | TCP host for the TLS connection while SNI stays on the domain. |
| `--fixture <file.json>` | Offline mode using recorded DNS, TLS, and RDAP data. |
| `--doh-url <url>` | DNS-over-HTTPS JSON endpoint used when the system resolver returns no records for a type. Defaults to Cloudflare, then Google. |
| `--no-doh` | Use the system resolver only. |
| `--json` | Structured JSON output. |

## Checks

| Code | Result |
|---|---|
| `DNS_ADDRESS` | Pass when the domain has at least one A or AAAA record. `DNS_NO_ADDRESS` fails otherwise. |
| `DNS_NS`, `DNS_MX` | Pass when NS or MX records exist; missing records warn. |
| `SPF_PRESENT` | Pass when one `v=spf1` record exists. `SPF_MISSING` warns. `SPF_MULTIPLE` fails (RFC 7208 permerror). |
| `SPF_ALL_*` | `-all` passes, `~all` and `?all` warn, `+all` fails, `redirect=` passes, no `all` warns. |
| `SPF_LOOKUPS` | Pass at 10 or fewer DNS-querying terms (`include`, `a`, `mx`, `ptr`, `exists`, `redirect`); `SPF_LOOKUP_LIMIT` warns above 10. |
| `DMARC_*` | `p=quarantine` or `p=reject` passes; `p=none`, missing DMARC, multiple DMARC records, and `pct` below 100 warn. |
| `TLS_VALIDITY` | Pass when the certificate is valid for at least `--min-tls-days`. `TLS_EXPIRING_SOON` warns. `TLS_EXPIRED`, `TLS_NOT_YET_VALID`, and `TLS_UNREACHABLE` fail. |
| `TLS_TRUSTED`, `TLS_PROTOCOL` | Untrusted chains, hostname mismatches, and legacy protocols warn. |
| `RDAP_FOUND` | Pass when RDAP returns registration data. `RDAP_EXPIRING_SOON` (under 30 days) and hold status warn. `RDAP_EXPIRED` fails. `RDAP_UNAVAILABLE` warns. |

## Score and verdict

The score starts at 100, subtracts 30 for each fail finding and 10 for each warn finding, and stops at 0. The verdict is FAIL with any fail finding, WARN with any warn finding, otherwise PASS.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | PASS or WARN: no fail findings |
| 1 | FAIL: expired or unreachable TLS, `+all` SPF, multiple SPF records, no DNS address, or expired registration |
| 2 | Usage error or invalid domain |

## JSON output schema

```json
{
  "ok": true,
  "verdict": "WARN",
  "exitCode": 0,
  "score": 80,
  "domain": "ein.llc",
  "input": "https://ein.llc/",
  "port": 443,
  "checkedAt": "2026-12-24T10:18:24.091Z",
  "minTlsDays": 14,
  "dns": { "A": ["..."], "AAAA": ["..."], "MX": [{ "priority": 10, "exchange": "fwd1.porkbun.com" }], "NS": ["..."], "TXT": ["v=spf1 ..."], "dmarcTxt": ["v=DMARC1; p=none;"], "via": "dns-over-https fallback", "errors": {} },
  "spf": { "found": true, "count": 1, "record": "v=spf1 include:_spf.porkbun.com ~all", "terminal": "~all", "policy": "softfail", "lookupCount": 1, "lookupLimit": 10 },
  "dmarc": { "found": true, "count": 1, "record": "v=DMARC1; p=none;", "policy": "none", "subdomainPolicy": null, "pct": 100, "rua": [], "ruf": [] },
  "tls": { "ok": true, "protocol": "TLSv1.3", "cipher": { "name": "TLS_AES_256_GCM_SHA384" }, "authorized": true, "hostnameMatches": true, "certificate": { "subject": { "CN": "ein.llc" }, "issuer": { "O": "Let's Encrypt" }, "subjectaltname": "DNS:ein.llc, DNS:www.ein.llc", "valid_from": "...", "valid_to": "...", "daysRemaining": 60 } },
  "rdap": { "ok": true, "registrar": "Porkbun LLC", "registration": "...", "expiration": "...", "daysToExpiration": 273, "status": ["client transfer prohibited"], "nameservers": ["..."] },
  "counts": { "pass": 9, "warn": 2, "fail": 0 },
  "findings": [{ "severity": "warn", "code": "SPF_ALL_SOFTFAIL", "message": "terminal policy ~all (softfail)" }]
}
```

On exit 2 with `--json`, the output is `{ "ok": false, "verdict": "ERROR", "exitCode": 2, "error": { "kind": "usage", "message": "..." } }`.

## Fixture format

```json
{
  "dns": {
    "A": ["192.0.2.10"],
    "AAAA": [],
    "MX": [{ "priority": 10, "exchange": "mail.example.com" }],
    "NS": ["ns1.example.com"],
    "TXT": [["v=spf1 include:_spf.example.com -all"]],
    "_dmarc.example.com TXT": [["v=DMARC1; p=reject; rua=mailto:dmarc@example.com"]]
  },
  "tls": { "ok": true, "protocol": "TLSv1.3", "authorized": true, "hostnameMatches": true, "certificate": { "valid_from": "2026-12-01T00:00:00.000Z", "valid_to": "2027-03-01T00:00:00.000Z", "daysRemaining": 67 } },
  "rdap": { "events": [{ "eventAction": "expiration", "eventDate": "2028-01-01T00:00:00Z" }], "entities": [], "status": [], "nameservers": [] }
}
```

A DNS value of `{ "error": "SERVFAIL" }` simulates a failed lookup. A `tls` value of `{ "ok": false, "error": "..." }` simulates an unreachable TLS endpoint. The `rdap` value is the raw RDAP JSON body.

## Test

```bash
npm test
```
