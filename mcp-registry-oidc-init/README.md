# mcp-registry-oidc-init

Publish your MCP server to the Official MCP Registry from GitHub Actions with keyless GitHub OIDC login. One command generates a valid `server.json` and a ready-to-run publish workflow, and one command checks both before you tag a release.

## What arrives

- `server.json` for the Official MCP Registry, with the `2025-10-17` schema, your reverse-DNS name, version, repository, a Streamable HTTP remote, an npm package, or both.
- `.github/workflows/publish-mcp-registry.yml`, triggered on `v*` tags and manual dispatch, with `id-token: write`, a pinned and cosign-verified `mcp-publisher`, `mcp-publisher login github-oidc`, and `mcp-publisher publish`.
- A validation report for existing files covering reverse-DNS names, semantic versions, HTTPS remotes, package entries, OIDC permissions, login and publish steps, and hardcoded credential leaks, each with its rule ID and fix.
- Text output or structured JSON with `--json`, plus a dry-run mode that prints both files.
- A zero-dependency Node 22 CLI and `SKILL.md` so coding agents can run it directly.

## Price

Free and open source under the MIT license.

## Run it

```bash
node cli.mjs init --name io.github.your-org/your-server --version 1.0.0 --description "Your MCP server in one sentence" --remote-url https://your-server.example/mcp --repo https://github.com/your-org/your-server
node cli.mjs validate .
```

Preview without writing, or publish an npm package:

```bash
node cli.mjs init --name io.github.your-org/your-server --version 1.0.0 --description "Your MCP server" --npm-package your-server --dry-run --json
node cli.mjs validate . --json
```

Run the test suite:

```bash
npm test
```

Full command reference, validation rules, and JSON schema: [SKILL.md](SKILL.md).
