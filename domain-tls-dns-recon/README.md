# domain-tls-dns-recon

Know in one command whether a domain is healthy: DNS records, SPF and DMARC mail policy, TLS certificate validity and trust, and RDAP registrar and expiration data. Get a 0 to 100 score, every finding listed, and a PASS, WARN, or FAIL verdict.

## What arrives

- A zero-dependency Node 22 CLI, `domain-tls-dns-recon`, that accepts a bare domain or a full URL.
- DNS lookups for A, AAAA, MX, NS, TXT, and `_dmarc` TXT, with a DNS-over-HTTPS fallback when the system resolver returns no records for a type.
- SPF parsing: missing or multiple `v=spf1` records, DNS lookup count against the RFC 7208 limit of 10, and terminal policy `-all`, `~all`, `?all`, or `+all`.
- DMARC parsing: `p`, `sp`, `pct`, `rua`, and `ruf` tags, with monitoring-only `p=none` flagged.
- TLS inspection with SNI: subject, issuer, SAN, validity dates, days remaining, protocol, cipher, trust chain, and hostname match.
- RDAP lookup: registrar, registration date, expiration date, status flags, and nameservers.
- A 0 to 100 score, `findings[]` with `pass`, `warn`, or `fail` severity, and exit codes 0 PASS or WARN, 1 FAIL, 2 usage error.
- Offline fixture mode for repeatable reviews.
- An Agent Skill (`SKILL.md`) that tells agents when and how to vet a domain.
- A test suite with a local mock RDAP server, local self-signed TLS servers, and a local DNS-over-HTTPS mock.

## Price

Free and open source under the MIT license.

## Next action

```bash
node cli.mjs example.com --json
```

Run the tests with `npm test`.
