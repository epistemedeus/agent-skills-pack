#!/usr/bin/env node
// a2a-agent-card-validator CLI. Node 22 built-ins only. Read-only.

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { VERSION, TOOL, UsageError, validateTarget, formatText } from "./lib.mjs";

const HELP = `${TOOL} ${VERSION}

Validates an A2A v0.3 Agent Card against the A2A protocol specification.
Reads /.well-known/agent-card.json from a domain, an explicit card URL, or a
local JSON file, then checks required fields, protocolVersion, HTTPS URLs,
capabilities, input and output modes, provider, securitySchemes and security
consistency, skill structure (id, name, description, tags, examples), and copy
hygiene. Prints a 0 to 100 score, pass/warn/fail findings, and a PASS or FAIL verdict.

Usage:
  ${TOOL} <url-or-file> [--strict] [--timeout <ms>] [--json]
  ${TOOL} --help
  ${TOOL} --version

Arguments:
  <url-or-file>     Domain (https://agent.example.com), card URL, or local JSON file

Options:
  --strict          Treat every warning as a failure
  --timeout <ms>    Request timeout in milliseconds, default 15000
  --json            Print the JSON report
  --help            Show this help
  --version         Print the version

Exit codes:
  0  PASS: no failing finding
  1  FAIL: at least one failing finding (or a warning with --strict)
  2  Usage error
`;

export async function run(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  const jsonMode = argv.includes("--json");
  try {
    const flags = new Set();
    const positional = [];
    let timeoutMs = 15000;
    for (let i = 0; i < argv.length; i++) {
      let a = argv[i];
      if (["--help", "-h", "--version", "-v", "--json", "--strict"].includes(a)) { flags.add(a); continue; }
      let inline;
      const eq = a.indexOf("=");
      if (a.startsWith("--") && eq > 0) { inline = a.slice(eq + 1); a = a.slice(0, eq); }
      if (a === "--timeout") {
        const v = inline !== undefined ? inline : argv[++i];
        if (v === undefined || v.startsWith("--")) throw new UsageError("--timeout needs a value");
        timeoutMs = Number(v);
        if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new UsageError("--timeout must be a positive integer in milliseconds");
        continue;
      }
      if (a.startsWith("-")) throw new UsageError("unknown flag " + a);
      positional.push(a);
    }
    if (flags.has("--help") || flags.has("-h")) { io.out(HELP); return 0; }
    if (flags.has("--version") || flags.has("-v")) { io.out(VERSION + "\n"); return 0; }
    if (positional.length === 0) throw new UsageError("provide a domain, card URL, or JSON file");
    if (positional.length > 1) throw new UsageError("provide exactly one target, got " + positional.length);
    const report = await validateTarget(positional[0], { timeoutMs, strict: flags.has("--strict") });
    io.out((jsonMode ? JSON.stringify(report, null, 2) : formatText(report)) + "\n");
    return report.exitCode;
  } catch (e) {
    if (e instanceof UsageError) {
      if (jsonMode) io.out(JSON.stringify({ tool: TOOL, version: VERSION, verdict: "ERROR", exitCode: 2, error: e.message }, null, 2) + "\n");
      else io.err(TOOL + ": " + e.message + "\nRun with --help for usage.\n");
      return 2;
    }
    io.err(TOOL + ": " + (e && e.stack ? e.stack : e) + "\n");
    return 2;
  }
}

if (process.argv[1]) {
  let isMain = import.meta.url === pathToFileURL(process.argv[1]).href;
  if (!isMain) {
    try { isMain = import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { /* not the entrypoint */ }
  }
  if (isMain) process.exitCode = await run(process.argv.slice(2));
}
