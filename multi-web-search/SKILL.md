---
name: multi-web-search
description: Zero-API-key multi-source public search across DuckDuckGo HTML, Wikipedia, Hacker News Algolia, and GitHub repositories. Queries up to four public sources in parallel, unwraps DuckDuckGo redirect links, deduplicates normalized URLs, and returns merged results with source attribution as Markdown or structured JSON plus a per-source status summary. Use when an agent needs fresh public web, encyclopedia, community, or code results in one command.
---

# multi-web-search

Search four public sources in one command and get one merged, deduplicated result list with source attribution. The CLI queries DuckDuckGo HTML, the Wikipedia search API, the Hacker News Algolia API, and the GitHub repository search API in parallel with `Promise.allSettled`, so a slow or failing source still leaves the healthy results in place. It runs on Node 22 built-ins alone.

## When to run it

1. When an agent needs current public information on a topic before answering or acting.
2. When researching a protocol, library, or product across docs, Wikipedia, community discussion, and code.
3. When finding GitHub repositories and the Hacker News threads about them in one pass.
4. When building a citation list with canonical URLs and source labels.

## Commands

```bash
node cli.mjs search <query> [--sources ddg,wiki,hn,github] [--limit <n>] [--timeout <ms>] [--json] [--strict]
node cli.mjs --help
node cli.mjs --version
```

## Sources

| ID | Source | Endpoint | Fields returned |
|---|---|---|---|
| `ddg` | DuckDuckGo HTML | `https://html.duckduckgo.com/html/` | title, unwrapped URL, snippet |
| `wiki` | Wikipedia search API | `https://en.wikipedia.org/w/api.php` | title, `https://en.wikipedia.org/wiki/<Title>`, plain text snippet |
| `hn` | Hacker News Algolia API | `https://hn.algolia.com/api/v1/search` | title, story URL or HN item URL, points, comments, author |
| `github` | GitHub repository search API | `https://api.github.com/search/repositories` | full name, `html_url`, description, stars, language |

## Flags

| Flag | Meaning |
|---|---|
| `--sources <list>` | Comma separated subset of `ddg,wiki,hn,github`, default all four |
| `--limit <n>` | Results per source, 1 to 50, default 5 |
| `--timeout <ms>` | Per-source timeout in milliseconds, default 10000 |
| `--json` | Print the structured JSON report |
| `--strict` | Exit 1 when the merged result list is empty |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | OK: merged results returned, or zero results without `--strict` while at least one source answered |
| 1 | Every requested source failed, or zero results with `--strict` |
| 2 | Usage error, such as a missing query, an unknown source, an invalid `--limit`, or an unknown flag |

## Merging and deduplication

Results are interleaved by rank across the selected sources, so the top hit of each source appears before the second hits. URLs are normalized before deduplication: lowercased host, `www.` removed, default ports removed, fragments removed, tracking parameters such as `utm_*` removed, and trailing slashes removed. A URL found by several sources appears once with every source listed in `sources`, and keeps the Hacker News and GitHub metadata when those sources matched it. DuckDuckGo `/l/?uddg=` redirect links are unwrapped to the destination URL. Long Hacker News story text is shortened to 280 characters.

## Source status

`sourceStatus` reports each requested source as `ok` with its result count, or failed with the HTTP status or error. A DuckDuckGo bot challenge page (HTTP 202 with the challenge markup) is reported as a failed source with `bot challenge page`, and the other sources still return their results.

## JSON output schema

```json
{
  "ok": true,
  "query": "model context protocol",
  "sources": ["ddg", "wiki", "hn", "github"],
  "limit": 5,
  "count": 12,
  "healthySources": 3,
  "failedSources": 1,
  "results": [
    {
      "rank": 1,
      "title": "modelcontextprotocol/servers",
      "url": "https://github.com/modelcontextprotocol/servers",
      "snippet": "Model Context Protocol Reference Servers",
      "sources": ["ddg", "hn", "github"],
      "hn": { "url": "https://news.ycombinator.com/item?id=42003", "points": 90, "comments": 12, "author": "carol" },
      "github": { "stars": 93142, "language": "TypeScript" }
    }
  ],
  "sourceStatus": {
    "ddg": { "ok": false, "status": 202, "count": 0, "ms": 362, "error": "bot challenge page (HTTP 202)" },
    "wiki": { "ok": true, "status": 200, "count": 4, "ms": 340 },
    "hn": { "ok": true, "status": 200, "count": 4, "ms": 795 },
    "github": { "ok": true, "status": 200, "count": 4, "ms": 517 }
  }
}
```

`hn` appears on a result when Hacker News matched it, and `github` appears when GitHub matched it.

## Testing overrides

Set `MWS_DDG_URL`, `MWS_WIKI_URL`, `MWS_HN_URL`, or `MWS_GITHUB_URL` to point a source at another endpoint, such as a local mock server. The test suite uses these overrides to run fully offline.

## Test

```bash
npm test
```
