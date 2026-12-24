#!/usr/bin/env node
import { parseArgs } from "node:util";
import { runCheck, formatText, UsageError, VERSION, DEFAULT_MAX_AGE_HOURS, DEFAULT_TIMEOUT_MS } from "./lib.mjs";

const HELP = [
  "mcp-badge-checker " + VERSION,
  "Verify live StoreGate status badges and flag stale, broken, or failing MCP endpoints referenced in READMEs.",
  "",
  "Usage:",
  "  mcp-badge-checker check <readme-path-or-url> [--max-age-hours <num>] [--timeout <ms>] [--probe-endpoints] [--json]",
  "  mcp-badge-checker --help",
  "  mcp-badge-checker --version",
  "",
  "Arguments:",
  "  <readme-path-or-url>    Local Markdown file or http(s) URL of a README",
  "",
  "Options:",
  "  --max-age-hours <num>   Maximum badge age in hours before BADGE-STALE (default " + DEFAULT_MAX_AGE_HOURS + ")",
  "  --timeout <ms>          Per-request timeout in milliseconds (default " + DEFAULT_TIMEOUT_MS + ")",
  "  --probe-endpoints       Probe every MCP endpoint URL referenced in the README",
  "  --json                  Print the structured JSON report",
  "  -h, --help              Show this help",
  "  -v, --version           Print the version",
  "",
  "Badges that carry a target= or url= query parameter always have that MCP endpoint probed.",
  "",
  "Exit codes:",
  "  0  All badges and endpoints healthy",
  "  1  Stale, failing, or broken badge or endpoint found",
  "  2  Usage or runtime error",
  "",
].join("\n");

const argv = process.argv.slice(2);

function usageError(message) {
  process.stderr.write("mcp-badge-checker: " + message + "\nRun mcp-badge-checker --help for usage.\n");
  process.exit(2);
}

let parsed;
try {
  parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      "max-age-hours": { type: "string" },
      timeout: { type: "string" },
      "probe-endpoints": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });
} catch (err) {
  usageError(err.message);
}

const { values, positionals } = parsed;
if (values.help) {
  process.stdout.write(HELP);
  process.exit(0);
}
if (values.version) {
  process.stdout.write(VERSION + "\n");
  process.exit(0);
}
if (argv.length === 0) usageError("Missing command 'check'");

const [command, input, ...extra] = positionals;
if (command !== "check") usageError("Unknown command '" + command + "'");
if (!input) usageError("Missing <readme-path-or-url> argument");
if (extra.length) usageError("Unexpected argument '" + extra[0] + "'");

const maxAgeHours = values["max-age-hours"] === undefined ? DEFAULT_MAX_AGE_HOURS : Number(values["max-age-hours"]);
if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0) usageError("--max-age-hours must be a positive number");
const timeoutMs = values.timeout === undefined ? DEFAULT_TIMEOUT_MS : Number(values.timeout);
if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) usageError("--timeout must be a positive number of milliseconds");

try {
  const report = await runCheck({ input, maxAgeHours, timeoutMs, probeEndpoints: values["probe-endpoints"] });
  process.stdout.write((values.json ? JSON.stringify(report, null, 2) : formatText(report)) + "\n");
  process.exit(report.exitCode);
} catch (err) {
  if (err instanceof UsageError) usageError(err.message);
  process.stderr.write("mcp-badge-checker: runtime error: " + (err?.message || err) + "\n");
  process.exit(2);
}
