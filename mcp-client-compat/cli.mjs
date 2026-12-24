#!/usr/bin/env node
import { parseArgs } from "node:util";
import { runCompat, formatText, toJson, parseClients, UsageError, VERSION } from "./lib.mjs";

const HELP = [
  "mcp-client-compat " + VERSION,
  "Checks an MCP server against Claude Connectors, ChatGPT Apps, Cursor, and Cline in one command.",
  "",
  "Usage:",
  "  mcp-client-compat check <url-or-fixture> [--clients claude,chatgpt,cursor,cline] [--timeout <ms>] [--json]",
  "  mcp-client-compat --help",
  "  mcp-client-compat --version",
  "",
  "Arguments:",
  "  <url-or-fixture>   Streamable HTTP MCP endpoint URL, or a JSON fixture with recorded responses or a url field",
  "",
  "Options:",
  "  --clients <list>   Comma-separated subset of claude, chatgpt, cursor, cline (default: all four)",
  "  --timeout <ms>     Per-request timeout in milliseconds (default 10000)",
  "  --json             Print the structured JSON report",
  "  -h, --help         Show this help",
  "  -v, --version      Print the version",
  "",
  "Exit codes:",
  "  0  Compatible across the selected clients",
  "  1  Compatibility blockers found",
  "  2  Usage or runtime error",
  "",
].join("\n");

const argv = process.argv.slice(2);

function usageError(message) {
  process.stderr.write("mcp-client-compat: " + message + "\nRun mcp-client-compat --help for usage.\n");
  process.exit(2);
}

let parsed;
try {
  parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      clients: { type: "string" },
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

let clients;
try {
  clients = parseClients(values.clients);
} catch (err) {
  usageError(err.message);
}
const timeoutMs = values.timeout === undefined ? undefined : Number(values.timeout);
if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) usageError("--timeout must be a positive number of milliseconds");

try {
  const report = await runCompat({ input, clients, timeoutMs });
  process.stdout.write((values.json ? JSON.stringify(toJson(report), null, 2) : formatText(report)) + "\n");
  process.exit(report.ok ? 0 : 1);
} catch (err) {
  if (err instanceof UsageError) usageError(err.message);
  process.stderr.write("mcp-client-compat: runtime error: " + (err?.message || err) + "\n");
  process.exit(2);
}
