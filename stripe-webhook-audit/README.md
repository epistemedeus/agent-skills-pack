# stripe-webhook-audit

Catch the three most expensive Stripe webhook bugs before production: broken raw-body signature verification, missing event.id idempotency, and minor-unit math errors. Verify any Stripe v1 signature offline against the exact raw payload.

## What arrives

- A scan report for JS, TS, and Python webhook handlers with file, line, rule ID, and the fix for each finding.
- Six rules covering JSON parsers ahead of the webhook route, re-serialized bodies, missing signature checks, non constant-time comparisons, missing event deduplication, float math on amounts, and hardcoded /100 conversions that break zero-decimal currencies such as JPY and KRW.
- An offline signature verifier that recomputes the Stripe v1 HMAC-SHA256 with constant-time comparison and timestamp tolerance.
- JSON output for agents and CI, with exit codes 0 clean, 1 findings, 2 usage error.

## Price

Free, open-source CLI under the MIT license. Zero dependencies, runs on Node 22 or newer.

## Quick start

```bash
node cli.mjs scan ./src --json
node cli.mjs verify-sig --payload body.json --header "t=1798100000,v1=<hex>" --secret "$STRIPE_WEBHOOK_SECRET" --json
```

```bash
npm test
```

## Next action

Run `node cli.mjs scan <your-webhook-handler>` and fix every finding it reports.
