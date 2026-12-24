---
name: mcp-badge-checker
description: Verify the live StoreGate, shields, and MCP status badges in a README or Markdown file, and flag stale, broken, or failing badges and the MCP endpoints they reference. Fetches each badge over read-only GET, detects failing status text, non-200 responses, invalid SVG or JSON, and check timestamps older than the age limit. Probes referenced MCP endpoints with JSON-RPC initialize and reports findings with rule IDs, README line numbers, fixes, and exit codes.
---

# mcp-badge-checker

Check every status badge in a README against the live badge service and confirm the MCP endpoints it points to still answer, so a README never advertises a stale or failing status.

## When to run it

- Before publishing or updating a README that shows a StoreGate, shields, or MCP status badge.
- In CI on every pull request that touches README or Markdown files.
- On a schedule, to catch badges that went stale or endpoints that went down after the README was written.
- When auditing a list of MCP servers and you want to know which READMEs point at dead endpoints.

## Requirements

Node.js 22 or newer. Zero npm dependencies.

## Commands

```bash
node cli.mjs check <readme-path-or-url> [--max-age-hours <num>] [--timeout <ms>] [--probe-endpoints] [--json]
node cli.mjs --help
node cli.mjs --version
```

| Argument or flag | Meaning |
|---|---|
| `<readme-path-or-url>` | Local Markdown file, or an http(s) URL serving a README |
| `--max-age-hours <num>` | Maximum badge age before `BADGE-STALE`, default 168 (7 days) |
| `--timeout <ms>` | Per-request timeout, default 10000 |
| `--probe-endpoints` | Probe every MCP endpoint URL referenced in the README (links, HTML anchors, bare URLs, and badge link targets) |
| `--json` | Print the structured JSON report instead of text |

## What it checks

1. Parsing. Finds badges written as `![alt](url)`, `[![alt](img)](link)`, `![alt][id]` reference images, and HTML `<img>` and `<a><img></a>`. An image counts as a status badge when it comes from a badge host (shields.io, badgen.net, badge.fury.io), mentions StoreGate, uses a `/badge` path or `.svg`, has badge or status in its alt text, or carries a `target=` or `url=` query parameter. Relative badge paths resolve against the README location.
2. Badge fetch. Sends a read-only GET for each badge. A non-200 status or an unreachable host is `BADGE-HTTP`. A 200 response that is neither SVG nor JSON, or a truncated SVG, is `BADGE-SVG-INVALID`.
3. Status text. Reads SVG `<title>`, `<text>`, `<desc>`, and `aria-label`, JSON fields `label`, `message`, `status`, `state`, `verdict`, and `score`, plus the Markdown alt text. The words failing, failed, fail, blocked, error, unreachable, down, offline, or a `0/100` score produce `BADGE-FAIL`.
4. Freshness. Takes the check time from the `X-StoreGate-Checked-At` header first, then JSON `checkedAt` (or `updatedAt`, `generatedAt`, `timestamp`), then an ISO date inside SVG text, then `Last-Modified`. An age above `--max-age-hours` produces `BADGE-STALE`.
5. Endpoint probing. A badge whose image URL carries `target=` or `url=`, or whose JSON body names a `target`, `url`, or `endpoint`, always has that MCP endpoint probed. With `--probe-endpoints`, every MCP endpoint URL referenced in the README is probed too (a URL whose path contains `mcp`, `sse`, or `messages`, or whose host starts with `mcp.`). The probe sends a JSON-RPC `initialize` POST and falls back to GET when POST returns 400, 404, 405, 406, or 415. A 2xx response, or a 401 that carries a `resource_metadata` Protected Resource Metadata challenge, counts as healthy. Anything else, including unreachable hosts, is `ENDPOINT-DOWN`. An `http://` endpoint on a non-local host is `ENDPOINT-INSECURE`.

## Rule IDs

| Rule | Meaning |
|---|---|
| `BADGE-HTTP` | Badge URL returned a non-200 status or could not be fetched |
| `BADGE-FAIL` | Badge reports a failing status |
| `BADGE-STALE` | Badge check timestamp is older than `--max-age-hours` |
| `BADGE-SVG-INVALID` | Badge response is not a valid SVG or JSON badge |
| `ENDPOINT-DOWN` | Referenced MCP endpoint is down, unreachable, or failing |
| `ENDPOINT-INSECURE` | Referenced MCP endpoint uses HTTP on a non-local host |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | All badges and endpoints healthy |
| 1 | Stale, failing, or broken badge or endpoint found |
| 2 | Usage or runtime error, such as a missing argument, unknown flag, or unreadable README |

## JSON output schema

```json
{
  "tool": "mcp-badge-checker",
  "version": "1.0.0",
  "source": "README.md",
  "ok": false,
  "exitCode": 1,
  "maxAgeHours": 168,
  "probeEndpoints": false,
  "checkedAt": "2026-12-24T12:23:00.000Z",
  "summary": { "badges": 1, "endpoints": 0, "findings": 1 },
  "badges": [
    {
      "line": 3,
      "alt": "StoreGate",
      "image": "https://storegate.example/badge/server.svg",
      "link": "https://storegate.example/report/server",
      "kind": "svg",
      "status": "StoreGate: failing",
      "httpStatus": 200,
      "checkedAt": "2026-12-24T10:00:00.000Z",
      "checkedAtSource": "header.x-storegate-checked-at",
      "ageHours": 2.38,
      "target": null
    }
  ],
  "endpoints": [
    {
      "url": "https://api.example.com/v1",
      "line": 3,
      "reasons": ["badge-target"],
      "healthy": true,
      "httpStatus": 200,
      "method": "POST initialize",
      "detail": "HTTP 200"
    }
  ],
  "findings": [
    {
      "rule": "BADGE-FAIL",
      "severity": "error",
      "line": 3,
      "url": "https://storegate.example/badge/server.svg",
      "message": "Badge reports a failing status: \"StoreGate: failing\" (matched \"failing\")",
      "fix": "Fix the MCP server until the StoreGate check passes, then refresh the badge."
    }
  ]
}
```

## Examples

```bash
node cli.mjs check ./README.md
node cli.mjs check https://raw.githubusercontent.com/owner/repo/main/README.md --json
node cli.mjs check ./README.md --max-age-hours 24 --probe-endpoints --json
```

## Library use

```js
import { runCheck, parseMarkdown } from "./lib.mjs";
const report = await runCheck({ input: "README.md", maxAgeHours: 168, probeEndpoints: true });
```
