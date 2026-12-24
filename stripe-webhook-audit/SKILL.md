---
name: stripe-webhook-audit
description: Audit Stripe webhook handlers for broken raw-body HMAC signature verification, missing event.id idempotency, and minor-unit or float amount math bugs, and verify Stripe v1 signatures offline against the exact raw payload bytes.
---

# stripe-webhook-audit

Static scanner for Stripe webhook handlers in JS, TS, MJS, CJS, and Python, plus an offline Stripe v1 HMAC-SHA256 signature verifier built on node:crypto with constant-time comparison. Zero dependencies, Node 22 built-ins only.

## When to run

- Before deploying or changing a Stripe webhook endpoint.
- When Stripe deliveries fail signature verification after a body parser or framework change.
- When orders, credits, or emails are fulfilled twice after Stripe retries an event.
- When totals look off by a factor of 100, or JPY or KRW payments show the wrong amount.
- When you need to confirm that a captured raw payload, Stripe-Signature header, and endpoint secret match.

## Commands

```bash
node cli.mjs scan <file-or-dir> [--json]
node cli.mjs verify-sig --payload <raw-file> --header "<stripe-signature>" --secret <whsec> [--tolerance <sec>] [--now <unix-sec>] [--json]
node cli.mjs --help
node cli.mjs --version
```

`scan` walks a directory for .js, .mjs, .cjs, .ts, .mts, .cts, .tsx, .jsx, and .py files, skips node_modules, .git, dist, build, and coverage, and inspects files that are Stripe webhook handlers.

`verify-sig` recomputes HMAC-SHA256 over "<t>.<raw payload bytes>" with the endpoint secret, compares every v1 value with crypto.timingSafeEqual, and checks that the timestamp is within tolerance of now. Save the payload file exactly as received; any re-formatting changes the bytes.

## Flags

| Flag | Command | Meaning | Default |
| --- | --- | --- | --- |
| `--json` | both | Print JSON instead of text | Off |
| `--payload <raw-file>` | verify-sig | File with the exact raw request body | Required |
| `--header <value>` | verify-sig | Stripe-Signature header value, t=...,v1=... | Required |
| `--secret <whsec>` | verify-sig | Endpoint signing secret, or STRIPE_WEBHOOK_SECRET | Required |
| `--tolerance <sec>` | verify-sig | Timestamp tolerance in seconds, 0 turns the check off | 300 |
| `--now <unix-sec>` | verify-sig | Fixed current time for reproducible checks | Current time |

## Rule IDs

| Rule | Severity | Fires when |
| --- | --- | --- |
| WH-RAW-001 | critical | express.json() or bodyParser.json() runs globally before the webhook route, the route itself uses a JSON parser, JSON.stringify(req.body) or json.dumps is fed to verification, or a parsed body (req.json(), request.get_json()) is passed to constructEvent |
| WH-SIG-001 | critical | A handler references Stripe event types (checkout.session.completed, invoice.paid, payment_intent.succeeded, and similar) without constructEvent or HMAC verification, or never reads the stripe-signature header |
| WH-SIG-002 | critical | A manual HMAC digest is compared with ==, ===, !=, or !== instead of timingSafeEqual or hmac.compare_digest |
| WH-IDEM-001 | critical | A handler acts on Stripe events without checking and recording event.id in a processed-event store, or makes outbound Stripe writes without an idempotencyKey |
| WH-MATH-001 | critical | Stripe amount fields (amount_total, amount_paid, amount_received, unit_amount, amount) go through float literals, parseFloat, toFixed, or * 100 / / 100 without Math.round or integer conversion |
| WH-MATH-002 | high | A hardcoded / 100 or * 100 converts Stripe amounts and the file has no zero-decimal currency guard (JPY, KRW, VND, and similar) |

## Exit codes

- `0`: clean. scan found nothing, or verify-sig confirmed the signature.
- `1`: findings from scan, or verify-sig rejected the signature (mismatch, missing v1, or timestamp outside tolerance).
- `2`: usage or runtime error, such as an unknown flag, missing argument, or unreadable path.

## JSON output schema

scan:

```json
{
  "tool": "stripe-webhook-audit",
  "version": "1.0.0",
  "command": "scan",
  "target": "src/webhooks",
  "filesScanned": 3,
  "handlersFound": 1,
  "ok": false,
  "summary": { "findings": 1, "critical": 1, "high": 0, "rules": ["WH-IDEM-001"] },
  "findings": [
    {
      "rule": "WH-IDEM-001",
      "severity": "critical",
      "file": "stripe.js",
      "line": 12,
      "message": "Handler acts on Stripe events without recording event.id, so Stripe retries can run side effects twice.",
      "fix": "Record each processed event.id in a unique store and skip events already recorded; pass { idempotencyKey: event.id } on outbound Stripe writes."
    }
  ]
}
```

verify-sig:

```json
{
  "tool": "stripe-webhook-audit",
  "version": "1.0.0",
  "command": "verify-sig",
  "valid": true,
  "reason": "signature valid",
  "timestamp": 1798100000,
  "now": 1798100010,
  "toleranceSeconds": 300,
  "ageSeconds": 10,
  "signaturesChecked": 1,
  "scheme": "v1 HMAC-SHA256"
}
```

## Workflow

1. Run `node cli.mjs scan <handler-dir> --json` and fix every finding using its fix field.
2. Re-run the scan until it exits 0.
3. Replay a captured delivery with `node cli.mjs verify-sig --payload body.json --header "<header>" --secret <whsec> --json` to confirm the raw bytes verify.
4. Run `npm test` in this directory to confirm the tool itself.
