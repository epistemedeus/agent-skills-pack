# geo-ai-search-auditor

Know in one command how ready any site is for AI search: llms.txt, llms-full.txt, robots.txt rules for 8 AI crawlers, sitemap.xml, and homepage structured data, with a 0 to 100 GEO score, a PASS, WARN, or FAIL verdict, and prioritized fixes.

## What arrives

- A zero-dependency Node 22 CLI, `geo-ai-search-auditor`, that accepts a bare domain or a full URL.
- Probes of `/llms.txt`, `/llms-full.txt`, `/robots.txt`, `/sitemap.xml`, and the homepage, each tagged `X-Pilot-QA: 1` and followed across redirects.
- AI crawler access for GPTBot, OAI-SearchBot, ClaudeBot, Claude-SearchBot, PerplexityBot, Google-Extended, CCBot, and Applebot-Extended, reported as allowed or blocked with the matching rule.
- llms.txt Markdown validation: H1 title, blockquote summary, H2 sections, and markdown links.
- Homepage inspection: JSON-LD validity, `@context`, schema types such as Organization, SoftwareApplication, FAQPage, and WebSite, canonical link, meta description, OpenGraph, and em and en dash counts.
- A 0 to 100 GEO score with a per-area breakdown, `findings[]`, `fixes[]` sorted by priority, and exit codes 0 when the score meets `--min-score` (default 60), 1 when below, 2 usage error.
- An Agent Skill (`SKILL.md`) that tells agents when and how to audit GEO readiness.
- A test suite with local mock sites.

## Price

Free and open source under the MIT license.

## Next action

```bash
node cli.mjs example.com --json
```

Run the tests with `npm test`.
