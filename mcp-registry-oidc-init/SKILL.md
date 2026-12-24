---
name: mcp-registry-oidc-init
description: Generate an Official MCP Registry server.json and a GitHub Actions workflow that publishes it with github-oidc (id-token write, mcp-publisher login github-oidc, mcp-publisher publish), and validate existing server.json and workflow files before publishing. Exit 0 on success or valid, 1 on validation failures, 2 on usage or runtime errors.
---

# mcp-registry-oidc-init

Create the two files a repository needs to publish to the Official MCP Registry from GitHub Actions with keyless GitHub OIDC login, then check them before the release tag is pushed.

## When to run it

- Setting up a new MCP server repository for Official MCP Registry publishing.
- Before pushing a `v*` release tag, to confirm `server.json` and the publish workflow are ready.
- After editing `server.json` fields such as name, version, remotes, or packages.

## Requirements

Node.js 22 or newer. Zero npm dependencies. Works fully offline.

## Commands

```bash
node cli.mjs init --name <io.github.org/server> --version <semver> --description <text> \
  [--remote-url <https://.../mcp>] [--npm-package <pkg>] [--repo <https://github.com/org/repo>] \
  [--title <text>] [--out-dir <dir>] [--dry-run] [--json]
node cli.mjs validate <dir> [--json]
node cli.mjs --help
node cli.mjs --version
```

### init

| Flag | Meaning |
|---|---|
| `--name` | Required. Reverse-DNS name with exactly one slash: `io.github.<owner>/<server>` or `<reverse-domain>/<server>` |
| `--version` | Required. Semantic version `MAJOR.MINOR.PATCH` with optional prerelease and build metadata |
| `--description` | Required, non-empty. Over 100 characters reports a warning because the registry schema allows 100 |
| `--remote-url` | HTTPS Streamable HTTP endpoint. Adds `remotes: [{ "type": "streamable-http", "url": ... }]` |
| `--npm-package` | npm package name. Adds `packages: [{ "registryType": "npm", "identifier": ..., "version": ..., "transport": { "type": "stdio" } }]` and npm build and publish steps to the workflow |
| `--repo` | HTTPS repository URL. Adds `repository` with `source` derived from the host |
| `--title` | Optional display title, 1 to 100 characters |
| `--out-dir` | Directory to write into. Default: current directory |
| `--dry-run` | Print both generated files and write nothing |
| `--json` | Print the JSON report, including both file contents |

At least one of `--remote-url` or `--npm-package` is required. Invalid inputs exit 1 and write nothing.

Generated files:

- `server.json` with `$schema` set to `https://static.modelcontextprotocol.io/schemas/2025-10-17/server.schema.json`.
- `.github/workflows/publish-mcp-registry.yml`, triggered on `v*` tag push and `workflow_dispatch`. The publish job has `permissions: id-token: write` and `contents: read`, downloads `mcp-publisher` pinned to a release and verifies it with cosign, aligns `server.json` version with the tag, runs `./mcp-publisher login github-oidc`, then `./mcp-publisher publish`.

### validate

Checks `<dir>/server.json` and `<dir>/.github/workflows/publish-mcp-registry.yml` (also accepts `publish-mcp-registry.yaml`, `publish-mcp.yml`, and `publish-mcp.yaml`).

| ID | Check |
|---|---|
| SRV-000 | `server.json` exists |
| SRV-001, SRV-002 | `server.json` is valid JSON and an object |
| SRV-003, SRV-004 | `$schema` is present (warning if missing) and is an Official MCP Registry server schema URL |
| SRV-006 | `name` is reverse-DNS with exactly one slash |
| SRV-007, SRV-008 | `version` is present and semantic, with version ranges rejected |
| SRV-009, SRV-010 | `description` is non-empty (error) and at most 100 characters (warning) |
| SRV-011 to SRV-013 | `title` length, `repository.url` and `repository.source` |
| SRV-014 to SRV-016 | `remotes` or `packages` present, both arrays when present |
| SRV-017 to SRV-020 | Each remote has type `streamable-http` or `sse` and an HTTPS URL |
| SRV-021 to SRV-028 | Each package has a known `registryType`, identifier, transport, specific semantic version, and `fileSha256` for mcpb |
| WF-000 | Workflow file exists |
| WF-002 | `id-token: write` permission present |
| WF-003 | `mcp-publisher login github-oidc` present |
| WF-004, WF-006 | `mcp-publisher publish` present and runs after login |
| WF-007, WF-008 | `workflow_dispatch` and tag triggers present (warnings) |
| WF-009, WF-010 | No hardcoded tokens, keys, JWTs, private keys, or literal `--token` values. `${{ secrets.NAME }}` references pass |
| WF-011 | Warning when login uses a GitHub token instead of github-oidc |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | init succeeded, or validate passed (warnings allowed) |
| 1 | Validation failed for init inputs or for the files in the validated directory |
| 2 | Usage or runtime error, such as an unknown command, unknown flag, missing flag value, missing directory argument, or a path that is not a directory |

## JSON output schema

init:

```json
{
  "command": "init",
  "outDir": "/abs/path",
  "dryRun": false,
  "ok": true,
  "exitCode": 0,
  "written": ["/abs/path/server.json", "/abs/path/.github/workflows/publish-mcp-registry.yml"],
  "files": {
    "server.json": "{ ... }",
    ".github/workflows/publish-mcp-registry.yml": "name: Publish to MCP Registry ..."
  },
  "errors": [],
  "warnings": []
}
```

validate:

```json
{
  "command": "validate",
  "dir": "/abs/path",
  "ok": true,
  "exitCode": 0,
  "files": { "server": "/abs/path/server.json", "workflow": "/abs/path/.github/workflows/publish-mcp-registry.yml" },
  "server": { "name": "io.github.org/server", "version": "1.0.0", "remotes": 1, "packages": 0 },
  "counts": { "errors": 0, "warnings": 0 },
  "errors": [],
  "warnings": []
}
```

Each finding is `{ "level": "error" | "warning" | "info", "id": "SRV-006", "file": "server.json", "message": "...", "fix": "..." }`. Usage errors with `--json` print `{ "ok": false, "exitCode": 2, "error": "..." }`.

## Publish after validation passes

```bash
git add server.json .github/workflows/publish-mcp-registry.yml
git commit -m "Add MCP Registry publishing"
git tag v1.0.0
git push origin v1.0.0
```
