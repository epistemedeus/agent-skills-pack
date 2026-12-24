# public-page-markdown

Turn any public web page into clean Markdown for your AI agent with one command.

**What arrives:** a zero-dependency Node 22 CLI and Agent Skill that fetches a public URL and returns clean Markdown with headings, absolute links, fenced code blocks, lists, and tables, with page chrome such as scripts, styles, navigation, and footers removed. Every URL and redirect hop is DNS-checked before connecting, so only public HTTP and HTTPS targets are read. Native `text/markdown` responses pass through unchanged, and saved HTML files convert offline. When a page answers HTTP 402, the CLI prints the x402 payment pointer with `payTo`, the atomic USDC amount, the network, bazaar discovery, and the card `buy_url`. Output is Markdown or JSON.

**Price:** free, open-source CLI under the MIT license.

## Run it

```bash
node cli.mjs fetch https://example.com/
```

Get structured JSON with title, canonical URL, and word count:

```bash
node cli.mjs fetch https://example.com/ --json --max-chars 4000
```

Convert a saved HTML file:

```bash
node cli.mjs convert ./page.html --base-url https://example.com/
```

## Features

| Feature | Result |
|---|---|
| SSRF-safe fetch | Public HTTP and HTTPS targets only, every redirect hop re-validated and pinned |
| Clean Markdown | Headings, links, code blocks, lists, tables, quotes |
| Native Markdown | `text/markdown` responses pass through unchanged |
| Paywall pointer | HTTP 402 returns the x402 v2 and v1 payment details and card `buy_url` |
| JSON mode | Title, canonical URL, word count, truncation flag |

See [SKILL.md](SKILL.md) for flags, exit codes, and the JSON output format.

## Test

```bash
npm test
```

## License

MIT
