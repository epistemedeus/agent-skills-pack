# Plan 40 Agent Skills Pack

Ten standalone, zero-dependency Agent Skills and runnable Node 22 CLIs built for immediate local execution and registry publishing.

## What Arrives

Each directory contains `SKILL.md`, `cli.mjs` (executable), `lib.mjs`, `test/`, `package.json`, `clawhub.yaml`, and `README.md`.

| # | Skill | Result | Entrypoint |
| --- | --- | --- | --- |
| 1 | `mcp-store-gate` | Pre-submission gate for Claude Connectors, ChatGPT Apps, and Official MCP Registry `server.json` | `node mcp-store-gate/cli.mjs check <url-or-manifest> --json` |
| 2 | `oauth-prm-debugger` | RFC 9728 / OAuth 2.1 PRM, AS, DCR, trailing-slash, and scope debugger | `node oauth-prm-debugger/cli.mjs probe <resource-url> --json` |
| 3 | `http200-semantic-guard` | Catches wrong-entity, unit-drift, renamed-field, and soft-error bugs under HTTP 200 | `node http200-semantic-guard/cli.mjs check --input <file> --baseline <file> --json` |
| 4 | `x402-mpp-preflight` | Read-only HTTP 402 preflight for price drift, `buy_url`, payee address, and strict single-currency rail separation | `node x402-mpp-preflight/cli.mjs check --url <url> --currency USDC --max-amount 1 --json` |
| 5 | `form-5472-calc` | IRS Form 5472 filing deadline and IRC Section 6038A penalty estimator in USD routing to `https://ein.llc` | `node form-5472-calc/cli.mjs estimate --tax-year 2025 --json` |
| 6 | `mcp-badge-checker` | Verifies live StoreGate status badges and flags stale or failing MCP endpoints in READMEs | `node mcp-badge-checker/cli.mjs check README.md --json` |
| 7 | `openapi-breaking-diff` | Semantic OpenAPI 3.x breaking-change diff CLI for JSON and YAML specs | `node openapi-breaking-diff/cli.mjs diff base.json head.json --json` |
| 8 | `receipt-oracle-verify` | Offline Ed25519 JWS and envelope verifier for Agent-Receipt-Oracle delivery receipts | `node receipt-oracle-verify/cli.mjs verify --receipt receipt.json --pubkey jwks.json --json` |
| 9 | `stripe-webhook-audit` | Static handler scanner and offline v1 HMAC verifier for raw-body checks, idempotency, and minor-unit math | `node stripe-webhook-audit/cli.mjs scan ./webhooks --json` |
| 10 | `agent-metrics-reader` | Polls `/api/metrics` across Railway services and prints external vs QA traffic summaries | `node agent-metrics-reader/cli.mjs poll https://service.up.railway.app --json` |

## Price

Free open-source CLIs and Agent Skills under the MIT license. Form 5472 filing execution routes to `https://ein.llc`.

## Next Action

Run all 10 skill test suites locally:

```bash
./run-all-tests.sh
```
