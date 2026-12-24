---
name: http-security-header-grader
description: Use when a website or API needs a security header grade. Probes any HTTP or HTTPS URL with X-Pilot-QA 1, or reads an offline header JSON or raw header file, and returns a 0 to 100 score, a letter grade from A+ to F, per-header findings for HSTS, CSP, nosniff, framing, referrer, permissions, COOP, CORP, and information leak headers, plus remediation snippets and a --min-grade CI gate.
---

# http-security-header-grader

Grades any HTTP or HTTPS URL, or an offline header file, on modern web and API security headers.

## Usage

```bash
http-security-header-grader <url-or-file> [--min-grade B] [--method GET|HEAD] [--timeout <ms>] [--json] [--help] [--version]
```

| Option | Effect |
|---|---|
| `--min-grade <grade>` | CI gate: `A+`, `A`, `B`, `C`, `D`, or `F` (default `C`) |
| `--method GET\|HEAD` | Probe method (default `GET`) |
| `--timeout <ms>` | Probe timeout in milliseconds (default 10000) |
| `--json` | Print the full result as JSON |
| `--help`, `--version` | Help and version |

## Checks and points

| Check | Header | Max points | Full credit when |
|---|---|---|---|
| HSTS | `strict-transport-security` | 20 | `max-age` is at least 31536000 and `includeSubDomains` is present |
| CSP | `content-security-policy` | 20 | Present, with no `unsafe-inline` or `unsafe-eval` in script sources, plus `object-src 'none'`, `base-uri`, and `frame-ancestors` |
| MIME sniffing | `x-content-type-options` | 10 | Value is `nosniff` |
| Framing | `x-frame-options` or CSP `frame-ancestors` | 10 | `DENY`, `SAMEORIGIN`, or a restrictive `frame-ancestors` |
| Referrer | `referrer-policy` | 8 | `no-referrer`, `same-origin`, `strict-origin`, or `strict-origin-when-cross-origin` |
| Permissions | `permissions-policy` | 8 | Present |
| COOP | `cross-origin-opener-policy` | 7 | `same-origin` |
| CORP | `cross-origin-resource-policy` | 7 | `same-origin` or `same-site` |
| Information leaks | `server`, `x-powered-by` | 10 | No `server`, `x-powered-by`, or version headers |

The score is earned points divided by possible points, scaled to 0 to 100. Grades: `A+` 95 and up, `A` 90 to 94, `B` 75 to 89, `C` 60 to 74, `D` 40 to 59, `F` below 40.

## Inputs

- **URL**: probed with `X-Pilot-QA: 1` using `GET` or `HEAD`. Redirects are followed for up to 5 hops and listed in `redirects`. The final response is graded. For a plain HTTP final URL, HSTS receives full points because browsers ignore HSTS over HTTP.
- **Offline file**: a JSON headers object, `{ "headers": { ... } }`, `{ "url": ..., "status": ..., "headers": { ... } }`, an array of `[name, value]` pairs, or raw HTTP response header text. A file that names a plain `http://` URL is graded as HTTP.

## Output

`--json` prints `status`, `source`, `target`, `final_url`, `http_status`, `method`, `redirects`, `score`, `grade`, `min_grade`, `passed`, `points`, `checks[]` (`id`, `header`, `status`, `points`, `max_points`, `detail`, `fix`), `remediations[]`, and the normalized `headers`. Text output prints the grade, every check, and the remediation snippets.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Grade meets `--min-grade` |
| 1 | Grade below `--min-grade`, or fetch error |
| 2 | Usage error |

## Examples

```bash
node cli.mjs https://example.com
node cli.mjs https://example.com --json --min-grade B
node cli.mjs https://api.example.com/health --method HEAD --timeout 5000
node cli.mjs headers.json --json
```
