#!/usr/bin/env node
// payai-bazaar-preflight CLI. Read-only: sends one unpaid request or reads a fixture.

import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import {
  VERSION, TOOL, UsageError, evaluate, formatText, fetchChallenge, loadFixture, loadCatalog,
  normalizeCapture, usdcToAtomic,
} from "./lib.mjs";

export const HELP = `${TOOL} ${VERSION}

Read-only preflight for x402 v1 and v2 HTTP 402 responses and PayAI Bazaar listings.
Checks the PAYMENT-REQUIRED header and JSON body, validates extensions.bazaar and
outputSchema.input discovery, verifies Base USDC asset, network, and payTo integrity,
checks the https card buy_url fallback, applies a USDC spend cap, and flags stale
catalog quotes against the live 402 quote.

Usage:
  ${TOOL} check --url <url> [options]
  ${TOOL} check --fixture <path.json> [options]
  ${TOOL} --help
  ${TOOL} --version

Options:
  --url <url>            Probe a live endpoint with one unpaid request (https, or http on localhost).
  --fixture <path.json>  Saved response { "status": 402, "url": "...", "headers": {...}, "body": {...} } or a bare 402 JSON body.
  --catalog <path.json>  PayAI Bazaar catalog entry to compare against the live quote.
  --allow-payto <addr>   Pinned payTo address. Repeatable.
  --max-usdc <num>       Spend cap in whole USDC, for example 0.05.
  --method <GET|POST>    HTTP method for --url. Default GET.
  --timeout-ms <num>     Request timeout in milliseconds. Default 15000.
  --json                 Print the JSON result.

Exit codes:
  0  PASS: every applicable rule passed.
  1  FAIL: stale quote, invalid Bazaar schema, unsafe payTo, or another failed rule.
  2  Usage or runtime error.
`;

export function parseCli(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        url: { type: "string" },
        fixture: { type: "string" },
        catalog: { type: "string" },
        "allow-payto": { type: "string", multiple: true },
        "max-usdc": { type: "string" },
        method: { type: "string" },
        "timeout-ms": { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (e) {
    throw new UsageError(e.message);
  }
  return parsed;
}

export async function run(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  let jsonMode = argv.includes("--json");
  try {
    const { values, positionals } = parseCli(argv);
    jsonMode = Boolean(values.json);
    if (values.version) { io.out(VERSION + "\n"); return 0; }
    if (values.help || argv.length === 0) { io.out(HELP); return argv.length === 0 ? 2 : 0; }
    const cmd = positionals[0];
    if (cmd !== "check") throw new UsageError(cmd ? `unknown command: ${cmd}` : "missing command: check");
    if (positionals.length > 1) throw new UsageError(`unexpected argument: ${positionals[1]}`);
    if (Boolean(values.url) === Boolean(values.fixture)) throw new UsageError("provide exactly one of --url or --fixture");
    const method = (values.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") throw new UsageError("--method must be GET or POST");
    let timeoutMs = 15000;
    if (values["timeout-ms"] !== undefined) {
      timeoutMs = Number(values["timeout-ms"]);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new UsageError("--timeout-ms must be a positive number");
    }
    let maxUsdc = null;
    if (values["max-usdc"] !== undefined) {
      maxUsdc = usdcToAtomic(values["max-usdc"]);
      if (maxUsdc === null) throw new UsageError("--max-usdc must be a non-negative USDC decimal with at most 6 decimals");
    }
    const allowPayTo = values["allow-payto"] || [];
    for (const a of allowPayTo) if (!/^0x[0-9a-fA-F]{40}$/.test(a.trim())) throw new UsageError(`--allow-payto ${a} is not a 0x 40-hex address`);

    const catalog = values.catalog ? await loadCatalog(values.catalog) : null;
    let capture;
    let sourceKind;
    if (values.fixture) {
      capture = normalizeCapture(await loadFixture(values.fixture));
      sourceKind = "fixture";
    } else {
      capture = await fetchChallenge(values.url, { method, timeoutMs });
      sourceKind = "url";
    }
    const result = evaluate(capture, { catalog, allowPayTo, maxUsdc });
    result.source.kind = sourceKind;
    if (jsonMode) io.out(JSON.stringify(result, null, 2) + "\n");
    else io.out(formatText(result) + "\n");
    return result.exitCode;
  } catch (e) {
    if (e instanceof UsageError) {
      if (jsonMode) io.out(JSON.stringify({ tool: TOOL, version: VERSION, verdict: "ERROR", exitCode: 2, error: e.message }, null, 2) + "\n");
      else io.err(`${TOOL}: ${e.message}\nRun with --help for usage.\n`);
      return 2;
    }
    io.err(`${TOOL}: ${e && e.stack ? e.stack : e}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run(process.argv.slice(2));
} else if (process.argv[1]) {
  // Invoked through a symlinked bin; compare resolved paths.
  const { realpathSync } = await import("node:fs");
  try {
    if (import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await run(process.argv.slice(2));
  } catch { /* not the entrypoint */ }
}
