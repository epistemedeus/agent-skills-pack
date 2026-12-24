---
name: geo-ai-search-auditor
description: Audit any domain or URL for Generative Engine Optimization (GEO) and AI search readiness. Probes /llms.txt, /llms-full.txt, /robots.txt, /sitemap.xml, and the homepage; checks robots.txt rules for GPTBot, OAI-SearchBot, ClaudeBot, Claude-SearchBot, PerplexityBot, Google-Extended, CCBot, and Applebot-Extended; validates llms.txt Markdown structure; and inspects homepage JSON-LD, canonical link, meta description, OpenGraph, and dash usage. Returns a 0 to 100 GEO score, a PASS, WARN, or FAIL verdict, and prioritized fixes. Use when an agent prepares a site for AI search visibility, reviews llms.txt, or checks whether AI crawlers can reach a site.
---

# geo-ai-search-auditor

Learn in one command how ready a site is for AI search engines and answer engines. The CLI fetches the site's AI discovery files and homepage, evaluates crawler access, structure, and structured data, scores the site from 0 to 100, and lists fixes in priority order.

## When to run it

1. Before launching or relaunching a site, to confirm AI crawlers can reach it and llms.txt is published.
2. When AI assistants do not cite or recommend a site, to find missing llms.txt, blocked crawlers, or missing structured data.
3. After editing robots.txt, to confirm GPTBot, ClaudeBot, PerplexityBot, and the other AI crawlers are allowed.
4. When reviewing a customer or competitor site, to capture one structured GEO report.
5. In CI, with `--min-score`, to keep GEO readiness above a chosen threshold.

## Run

```bash
node cli.mjs example.com --json
node cli.mjs https://example.com/pricing --min-score 70
```

Installed as a binary, the same commands run as `geo-ai-search-auditor ...`.

A bare domain is audited over https. Any URL is reduced to its origin, so `https://example.com/pricing` audits `https://example.com`. Every request sends `X-Pilot-QA: 1` and follows up to 5 redirects.

## Flags

| Flag | Meaning |
|---|---|
| `--min-score <n>` | Minimum GEO score for exit code 0. Default 60. |
| `--timeout <ms>` | Per request timeout. Default 10000. |
| `--json` | Structured JSON output. |

## Checks and scoring

| Area | Points | What is checked |
|---|---|---|
| llms.txt | 20 | Present as Markdown (8), H1 title (4), blockquote summary (3), H2 sections (3), markdown links (2). |
| llms-full.txt | 5 | Present as Markdown or plain text. |
| AI crawlers | 20 | robots.txt present (4), plus 2 for each of the 8 AI crawlers allowed to fetch `/`. Specific user-agent groups override `*`, longest matching rule wins, and Allow wins ties. |
| sitemap | 10 | `/sitemap.xml` is a urlset or sitemapindex (6), has loc entries (3), has lastmod (1). A sitemap declared in robots.txt on the same origin is used when `/sitemap.xml` is missing. |
| homepage | 45 | HTTP 200 (5), valid JSON-LD (6), `@context` (3), up to 3 points each for Organization, SoftwareApplication, FAQPage, and WebSite (9), canonical link (6), meta description (5), og:title (3), og:description (3), zero em and en dashes (5). |

## Verdict

- `PASS`: score 80 or higher.
- `WARN`: score 40 to 79.
- `FAIL`: score below 40, or the homepage is unreachable.

The exit code depends on `--min-score`: 0 when the score meets it, 1 when it is below.

## JSON output

```json
{
  "origin": "https://example.com",
  "score": 26,
  "minScore": 60,
  "verdict": "FAIL",
  "exitCode": 1,
  "breakdown": { "llmsTxt": 0, "llmsFullTxt": 0, "aiCrawlers": 16, "sitemap": 0, "homepage": 10 },
  "robots": { "present": false, "crawlers": { "GPTBot": { "status": "allowed", "group": "default" } } },
  "llmsTxt": { "present": false, "status": 404 },
  "sitemap": { "present": false },
  "homepage": { "status": 200, "canonical": null, "jsonLd": { "blockCount": 0 }, "dashes": { "em": 0, "en": 0 } },
  "findings": [{ "severity": "warn", "code": "LLMS_TXT_MISSING", "message": "/llms.txt returned 404." }],
  "fixes": [{ "priority": 2, "area": "llms.txt", "action": "Publish https://example.com/llms.txt as Markdown: an H1 site name, a blockquote summary, and H2 sections of markdown links to key pages." }]
}
```

## Exit codes

| Code | Meaning |
|---|---|
| 0 | GEO score meets `--min-score` |
| 1 | GEO score is below `--min-score` |
| 2 | Usage error or invalid target |

## Test

```bash
npm test
```
