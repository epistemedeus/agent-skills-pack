#!/usr/bin/env node
import { parseArgs } from "node:util";
import { runGate, formatText, toJson, UsageError, VERSION, TARGETS } from "./lib.mjs";

const HELP = [
  "mcp-store-gate " + VERSION,
  "Pre-submission gate for MCP servers targeting the Claude Connectors Directory,",
  "ChatGPT Apps / MCP Store, and the Official MCP Registry (server.json).",
  "",
  "Usage:",
  "  mcp-store-gate check <url-or-fixture> [--target all|claude|chatgpt|registry] [--manifest <path>] [--json] [--timeout <ms>]",
  "  mcp-store-gate --help",
  "  mcp-store-gate --version",
  "",
  "Arguments:",
  "  <url-or-fixture>        MCP endpoint URL (https://...), a fixture JSON with a url field, or a server.json path",
  "",
  "Options:",
  "  --target <name>         all (default), claude, chatgpt, or registry",
  "  --manifest <path>       server.json or listing manifest to validate alongside the endpoint",
  "  --json                  Print the structured JSON report",
  "  --timeout <ms>          Per-request timeout in milliseconds (default 10000)",
  "  --latency-budget <ms>   ChatGPT latency budget in milliseconds (default 5000)",
  "  -h, --help              Show this help",
  "  -v, --version           Print the version",
  "",
  "Exit codes:",
  "  0  All checks passed",
  "  1  One or more checks failed",
  "  2  Usage or runtime error",
  "",
].join("\n");

const argv = process.argv.slice(2);

function usageError(message) {
  process.stderr.write("mcp-store-gate: " + message + "\nRun mcp-store-gate --help for usage.\n");
  process.exit(2);
}

let parsed;
try {
  parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      target: { type: "string", default: "all" },
      manifest: { type: "string" },
      json: { type: "boolean", default: false },
      timeout: { type: "string" },
      "latency-budget": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });
} catch (err) {
  usageError(err.message);
}

const { values, positionals } = parsed;
if (values.help || argv.length === 0) {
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
if (!TARGETS.includes(values.target)) usageError("Unknown target '" + values.target + "'. Use one of: " + TARGETS.join(", "));

const timeoutMs = values.timeout === undefined ? undefined : Number(values.timeout);
if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) usageError("--timeout must be a positive number of milliseconds");
const latencyBudgetMs = values["latency-budget"] === undefined ? undefined : Number(values["latency-budget"]);
if (latencyBudgetMs !== undefined && (!Number.isFinite(latencyBudgetMs) || latencyBudgetMs <= 0)) usageError("--latency-budget must be a positive number of milliseconds");

try {
  const report = await runGate({ input, target: values.target, manifest: values.manifest, timeoutMs, latencyBudgetMs });
  process.stdout.write((values.json ? JSON.stringify(toJson(report), null, 2) : formatText(report)) + "\n");
  process.exit(report.ok ? 0 : 1);
} catch (err) {
  if (err instanceof UsageError) usageError(err.message);
  process.stderr.write("mcp-store-gate: runtime error: " + (err?.message || err) + "\n");
  process.exit(2);
}
