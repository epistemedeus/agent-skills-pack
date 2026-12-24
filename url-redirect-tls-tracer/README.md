# url-redirect-tls-tracer

Trace every redirect hop of any URL and inspect the TLS handshake and certificate on each HTTPS hop. Get a hop table and a PASS, WARN, or FAIL verdict in one command.

## Install

```bash
npm install
npm test
```

## Use

```bash
node cli.mjs https://example.com --json
node cli.mjs https://example.com --method HEAD --min-tls-days 30
```

The report shows each hop's status, Location, timing, headers, and TLS details, plus findings for loops, downgrades, long chains, and certificate expiry. Exit codes: 0 PASS or WARN, 1 FAIL, 2 usage error.

Zero dependencies. Runs on Node 22 or newer.

See [SKILL.md](SKILL.md) for the full finding list and flags.
