# github-mcp-pr-scanner

Scan any MCP server repository and get a PR-ready review of every registered tool: missing titles, missing annotations, open input schemas, and prompt-steering descriptions, each with the exact file and line.

## What arrives

- A scan of `.ts`, `.tsx`, `.mts`, `.js`, `.mjs`, `.cjs`, and `.py` sources for `server.registerTool(...)`, `server.tool(...)`, `setRequestHandler(ListToolsRequestSchema, ...)`, `tools/list` tool arrays, and Python `@mcp.tool(...)` and `@server.tool(...)`.
- Four checks per tool: `PR-TITLE`, `PR-ANNOT` (all 4 boolean hints), `PR-STRICT` (Zod `.strict()`, JSON Schema `additionalProperties: false`, Pydantic `extra="forbid"`), and `PR-DESC`.
- Text diagnostics, a paste-ready GitHub PR review comment table in Markdown, or a JSON report for CI.
- Exit codes built for pull request gates: 0 clean, 1 findings, 2 usage error.

## Price

Free, open-source CLI under the MIT license.

## Next action

```bash
node cli.mjs scan ./my-mcp-server --format markdown
```

Requires Node.js 22 or newer. Zero npm dependencies.
