# multi-web-search

Search DuckDuckGo, Wikipedia, Hacker News, and GitHub in one command and get a single merged, deduplicated result list with source attribution.

**What arrives:** a zero-dependency Node 22 CLI and Agent Skill that queries up to four public sources in parallel with no API key. It unwraps DuckDuckGo redirect links, builds canonical Wikipedia URLs with plain text snippets, adds Hacker News points and comment counts, adds GitHub stars and descriptions, deduplicates normalized URLs across sources, and prints clean Markdown or structured JSON with a per-source status summary. When one source is slow, rate limited, or challenged, the healthy sources still return their results.

**Price:** free, open-source CLI under the MIT license.

## Run it

```bash
node cli.mjs search "model context protocol" --limit 5
```

Get structured JSON from Hacker News and GitHub:

```bash
node cli.mjs search "x402 payment" --sources hn,github --json
```

## Example output

```markdown
# Search results for "model context protocol"

1. [Model Context Protocol](https://en.wikipedia.org/wiki/Model_Context_Protocol) (Wikipedia)
2. [Model Context Protocol](https://www.anthropic.com/news/model-context-protocol) (Hacker News; 872 points, 258 comments)
3. [modelcontextprotocol/servers](https://github.com/modelcontextprotocol/servers) (GitHub; 93142 stars, TypeScript)
```

See [SKILL.md](SKILL.md) for flags, exit codes, and the JSON output schema.

## Test

```bash
npm test
```

## License

MIT
