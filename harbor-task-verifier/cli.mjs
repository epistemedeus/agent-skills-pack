#!/usr/bin/env node
import { verifyTask, formatReport, VERSION, TOOL } from "./lib.mjs";

const HELP = TOOL + " " + VERSION + `

Strict verifier for Harbor 1.4 benchmark tasks and anti-reward-hacking verifier scripts.
Inspects task.toml, instruction.md, environment/Dockerfile, solution/solve.sh, and tests/,
then prints a 0-100 score, pass/warn/fail findings, and a PASS or FAIL verdict.

Usage:
  harbor-task-verifier <task-dir> [--strict] [--json] [--help] [--version]

Options:
  --strict     Treat warnings as failures
  --json       Print the JSON report
  --help       Show this help
  --version    Print the version

Exit codes:
  0  PASS
  1  FAIL
  2  Usage error
`;

function usageError(msg, json) {
  if (json) process.stdout.write(JSON.stringify({ tool: TOOL, version: VERSION, verdict: "ERROR", exitCode: 2, error: msg }) + "\n");
  else process.stderr.write(TOOL + ": " + msg + "\nRun with --help for usage.\n");
  return 2;
}

async function main(argv) {
  const json = argv.includes("--json");
  if (argv.includes("--help") || argv.includes("-h")) { process.stdout.write(HELP); return 0; }
  if (argv.includes("--version") || argv.includes("-v")) { process.stdout.write(VERSION + "\n"); return 0; }
  const positional = [];
  let strict = false;
  for (const a of argv) {
    if (a === "--json") continue;
    if (a === "--strict") { strict = true; continue; }
    if (a.startsWith("-")) return usageError("Unknown option " + a, json);
    positional.push(a);
  }
  if (positional.length === 0) return usageError("Missing <task-dir>", json);
  if (positional.length > 1) return usageError("Expected one <task-dir>, got " + positional.length, json);
  const report = await verifyTask(positional[0], { strict });
  process.stdout.write(json ? JSON.stringify(report, null, 2) + "\n" : formatReport(report));
  return report.exitCode;
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
  process.stderr.write(TOOL + ": " + (e && e.message ? e.message : String(e)) + "\n");
  process.exitCode = 1;
});
