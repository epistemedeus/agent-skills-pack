---
name: indexnow-sitemap-submitter
description: Zero-dependency IndexNow key verifier, sitemap URL extractor, and batch submission CLI. Extracts deduplicated https URLs from urlset and nested sitemapindex files, verifies that https://<host>/<key>.txt serves the exact IndexNow key, and builds IndexNow JSON payloads ({ host, key, keyLocation, urlList }) in batches of up to 10,000 URLs with a dry-run preview by default and live POST to any IndexNow endpoint. Use to check IndexNow setup and submit sitemap URLs for indexing.
---

# indexnow-sitemap-submitter

Verify an IndexNow key, pull every https URL out of a sitemap or sitemap index, and preview or send IndexNow batch submissions from one zero-dependency Node 22 CLI.

## When to use

- To confirm a site serves its IndexNow key file at `https://<host>/<key>.txt` before submitting.
- To collect deduplicated `https://` page URLs from a `<urlset>`, a nested `<sitemapindex>`, or a gzipped sitemap.
- To build valid IndexNow JSON payloads (`{ host, key, keyLocation, urlList }`) and review them before anything is sent.
- To POST batches of up to 10,000 URLs to `https://api.indexnow.org/indexnow` or any IndexNow-compatible endpoint.

## Run

Extract URLs from a sitemap:

```bash
node cli.mjs extract https://example.com/sitemap.xml --filter /blog/ --limit 500
```

Verify the key file:

```bash
node cli.mjs verify-key example.com --key a1b2c3d4e5f6
```

Preview a submission (dry run is the default), then send it with `--live`:

```bash
node cli.mjs submit --host example.com --key a1b2c3d4e5f6 --sitemap https://example.com/sitemap.xml
node cli.mjs submit --host example.com --key a1b2c3d4e5f6 --sitemap https://example.com/sitemap.xml --live
```

## Usage

```
indexnow-sitemap-submitter extract <sitemap-url-or-file> [--limit <n>] [--filter <substring>] [--timeout <ms>] [--json]
indexnow-sitemap-submitter verify-key <host-or-url> --key <key> [--key-location <url>] [--timeout <ms>] [--json]
indexnow-sitemap-submitter submit --host <host> --key <key> [--url <u> ...] [--sitemap <url-or-file>]
                                  [--endpoint <url>] [--key-location <url>] [--batch-size <n>]
                                  [--filter <substring>] [--limit <n>] [--dry-run | --live] [--timeout <ms>] [--json]
```

| Option | Effect |
|---|---|
| `--limit <n>` | Keep at most n extracted URLs |
| `--filter <substring>` | Keep URLs containing the substring |
| `--key <key>` | IndexNow key, 8 to 128 characters from a-z, A-Z, 0-9, and dash |
| `--key-location <url>` | Key file URL when it is not `https://<host>/<key>.txt` |
| `--host <host>` | Host that owns the URLs |
| `--url <u>` | URL to submit, repeatable, comma separated values accepted |
| `--sitemap <src>` | Add URLs extracted from a sitemap URL or local file |
| `--endpoint <url>` | Submission endpoint, default `https://api.indexnow.org/indexnow` |
| `--batch-size <n>` | URLs per batch, 1 to 10,000 |
| `--dry-run` | Preview payloads without sending (default) |
| `--live` | POST each batch to the endpoint |
| `--timeout <ms>` | Per-request timeout, default 15000 |
| `--json` | Print the JSON report |

## extract

- Reads local files (plain or `.gz`), `file://` URLs, and remote `http(s)` sitemaps. Remote fetches carry `X-Pilot-QA: 1`.
- Follows `<sitemapindex>` entries recursively, including nested indexes, resolves relative child locations, skips cycles, and reads gzipped children.
- Decodes XML entities and CDATA in `<loc>`, and also reads plain text sitemaps with one URL per line.
- Deduplicates URLs and lists rejected entries with a reason such as `not https`.

## verify-key

| Status | Meaning |
|---|---|
| `VERIFIED` | The key file returned HTTP 200 and its trimmed content equals the key |
| `KEY_MISMATCH` | The key file content differs from the key |
| `KEY_FILE_MISSING` | The key file returned a non-200 status |
| `INVALID_KEY_FORMAT` | The key is outside 8 to 128 characters of a-z, A-Z, 0-9, and dash |
| `FETCH_ERROR` | The key file could not be fetched |

## submit

- Keeps valid `https://` URLs whose host equals `--host`, deduplicates them, and lists every rejected URL with its reason.
- Splits the list into batches of `--batch-size` URLs (at most 10,000 each).
- Dry run prints each batch payload. `--live` POSTs each batch as `application/json; charset=utf-8`.
- HTTP 200 and 202 count as success. 400, 403, 422, and 429 are reported with their IndexNow meaning and exit 1.

## Example output

```
indexnow-sitemap-submitter 0.9.0: submit DRY RUN OK  2 URL(s), 1 batch(es)  host example.com
  endpoint: https://api.indexnow.org/indexnow  keyLocation: https://example.com/a1b2c3d4e5f6.txt
  batch 1: 2 URL(s)
{
  "host": "example.com",
  "key": "a1b2c3d4e5f6",
  "urlList": ["https://example.com/a", "https://example.com/b"],
  "keyLocation": "https://example.com/a1b2c3d4e5f6.txt"
}
  Preview only. Add --live to POST these batches.
```

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Verification or submission failure |
| 2 | Usage error |

## Test

```bash
npm test
```
