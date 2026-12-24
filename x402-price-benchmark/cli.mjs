#!/usr/bin/env node
// x402-price-benchmark CLI. Read-only, unpaid probes only.

import { parseArgs } from "node:util";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  VERSION, TOOL, CATEGORIES, BUILTIN_BENCHMARKS, BASE_USDC_DISPLAY, UsageError,
  atomicToBigInt, usdcToAtomic, probeEndpoint, readJsonSource, normalizeCapture, extractQuote,
  computeCatalogBenchmarks, benchmarkQuote, formatText,
} from "./lib.mjs";

const HELP = TOOL + " " + VERSION + [
  "",
  "",
  "Benchmarks an x402 endpoint's Base USDC quote against December 2026 Bazaar price percentiles.",
  "",
  "Usage:",
  "  x402-price-benchmark bench --url <endpoint> [options]",
  "  x402-price-benchmark bench --fixture <file.json> [options]",
  "  x402-price-benchmark bench --atomic <integer> [options]",
  "  x402-price-benchmark --help",
  "  x402-price-benchmark --version",
  "",
  "Sources (pick one):",
  "  --url <endpoint>        Send one unpaid request and read the HTTP 402 challenge",
  "  --fixture <file.json>   Read a saved 402 response {status, headers, body} or a bare challenge",
  "  --atomic <integer>      Benchmark a direct atomic USDC amount (6 decimals)",
  "",
  "Options:",
  "  --method GET|POST       Probe method for --url (default GET)",
  "  --category <name>       all | audit | data | inference | compute (default all)",
  "  --catalog <file-or-url> Compute live percentiles from a Bazaar catalog array",
  "  --max-percentile <num>  Exit 1 when the estimated percentile is above this value (0 to 100)",
  "  --max-usdc <num>        Exit 1 when the quote is above this USDC amount, for example 0.05",
  "  --timeout <ms>          Request timeout in milliseconds (default 15000)",
  "  --json                  Print the JSON report",
  "",
  "Exit codes:",
  "  0  PASS: valid Base USDC quote, within p90 and within every cap",
  "  1  FAIL: outlier above p90, cap exceeded, placeholder payTo, or invalid 402 quote",
  "  2  Usage or runtime error",
  "",
].join("\n");

function parsePositiveInt(v, label) {
  if (!/^\d+$/.test(String(v))) throw new UsageError(label + " must be a positive integer: " + v);
  const n = Number(v);
  if (n <= 0) throw new UsageError(label + " must be a positive integer: " + v);
  return n;
}

export async function run(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  const jsonMode = argv.includes("--json");
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv,
        allowPositionals: true,
        strict: true,
        options: {
          url: { type: "string" },
          fixture: { type: "string" },
          atomic: { type: "string" },
          method: { type: "string" },
          category: { type: "string" },
          catalog: { type: "string" },
          "max-percentile": { type: "string" },
          "max-usdc": { type: "string" },
          timeout: { type: "string" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
          version: { type: "boolean", short: "v" },
        },
      });
    } catch (e) {
      throw new UsageError(e.message);
    }
    const { values, positionals } = parsed;
    if (values.help || argv.length === 0 || positionals[0] === "help") { io.out(HELP); return 0; }
    if (values.version) { io.out(VERSION + "\n"); return 0; }
    if (positionals.length !== 1 || positionals[0] !== "bench") {
      throw new UsageError(positionals.length ? "unknown command: " + positionals.join(" ") : "missing command: bench");
    }

    const sources = ["url", "fixture", "atomic"].filter((k) => values[k] !== undefined);
    if (sources.length !== 1) throw new UsageError("provide exactly one of --url, --fixture, or --atomic");

    const category = values.category ?? "all";
    if (!CATEGORIES.includes(category)) throw new UsageError("--category must be one of " + CATEGORIES.join(", "));
    const method = (values.method ?? "GET").toUpperCase();
    if (!["GET", "POST"].includes(method)) throw new UsageError("--method must be GET or POST");
    const timeoutMs = values.timeout === undefined ? 15000 : parsePositiveInt(values.timeout, "--timeout");

    let maxPercentile = null;
    if (values["max-percentile"] !== undefined) {
      maxPercentile = Number(values["max-percentile"]);
      if (!Number.isFinite(maxPercentile) || maxPercentile < 0 || maxPercentile > 100) throw new UsageError("--max-percentile must be a number from 0 to 100");
    }
    let maxUsdcAtomic = null;
    if (values["max-usdc"] !== undefined) {
      maxUsdcAtomic = usdcToAtomic(values["max-usdc"]);
      if (maxUsdcAtomic === null) throw new UsageError("--max-usdc must be a USDC amount with up to 6 decimals, for example 0.05");
    }

    let table;
    let benchmarkSource = "builtin";
    let catalogInfo = null;
    if (values.catalog !== undefined) {
      catalogInfo = computeCatalogBenchmarks(await readJsonSource(values.catalog, "catalog", timeoutMs));
      table = catalogInfo.table;
      benchmarkSource = "catalog:" + values.catalog;
    } else {
      table = BUILTIN_BENCHMARKS[category];
    }

    let quote;
    let source;
    let mode;
    if (values.atomic !== undefined) {
      const a = atomicToBigInt(values.atomic);
      if (a === null) throw new UsageError("--atomic must be a non-negative integer of atomic USDC units");
      quote = { atomic: a, asset: BASE_USDC_DISPLAY, decodedFrom: "direct atomic amount" };
      source = "atomic:" + values.atomic;
      mode = "atomic";
    } else {
      let capture;
      if (values.fixture !== undefined) {
        capture = normalizeCapture(await readJsonSource(values.fixture, "fixture", timeoutMs));
        source = "fixture:" + values.fixture;
        mode = "fixture";
      } else {
        capture = await probeEndpoint(values.url, { method, timeoutMs });
        source = "url:" + capture.url + " (" + method + ")";
        mode = "live";
      }
      const ex = extractQuote(capture);
      if (ex.quote) quote = { ...ex.quote, httpStatus: capture.status };
      else quote = { invalid: ex.error, invalidCode: ex.code, atomic: null, httpStatus: capture.status };
    }

    const report = benchmarkQuote(quote, { category, table, benchmarkSource, catalogInfo, maxPercentile, maxUsdcAtomic, source, mode });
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
