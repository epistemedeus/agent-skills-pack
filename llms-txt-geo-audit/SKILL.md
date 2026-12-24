---
name: llms-txt-geo-audit
description: Read-only AI search and GEO readiness audit for a domain or a local fixture directory. Checks /llms.txt (H1, blockquote summary, Markdown links, plain hyphens), /robots.txt access for AI search crawlers such as GPTBot, OAI-SearchBot, ClaudeBot, PerplexityBot, and Google-Extended, /sitemap.xml validity with https loc entries, and homepage JSON-LD structured data. Prints a 0 to 100 GEO score and a PASS or FAIL verdict. Use before publishing a site for AI search, after a robots.txt or sitemap change, or when diagnosing why an AI crawler misses a site.
---

# llms-txt-geo-audit

Audit how ready a site is for AI search and generative engine optimization (GEO). The CLI sends read-only GET requests for `/llms.txt`, `/robots.txt`, `/sitemap.xml`, and the homepage `/`, or reads the same four files from a local fixture directory. Every live request carries the `X-Pilot-QA: 1` header.

## When to run it

1. Before launching or relaunching a site that should appear in AI search answers.
2. After editing `robots.txt`, to confirm AI search crawlers can still reach the site.
3. After publishing or regenerating `/llms.txt` or `/sitemap.xml`.
4. When adding or changing JSON-LD structured data on the homepage.
5. In CI, against a fixture directory of generated site files.

## Commands

```bash
node cli.mjs audit <origin-or-fixture-dir> [--bots <comma-list>] [--timeout <ms>] [--json]
node cli.mjs --help
node cli.mjs --version
```

## Arguments and flags

| Item | Meaning |
|---|---|
| `<origin-or-fixture-dir>` | `https://example.com` (a bare domain such as `example.com` uses https), or a directory holding `llms.txt`, `robots.txt`, `sitemap.xml`, and `index.html`. |
| `--bots <comma-list>` | AI crawlers to check in robots.txt. Default `GPTBot,OAI-SearchBot,ClaudeBot,PerplexityBot,Google-Extended`. `Applebot-Extended` and `CCBot` are common additions. |
| `--timeout <ms>` | Per-request timeout in milliseconds. Default 15000. |
| `--json` | Print the JSON report. |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | PASS: every GEO check passed. |
| 1 | GEO audit blockers: one or more checks failed. |
| 2 | Usage or runtime error, such as a bad flag, an unknown target, or an unreachable origin. |

## Rules

| Rule | Points | Passes when |
|---|---|---|
| `GEO-LLMS-EXIST` | 20 | `/llms.txt` returns HTTP 200 with non-empty Markdown (an HTML fallback page fails). |
| `GEO-LLMS-STRUCT` | 20 | `/llms.txt` has an H1 heading (`# ...`), a blockquote summary (`> ...`), at least one Markdown link (`[label](url)`), and no em or en dashes. |
| `GEO-ROBOTS-EXIST` | 10 | `/robots.txt` returns HTTP 200. |
| `GEO-ROBOTS-BOTS` | 20 | For every target crawler, the matching robots group (exact name, then product token prefix, then `*`) allows the path `/`. The longest matching rule wins and Allow wins ties, so a crawler specific `Allow: /` overrides a wildcard `Disallow: /`. The details note any `Sitemap:` directive. |
| `GEO-SITEMAP` | 15 | `/sitemap.xml` returns HTTP 200 with well formed XML rooted at `<urlset>` or `<sitemapindex>` and at least one `<loc>`, and every `<loc>` uses https. |
| `GEO-JSONLD` | 15 | The homepage returns HTTP 200 and has at least one `<script type="application/ld+json">` block that parses as JSON with `@context` and `@type`, including `@graph` arrays. |

The GEO score is the sum of the points of the passing rules, from 0 to 100. The verdict is PASS only at 100.

## JSON output

```json
{
  "tool": "llms-txt-geo-audit",
  "version": "1.0.0",
  "target": "https://example.com",
  "mode": "http | fixture",
  "verdict": "PASS | FAIL",
  "exitCode": 0,
  "score": 100,
  "bots": ["GPTBot", "OAI-SearchBot", "ClaudeBot", "PerplexityBot", "Google-Extended"],
  "resources": {
    "llms": { "url": "https://example.com/llms.txt", "status": 200 },
    "robots": { "url": "https://example.com/robots.txt", "status": 200, "sitemapDirectives": ["https://example.com/sitemap.xml"] },
    "sitemap": { "url": "https://example.com/sitemap.xml", "status": 200, "locCount": 2 },
    "homepage": { "url": "https://example.com/", "status": 200, "jsonLdBlocks": 1 }
  },
  "crawlers": [ { "bot": "GPTBot", "group": "exact | prefix | wildcard | none", "allowed": true, "matchedRule": null } ],
  "rules": [ { "id": "GEO-LLMS-EXIST", "description": "...", "weight": 20, "status": "pass | fail", "details": ["..."] } ],
  "failedRules": []
}
```

A usage or runtime error with `--json` prints `{ "tool", "version", "verdict": "ERROR", "exitCode": 2, "error" }`.

## Examples

```bash
node cli.mjs audit https://example.com --json
node cli.mjs audit ./site-fixture
node cli.mjs audit https://example.com --bots GPTBot,ClaudeBot,CCBot --timeout 8000 --json
```
