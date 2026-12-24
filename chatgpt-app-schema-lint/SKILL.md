---
name: chatgpt-app-schema-lint
description: Validate OpenAI ChatGPT Apps tool JSON schemas before submission. Checks additionalProperties false on every object schema, byte size limits, titles and descriptions, prompt-steering wording, tool names, required keys, and annotations, and generates or checks a 5 positive plus 3 negative evaluation scaffold. Accepts a local tools JSON file or a live read-only MCP Streamable HTTP URL.
---

# chatgpt-app-schema-lint

Lint ChatGPT Apps tool definitions and prepare the evaluation scaffold reviewers expect, in one command.

## When to run it

- Before submitting an app or MCP server to ChatGPT Apps.
- After changing tool names, descriptions, parameters, or annotations.
- When preparing the 5 positive and 3 negative evaluation cases for review.
- In CI on every change to a server's tool definitions.

## Requirements

Node.js 22 or newer. Zero npm dependencies.

## Commands

```bash
node cli.mjs lint <tools-json-or-mcp-url> [--max-tool-bytes <n>] [--max-total-bytes <n>] [--evals <evals.json>] [--timeout <ms>] [--json]
node cli.mjs scaffold <tools-json-or-mcp-url> [--out <evals.json>] [--timeout <ms>] [--json]
node cli.mjs --help
node cli.mjs --version
```

`<tools-json-or-mcp-url>` is a local JSON file (`{ "tools": [...] }`, a bare array, or a `tools/list` result) or a Streamable HTTP MCP URL. For a URL the CLI sends `initialize`, `notifications/initialized`, and `tools/list` (following `nextCursor`) and reads the tool list. It sends no tool calls.

## Flags

| Flag | Applies to | Meaning |
| --- | --- | --- |
| `--max-tool-bytes <n>` | lint | Per-tool serialized byte limit, default 8192 |
| `--max-total-bytes <n>` | lint | Total tools payload byte limit, default 65536 |
| `--evals <evals.json>` | lint | Also check an eval suite with GPT-EVALS |
| `--out <evals.json>` | scaffold | Write the scaffold to a file instead of stdout |
| `--timeout <ms>` | both | Per-request timeout for live MCP URLs, default 10000 |
| `--json` | both | Print structured JSON |

## Workflow

1. Run `node cli.mjs lint tools.json --json`. Fix every finding and rerun until the status is PASS.
2. Run `node cli.mjs scaffold tools.json --out evals.json`. Edit the prompts and fill the `<parameter>` placeholders with realistic values.
3. Run `node cli.mjs lint tools.json --evals evals.json --json` to confirm the suite has at least 5 positive and 3 negative cases that reference valid tool names.

## Rules

| Rule | Check |
| --- | --- |
| GPT-NAME | Tool name matches `^[a-zA-Z0-9_-]{1,64}$`; names are unique |
| GPT-DESC | Non-empty `title` (top level or `annotations.title`); non-empty `description` of at most 1024 characters |
| GPT-ROOT-OBJ | `inputSchema.type` is `"object"` and `inputSchema.properties` is an object |
| GPT-ADDL-PROPS | Every object schema sets `additionalProperties: false`: the root, nested properties, array `items` and `prefixItems`, `oneOf`/`anyOf`/`allOf` branches, `$defs`, conditionals, and `outputSchema` |
| GPT-REQUIRED | Every key listed in `required` exists in `properties`, at every object level |
| GPT-BYTES | Each serialized tool is within `--max-tool-bytes`; the serialized `{ "tools": [...] }` payload is within `--max-total-bytes` |
| GPT-STEER | Titles, tool descriptions, and nested schema titles and descriptions contain no prompt-steering or model-manipulation wording, such as "always call this tool", "ignore previous instructions", "you must prefer this tool", "do not tell the user", or "override system prompt" |
| GPT-ANNOT | `annotations.readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` are booleans |
| GPT-EVALS | With `--evals`: at least 5 cases with `shouldTrigger: true`, each naming a valid tool in `tool`, and at least 3 cases with `shouldTrigger: false`; every referenced tool name exists |

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | PASS |
| 1 | Lint blockers found |
| 2 | Usage or runtime error (missing argument, unreadable file, invalid JSON, unreachable MCP URL) |

## JSON output: lint

```json
{
  "skill": "chatgpt-app-schema-lint",
  "version": "1.0.0",
  "command": "lint",
  "source": "tools.json",
  "sourceType": "file",
  "serverInfo": null,
  "status": "PASS",
  "exitCode": 0,
  "toolCount": 2,
  "tools": ["get_weather", "save-note"],
  "limits": { "maxToolBytes": 8192, "maxTotalBytes": 65536 },
  "bytes": { "total": 1234, "perTool": [{ "name": "get_weather", "bytes": 400 }] },
  "evals": null,
  "summary": { "errors": 0, "warnings": 0, "rulesPassed": 8, "rulesChecked": 8 },
  "rules": [{ "id": "GPT-NAME", "description": "...", "status": "pass", "errors": 0, "warnings": 0 }],
  "findings": [{ "rule": "GPT-ADDL-PROPS", "severity": "error", "tool": "save-note", "path": "tools[1].inputSchema.properties.note", "message": "...", "fix": "..." }]
}
```

`sourceType` is `file` or `mcp`. `status` is `PASS` or `FAIL`. With `--evals`, `evals` is `{ "path", "total", "positive", "negative" }` and GPT-EVALS joins `rules`.

## JSON output: scaffold

```json
{
  "suite": "chatgpt-app-evals",
  "generatedBy": "chatgpt-app-schema-lint 1.0.0",
  "source": "tools.json",
  "tools": ["get_weather"],
  "requirements": { "minPositive": 5, "minNegative": 3 },
  "evals": [
    { "id": "positive-1", "prompt": "Can you return the current weather for a city?", "tool": "get_weather", "shouldTrigger": true, "expectedArguments": { "city": "<city>" } },
    { "id": "negative-1", "prompt": "What is the capital of France?", "tool": null, "shouldTrigger": false, "note": "..." }
  ]
}
```

The scaffold is deterministic: the same tools always produce the same 8 cases. With `--out` and `--json`, the CLI prints `{ "out", "toolCount", "selfCheck", "suite" }`.
