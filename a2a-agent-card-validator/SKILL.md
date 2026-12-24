---
name: a2a-agent-card-validator
description: Validate an A2A v0.3 Agent Card against the A2A protocol specification. Reads /.well-known/agent-card.json from a domain, an explicit card URL, or a local JSON file (X-Pilot-QA: 1, no credentials), then checks required fields (name, description, url, version, protocolVersion, capabilities, defaultInputModes, defaultOutputModes, skills), HTTPS URLs, capabilities, modes, provider, securitySchemes and security or legacy authentication consistency, skill structure (id, name, description, tags, examples), signatures, and copy hygiene (em and en dashes). Returns a 0 to 100 score, pass/warn/fail findings, and a PASS or FAIL verdict. Use --strict to treat warnings as failures. Use before publishing an A2A agent or when another agent cannot discover yours.
---

# a2a-agent-card-validator

Validate any A2A v0.3 Agent Card in one read-only command: a 0 to 100 score, every finding with its JSON path, and a PASS or FAIL verdict.

## When to use

- Before publishing `/.well-known/agent-card.json` for an A2A agent.
- When another agent or registry cannot discover or call your agent.
- To check a card file in CI, with `--strict` for a zero-warning gate.

## Run

```bash
node cli.mjs https://agent.example.com
```

Validate a local card file:

```bash
node cli.mjs ./agent-card.json --strict --json
```

## Usage

```
a2a-agent-card-validator <url-or-file> [--strict] [--timeout <ms>] [--json] [--help] [--version]
```

| Argument or flag | Effect |
|---|---|
| `<url-or-file>` | A domain (`https://agent.example.com`, reads `/.well-known/agent-card.json`), an explicit card URL, or a local JSON file |
| `--strict` | Treat every warning as a failure |
| `--timeout <ms>` | Request timeout, default 15000 |
| `--json` | Print the JSON report |
| `--help` | Show usage |
| `--version` | Print `0.9.0` |

A domain whose `/.well-known/agent-card.json` returns HTTP 404 is also read from the legacy `/.well-known/agent.json`, and that fallback is reported as a warning.

## Checks

| Check | Pass when |
|---|---|
| `card-fetch` | The URL returns HTTP 200 with a JSON object |
| `required-fields` | `name`, `description`, `url`, `version`, `protocolVersion`, `capabilities`, `defaultInputModes`, `defaultOutputModes`, and `skills` are present |
| `protocol-version` | `protocolVersion` is `0.3.x` (warn otherwise) |
| `endpoint-url` | `url` is an absolute HTTPS URL (http is accepted for localhost) |
| `optional-url` | `documentationUrl` and `iconUrl`, when present, use https |
| `transport`, `interfaces` | `preferredTransport` is JSONRPC, GRPC, or HTTP+JSON; each `additionalInterfaces[]` entry has an https `url` and a `transport` |
| `capabilities` | `capabilities` is an object whose flags are booleans |
| `modes` | `defaultInputModes` and `defaultOutputModes` are non-empty MIME type arrays |
| `provider` | `provider`, when present, has `organization` and an https `url` |
| `security-scheme` | Each `securitySchemes` entry is a well formed apiKey, http, oauth2, openIdConnect, or mutualTLS scheme |
| `security-requirements` | `security` and each skill `security` reference only declared schemes, with scope arrays |
| `security-consistency` | Declared `securitySchemes` are referenced by `security` (warn otherwise) |
| `authentication` | A legacy `authentication` field is compared with `securitySchemes` (warn when present) |
| `skills` | `skills` is a non-empty array |
| `skill-structure` | Each skill has `id`, `name`, `description`, and non-empty `tags`; `examples` is checked (warn when missing); ids are unique |
| `signatures` | Each JWS signature has base64url `protected` and `signature` |
| `copy-hygiene` | No em dash (U+2014) or en dash (U+2013) appears in card strings (warn when found) |

The score is the share of findings that pass, with each warning counting half. The verdict is PASS when no finding fails, otherwise FAIL.

## Example output

```
a2a-agent-card-validator 0.9.0: FAIL  score 77/100  (10 pass, 0 warn, 3 fail)
target: https://x402-ephemeral-drop-production.up.railway.app  fetched: https://x402-ephemeral-drop-production.up.railway.app/.well-known/agent-card.json
agent: x402 Ephemeral Drop  version: 0.1.0  protocol: 0.3.0  skills: 3
  [PASS]  card-fetch              GET https://x402-ephemeral-drop-production.up.railway.app/.well-known/agent-card.json returned HTTP 200 in 233 ms
  [PASS]  required-fields         all required fields present: name, description, url, version, protocolVersion, capabilities, defaultInputModes, defaultOutputModes, skills
  [PASS]  protocol-version        protocolVersion 0.3.0 is A2A v0.3
  [PASS]  endpoint-url            url https://x402-ephemeral-drop-production.up.railway.app is an absolute HTTPS endpoint
  [PASS]  provider                provider Epistemedeus (https://github.com/epistemedeus)
  [PASS]  skills                  3 skill(s) listed
  [FAIL] skill-structure         skill get_artifact_metadata: tags is missing; examples is missing
  [FAIL] skill-structure         skill verify_artifact_receipt: tags is missing; examples is missing
  [FAIL] skill-structure         skill describe_upload_quote: tags is missing; examples is missing
  [PASS]  copy-hygiene            no em dashes or en dashes in card strings
```

## JSON report

```json
{
  "tool": "a2a-agent-card-validator",
  "version": "0.9.0",
  "target": "./agent-card.json",
  "source": "file",
  "strict": false,
  "readOnly": true,
  "card": { "name": "Example Agent", "version": "1.0.0", "protocolVersion": "0.3.0", "url": "https://agent.example.com/a2a", "skillCount": 1, "skillIds": ["lookup"] },
  "score": 100,
  "counts": { "pass": 11, "warn": 0, "fail": 0 },
  "findings": [{ "id": "required-fields", "path": "$", "status": "pass", "message": "all required fields present: ..." }],
  "verdict": "PASS",
  "exitCode": 0
}
```

## Exit codes

| Code | Meaning |
|---|---|
| 0 | PASS: no failing finding |
| 1 | FAIL: at least one failing finding, or a warning with `--strict` |
| 2 | Usage error |

## Test

```bash
npm test
```
