#!/usr/bin/env node
// harbor-task-lint CLI
import { lintTask, UsageError, VERSION } from "./lib.mjs";

const HELP = `harbor-task-lint ${VERSION}

Validate a Harbor 1.4 task directory before HUD DataVendor submission.

Usage:
  harbor-task-lint check <task-dir> [--json]
  harbor-task-lint <task-dir> [--json]
  harbor-task-lint --help
  harbor-task-lint --version

Flags:
  --json       Print the full JSON report
  -h, --help   Show this help
  -v, --version  Print the version

Rules:
  HARBOR-TOML      task.toml parses, schema_version 1.4, metadata, verifier, agent, environment
  HARBOR-INST      instruction.md present, substantive, free of solution and verifier paths
  HARBOR-ENV       environment/Dockerfile present, valid FROM, no tests or solution copied in
  HARBOR-SOLVE     solution/solve.sh present, runnable, non-empty, not a placeholder stub
  HARBOR-TEST      tests/test.sh present, runnable, writes /logs/verifier/reward.txt, isolated from solution/
  HARBOR-ANTIHACK  verifier isolation, reward tied to assertions, file permissions, leaked answers

Exit codes:
  0  READY: no lint blockers
  1  BLOCKED: one or more lint blockers found
  2  Usage or runtime error
`;

function main(argv) {
  const args = [...argv];
  if (args.includes("-h") || args.includes("--help")) { process.stdout.write(HELP); return 0; }
  if (args.includes("-v") || args.includes("--version")) { process.stdout.write(VERSION + "\n"); return 0; }
  const json = args.includes("--json");
  const rest = args.filter((a) => a !== "--json");
  if (rest[0] === "check") rest.shift();
  const unknown = rest.find((a) => a.startsWith("-"));
  if (unknown) { process.stderr.write("unknown option: " + unknown + "\n\n" + HELP); return 2; }
  if (rest.length !== 1) { process.stderr.write("expected exactly one task directory\n\n" + HELP); return 2; }
  let report;
  try { report = lintTask(rest[0]); }
  catch (e) {
    if (e instanceof UsageError) {
      if (json) process.stdout.write(JSON.stringify({ tool: "harbor-task-lint", version: VERSION, ok: false, verdict: "ERROR", error: e.message }, null, 2) + "\n");
      else process.stderr.write("error: " + e.message + "\n");
      return 2;
    }
    throw e;
  }
  if (json) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  else {
    const lines = ["harbor-task-lint " + report.verdict + "  " + report.taskDir];
    for (const [rule, r] of Object.entries(report.rules)) lines.push("  " + r.status.toUpperCase().padEnd(4) + "  " + rule + (r.errors || r.warnings ? "  (" + r.errors + " errors, " + r.warnings + " warnings)" : ""));
    for (const f of report.findings) lines.push("  " + f.severity.toUpperCase() + " " + f.rule + " " + f.code + (f.file ? " " + f.file + (f.line ? ":" + f.line : "") : "") + ": " + f.message);
    lines.push("  " + report.summary.errors + " errors, " + report.summary.warnings + " warnings");
    process.stdout.write(lines.join("\n") + "\n");
  }
  return report.ok ? 0 : 1;
}

try { process.exitCode = main(process.argv.slice(2)); }
catch (e) { process.stderr.write("error: " + (e && e.message ? e.message : String(e)) + "\n"); process.exitCode = 2; }
