---
name: http200-semantic-guard
description: Catches silent semantic bugs hidden under HTTP 200 OK before an agent acts on corrupted data, including wrong-entity returns, unit and currency drift, renamed or missing fields, type changes, and soft-errors in 200. Use when an API, MCP tool, or paid endpoint returns 200 and the payload will drive a decision, write, or payment.
---

# http200-semantic-guard

## What you get

A deterministic verdict on an HTTP 200 response: \`clean\` or \`semantic_bug\`, with one structured finding per problem that names the path, the expected value, the actual value, and the likely cause. Zero dependencies, Node 22 built-ins only.

## When to run it

- Before acting on a JSON response from an API, MCP tool, webhook, or paid endpoint.
- After an upstream deploy, when fields, units, or tenants may have shifted.
- Before paying or settling, when an amount or currency code drives the transfer.
- When a response looks successful but the downstream step fails or produces odd numbers.

## Commands

\`\`\`bash
# Check a saved response against a contract and a known-good baseline
node cli.mjs check --input response.json --contract contract.json --baseline baseline.json --json

# Assert the entity inline (repeatable)
node cli.mjs check --input response.json --expect user.id=usr_123 --expect tenant=tnt_acme

# Fetch a URL directly and inspect status, content-type, and body
node cli.mjs check --url https://api.example.com/v1/users/usr_123 --contract contract.json --json

# Pipe a response in
curl -s https://api.example.com/v1/invoices/inv_1 | node cli.mjs check --stdin --baseline invoice.baseline.json --json

node cli.mjs --help
node cli.mjs --version
\`\`\`

Installed as a package, the same commands run as \`http200-semantic-guard check ...\`.

## Input

The response can be raw JSON, raw text or HTML, or a captured envelope:

\`\`\`json
{ "status": 200, "headers": { "content-type": "application/json" }, "body": { "user": { "id": "usr_123" } } }
\`\`\`

With \`--url\`, the live HTTP status and content-type are read from the response.

## Contract JSON format

Every key is optional. Combine with \`--baseline\` and \`--expect\` as needed.

\`\`\`json
{
  "entity": [
    { "path": "user.id", "equals": "usr_123" },
    { "path": "tenant", "oneOf": ["tnt_acme", "tnt_acme_eu"] },
    { "path": "invoice_id", "regex": "^inv_[0-9]+$" }
  ],
  "requiredFields": ["user.id", "total_amount", { "path": "currency", "type": "string" }],
  "types": { "items": "array" },
  "numeric": [
    {
      "path": "total_amount",
      "min": 0,
      "max": 10000,
      "unit": "dollars",
      "currencyPath": "currency",
      "expectedCurrency": "USD",
      "maxRatioToBaseline": 10
    }
  ],
  "expectedCurrency": "USD",
  "currencyPath": "currency"
}
\`\`\`

Paths are dot paths; \`items[0].id\` and \`items.0.id\` both work.

A baseline is a known-good response body (or captured envelope) from the same endpoint.

## Flags

| Flag | Meaning |
| --- | --- |
| \`--input <file>\` | Saved response file. |
| \`--url <url>\` | Fetch with GET and inspect the live response. |
| \`--stdin\` | Read the response from standard input. Also used when input is piped. |
| \`--contract <file>\` | Contract JSON described above. |
| \`--baseline <file>\` | Known-good response for schema, magnitude, and currency comparison. |
| \`--expect <path=value>\` | Assert a dot-path value. Repeatable. Numbers, booleans, and null are typed. |
| \`--json\` | Print the structured report. |

## Detectors

| ID | Category | What it catches |
| --- | --- | --- |
| \`SEM-200-ERR\` | soft_error | HTML login or error pages under 200, empty or invalid JSON bodies, and envelopes with \`ok: false\`, \`success: false\`, \`status: "error"\`, or a non-empty \`error\` or \`errors\` field while expected payload fields are absent. |
| \`SEM-ENTITY\` | wrong_entity | \`--expect\` and \`contract.entity\` mismatches, including cross-tenant, wrong-ID, and fallback-record returns, with exact expected vs actual values. |
| \`SEM-UNIT\` | unit_drift | Contract min and max bounds, currency mismatches, baseline magnitude jumps of 10x or more (configurable with \`maxRatioToBaseline\`), sign flips, and currency code flips. Classic 100x (cents vs dollars) and 1000x (ms vs s, bytes vs KB) shifts are named in the message. |
| \`SEM-RENAME\` | schema_drift | An expected key disappeared and a new key appeared at the same level. Normalized token and Levenshtein similarity matches camelCase, snake_case, and kebab-case, and names the likely rename, for example \`total_amount\` to \`totalAmount\` or \`user_id\` to \`account_id\`. |
| \`SEM-MISSING\` | schema_drift | A required or baseline field is absent and no rename candidate fits. |
| \`SEM-TYPE\` | schema_drift | A field changed type, for example number to string or array to null. |

Currency codes are compared as distinct units: \`USD\`, \`USDC\`, \`XNO\`, and \`sats\` are always separate.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | clean |
| 1 | semantic bug detected |
| 2 | usage or runtime error |

## JSON output schema

\`\`\`json
{
  "ok": false,
  "status": "semantic_bug",
  "httpStatus": 200,
  "summary": "Semantic bug detected: 2 findings (SEM-UNIT x2).",
  "findings": [
    {
      "id": "SEM-UNIT",
      "category": "unit_drift",
      "severity": "error",
      "path": "amount",
      "expected": 425,
      "actual": 42500,
      "message": "Magnitude jump at amount: baseline 425, now 42500 (100x). This is a 100x scale shift, the classic cents versus dollars (minor versus major unit) drift.",
      "ratio": 100,
      "baselinePath": "amount"
    }
  ]
}
\`\`\`

\`status\` is \`clean\` or \`semantic_bug\`. \`severity\` is \`error\` or \`warning\`; any \`error\` finding sets exit code 1. \`httpStatus\` is \`null\` when the input carries no status. Rename findings add \`renamedTo\` and \`similarity\`.

## Acting on the result

- Exit 0: proceed with the payload.
- Exit 1: stop the downstream action, read each finding's path and expected vs actual values, and re-query or repair the mapping.
- Exit 2: fix the command or input file, then rerun.
