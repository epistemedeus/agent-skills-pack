#!/usr/bin/env node
// x402-bazaar-price-scout CLI. Node 22 built-ins only. Read-only, zero spend.

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  VERSION, TOOL, UsageError, MARKET_FLOOR_ATOMIC, BASE_USDC_ASSET, SORT_KEYS,
  atomicToBigInt, parseMultiple, validateUrl, readUrlsFile, scoutFleet, formatText,
} from "./lib.mjs";

const HELP = `${TOOL} ${VERSION}

Price scout for HTTP 402 x402 endpoints. Sends one unpaid, read-only request per
URL (X-Pilot-QA: 1, no payment headers), decodes the v1 JSON body and the v2
PAYMENT-REQUIRED header, checks v1/v2 parity, payTo, and the Base USDC asset, and
compares every quote with the market floor as an exact multiple and a market tier.

Usage:
  ${TOOL} <url...> [--urls-file <path>] [options]
  ${TOOL} --urls-file <path> [options]
  ${TOOL} --help
  ${TOOL} --version

Options:
  --urls-file <path>     File of URLs, one per line (# comments allowed) or a JSON array
  --floor-atomic <n>     Market floor in atomic Base USDC, default ${MARKET_FLOOR_ATOMIC}
  --max-multiple <x>     Exit 1 when any quote is above this multiple of the floor
  --method GET|POST      Probe method, default GET
  --timeout <ms>         Per-request timeout in milliseconds, default 15000
  --sort price|multiple|url
                         Sort order of the results, default price (cheapest first)
  --json                 Print the JSON report

Market tiers (multiple of the floor):
  AT_FLOOR     up to 1x
  COMPETITIVE  up to 10x
  PREMIUM      up to 50x
  OVERPRICED   above 50x

Market floor: ${MARKET_FLOOR_ATOMIC} atomic Base USDC (0.001 USDC). Base USDC asset: ${BASE_USDC_ASSET}

Exit codes:
  0  Every endpoint quoted cleanly, within --max-multiple, with valid payTo and asset
  1  An endpoint breached --max-multiple, failed a parity, asset, or payTo check, or returned non-402
  2  Usage error
`;

const VALUE_FLAGS = new Set(["--urls-file", "--floor-atomic", "--max-multiple", "--method", "--timeout", "--sort"]);

function parseArgs(argv) {
  const values = {};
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
    if (argv.length === 0) throw new UsageError("provide at least one URL or --urls-file <path>");

    const method = (values["--method"] ?? "GET").toUpperCase();
    if (!["GET", "POST"].includes(method)) throw new UsageError("--method must be GET or POST");

    let timeoutMs = 15000;
    if (values["--timeout"] !== undefined) {
      timeoutMs = Number(values["--timeout"]);
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new UsageError("--timeout must be a positive integer in milliseconds");
    }

    let floor = MARKET_FLOOR_ATOMIC;
    if (values["--floor-atomic"] !== undefined) {
      const f = atomicToBigInt(values["--floor-atomic"]);
      if (f === null || f === 0n) throw new UsageError("--floor-atomic must be a positive integer of atomic Base USDC");
      floor = f;
    }

    let maxMultiple = null;
    if (values["--max-multiple"] !== undefined) {
      maxMultiple = parseMultiple(values["--max-multiple"]);
      if (!maxMultiple) throw new UsageError("--max-multiple must be a positive number, for example 10 or 2.5");
    }

    const sort = values["--sort"] ?? "price";
    if (!SORT_KEYS.includes(sort)) throw new UsageError("--sort must be one of " + SORT_KEYS.join(", "));

    let urls = [...positional];
    if (values["--urls-file"] !== undefined) urls.push(...await readUrlsFile(values["--urls-file"]));
    urls = [...new Set(urls)];
    if (urls.length === 0) throw new UsageError("provide at least one URL or --urls-file <path>");
    for (const u of urls) validateUrl(u);

    const report = await scoutFleet(urls, { method, timeoutMs, floor, maxMultiple, sort });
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
