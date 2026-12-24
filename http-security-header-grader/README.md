# http-security-header-grader

Grade any HTTP or HTTPS URL, or an offline header file, on modern web and API security headers.

## What you get

- A 0 to 100 score and a letter grade from `A+` to `F`.
- Per-header findings for HSTS, Content-Security-Policy, X-Content-Type-Options, framing protection, Referrer-Policy, Permissions-Policy, Cross-Origin-Opener-Policy, Cross-Origin-Resource-Policy, and information leak headers.
- Ready to paste remediation snippets for every header that needs work.
- A `--min-grade` CI gate with clear exit codes.

## Run

```bash
node cli.mjs https://example.com
node cli.mjs https://example.com --json --min-grade B
node cli.mjs headers.json --json
```

## Options

```
--min-grade <grade>   CI gate: A+, A, B, C, D, or F (default C)
--method GET|HEAD     Probe method (default GET)
--timeout <ms>        Probe timeout in milliseconds (default 10000)
--json                Print the full result as JSON
--help                Show help
--version             Print the version
```

## Test

```bash
npm test
```

Requires Node 22 or newer. Zero dependencies.
