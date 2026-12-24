#!/usr/bin/env node
// stripe-webhook-audit CLI. Zero dependencies, Node 22 built-ins only.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { VERSION, DEFAULT_TOLERANCE_SEC, UsageError, scan, verifySignature, formatScanText, formatVerifyText } from "./lib.mjs";

const HELP = "stripe-webhook-audit " + VERSION + "\n" +
"\n" +
"Auditor for Stripe webhook handlers: raw-body HMAC verification, event.id idempotency,\n" +
"and minor-unit amount math, plus an offline Stripe v1 signature verifier.\n" +
"\n" +
"Usage:\n" +
"  stripe-webhook-audit scan <file-or-dir> [--json]\n" +
"  stripe-webhook-audit verify-sig --payload <raw-file> --header <stripe-signature> --secret <whsec>\n" +
"                                  [--tolerance <sec>] [--now <unix-sec>] [--json]\n" +
"  stripe-webhook-audit --help\n" +
"  stripe-webhook-audit --version\n" +
"\n" +
"scan options:\n" +
"  --json                 Print JSON\n" +
"\n" +
"verify-sig options:\n" +
"  --payload <raw-file>   File holding the exact raw request body bytes\n" +
"  --header <value>       Stripe-Signature header value, e.g. t=1700000000,v1=abc...\n" +
"  --secret <whsec>       Endpoint signing secret (or set STRIPE_WEBHOOK_SECRET)\n" +
"  --tolerance <sec>      Timestamp tolerance in seconds, 0 disables (default: " + DEFAULT_TOLERANCE_SEC + ")\n" +
"  --now <unix-sec>       Current time override for reproducible checks\n" +
"  --json                 Print JSON\n" +
"\n" +
"Rules:\n" +
"  WH-RAW-001   JSON body parser or re-serialized body before signature verification\n" +
"  WH-SIG-001   Missing stripe-signature / constructEvent / HMAC verification\n" +
"  WH-SIG-002   Non constant-time HMAC signature comparison\n" +
"  WH-IDEM-001  Missing event.id deduplication or idempotencyKey on webhook writes\n" +
"  WH-MATH-001  Float math on minor-unit Stripe amounts\n" +
"  WH-MATH-002  Hardcoded /100 or *100 without zero-decimal currency guard\n" +
"\n" +
"Exit codes:\n" +
"  0  clean (no findings, or signature valid)\n" +
"  1  findings, or signature invalid\n" +
"  2  usage or runtime error\n";

function fail(message) {
  process.stderr.write("stripe-webhook-audit: " + message + "\n");
  process.exit(2);
}

function intFlag(name, value, { min = 0 } = {}) {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(String(value))) throw new UsageError("--" + name + " must be a non-negative integer");
  const n = Number(value);
  if (n < min) throw new UsageError("--" + name + " must be >= " + min);
  return n;
}

const argv = process.argv.slice(2);
const command = argv[0] && !argv[0].startsWith("-") ? argv.shift() : null;

let parsed;
try {
  parsed = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      payload: { type: "string" },
      header: { type: "string" },
      secret: { type: "string" },
      tolerance: { type: "string" },
      now: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
} catch (err) {
  fail(err.message);
}
const v = parsed.values;
const positionals = parsed.positionals;

if (v.help || command === "help" || (command === null && argv.length === 0)) {
  process.stdout.write(HELP);
  process.exit(0);
}
if (v.version || command === "version") {
  process.stdout.write(VERSION + "\n");
  process.exit(0);
}

try {
  if (command === "scan") {
    if (positionals.length !== 1) throw new UsageError("scan needs exactly one <file-or-dir>");
    const r = scan(positionals[0]);
    process.stdout.write(v.json ? JSON.stringify(r, null, 2) + "\n" : formatScanText(r));
    process.exit(r.ok ? 0 : 1);
  }
  if (command === "verify-sig") {
    if (positionals.length) throw new UsageError("verify-sig takes no positional arguments");
    if (!v.payload) throw new UsageError("verify-sig requires --payload <raw-file>");
    if (!v.header) throw new UsageError("verify-sig requires --header <stripe-signature>");
    const secret = v.secret ?? process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) throw new UsageError("verify-sig requires --secret <whsec> or STRIPE_WEBHOOK_SECRET");
    const tolerance = intFlag("tolerance", v.tolerance) ?? DEFAULT_TOLERANCE_SEC;
    const now = intFlag("now", v.now) ?? Math.floor(Date.now() / 1000);
    let payload;
    try {
      payload = readFileSync(v.payload);
    } catch {
      throw new UsageError("cannot read payload file: " + v.payload);
    }
    const r = verifySignature({ payload, header: v.header, secret, tolerance, now });
    process.stdout.write(v.json ? JSON.stringify(r, null, 2) + "\n" : formatVerifyText(r));
    process.exit(r.valid ? 0 : 1);
  }
  throw new UsageError(command ? "unknown command: " + command : "missing command (scan or verify-sig)");
} catch (err) {
  if (err instanceof UsageError) fail(err.message);
  fail(err && err.message ? err.message : String(err));
}
