# agent-skills-pack

Run any of 25 standalone, zero-dependency Agent Skills and CLIs with one command, and connect 12 live Railway MCP servers to your favorite AI client in seconds.

## What Arrives

- 25 Agent Skills (#1 to #25), each with `SKILL.md`, a runnable `cli.mjs`, tests, and a ClawHub manifest.
- One unified CLI, `agent-skills-pack`, that lists, runs, and audits every skill.
- A cross-client MCP installer that prints paste-ready configs for Claude Desktop, Claude Code, Cursor, Cline, Kilo Code, Windsurf, and OpenAI Codex CLI.
- `CLAWHUB-PUBLISH-MANIFEST.json`, a ready bulk-publish manifest for all 25 skills.

## Price

Free and open source under the MIT license.

## Next Action

List every skill:

```bash
npx github:epistemedeus/agent-skills-pack list
```

Run a skill directly by name:

```bash
npx github:epistemedeus/agent-skills-pack mcp-store-gate --help
npx github:epistemedeus/agent-skills-pack run x402-bazaar-audit --help
npx github:epistemedeus/agent-skills-pack list --tag x402 --json
```

Print MCP client configs:

```bash
npx github:epistemedeus/agent-skills-pack install-mcp --client all
npx github:epistemedeus/agent-skills-pack install-mcp --client cursor --format raw > .cursor/mcp.json
npx github:epistemedeus/agent-skills-pack install-mcp --client codex --format raw >> ~/.codex/config.toml
npx github:epistemedeus/agent-skills-pack install-mcp --health
```

Audit the ClawHub manifests:

```bash
npx github:epistemedeus/agent-skills-pack audit-clawhub
```

## Skills

| # | Skill | Result |
| --- | --- | --- |
| 1 | `mcp-store-gate` | Pre-submission gate for Claude Connectors, ChatGPT Apps, and Official MCP Registry server.json |
| 2 | `oauth-prm-debugger` | RFC 9728 PRM, OAuth 2.1 AS and DCR, trailing-slash, and scope debugger |
| 3 | `http200-semantic-guard` | Catches wrong-entity, unit-drift, renamed-field, and soft-error bugs under HTTP 200 |
| 4 | `x402-mpp-preflight` | Read-only HTTP 402 preflight for price drift, buy_url, payee address, and currency rails |
| 5 | `form-5472-calc` | IRS Form 5472 deadline and IRC 6038A penalty estimator in USD, routing to https://ein.llc |
| 6 | `mcp-badge-checker` | Verifies live StoreGate status badges and flags stale or failing MCP endpoints |
| 7 | `openapi-breaking-diff` | Semantic OpenAPI 3.x breaking-change diff with CI exit codes |
| 8 | `receipt-oracle-verify` | Offline Ed25519 verifier for Agent-Receipt-Oracle delivery receipts |
| 9 | `stripe-webhook-audit` | Audits Stripe webhook handlers for raw-body HMAC, idempotency, and minor-unit math |
| 10 | `agent-metrics-reader` | Summarizes external agent traffic versus QA traffic from /api/metrics |
| 11 | `mcp-client-compat` | Per-client MCP compatibility matrix for Claude, ChatGPT, Cursor, and Cline |
| 12 | `payai-bazaar-preflight` | Preflight for x402 v1 and v2 HTTP 402 responses and PayAI Bazaar listings |
| 13 | `harbor-task-lint` | Validates Harbor 1.4 task directories before HUD DataVendor submission |
| 14 | `makefun-ev-scanner` | Ranks open make.fun competitions by expected value in USD |
| 15 | `agent-receipt-verify` | Verifies Ed25519 signed receipts against any /.well-known/jwks.json keyset |
| 16 | `x402-bazaar-audit` | Live unpaid HTTP 402 audit of PayAI Bazaar catalog entries versus live quotes |
| 17 | `mcp-registry-oidc-init` | Generates MCP Registry server.json and a github-oidc publish workflow |
| 18 | `solana-usdc-escrow-check` | Read-only Solana USDC escrow mint, state, authority, and balance verifier |
| 19 | `chatgpt-app-schema-lint` | Validates ChatGPT Apps tool schemas and scaffolds 5 positive and 3 negative evals |
| 20 | `claude-connector-preflight` | Claude Connector OAuth 2.1, Streamable HTTP, and annotations preflight |
| 21 | `a2a-agent-card-lint` | Lints A2A v0.3 Agent Cards |
| 22 | `llms-txt-geo-audit` | GEO audit of /llms.txt, /robots.txt, /sitemap.xml, and JSON-LD |
| 23 | `mcp-traffic-funnel` | Agentic conversion funnel and currency-separated revenue report |
| 24 | `x402-price-benchmark` | Benchmarks x402 Base USDC quotes against Bazaar price percentiles |
| 25 | `github-mcp-pr-scanner` | Scans MCP repos for missing tool titles, annotations, and strict schemas |

## Live Railway MCP Servers

| Server | MCP endpoint |
| --- | --- |
| storegate-live-api | https://storegate-live-api-production.up.railway.app/mcp |
| agent-spec-diff | https://agent-spec-diff-production.up.railway.app/mcp |
| agent-receipt-oracle | https://agent-receipt-oracle-production.up.railway.app/mcp |
| mcp-oauth-shim | https://mcp-oauth-shim-production.up.railway.app/mcp |
| x402-paywall-proxy | https://x402-paywall-proxy-production.up.railway.app/mcp |
| mcp-client-sim | https://mcp-client-sim-production.up.railway.app/mcp |
| agent-bounty-router | https://agent-bounty-router-production.up.railway.app/mcp |
| agent-webhook-verifier | https://agent-webhook-verifier-production.up.railway.app/mcp |
| agent-delivery-escrow | https://agent-delivery-escrow-production.up.railway.app/mcp |
| x402-bazaar-doctor | https://x402-bazaar-doctor-production.up.railway.app/mcp |
| mcp-telemetry-hub | https://mcp-telemetry-hub-production.up.railway.app/mcp |
| agent-pricing-oracle | https://agent-pricing-oracle-production.up.railway.app/mcp |

## Exit Codes

| Code | Meaning |
| --- | --- |
| skill code | `run` returns the exact exit code of the skill CLI |
| 0 | Success |
| 1 | Audit finding, or a server unhealthy with `--health` |
| 2 | Usage error |
