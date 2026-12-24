#!/usr/bin/env node
// chatgpt-app-schema-lint CLI. Zero dependencies, Node 22 built-ins only.
import { parseArgs } from "node:util";
import { writeFile } from "node:fs/promises";
import {
  VERSION,
  DEFAULT_MAX_TOOL_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_TIMEOUT_MS,
  UsageError,
  runLint,
  runScaffold,
  formatLintText,
} from "./lib.mjs";

const HELP = [
  "chatgpt-app-schema-lint " + VERSION,
  "Validates ChatGPT Apps tool JSON schemas and builds or checks a 5 positive + 3 negative eval scaffold.",
  "",
  "Usage:",
  "  chatgpt-app-schema-lint lint <tools-json-or-mcp-url> [--max-tool-bytes <n>] [--max-total-bytes <n>] [--evals <evals.json>] [--timeout <ms>] [--json]",
  "  chatgpt-app-schema-lint scaffold <tools-json-or-mcp-url> [--out <evals.json>] [--timeout <ms>] [--json]",
  "  chatgpt-app-schema-lint --help",
  "  chatgpt-app-schema-lint --version",
  "",
  "Arguments:",
  "  <tools-json-or-mcp-url>  Local JSON file ({ tools: [...] }, [...], or a tools/list result), or a Streamable HTTP MCP URL",
  "",
  "Options:",
  "  --max-tool-bytes <n>     Per-tool serialized byte limit (default " + DEFAULT_MAX_TOOL_BYTES + ")",
  "  --max-total-bytes <n>    Total tools payload byte limit (default " + DEFAULT_MAX_TOTAL_BYTES + ")",
  "  --evals <evals.json>     Also check an eval suite for GPT-EVALS",
  "  --out <evals.json>       Write the scaffold to this file instead of stdout",
  "  --timeout <ms>           Per-request timeout for live MCP URLs (default " + DEFAULT_TIMEOUT_MS + ")",
  "  --json                   Print structured JSON",
  "  -h, --help               Show this help",
  "  -v, --version            Print the version",
  "",
  "Rules:",
  "  GPT-NAME, GPT-DESC, GPT-ROOT-OBJ, GPT-ADDL-PROPS, GPT-REQUIRED, GPT-BYTES, GPT-STEER, GPT-ANNOT, GPT-EVALS",
  "",
  "Exit codes:",
  "  0  PASS",
  "  1  Lint blockers found",
  "  2  Usage or runtime error",
  "",
].join("\n");

function usageError(message) {
  process.stderr.write("chatgpt-app-schema-lint: " + message + "\nRun chatgpt-app-schema-lint --help for usage.\n");
  process.exit(2);
}

function positiveInt(value, flag) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) usageError(flag + " must be a positive integer");
  return n;
}

const argv = process.argv.slice(2);
let parsed;
try {
  parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      "max-tool-bytes": { type: "string" },
      "max-total-bytes": { type: "string" },
      evals: { type: "string" },
      out: { type: "string" },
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

const [command, source, ...extra] = positionals;
if (!command) usageError("Missing command: lint or scaffold");
if (command !== "lint" && command !== "scaffold") usageError("Unknown command '" + command + "'");
if (!source) usageError("Missing <tools-json-or-mcp-url> argument");
if (extra.length) usageError("Unexpected argument '" + extra[0] + "'");
if (command === "lint" && values.out !== undefined) usageError("--out applies to scaffold only");
if (command === "scaffold" && (values.evals !== undefined || values["max-tool-bytes"] !== undefined || values["max-total-bytes"] !== undefined)) {
  usageError("--evals, --max-tool-bytes, and --max-total-bytes apply to lint only");
}

const opts = {
  maxToolBytes: positiveInt(values["max-tool-bytes"], "--max-tool-bytes"),
  maxTotalBytes: positiveInt(values["max-total-bytes"], "--max-total-bytes"),
  timeoutMs: positiveInt(values.timeout, "--timeout"),
  evalsPath: values.evals,
};

try {
  if (command === "lint") {
    const report = await runLint(source, opts);
    process.stdout.write(values.json ? JSON.stringify(report, null, 2) + "\n" : formatLintText(report));
    process.exit(report.exitCode);
  }
  const result = await runScaffold(source, opts);
  const text = JSON.stringify(result.suite, null, 2) + "\n";
  if (values.out) {
    await writeFile(values.out, text, "utf8");
    if (values.json) {
      process.stdout.write(JSON.stringify({ skill: "chatgpt-app-schema-lint", version: VERSION, command: "scaffold", source, out: values.out, toolCount: result.toolCount, selfCheck: result.selfCheck, suite: result.suite }, null, 2) + "\n");
    } else {
      process.stdout.write("Wrote " + result.suite.evals.length + " eval cases (" + result.selfCheck.counts.positive + " positive, " + result.selfCheck.counts.negative + " negative) to " + values.out + "\n");
    }
  } else {
    process.stdout.write(text);
  }
  process.exit(result.selfCheck.errors > 0 ? 1 : 0);
} catch (err) {
  if (err instanceof UsageError) usageError(err.message);
  if (values.out && err?.code) usageError("Cannot write " + values.out + ": " + err.code);
  usageError(String(err?.message || err));
}
