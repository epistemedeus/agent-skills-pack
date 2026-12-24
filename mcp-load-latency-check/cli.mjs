#!/usr/bin/env node
// mcp-load-latency-check CLI. Node 22 built-ins only. Read-only probes.

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  VERSION, TOOL, METHODS, DEFAULTS, UsageError, parseHeader, parseUrl, benchmark, formatText,
} from "./lib.mjs";

const HELP = `${TOOL} ${VERSION}

p50, p95, and p99 latency and reliability benchmark for any remote MCP endpoint.
Sends X-Pilot-QA: 1 on every probe, runs warmup requests that stay out of the stats,
then measures --requests probes at --concurrency using sub-millisecond timing.
Reports min, mean, p50, p95, p99, max, req/s, ok, errors, error rate, the status
code histogram, and a PASS or FAIL verdict against your SLO thresholds.

Usage:
  ${TOOL} <mcp-url> [options]
  ${TOOL} --help
  ${TOOL} --version

Options:
  --requests <n>          Measured requests, default 10
  --concurrency <c>       Parallel requests in flight, default 2
  --warmup <w>            Warmup requests before measuring, default 1, excluded from stats
  --method <m>            initialize (default), tools/list, ping, or healthz
  --timeout <ms>          Per-request timeout, default 10000
  --max-p95-ms <ms>       FAIL when p95 latency is above this value
  --max-p99-ms <ms>       FAIL when p99 latency is above this value
  --max-error-rate <r>    FAIL when the error rate is above this value, 0 to 1
  --header "K: V"         Add a request header; repeatable
  --json                  Print the JSON report

Percentiles use the nearest-rank method on the measured requests.

Exit codes:
  0  PASS: every SLO met and at least one request succeeded
  1  FAIL: an SLO breach, or every measured request failed
  2  Usage or invalid arguments
`;

const VALUE_FLAGS = new Set([
  "--requests", "--concurrency", "--warmup", "--method", "--timeout",
  "--max-p95-ms", "--max-p99-ms", "--max-error-rate", "--header",
]);

function parseArgs(argv) {
  const values = {};
  const headers = [];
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
      if (v === undefined || (v.startsWith("--") && a !== "--header")) throw new UsageError(a + " needs a value");
      if (a === "--header") headers.push(v);
      else values[a] = v;
      continue;
    }
    if (a.startsWith("-")) throw new UsageError("unknown flag " + a);
    positional.push(a);
  }
  return { values, headers, flags, positional };
}

function intArg(values, name, dflt, min) {
  if (values[name] === undefined) return dflt;
  const v = values[name];
  if (!/^\d+$/.test(v)) throw new UsageError(name + " must be an integer, got " + JSON.stringify(v));
  const n = Number(v);
  if (n < min) throw new UsageError(name + " must be at least " + min);
  if (n > 1_000_000) throw new UsageError(name + " is too large");
  return n;
}

function numArg(values, name, { min = 0, max = Infinity } = {}) {
  if (values[name] === undefined) return undefined;
  const v = values[name];
  if (!/^(\d+\.?\d*|\.\d+)$/.test(v)) throw new UsageError(name + " must be a non-negative number, got " + JSON.stringify(v));
  const n = Number(v);
  if (n < min || n > max) throw new UsageError(name + " must be between " + min + " and " + max);
  return n;
}

export async function run(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  const jsonMode = argv.includes("--json");
  try {
    const { values, headers, flags, positional } = parseArgs(argv);
    if (flags.has("--help") || flags.has("-h") || argv.length === 0) { io.out(HELP); return 0; }
    if (flags.has("--version") || flags.has("-v")) { io.out(VERSION + "\n"); return 0; }
    if (positional.length === 0) throw new UsageError("missing <mcp-url>");
    if (positional.length > 1) throw new UsageError("expected one <mcp-url>, got " + positional.length);

    const target = parseUrl(positional[0]);
    const method = values["--method"] ?? DEFAULTS.method;
    if (!METHODS.includes(method)) throw new UsageError("--method must be one of " + METHODS.join(", "));
    const headerMap = {};
    for (const h of headers) { const [k, v] = parseHeader(h); headerMap[k] = v; }

    const opts = {
      requests: intArg(values, "--requests", DEFAULTS.requests, 1),
      concurrency: intArg(values, "--concurrency", DEFAULTS.concurrency, 1),
      warmup: intArg(values, "--warmup", DEFAULTS.warmup, 0),
      timeoutMs: intArg(values, "--timeout", DEFAULTS.timeoutMs, 1),
      method,
      headers: headerMap,
      slos: {},
    };
    const p95 = numArg(values, "--max-p95-ms");
    const p99 = numArg(values, "--max-p99-ms");
    const er = numArg(values, "--max-error-rate", { min: 0, max: 1 });
    if (p95 !== undefined) opts.slos.maxP95Ms = p95;
    if (p99 !== undefined) opts.slos.maxP99Ms = p99;
    if (er !== undefined) opts.slos.maxErrorRate = er;

    const report = await benchmark(target, opts);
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
