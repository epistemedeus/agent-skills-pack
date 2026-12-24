# email-auth-spf-dmarc-checker

Know in one command whether a domain's mail will be trusted: SPF, DMARC, DKIM selectors, BIMI, and MTA-STS checked over DNS, with a 0 to 100 deliverability score, a PASS, WARN, or FAIL verdict, and the exact TXT records to publish.

## What arrives

- A zero-dependency Node 22 CLI, `email-auth-spf-dmarc-checker`, that accepts a domain, a URL, or an email address.
- DNS lookups through `node:dns/promises` with automatic DNS-over-HTTPS fallback to Cloudflare and Google, so TXT and MX lookups work behind A-only resolvers.
- SPF analysis: missing or multiple `v=spf1` records, recursive DNS lookup count across include and redirect chains against the RFC 7208 limit of 10, deprecated `ptr`, and the `all` qualifier (`-all`, `~all`, `?all`, `+all`).
- DMARC analysis: `p`, `sp`, `pct`, `adkim`, `aspf`, `rua`, `ruf`, and `fo`, with `p=none` and `pct` below 100 flagged.
- DKIM selector checks with `--dkim-selector`: published, CNAME delegated, revoked (empty `p=`), and RSA keys under 2048 bits.
- BIMI and MTA-STS presence at `default._bimi.<domain>` and `_mta-sts.<domain>`.
- A 0 to 100 score, `findings[]` with severity, `remediation[]` with copy-ready DNS TXT lines, and exit codes 0 PASS or WARN, 1 FAIL, 2 usage error.
- Offline fixture mode for repeatable reviews.
- An Agent Skill (`SKILL.md`) that tells agents when and how to audit mail authentication.
- A test suite with offline fixtures and a local DNS-over-HTTPS mock.

## Price

Free and open source under the MIT license.

## Next action

```bash
node cli.mjs example.com --dkim-selector google --json
```

Run the tests with `npm test`.
