#!/usr/bin/env node
// a2a-agent-card-lint CLI. Read-only: lints a local agent card file or fetches one over HTTP with X-Pilot-QA: 1.

import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";
import { TOOL, VERSION, RULES, UsageError, RuntimeError, loadCard, lintCard, buildReport, formatText } from "./lib.mjs";

export const HELP = TOOL + " " + VERSION + `

Lint an A2A v0.3 Agent Card from a local JSON file, a card URL, or an origin.
An origin such as https://agent.example.com resolves to https://agent.example.com/.well-known/agent-card.json.
HTTP fetches send the X-Pilot-QA: 1 header.

Usage:
  ${TOOL} lint <file-or-url> [--timeout <ms>] [--json]
  ${TOOL} --help
  ${TOOL} --version

Options:
  --timeout <ms>   HTTP timeout in milliseconds. Default 15000.
  --json           Print the JSON report.

Rules:
` + RULES.map(([id, d]) => "  " + id.padEnd(12) + d).join("\n") + `

Exit codes:
  0  PASS: every rule passed.
  1  Lint blockers: one or more rules failed.
  2  Usage or runtime error, such as a bad flag, unreadable file, invalid JSON, or unreachable URL.
`;

export function parseCli(argv) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        timeout: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (e) {
    throw new UsageError(e.message);
  }
}

export async function run(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  let jsonMode = argv.includes("--json");
  const fail = (msg, code) => {
    if (jsonMode) io.out(JSON.stringify({ tool: TOOL, version: VERSION, verdict: "ERROR", exitCode: code, error: msg }, null, 2) + "\n");
    else io.err(TOOL + ": " + msg + "\n");
    return code;
  };
  try {
    const { values, positionals } = parseCli(argv);
    jsonMode = Boolean(values.json);
    if (values.version) { io.out(VERSION + "\n"); return 0; }
    if (values.help) { io.out(HELP); return 0; }
    if (argv.length === 0) { io.out(HELP); return 2; }
    let target;
    if (positionals[0] === "lint") {
      if (positionals.length < 2) throw new UsageError("missing target: " + TOOL + " lint <file-or-url>");
      if (positionals.length > 2) throw new UsageError("unexpected argument: " + positionals[2]);
      target = positionals[1];
    } else if (positionals.length === 1 && !positionals[0].startsWith("-")) {
      target = positionals[0];
    } else {
      throw new UsageError(positionals[0] ? "unknown command: " + positionals[0] : "missing command: lint <file-or-url>");
    }
    let timeoutMs = 15000;
    if (values.timeout !== undefined) {
      timeoutMs = Number(values.timeout);
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new UsageError("--timeout must be a positive integer in milliseconds");
    }
    const loaded = await loadCard(target, { timeoutMs });
    loaded.input = target;
    const rep = buildReport(loaded, lintCard(loaded.card));
    io.out(jsonMode ? JSON.stringify(rep, null, 2) + "\n" : formatText(rep));
    return rep.exitCode;
  } catch (e) {
    if (e instanceof UsageError || e instanceof RuntimeError) return fail(e.message, 2);
    return fail("unexpected error: " + (e && e.message ? e.message : String(e)), 2);
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return import.meta.url === pathToFileURL(process.argv[1]).href; }
}
if (isMain()) {
  run(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
