# openapi-to-mcp-generator

Convert an OpenAPI 3.0 or 3.1 JSON spec into Store-Gate compliant MCP `tools/list` definitions and a runnable zero-dependency Node 22 MCP server.

## What you get

- MCP tool definitions with snake_case names, titles, clean descriptions, strict `inputSchema` objects, and inferred `annotations`.
- `tools.json` ready for an MCP server or store submission.
- `mcp-server.mjs`, a runnable MCP server over stdio or Streamable HTTP that forwards every `tools/call` to the upstream API.
- A JSON report with the route map for each tool and any reference warnings.

## Run

```bash
node cli.mjs openapi.json --out-dir ./mcp-out
node ./mcp-out/mcp-server.mjs --http 8080
```

Load a spec from a URL:

```bash
node cli.mjs https://api.example.com/openapi.json --json
```

## Options

```
--out-dir <dir>            Write tools.json and mcp-server.mjs into <dir>
--emit-server              Include the generated MCP server source in the output
--include-methods <list>   Comma separated HTTP methods to convert, for example GET,POST
--base-url <url>           API base URL baked into the generated server
--dry-run                  Generate and report without writing any files
--timeout <ms>             Fetch timeout for URL specs (default 15000)
--json                     Print the full result as JSON
--help                     Show help
--version                  Print the version
```

## Test

```bash
npm test
```

Requires Node 22 or newer. Zero dependencies.
