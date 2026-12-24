---
name: public-page-markdown
description: Fetches a public HTTP or HTTPS URL and returns clean Markdown for AI agents, with SSRF-safe DNS validation on every redirect hop, native Markdown passthrough, offline HTML file conversion, and x402 HTTP 402 payment pointer extraction. Use when an agent needs to read a web page as Markdown or learn how to pay for a paywalled page.
---

# public-page-markdown

Turn any public web page into clean Markdown with one command. The CLI resolves each URL and every redirect hop with `dns.lookup` before connecting and connects only to the checked public address. Requests are read-only GETs that send `X-Pilot-QA: 1` and `Accept: text/markdown, text/html;q=0.9, */*;q=0.1`.

## When to run it

1. When an agent needs the readable content of a public page as Markdown.
2. When a page answers with native `text/markdown` and should pass through unchanged.
3. When converting a saved HTML file to Markdown offline.
4. When a fetched page returns HTTP 402 and the agent needs the x402 payment pointer: `payTo`, atomic USDC amount, network, bazaar discovery, and the card `buy_url`.
5. When following links from untrusted input, so loopback, private, link-local, and metadata addresses are refused.

## Commands

```bash
node cli.mjs fetch <url> [--max-chars <n>] [--timeout <ms>] [--max-redirects <n>] [--json] [--allow-local]
node cli.mjs convert <html-file> [--base-url <url>] [--max-chars <n>] [--json]
node cli.mjs --help
node cli.mjs --version
```

| Flag | Default | Meaning |
|---|---|---|
| `--max-chars <n>` | unlimited | Truncate the Markdown to n characters and set `truncated: true`. |
| `--timeout <ms>` | 15000 | Per-request timeout. |
| `--max-redirects <n>` | 5 | Maximum redirect hops. Each hop is re-validated before connecting. |
| `--json` | off | Print the JSON result instead of Markdown. |
| `--allow-local` | off | Permit loopback hosts (127.0.0.0/8, ::1, localhost) for local mock testing. Private LAN and metadata addresses stay blocked. |
| `--base-url <url>` | none | Base URL for resolving relative links in `convert`. |

## Address policy

By default the CLI accepts only public addresses. It refuses non-HTTP(S) schemes such as `file:`, `localhost` and `*.localhost`, loopback 127.0.0.0/8 and ::1, 0.0.0.0/8, RFC 1918 ranges 10.0.0.0/8, 172.16.0.0/12, and 192.168.0.0/16, carrier NAT 100.64.0.0/10, link-local and cloud metadata 169.254.0.0/16, IPv6 unique local fc00::/7, IPv6 link-local fe80::/10, and IPv4-mapped IPv6 such as ::ffff:127.0.0.1. A hostname is refused when any of its DNS answers is non-public, and the connection is pinned to the validated address.

## Conversion

- Headings `h1` to `h6` become `#` headings.
- Links and images resolve against the final URL or `--base-url`.
- Fenced code blocks keep their language from `class="language-..."` and their whitespace.
- Ordered, unordered, and nested lists, blockquotes, and tables become Markdown lists, quotes, and tables.
- `script`, `style`, `nav`, `footer`, `noscript`, `template`, `svg`, `iframe`, forms, and hidden elements are removed.
- Em dashes and en dashes in page text are normalized to plain hyphens.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | OK. Markdown printed. |
| 1 | SSRF blocked, HTTP 402 paywall, HTTP error, DNS error, timeout, or unreadable file. |
| 2 | Usage error. |

## JSON output

Successful `fetch`:

```json
{
  "ok": true,
  "url": "https://example.com/",
  "final_url": "https://example.com/",
  "status": 200,
  "content_type": "text/html; charset=utf-8",
  "redirects": [],
  "format": "html",
  "title": "Example Domain",
  "canonical_url": "https://example.com/",
  "word_count": 28,
  "char_count": 180,
  "truncated": false,
  "markdown": "# Example Domain\n..."
}
```

`format` is `html`, `markdown` for native passthrough, or `text`.

HTTP 402 paywall (exit 1):

```json
{
  "ok": false,
  "url": "https://api.example.com/paid",
  "final_url": "https://api.example.com/paid",
  "status": 402,
  "error": "PAYMENT_REQUIRED",
  "payment": {
    "x402_versions": [1, 2],
    "source": "PAYMENT-REQUIRED header",
    "accepts": [
      {
        "scheme": "exact",
        "network": "eip155:8453",
        "amount_atomic": "1000",
        "amount_usdc": "0.001",
        "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        "asset_symbol": "USDC",
        "pay_to": "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee",
        "pay_to_is_treasury": true,
        "max_timeout_seconds": 300,
        "resource": "https://api.example.com/paid"
      }
    ],
    "bazaar": { "present": true, "has_input": true, "has_schema": true },
    "facilitator": null,
    "buy_url": "https://buy.stripe.com/example",
    "card": null
  }
}
```

The payment pointer reads the base64 JSON `PAYMENT-REQUIRED` header (x402 v2) and the JSON body `accepts[]` (x402 v1). USDC amounts and any card USD price print on separate lines.

Blocked or failed fetch (exit 1):

```json
{ "ok": false, "url": "http://169.254.169.254/", "error": "SSRF_BLOCKED", "message": "Blocked 169.254.169.254 (169.254.169.254): non-public address 169.254.169.254" }
```

Error codes: `SSRF_BLOCKED`, `PAYMENT_REQUIRED`, `HTTP_ERROR`, `DNS_ERROR`, `TIMEOUT`, `TOO_MANY_REDIRECTS`, `TOO_LARGE`, `INVALID_URL`, `FETCH_ERROR`, `READ_ERROR`.

## Test

```bash
npm test
```
