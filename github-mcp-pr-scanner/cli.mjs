#!/usr/bin/env node
// github-mcp-pr-scanner CLI. Zero dependencies, Node 22 built-ins only.
import { parseArgs } from "node:util";
import { VERSION, RULES, UsageError, scanPath, exitCodeFor, formatText, formatMarkdown, formatJson } from "./lib.mjs";

const HELP = [
  "github-mcp-pr-scanner " + VERSION,
  "Static scanner for MCP tool registrations in TypeScript, JavaScript, and Python sources.",
  "",
  "Usage:",
  "  github-mcp-pr-scanner scan <dir-or-file> [--format text|markdown|json] [--ignore <comma-dirs>] [--fail-on-empty]",
  "  github-mcp-pr-scanner --help",
  "  github-mcp-pr-scanner --version",
  "",
  "Flags:",
  "  --format <fmt>      text (default), markdown (paste-ready PR review comment), or json",
  "  --ignore <dirs>     comma separated directory names to skip in addition to the defaults",
  "  --fail-on-empty     exit 1 when no MCP tool registrations are found",
  "",
  "Rules:",
  ...Object.entries(RULES).map(([id, text]) => "  " + id + "   " + text),
  "",
  "Exit codes:",
  "  0  CLEAN",
  "  1  findings, or no tools found with --fail-on-empty",
  "  2  usage or runtime error",
  "",
].join("\n");

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        format: { type: "string" },
        ignore: { type: "string" },
        "fail-on-empty": { type: "boolean" },
      },
    });
  } catch (e) {
    throw new UsageError(e.message);
  }
  const { values, positionals } = parsed;
  if (values.help) { process.stdout.write(HELP); return 0; }
  if (values.version) { process.stdout.write(VERSION + "\n"); return 0; }
  if (positionals[0] !== "scan") throw new UsageError(positionals.length ? "Unknown command: " + positionals[0] : "Missing command. Use: scan <dir-or-file>");
  if (positionals.length < 2) throw new UsageError("Missing path. Use: scan <dir-or-file>");
  if (positionals.length > 2) throw new UsageError("Unexpected extra argument: " + positionals[2]);
  const format = values.format ?? "text";
  if (!["text", "markdown", "json"].includes(format)) throw new UsageError("Unknown format: " + format + " (use text, markdown, or json)");
  const ignore = values.ignore ? values.ignore.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const report = await scanPath(positionals[1], { ignore, failOnEmpty: !!values["fail-on-empty"] });
  const out = format === "json" ? formatJson(report) : format === "markdown" ? formatMarkdown(report) : formatText(report);
  process.stdout.write(out);
  return exitCodeFor(report);
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e) => {
    process.stderr.write("github-mcp-pr-scanner: " + (e && e.message ? e.message : String(e)) + "\n");
    process.exitCode = 2;
  },
);
