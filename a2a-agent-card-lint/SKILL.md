---
name: a2a-agent-card-lint
description: Lints an A2A v0.3 Agent Card (/.well-known/agent-card.json or a local JSON file) for required fields, protocolVersion 0.3.x, HTTPS URLs, capability booleans, MIME input and output modes, skill structure with unique IDs, and zero em or en dashes in customer-facing strings. Use before publishing an A2A agent or before a client trusts a remote agent card.
---

# a2a-agent-card-lint

Get a PASS or FAIL verdict on an A2A v0.3 Agent Card in one command. The CLI reads a local JSON file, a card URL, or an origin, which resolves to `<origin>/.well-known/agent-card.json`. HTTP fetches are read-only GETs that send the `X-Pilot-QA: 1` header.

## When to run it

1. Before publishing an A2A agent so clients discover a complete, valid card.
2. When an A2A client fails to connect and the card may be missing fields or modes.
3. When checking that every advertised endpoint uses HTTPS.
4. When confirming skill IDs are unique and every skill lists tags.
5. When checking card copy for em dashes and en dashes before release.

## Commands

```bash
node cli.mjs lint <file-or-url> [--timeout <ms>] [--json]
node cli.mjs --help
node cli.mjs --version
```

The target can be:

| Target | Resolved as |
|---|---|
| `./agent-card.json` | Local file. |
| Directory with `agent-card.json` or `.well-known/agent-card.json` | That file. |
| `https://agent.example.com/.well-known/agent-card.json` or any `.json` URL | That URL. |
| `https://agent.example.com` or `https://agent.example.com/path` | `https://agent.example.com/.well-known/agent-card.json` |

## Flags

| Flag | Meaning |
|---|---|
| `--timeout <ms>` | HTTP timeout in milliseconds. Default 15000. |
| `--json` | Print the JSON report. |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | PASS: every rule passed. |
| 1 | Lint blockers: one or more rules failed. |
| 2 | Usage or runtime error, such as a bad flag, unreadable file, invalid JSON, or unreachable URL. |

## Rules

| Rule | Passes when |
|---|---|
| `A2A-PROTO` | `protocolVersion` is a string equal to `0.3` or `0.3.<n>`, such as `0.3.0`. |
| `A2A-REQ` | `name`, `description`, `url`, and `version` are non-empty strings, and `capabilities`, `defaultInputModes`, `defaultOutputModes`, and `skills` are present. |
| `A2A-HTTPS` | `url`, and any `provider.url`, `documentationUrl`, `iconUrl`, and `additionalInterfaces[].url`, are absolute `https://` URLs. `http://` passes on `localhost`, `127.0.0.1`, and `[::1]` for local testing. |
| `A2A-CAP` | `capabilities` is an object, and `streaming`, `pushNotifications`, and `stateTransitionHistory` are booleans when present. |
| `A2A-MODES` | `defaultInputModes` and `defaultOutputModes` are non-empty arrays of MIME type strings such as `text/plain` or `application/json`. Per-skill `inputModes` and `outputModes` are checked the same way when present. |
| `A2A-SKILLS` | `skills` is a non-empty array, and every skill has a unique non-empty `id`, a non-empty `name` and `description`, and a non-empty `tags` array of strings. |
| `A2A-HYGIENE` | `name`, `description`, and every skill `name`, `description`, and `examples` entry contain no em dash (U+2014) or en dash (U+2013). |

## JSON output

```json
{
  "tool": "a2a-agent-card-lint",
  "version": "1.0.0",
  "source": { "input": "https://agent.example.com", "kind": "url", "resolved": "https://agent.example.com/.well-known/agent-card.json" },
  "card": { "name": "Store Gate Agent", "protocolVersion": "0.3.0", "version": "1.0.0", "url": "https://storegate.example.com/a2a", "skillCount": 2 },
  "verdict": "PASS",
  "exitCode": 0,
  "summary": { "rulesPassed": 7, "rulesFailed": 0, "findings": 0 },
  "failedRules": [],
  "rules": [
    { "id": "A2A-PROTO", "description": "protocolVersion is present and is A2A 0.3.x.", "status": "pass", "details": [] }
  ]
}
```

`verdict` is `PASS` or `FAIL`. On exit 2 with `--json`, the output is `{ "tool", "version", "verdict": "ERROR", "exitCode": 2, "error" }`.

## Example

```bash
node cli.mjs lint ./examples/agent-card.json
node cli.mjs lint https://agent.example.com --json
```
