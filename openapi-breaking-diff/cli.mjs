#!/usr/bin/env node
import { parseArgs } from "node:util";
import { diffFiles, formatText, UsageError, VERSION } from "./lib.mjs";

const HELP = [
  "openapi-breaking-diff " + VERSION,
  "Fast semantic breaking-change detector for OpenAPI 3.x specs (JSON and YAML).",
  "",
  "Usage:",
  "  openapi-breaking-diff diff <base-spec> <head-spec> [--json] [--fail-on-warn]",
  "  openapi-breaking-diff --help",
  "  openapi-breaking-diff --version",
  "",
  "Arguments:",
  "  <base-spec>        OpenAPI 3.x document before the change (.json, .yaml, .yml)",
  "  <head-spec>        OpenAPI 3.x document after the change (.json, .yaml, .yml)",
  "",
  "Options:",
  "  --json             Print the structured JSON report",
  "  --fail-on-warn     Exit 1 when warnings exist and no breaking change was found",
  "  -h, --help         Show this help",
  "  -v, --version      Print the version",
  "",
  "Exit codes:",
  "  0  No breaking changes",
  "  1  Breaking changes detected (or warnings with --fail-on-warn)",
  "  2  Usage or parse error",
  "",
].join("\n");

function usageError(message) {
  process.stderr.write("openapi-breaking-diff: " + message + "\nRun openapi-breaking-diff --help for usage.\n");
  process.exit(2);
}

const argv = process.argv.slice(2);

let parsed;
try {
  parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean", default: false },
      "fail-on-warn": { type: "boolean", default: false },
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
if (positionals.length === 0) usageError("missing command");
if (positionals[0] !== "diff") usageError("unknown command: " + positionals[0]);
if (positionals.length < 3) usageError("diff needs <base-spec> and <head-spec>");
if (positionals.length > 3) usageError("unexpected argument: " + positionals[3]);

try {
  const report = await diffFiles(positionals[1], positionals[2], { failOnWarn: values["fail-on-warn"] });
  process.stdout.write(values.json ? JSON.stringify(report, null, 2) + "\n" : formatText(report));
  process.exit(report.ok ? 0 : 1);
} catch (err) {
  if (err instanceof UsageError) usageError(err.message);
  usageError("unexpected error: " + (err && err.message ? err.message : String(err)));
}
