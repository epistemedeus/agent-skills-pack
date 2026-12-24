#!/usr/bin/env node
// agent-metrics-reader CLI. Zero dependencies, Node 22 built-ins only.
import { parseArgs } from "node:util";
import { VERSION, UsageError, loadServicesFile, pollAll, formatTable } from "./lib.mjs";

const HELP = `agent-metrics-reader ${VERSION}

Poll /api/metrics across one or more Railway or HTTP services and print an
external traffic vs internal QA summary table or JSON report.

Usage:
  agent-metrics-reader poll <url1> [url2 ...] [options]
  agent-metrics-reader poll --services <services.json> [options]
  agent-metrics-reader --help
  agent-metrics-reader --version

A base service URL gets /api/metrics appended; a URL that already ends in
/api/metrics is used as is.

Options:
  --services <file.json>  JSON array or { "services": [...] } of URLs or { "name", "url", "token" }
  --token <bearer>        Bearer token sent as Authorization header
  --timeout <ms>          Per-service timeout in milliseconds (default: 5000)
  --min-external <n>      Exit 1 when aggregate external requests are below n
  --json                  Print the structured JSON report
  -h, --help              Show help
  -v, --version           Show version

Exit codes:
  0  all services healthy and external traffic meets --min-external
  1  one or more services unreachable or failing, or external traffic below --min-external
  2  usage error
`;

function fail(message) {
  process.stderr.write(`agent-metrics-reader: ${message}\n`);
  process.exit(2);
}

function nonNegative(name, value, { integer = false } = {}) {
  if (value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || (integer && !Number.isInteger(n))) {
    throw new UsageError(`--${name} must be a non-negative ${integer ? "integer" : "number"}`);
  }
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
      services: { type: "string" },
      token: { type: "string" },
      timeout: { type: "string" },
      "min-external": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
} catch (err) {
  fail(err.message);
}

const v = parsed.values;
if (v.help || command === "help") {
  process.stdout.write(HELP);
  process.exit(0);
}
if (v.version || command === "version") {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}
if (command === null && parsed.positionals.length === 0 && !v.services) {
  process.stdout.write(HELP);
  process.exit(2);
}
if (command !== null && command !== "poll") fail(`unknown command: ${command}`);

try {
  const timeoutMs = nonNegative("timeout", v.timeout, { integer: true }) ?? 5000;
  if (timeoutMs === 0) throw new UsageError("--timeout must be greater than 0");
  const minExternal = nonNegative("min-external", v["min-external"]);
  const targets = parsed.positionals.map((url) => ({ name: null, url, token: null }));
  if (v.services) targets.push(...(await loadServicesFile(v.services)));
  const report = await pollAll(targets, { token: v.token ?? process.env.METRICS_TOKEN ?? null, timeoutMs, minExternal });
  process.stdout.write(v.json ? JSON.stringify(report, null, 2) + "\n" : formatTable(report));
  process.exit(report.ok ? 0 : 1);
} catch (err) {
  if (err instanceof UsageError) fail(err.message);
  throw err;
}
