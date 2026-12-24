#!/usr/bin/env node
// mcp-traffic-funnel CLI. Zero dependencies, Node 22 built-ins only.
import { parseArgs } from "node:util";
import { VERSION, UsageError, buildReport, formatTable, formatMarkdown } from "./lib.mjs";

const HELP = "mcp-traffic-funnel " + VERSION + "\n" +
"Poll /api/metrics endpoints or local JSON snapshots and print an agentic conversion funnel\n" +
"(discovery -> initialize -> tools_list -> tools_call -> paid_402_challenges -> settled_payments)\n" +
"with step-to-step conversion rates, external vs qa_excluded traffic, and a revenue ledger\n" +
"that lists each currency on its own row.\n\n" +
"Usage:\n" +
"  mcp-traffic-funnel report <url-or-file...> [--format table|markdown|json] [--min-external <n>] [--timeout <ms>]\n" +
"  mcp-traffic-funnel <url-or-file...> [options]\n" +
"  mcp-traffic-funnel --help\n" +
"  mcp-traffic-funnel --version\n\n" +
"Options:\n" +
"  --format <fmt>        table (default), markdown, or json\n" +
"  --json                same as --format json\n" +
"  --min-external <n>    exit 1 when aggregate external traffic is below n\n" +
"  --timeout <ms>        per-request timeout, default 10000\n" +
"  -h, --help            show this help\n" +
"  -v, --version         print the version\n\n" +
"A base service URL gets /api/metrics appended. Live reads send the X-Pilot-QA: 1 header.\n\n" +
"Exit codes:\n" +
"  0  report built, every source read, threshold met\n" +
"  1  threshold not met, or a source answered with an HTTP error or invalid JSON\n" +
"  2  usage error, missing snapshot file, or unreachable source\n";

function fail(msg) {
  process.stderr.write("mcp-traffic-funnel: " + msg + "\nRun mcp-traffic-funnel --help for usage.\n");
  process.exit(2);
}

function parseNum(name, value, integer) {
  if (value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || (integer && !Number.isInteger(n))) fail("--" + name + " must be a non-negative " + (integer ? "integer" : "number"));
  return n;
}

const argv = process.argv.slice(2);
let parsed;
try {
  parsed = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    options: {
      format: { type: "string" },
      json: { type: "boolean" },
      "min-external": { type: "string" },
      timeout: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
} catch (err) {
  fail(err.message);
}

const v = parsed.values;
const pos = parsed.positionals;
if (v.help || pos[0] === "help") {
  process.stdout.write(HELP);
  process.exit(0);
}
if (v.version || pos[0] === "version") {
  process.stdout.write(VERSION + "\n");
  process.exit(0);
}
const sources = pos[0] === "report" ? pos.slice(1) : pos;
if (pos.length && pos[0] !== "report" && !/[\\/.]|:/.test(pos[0]) && !/^(localhost)/.test(pos[0])) fail("unknown command: " + pos[0]);
if (sources.length === 0) {
  process.stderr.write(HELP);
  process.exit(2);
}

const format = v.json ? "json" : (v.format ?? "table");
if (!["table", "markdown", "json"].includes(format)) fail("--format must be table, markdown, or json");

try {
  const timeoutMs = parseNum("timeout", v.timeout, true) ?? 10000;
  if (timeoutMs === 0) fail("--timeout must be greater than 0");
  const minExternal = parseNum("min-external", v["min-external"], false);
  const report = await buildReport(sources, { timeoutMs, minExternal });
  const text = format === "json" ? JSON.stringify(report, null, 2) + "\n" : format === "markdown" ? formatMarkdown(report) : formatTable(report);
  process.stdout.write(text);
  process.exit(report.exit_code);
} catch (err) {
  if (err instanceof UsageError) fail(err.message);
  process.stderr.write("mcp-traffic-funnel: " + (err?.message || err) + "\n");
  process.exit(2);
}
