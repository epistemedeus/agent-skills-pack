# llms-txt-geo-audit

Get a 0 to 100 GEO score and a clear PASS or FAIL verdict on how ready any domain is for AI search engines, in one read-only command.

**What arrives:** a zero-dependency Node 22 CLI and Agent Skill that checks four things AI search crawlers read: `/llms.txt` (H1 title, blockquote summary, Markdown links, plain hyphens), `/robots.txt` (whether GPTBot, OAI-SearchBot, ClaudeBot, PerplexityBot, and Google-Extended may crawl the site, plus any Sitemap directive), `/sitemap.xml` (a well formed urlset or sitemapindex with https loc entries), and the homepage JSON-LD structured data (`@context`, `@type`, and `@graph`). Audit a live origin over HTTPS or a local fixture directory holding the same four files. Every live request carries the `X-Pilot-QA: 1` header. Results print as text or JSON, with exit code 0 for PASS and 1 when a GEO blocker is found.

**Price:** free, open-source CLI under the MIT license.

## Run it

```bash
node cli.mjs audit https://example.com --json
```

Audit a local fixture directory:

```bash
node cli.mjs audit ./site-fixture
```

Check specific AI crawlers:

```bash
node cli.mjs audit https://example.com --bots GPTBot,ClaudeBot,PerplexityBot,Applebot-Extended,CCBot
```

## Checks

| Rule | Points | What it confirms |
|---|---|---|
| `GEO-LLMS-EXIST` | 20 | `/llms.txt` returns HTTP 200 with Markdown content |
| `GEO-LLMS-STRUCT` | 20 | `/llms.txt` has an H1, a blockquote summary, Markdown links, and plain hyphens |
| `GEO-ROBOTS-EXIST` | 10 | `/robots.txt` returns HTTP 200 |
| `GEO-ROBOTS-BOTS` | 20 | Every target AI search crawler may crawl the site root |
| `GEO-SITEMAP` | 15 | `/sitemap.xml` is well formed with https loc entries |
| `GEO-JSONLD` | 15 | The homepage has valid JSON-LD with `@context` and `@type` |

See [SKILL.md](SKILL.md) for flags, exit codes, and the JSON output format.

## Test

```bash
npm test
```

## License

MIT
