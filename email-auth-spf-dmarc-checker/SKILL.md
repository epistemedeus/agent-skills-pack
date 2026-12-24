---
name: email-auth-spf-dmarc-checker
description: Audit a domain's email authentication in one command. Checks SPF (missing, multiple, recursive DNS lookup count, deprecated ptr, all qualifier), DMARC (p, sp, pct, adkim, aspf, rua, ruf, fo), DKIM selectors, BIMI, and MTA-STS over DNS with automatic DNS-over-HTTPS fallback. Returns a 0 to 100 deliverability score, a PASS, WARN, or FAIL verdict, and exact DNS TXT remediation lines. Use when an agent sets up, debugs, or reviews mail deliverability, spoofing protection, or DNS records for a sending domain.
---

# email-auth-spf-dmarc-checker

Get a deliverability verdict for any sending domain in one command. The CLI reads MX, SPF, DMARC, DKIM selector, BIMI, and MTA-STS records from DNS, evaluates each policy, scores the domain from 0 to 100, and prints the exact TXT records to publish.

## When to run it

1. Before launching outbound mail from a new domain, to confirm SPF, DKIM, and DMARC are in place.
2. When mail lands in spam or is rejected, to find SPF permerrors, lookup limits above 10, weak DMARC policies, or revoked DKIM keys.
3. When migrating mail providers, to confirm the new provider's include and DKIM selectors resolve.
4. When reviewing a customer, vendor, or partner domain, to capture one structured report of its mail authentication posture.
5. Offline, against a saved JSON fixture of DNS records, for repeatable reviews.

## Run

```bash
node cli.mjs example.com --json
node cli.mjs example.com --dkim-selector google,selector1,s1 --json
node cli.mjs example.com --fixture ./dns-fixture.json --json
```

Installed as a binary, the same commands run as `email-auth-spf-dmarc-checker ...`.

## Flags

| Flag | Meaning |
|---|---|
| `--dkim-selector <csv>` | DKIM selectors to check at `<selector>._domainkey.<domain>`, comma separated. |
| `--fixture <file.json>` | Offline mode using recorded DNS data. |
| `--doh-url <url>` | DNS-over-HTTPS JSON endpoint used when the system resolver returns no records. Defaults to Cloudflare, then Google. |
| `--no-doh` | Use the system resolver only. |
| `--timeout <ms>` | Per lookup timeout. Default 10000. |
| `--json` | Structured JSON output. |

## Checks

| Code | Result |
|---|---|
| `MX_PRESENT` | Pass when MX records exist. `MX_MISSING` warns. `MX_NULL` notes a null MX. |
| `SPF_PRESENT` | Pass when one `v=spf1` record exists. `SPF_MISSING` fails. `SPF_MULTIPLE` fails (RFC 7208 permerror). |
| `SPF_LOOKUPS` | Counts `include`, `a`, `mx`, `ptr`, `exists`, and `redirect` recursively across include and redirect chains. `SPF_LOOKUP_LIMIT` fails above 10. |
| `SPF_ALL_*` | `-all` passes, `~all` and `?all` warn, `+all` fails, `redirect=` passes, no `all` warns. |
| `SPF_PTR_DEPRECATED` | Warns when the deprecated `ptr` mechanism is used. |
| `SPF_INCLUDE_CYCLE`, `SPF_INCLUDE_MISSING` | Warn on include or redirect cycles and included domains without an SPF record. |
| `DMARC_*` | `p=reject` and `p=quarantine` pass. `p=none` warns. Missing, multiple, or invalid DMARC fails. `pct` below 100, missing `rua`, and a weaker `sp` warn. |
| `DKIM_*` | Requested selectors pass when a key is published or delegated by CNAME. Revoked keys (empty `p=`), RSA keys under 2048 bits, and missing selectors warn. |
| `BIMI_PRESENT`, `MTA_STS_PRESENT` | Report whether `default._bimi.<domain>` and `_mta-sts.<domain>` (`v=STSv1`) are published. |

## Score and verdict

The score is 0 to 100. Points come from MX (10), SPF (35), DMARC (30), DKIM (15 when selectors are requested), BIMI (5), and MTA-STS (5), normalized to 100.

- `PASS`: no fail or warn findings.
- `WARN`: at least one warn finding and no fail findings.
- `FAIL`: missing or multiple SPF, `+all`, more than 10 SPF DNS lookups, or missing, multiple, or invalid DMARC.

## JSON output

```json
{
  "domain": "example.com",
  "score": 64,
  "verdict": "WARN",
  "exitCode": 0,
  "mx": { "records": [] },
  "spf": { "record": "v=spf1 -all", "allQualifier": "-all", "recursiveLookups": 0 },
  "dmarc": { "policy": "reject", "subdomainPolicy": "reject", "pct": 100, "adkim": "s", "aspf": "s", "rua": [], "ruf": [], "fo": "0" },
  "dkim": { "checked": false, "selectors": [] },
  "bimi": { "present": false },
  "mtaSts": { "present": false },
  "findings": [{ "severity": "warn", "code": "DMARC_NO_RUA", "message": "DMARC record has no rua aggregate report address." }],
  "remediation": [{ "type": "TXT", "host": "_dmarc.example.com", "value": "v=DMARC1; p=reject; rua=mailto:dmarc@example.com", "line": "_dmarc.example.com. IN TXT \"v=DMARC1; p=reject; rua=mailto:dmarc@example.com\"" }]
}
```

## Fixture format

```json
{
  "dns": {
    "example.com MX": [{ "priority": 10, "exchange": "mx.example.com" }],
    "example.com TXT": [["v=spf1 ", "include:_spf.example.com -all"]],
    "_spf.example.com TXT": ["v=spf1 ip4:192.0.2.0/24 -all"],
    "_dmarc.example.com TXT": ["v=DMARC1; p=reject; rua=mailto:dmarc@example.com"],
    "google._domainkey.example.com TXT": ["v=DKIM1; k=rsa; p=MIIBIjAN..."],
    "default._bimi.example.com TXT": ["v=BIMI1; l=https://example.com/logo.svg; a="],
    "_mta-sts.example.com TXT": ["v=STSv1; id=20261224"]
  }
}
```

A flat map without the `dns` wrapper also works. A bare name key is treated as TXT. A value of `{ "error": "SERVFAIL" }` simulates a failed lookup.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | PASS or WARN |
| 1 | FAIL |
| 2 | Usage error or invalid domain |

## Test

```bash
npm test
```
