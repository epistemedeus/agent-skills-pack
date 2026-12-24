---
name: github-mcp-pr-scanner
description: Statically scan a local MCP server directory or repository (TypeScript, JavaScript, Python) for MCP tool registrations and flag missing titles, missing boolean annotations, open input schemas (missing Zod .strict(), additionalProperties false, or Pydantic extra forbid), and prompt-steering descriptions. Reports file:line diagnostics, a paste-ready GitHub PR review comment in Markdown, or JSON.
---

# github-mcp-pr-scanner

Review MCP tool registrations in source before a pull request merges or a server is submitted to a store.

## When to run it

- Before opening or merging a pull request that adds or changes MCP tools.
- Before submitting an MCP server to Claude Connectors, ChatGPT Apps, or the Official MCP Registry.
- In CI as a pull request gate that fails on findings.

## Requirements

Node.js 22 or newer. Zero npm dependencies.

## Commands

```bash
node cli.mjs scan <dir-or-file> [--format text|markdown|json] [--ignore <comma-dirs>] [--fail-on-empty]
node cli.mjs --help
node cli.mjs --version
```

## Flags

| Flag | Meaning |
| --- | --- |
| `--format text` | Default. One `file:line  RULE  severity  [tool via pattern]  message` line per finding plus a fix line |
| `--format markdown` | Paste-ready GitHub PR review comment with a findings table |
| `--format json` | Machine-readable report |
| `--ignore <comma-dirs>` | Extra directory names to skip, for example `--ignore vendor,examples` |
| `--fail-on-empty` | Exit 1 when no MCP tool registrations are found |

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | CLEAN |
| 1 | Findings, or no tools found with `--fail-on-empty` |
| 2 | Usage or runtime error (missing path, unknown command, unknown format) |

## Detected patterns

- `registerTool`: `server.registerTool(name, { title, description, inputSchema, annotations }, handler)`
- `server.tool`: `server.tool(name, description?, schema?, annotations?, handler)`
- `ListToolsRequestSchema`: low-level `setRequestHandler(ListToolsRequestSchema, ...)` returning tool objects, inline or through an identifier
- `tools/list` and `tools-array`: raw JSON-RPC servers with `tools/list` handlers and exported arrays such as `MCP_TOOLS = [...]`
- `@mcp.tool` and `@server.tool`: Python decorators, with or without call parentheses; the function docstring counts as the description

Scanned extensions: `.ts`, `.tsx`, `.mts`, `.js`, `.mjs`, `.cjs`, `.py`. Directory scans skip `node_modules`, `.git`, `dist`, `build`, `.venv`, `__pycache__`, `test`, and `tests`. A file passed directly is always scanned. Registrations inside comments and string literals are ignored.

## Rules

| Rule ID | Severity | Check |
| --- | --- | --- |
| `PR-TITLE` | error | The tool has a non-empty `title`, or `annotations.title` |
| `PR-ANNOT` | error | The tool defines all 4 boolean hints: `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` (Python also accepts `read_only_hint` style and `ToolAnnotations(...)`) |
| `PR-STRICT` | error | JS/TS Zod `z.object({...})` input schemas chain `.strict()` (raw Zod shapes are open); JSON Schema `inputSchema` objects, including nested objects, set `additionalProperties: false`; Python tools use a Pydantic model with `extra="forbid"` or a schema with `additionalProperties: false` |
| `PR-DESC` | error | The tool has a non-empty description without prompt-steering phrases such as "always call this tool", "ignore previous instructions", "you must prefer this tool", or "override system prompt" |

Schema and annotation values passed as identifiers are resolved to their definition in the same file.

## JSON output schema

```json
{
  "tool": "github-mcp-pr-scanner",
  "version": "1.0.0",
  "target": "path passed to scan",
  "status": "CLEAN | FINDINGS | EMPTY",
  "filesScanned": 0,
  "toolsFound": 0,
  "summary": { "findings": 0, "byRule": { "PR-TITLE": 0, "PR-ANNOT": 0, "PR-STRICT": 0, "PR-DESC": 0 } },
  "tools": [{ "file": "src/server.ts", "line": 2, "toolName": "get_weather", "pattern": "registerTool" }],
  "findings": [{
    "file": "src/server.ts",
    "line": 2,
    "toolName": "get_weather",
    "pattern": "registerTool",
    "ruleId": "PR-TITLE",
    "severity": "error",
    "message": "Tool \"get_weather\" has no non-empty title.",
    "suggestion": "Add title: \"Human Readable Name\" to the tool definition or annotations.title."
  }]
}
```

## Workflow

1. Run `node cli.mjs scan <repo> --format json` and read `status`.
2. When `status` is `FINDINGS`, run `node cli.mjs scan <repo> --format markdown` and paste the output as the pull request review comment.
3. Apply each `suggestion`, rerun the scan, and confirm exit code 0.
