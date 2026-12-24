#!/usr/bin/env node
// claude-connector-preflight CLI. Zero dependencies, Node 22 built-ins only.
import { parseArgs } from "node:util";
import { VERSION, TOOL, UsageError, runPreflight, formatText } from "./lib.mjs";

const HELP = [
  TOOL + " " + VERSION,
  "",
  "Preflight a Claude Connector in one command: OAuth 2.1 PRM, AS, and DCR discovery,",
  "the Streamable HTTP MCP lifecycle, and tool titles, annotations, and schemas.",
  "",
  "Usage:",
  "  " + TOOL + " check <url-or-fixture> [--token <bearer>] [--timeout <ms>] [--json]",
  "  " + TOOL + " --help",
  "  " + TOOL + " --version",
  "",
  "Arguments:",
  "  <url-or-fixture>    Streamable HTTP MCP endpoint URL, or a local JSON fixture file",
  "",
  "Flags:",
  "  --token <bearer>    Bearer access token used to run the lifecycle on a protected endpoint",
  "  --timeout <ms>      Per-request timeout in milliseconds (default 10000)",
  "  --json              Print the structured JSON readiness report",
  "  -h, --help          Show this help",
  "  -v, --version       Print the version",
  "",
  "Exit codes:",
  "  0  READY",
  "  1  BLOCKED",
  "  2  Usage or runtime error",
  "",
].join("\n");

const argv = process.argv.slice(2);

function usageError(message) {
  process.stderr.write(TOOL + ": " + message + "\nRun " + TOOL + " --help for usage.\n");
  process.exit(2);
}

let parsed;
try {
  parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      token: { type: "string" },
      timeout: { type: "string" },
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

const [command, input, ...extra] = positionals;
if (command !== "check") usageError(command ? "Unknown command '" + command + "'" : "Missing command 'check'");
if (!input) usageError("Missing <url-or-fixture> argument");
if (extra.length) usageError("Unexpected argument '" + extra[0] + "'");
if (values.token !== undefined && !values.token.trim()) usageError("--token needs a non-empty bearer token");

const timeoutMs = values.timeout === undefined ? undefined : Number(values.timeout);
if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) usageError("--timeout must be a positive number of milliseconds");

try {
  const report = await runPreflight({ input, token: values.token, timeoutMs });
  process.stdout.write((values.json ? JSON.stringify(report, null, 2) : formatText(report)) + "\n");
  process.exit(report.ok ? 0 : 1);
} catch (err) {
  if (err instanceof UsageError) usageError(err.message);
  process.stderr.write(TOOL + ": runtime error: " + (err?.message || err) + "\n");
  process.exit(2);
}
