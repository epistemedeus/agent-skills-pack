#!/usr/bin/env node
// x402-buyer-preflight CLI. Node 22 built-ins only. Read-only, zero spend.

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  VERSION, TOOL, UsageError, MARKET_BENCHMARK_ATOMIC, BASE_USDC_ASSET, TRUSTED_FACILITATORS,
  atomicToBigInt, usdcToAtomic, parseMultiple, normalizeCapture, probeEndpoint, readJsonFile,
  evaluate, formatText,
} from "./lib.mjs";

const HELP = `${TOOL} ${VERSION}

Buyer-side pre-spend safety gate for HTTP 402 x402 endpoints. Sends one unpaid,
read-only request (X-Pilot-QA: 1, no payment headers) or reads a saved fixture,
then checks v1 body and v2 PAYMENT-REQUIRED header parity, payTo, Base USDC asset,
facilitator, and the price against the 1000 atomic USDC market benchmark and your caps.

Usage:
  ${TOOL} check --url <endpoint> [options]
  ${TOOL} check --fixture <file.json> [options]
  ${TOOL} --help
  ${TOOL} --version

Options:
  --url <endpoint>                 Send one unpaid request and read the HTTP 402 challenge
  --fixture <file.json>            Read a saved 402 response {status, headers, body}
  --method GET|POST                Probe method for --url, default GET
  --max-atomic <int>               Exit 1 when the quote is above this atomic USDC amount
  --max-usdc <num>                 Exit 1 when the quote is above this USDC amount, for example 0.05
  --max-benchmark-multiple <num>   Exit 1 when the quote is above this multiple of 1000 atomic USDC
  --allow-payto <addr>             Require payTo to be this address; repeatable
  --allow-facilitator <url>        Add an HTTPS facilitator to the trusted allowlist; repeatable
  --timeout <ms>                   Request timeout in milliseconds, default 15000
  --json                           Print the JSON report

Trusted facilitators:
${TRUSTED_FACILITATORS.map((f) => "  " + f).join("\n")}

Market benchmark: ${MARKET_BENCHMARK_ATOMIC} atomic USDC (0.001 USDC). Base USDC asset: ${BASE_USDC_ASSET}

Exit codes:
  0  SAFE_TO_PAY
  1  DO_NOT_PAY (parity mismatch, bad payTo, bad asset, bad facilitator, over cap, or not a dual v1+v2 HTTP 402)
  2  Usage or runtime error
`;

const VALUE_FLAGS = new Set([
  "--url", "--fixture", "--method", "--max-atomic", "--max-usdc", "--max-benchmark-multiple",
  "--allow-payto", "--allow-facilitator", "--timeout",
]);
const MULTI_FLAGS = new Set(["--allow-payto", "--allow-facilitator"]);

function parseArgs(argv) {
  const values = {};
  const multi = { "--allow-payto": [], "--allow-facilitator": [] };
  const flags = new Set();
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    if (a === "--help" || a === "-h" || a === "--version" || a === "-v" || a === "--json") { flags.add(a); continue; }
    let inline;
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq > 0) { inline = a.slice(eq + 1); a = a.slice(0, eq); }
    if (VALUE_FLAGS.has(a)) {
      const v = inline !== undefined ? inline : argv[++i];
      if (v === undefined || v.startsWith("--")) throw new UsageError(a + " needs a value");
      if (MULTI_FLAGS.has(a)) multi[a].push(...v.split(",").map((s) => s.trim()).filter(Boolean));
      else values[a] = v;
      continue;
    }
    if (a.startsWith("-")) throw new UsageError("unknown flag " + a);
    positional.push(a);
  }
  return { values, multi, flags, positional };
}

export async function run(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  let jsonMode = argv.includes("--json");
  try {
    const { values, multi, flags, positional } = parseArgs(argv);
    if (flags.has("--help") || flags.has("-h") || argv.length === 0) { io.out(HELP); return 0; }
    if (flags.has("--version") || flags.has("-v")) { io.out(VERSION + "\n"); return 0; }

    let cmd = positional[0];
    if (cmd !== "check" && (values["--url"] !== undefined || values["--fixture"] !== undefined) && positional.length === 0) cmd = "check";
    if (cmd !== "check") throw new UsageError(cmd ? "unknown command " + cmd : "missing command: use check");
    if (positional.length > 1) throw new UsageError("unexpected argument " + positional[1]);

    const hasUrl = values["--url"] !== undefined;
    const hasFixture = values["--fixture"] !== undefined;
    if (hasUrl === hasFixture) throw new UsageError("provide exactly one of --url or --fixture");

    const method = (values["--method"] ?? "GET").toUpperCase();
    if (!["GET", "POST"].includes(method)) throw new UsageError("--method must be GET or POST");

    let timeoutMs = 15000;
    if (values["--timeout"] !== undefined) {
      timeoutMs = Number(values["--timeout"]);
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new UsageError("--timeout must be a positive integer in milliseconds");
    }

    const opts = { allowPayTo: multi["--allow-payto"], allowFacilitator: multi["--allow-facilitator"] };
    if (values["--max-atomic"] !== undefined) {
      const a = atomicToBigInt(values["--max-atomic"]);
      if (a === null) throw new UsageError("--max-atomic must be a non-negative integer of atomic USDC");
      opts.maxAtomic = a;
    }
    if (values["--max-usdc"] !== undefined) {
      const a = usdcToAtomic(values["--max-usdc"]);
      if (a === null) throw new UsageError("--max-usdc must be a non-negative USDC amount with at most 6 decimals");
      opts.maxUsdcAtomic = a;
    }
    if (values["--max-benchmark-multiple"] !== undefined) {
      const m = parseMultiple(values["--max-benchmark-multiple"]);
      if (!m) throw new UsageError("--max-benchmark-multiple must be a positive number");
      opts.maxMultiple = m;
    }
    for (const p of opts.allowPayTo) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(p)) throw new UsageError("--allow-payto " + p + " is not a 0x-prefixed 40-hex EVM address");
    }

    let capture;
    if (hasFixture) {
      capture = normalizeCapture(await readJsonFile(values["--fixture"], "fixture"));
      opts.source = "fixture:" + values["--fixture"];
    } else {
      capture = await probeEndpoint(values["--url"], { method, timeoutMs });
      opts.source = "url:" + capture.url + " (" + method + ")";
    }
    const report = evaluate(capture, opts);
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
