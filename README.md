# Plan 40 Agent Skills Pack

Five standalone, zero-dependency Agent Skills and runnable Node 22 CLIs built for immediate local execution and registry publishing.

## What Arrives

Each directory contains `SKILL.md`, `cli.mjs` (executable), `lib.mjs`, `test/`, `package.json`, `clawhub.yaml`, and `README.md`.

| Skill | Result | Tests | Entrypoint |
| --- | --- | --- | --- |
| `mcp-store-gate` | Pre-submission gate for Claude Connectors, ChatGPT Apps, and Official MCP Registry `server.json` | 21/21 passing | `node mcp-store-gate/cli.mjs check <url-or-manifest> --json` |
| `oauth-prm-debugger` | RFC 9728 / OAuth 2.1 PRM, AS, DCR, trailing-slash, and scope debugger | 7/7 passing | `node oauth-prm-debugger/cli.mjs probe <resource-url> --json` |
| `http200-semantic-guard` | Catches wrong-entity, unit-drift, renamed-field, and soft-error bugs under HTTP 200 | 8/8 passing | `node http200-semantic-guard/cli.mjs check --input <file> --baseline <file> --json` |
| `x402-mpp-preflight` | Read-only HTTP 402 preflight for price drift, `buy_url`, payee address, and strict single-currency rail separation | 19/19 passing | `node x402-mpp-preflight/cli.mjs check --url <url> --currency USDC --max-amount 1 --json` |
| `form-5472-calc` | IRS Form 5472 filing deadline and IRC Section 6038A penalty estimator in USD routing to `https://ein.llc` | 21/21 passing | `node form-5472-calc/cli.mjs estimate --tax-year 2025 --json` |

## Price

Free open-source CLIs and Agent Skills under the MIT license. Form 5472 filing execution routes to `https://ein.llc`.

## Next Action

Run all 76 local tests across the pack:

```bash
for d in mcp-store-gate oauth-prm-debugger http200-semantic-guard x402-mpp-preflight form-5472-calc; do
  (cd "$d" && npm test)
done
```
