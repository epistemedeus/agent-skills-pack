---
name: openapi-to-mcp-generator
description: Use when an OpenAPI 3.0 or 3.1 JSON API spec needs to become MCP tools. Converts a local spec file or spec URL into Store-Gate compliant tools/list definitions with snake_case names, titles, descriptions, strict inputSchema, and inferred annotations, and emits a runnable zero-dependency Node 22 MCP server that forwards tools/call to the API.
---

# openapi-to-mcp-generator

Turns an OpenAPI 3.0 or 3.1 JSON spec into MCP `tools/list` definitions that pass Claude, ChatGPT, and MCP Store-Gate checks, plus a runnable MCP server stub.

## Usage

```bash
openapi-to-mcp-generator <spec.json|url> [options]
```

| Option | Effect |
|---|---|
| `--out-dir <dir>` | Write `tools.json` and `mcp-server.mjs` into `<dir>` |
| `--emit-server` | Include the generated MCP server source in the output |
| `--include-methods <list>` | Convert only these HTTP methods, for example `GET,POST` |
| `--base-url <url>` | API base URL baked into the generated server |
| `--dry-run` | Generate and report without writing files |
| `--timeout <ms>` | Fetch timeout for URL specs (default 15000) |
| `--json` | Print the full result as JSON |
| `--help`, `--version` | Help and version |

## What it generates

- **Names**: snake_case from `operationId`, or from `method + path` when `operationId` is absent (`GET /pets/{petId}` becomes `get_pets_by_pet_id`). Duplicates get a numeric suffix.
- **`$ref` resolution**: local pointers such as `#/components/schemas/...` and `#/components/parameters/...` are resolved inline. Recursive references collapse to a closed object and appear in `warnings`.
- **Parameters**: path, query, and header parameters from the path item and the operation become input properties. Path parameters and `required: true` parameters are required.
- **Request bodies**: JSON object bodies are flattened into top-level input properties; array or scalar bodies become a single `body` argument. Required body fields are required only when the request body itself is required.
- **`inputSchema`**: `type: "object"`, `properties`, `required`, and `additionalProperties: false` applied recursively to nested objects. OpenAPI 3.0 `nullable: true` becomes a `[type, "null"]` union.
- **`title` and `description`**: from `summary` and `description`, with em and en dashes replaced by plain hyphens and the HTTP route appended.
- **`annotations`**: `GET`, `HEAD`, and `OPTIONS` give `readOnlyHint: true` and `idempotentHint: true`; `PUT` gives `idempotentHint: true`; `DELETE` gives `destructiveHint: true` and `idempotentHint: true`; `POST` and `PATCH` are write operations. `openWorldHint` is `true` for API calls.

## Generated server

`mcp-server.mjs` is a zero-dependency Node 22 MCP server with the tools and route map embedded.

```bash
node mcp-server.mjs                 # stdio transport
node mcp-server.mjs --http 8080     # Streamable HTTP on POST /mcp, health on GET /healthz
node mcp-server.mjs --print-tools   # print tools/list JSON
API_BASE_URL=https://api.example.com node mcp-server.mjs
```

The base URL comes from `--base-url`, then the first `servers[]` entry of the spec (with variable defaults filled in), then `http://127.0.0.1:8080`. `API_BASE_URL` overrides it at runtime. `tools/call` maps arguments to path, query, and header parameters and the request body, calls the API, and returns the response text with `structuredContent.status`.

## Output

`--json` prints `status`, `openapi`, `title`, `spec_version`, `base_url`, `tool_count`, `tools[]`, `routes{}` (method, path, parameter locations, and body mapping per tool), `warnings[]`, `dry_run`, `written[]`, and `server` when `--emit-server` is set. URL specs are fetched with `X-Pilot-QA: 1`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Invalid OpenAPI spec or fetch error |
| 2 | Usage error |

## Examples

```bash
node cli.mjs openapi.json --json
node cli.mjs https://api.example.com/openapi.json --out-dir ./mcp-out
node cli.mjs openapi.json --include-methods GET,POST --emit-server > server.mjs
node cli.mjs openapi.json --out-dir ./preview --dry-run --json
```
