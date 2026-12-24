#!/usr/bin/env node
// x402-bazaar-audit CLI. Read-only: sends unpaid requests or reads a fixture.

import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import {
  VERSION, TOOL, RULES, UsageError, evaluate, buildReport, formatText, fetchChallenge,
  readJsonSource, normalizeCapture, catalogEntries, entryResource, usdcToAtomic,
} from "./lib.mjs";

export const HELP = TOOL + " " + VERSION + `

Read-only audit of a live x402 HTTP 402 endpoint against its PayAI Bazaar catalog entry.
Sends one unpaid request per endpoint, or reads a saved fixture, decodes the x402 v2
PAYMENT-REQUIRED header and the v1 JSON body, validates extensions.bazaar and
outputSchema.input, and compares catalog price, payTo, network, and asset with the live quote.

Usage:
  ` + TOOL + ` audit [--url <endpoint>] [--catalog <file-or-url>] [--fixture <file.json>] [options]
  ` + TOOL + ` --help
  ` + TOOL + ` --version

Options:
  --url <endpoint>        Probe one live endpoint with one unpaid request.
  --catalog <file-or-url> PayAI Bazaar catalog entry, or a list (array, items[], resources[]).
                          A list audits every entry against its own resource URL (batch mode).
  --fixture <file.json>   Saved response { "status": 402, "url": "...", "headers": {...}, "body": {...} } or a bare 402 JSON body.
  --method <GET|POST>     HTTP method for live probes. Default GET.
  --allow-payto <addr>    Pinned payTo address. Repeatable.
  --max-usdc <num>        Cap in whole USDC, for example 0.05.
  --timeout <ms>          Request timeout in milliseconds. Default 15000.
  --json                  Print the JSON report.

Rules:
` + RULES.map(([id, d]) => "  " + id.padEnd(14) + d).join("\n") + `

Exit codes:
  0  PASS: every applicable rule passed for every endpoint.
  1  Audit failure: drift, payTo swap, invalid Bazaar schema, or another failed rule.
  2  Usage or runtime error.
`;

export function parseCli(argv) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        url: { type: "string" },
        catalog: { type: "string" },
        fixture: { type: "string" },
        method: { type: "string" },
        "allow-payto": { type: "string", multiple: true },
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
}

export async function run(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  let jsonMode = argv.includes("--json");
  try {
    const { values, positionals } = parseCli(argv);
    jsonMode = Boolean(values.json);
    if (values.version) { io.out(VERSION + "\n"); return 0; }
    if (values.help) { io.out(HELP); return 0; }
    if (argv.length === 0) { io.out(HELP); return 2; }
    const cmd = positionals[0];
    if (cmd !== "audit") throw new UsageError(cmd ? "unknown command: " + cmd : "missing command: audit");
    if (positionals.length > 1) throw new UsageError("unexpected argument: " + positionals[1]);

    const method = (values.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") throw new UsageError("--method must be GET or POST");
    let timeoutMs = 15000;
    if (values.timeout !== undefined) {
      timeoutMs = Number(values.timeout);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new UsageError("--timeout must be a positive number of milliseconds");
    }
    let maxUsdc = null;
    if (values["max-usdc"] !== undefined) {
      maxUsdc = usdcToAtomic(values["max-usdc"]);
      if (maxUsdc === null) throw new UsageError("--max-usdc must be a non-negative USDC decimal with at most 6 decimals");
    }
    const allowPayTo = values["allow-payto"] || [];
    for (const a of allowPayTo) if (!/^0x[0-9a-fA-F]{40}$/.test(a.trim())) throw new UsageError("--allow-payto " + a + " is not a 0x 40-hex address");
    if (!values.url && !values.fixture && !values.catalog) throw new UsageError("provide --url, --fixture, or a --catalog list");
    if (values.url && values.fixture) throw new UsageError("provide --url or --fixture, not both");

    const catalog = values.catalog ? await readJsonSource(values.catalog, "catalog") : null;
    const { entries, batch } = catalogEntries(catalog);
    if (catalog && entries.length === 0) throw new UsageError("catalog list is empty");
    const opts = { allowPayTo, maxUsdc };

    let report;
    if (batch && !values.url && !values.fixture) {
      const results = [];
      for (const entry of entries) {
        const resource = entryResource(entry);
        if (!resource) { results.push({ resource: null, status: null, verdict: "ERROR", error: "catalog entry has no resource URL", failedRules: [], rules: [] }); continue; }
        try {
          const capture = await fetchChallenge(resource, { method, timeoutMs });
          results.push(evaluate(capture, { ...opts, catalog: entry }));
        } catch (e) {
          if (!(e instanceof UsageError)) throw e;
          results.push({ resource, status: null, verdict: "ERROR", error: e.message, failedRules: [], rules: [] });
        }
      }
      report = buildReport({ mode: "batch", source: values.catalog, results });
    } else {
      let entry = null;
      if (catalog) {
        if (!batch) entry = entries[0];
        else {
          const target = values.url;
          entry = target ? entries.find((e) => entryResource(e) === target) : null;
          if (!entry && values.fixture) {
            const fx = normalizeCapture(await readJsonSource(values.fixture, "fixture"));
            entry = fx.url ? entries.find((e) => entryResource(e) === fx.url) : null;
            if (!entry && entries.length === 1) entry = entries[0];
          }
          if (!entry) throw new UsageError("catalog list has " + entries.length + " entries; run without --url to audit all of them, or pass the --url of one entry");
        }
      }
      let capture;
      if (values.fixture) capture = normalizeCapture(await readJsonSource(values.fixture, "fixture"));
      else {
        const target = values.url || entryResource(entry);
        if (!target) throw new UsageError("provide --url or --fixture, or a catalog entry with a resource URL");
        capture = await fetchChallenge(target, { method, timeoutMs });
      }
      const result = evaluate(capture, { ...opts, catalog: entry });
      report = buildReport({ mode: "single", source: values.fixture ? "fixture:" + values.fixture : capture.url, results: [result] });
    }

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
    const { realpathSync } = await import("node:fs");
    try { isMain = import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { /* not the entrypoint */ }
  }
  if (isMain) process.exitCode = await run(process.argv.slice(2));
}
