#!/usr/bin/env node
// x402-discovery-auditor CLI. Node 22 built-ins only. Unpaid, read-only.

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { VERSION, TOOL, UsageError, audit, formatText } from "./lib.mjs";

const HELP = `${TOOL} ${VERSION}

Audits a domain, a paid x402 endpoint, or a local snapshot for x402 Bazaar
discovery readiness. Reads /.well-known/x402 and sends one unpaid request
(X-Pilot-QA: 1, no payment headers) to every listed paid endpoint, then checks
the v2 PAYMENT-REQUIRED header, extensions.bazaar, the v1 outputSchema.input,
v1/v2 quote parity, payTo, the Base USDC asset, and the separate Stripe USD
buy_url. Prints a 0 to 100 score, pass/warn/fail findings, and a PASS or FAIL verdict.

Usage:
  ${TOOL} <url-or-file> [--method GET|POST] [--timeout <ms>] [--json]
  ${TOOL} --help
  ${TOOL} --version

Arguments:
  <url-or-file>        Domain (https://api.example.com), /.well-known/x402 URL,
                       paid endpoint URL, or a local JSON snapshot file

Options:
  --method GET|POST    Probe method for paid endpoints; default is each listed method, or GET
  --timeout <ms>       Per-request timeout in milliseconds, default 15000
  --json               Print the JSON report
  --help               Show this help
  --version            Print the version

Snapshot file formats:
  { "wellKnown": {...}, "challenges": [{ "url", "method", "status", "headers", "body" }] }
  { "url", "method", "status", "headers", "body" }   one captured HTTP 402 response
  a /.well-known/x402 document

Exit codes:
  0  PASS: no failing finding
  1  FAIL: at least one failing finding
  2  Usage error
`;

const VALUE_FLAGS = new Set(["--method", "--timeout"]);

function parseArgs(argv) {
  const values = {};
  const flags = new Set();
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    if (["--help", "-h", "--version", "-v", "--json"].includes(a)) { flags.add(a); continue; }
    let inline;
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq > 0) { inline = a.slice(eq + 1); a = a.slice(0, eq); }
    if (VALUE_FLAGS.has(a)) {
      const v = inline !== undefined ? inline : argv[++i];
      if (v === undefined || v.startsWith("--")) throw new UsageError(a + " needs a value");
      values[a] = v;
      continue;
    }
    if (a.startsWith("-")) throw new UsageError("unknown flag " + a);
    positional.push(a);
  }
  return { values, flags, positional };
}

export async function run(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  const jsonMode = argv.includes("--json");
  try {
    const { values, flags, positional } = parseArgs(argv);
    if (flags.has("--help") || flags.has("-h")) { io.out(HELP); return 0; }
    if (flags.has("--version") || flags.has("-v")) { io.out(VERSION + "\n"); return 0; }
    if (positional.length === 0) throw new UsageError("provide a domain, paid endpoint URL, or snapshot file");
    if (positional.length > 1) throw new UsageError("provide exactly one target, got " + positional.length);

    let method = null;
    if (values["--method"] !== undefined) {
      method = values["--method"].toUpperCase();
      if (!["GET", "POST"].includes(method)) throw new UsageError("--method must be GET or POST");
    }
    let timeoutMs = 15000;
    if (values["--timeout"] !== undefined) {
      timeoutMs = Number(values["--timeout"]);
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new UsageError("--timeout must be a positive integer in milliseconds");
    }
    const report = await audit(positional[0], { method, timeoutMs });
    io.out((jsonMode ? JSON.stringify(report, null, 2) : formatText(report)) + "\n");
    return report.exitCode;
  } catch (e) {
    if (e instanceof UsageError) {
      if (jsonMode) io.out(JSON.stringify({ tool: TOOL, version: VERSION, verdict: "ERROR", exitCode: 2, error: e.message }, null, 2) + "\n");
      else io.err(TOOL + ": " + e.message + "\nRun with --help for usage.\n");
      return 2;
    }
    io.err(TOOL + ": " + (e && e.stack ? e.stack : e) + "\n");
    return 2;
  }
}

if (process.argv[1]) {
  let isMain = import.meta.url === pathToFileURL(process.argv[1]).href;
  if (!isMain) {
    try { isMain = import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { /* not the entrypoint */ }
  }
  if (isMain) process.exitCode = await run(process.argv.slice(2));
}
