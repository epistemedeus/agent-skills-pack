#!/usr/bin/env node
// llms-txt-geo-audit CLI. Read-only GEO audit of /llms.txt, /robots.txt, /sitemap.xml, and homepage JSON-LD.

import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { TOOL, VERSION, RULES, DEFAULT_BOTS, UsageError, audit, formatText, parseBots } from "./lib.mjs";

export const HELP = TOOL + " " + VERSION + `

Audits a domain or a local fixture directory for AI search and GEO readiness.
Checks /llms.txt, /robots.txt AI crawler access, /sitemap.xml, and homepage JSON-LD,
then prints a GEO score from 0 to 100 with a PASS or FAIL verdict.
Live requests are read-only GET requests that carry the X-Pilot-QA: 1 header.

Usage:
  ${TOOL} audit <origin-or-fixture-dir> [--bots <comma-list>] [--timeout <ms>] [--json]
  ${TOOL} --help
  ${TOOL} --version

Arguments:
  <origin-or-fixture-dir>   https://example.com (bare domains use https), or a directory
                            holding llms.txt, robots.txt, sitemap.xml, and index.html.

Options:
  --bots <comma-list>       AI crawlers to check in robots.txt. Default: ${DEFAULT_BOTS.join(",")}
  --timeout <ms>            Per-request timeout in milliseconds. Default 15000.
  --json                    Print the JSON report.
  -h, --help                Show this help.
  -v, --version             Show the version.

Rules (weight):
` + RULES.map(([id, d, w]) => "  " + id.padEnd(17) + d + " (" + w + ")").join("\n") + `

Exit codes:
  0  PASS: every GEO check passed.
  1  GEO audit blockers: one or more checks failed.
  2  Usage or runtime error.
`;

export async function main(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        bots: { type: "string" },
        timeout: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (e) {
    return usageError(e.message, argv.includes("--json"), io);
  }
  const { values, positionals } = parsed;
  if (values.help) { io.out(HELP); return 0; }
  if (values.version) { io.out(VERSION + "\n"); return 0; }
  const json = Boolean(values.json);
  try {
    if (positionals[0] !== "audit") throw new UsageError(positionals.length ? "unknown command: " + positionals[0] : "missing command: use audit <origin-or-fixture-dir>");
    if (positionals.length < 2) throw new UsageError("missing target: use audit <origin-or-fixture-dir>");
    if (positionals.length > 2) throw new UsageError("unexpected argument: " + positionals[2]);
    let timeout = 15000;
    if (values.timeout !== undefined) {
      timeout = Number(values.timeout);
      if (!/^\d+$/.test(values.timeout) || timeout <= 0) throw new UsageError("--timeout must be a positive integer in milliseconds");
    }
    const bots = parseBots(values.bots);
    const rep = await audit(positionals[1], { bots, timeout });
    io.out(json ? JSON.stringify(rep, null, 2) + "\n" : formatText(rep));
    return rep.exitCode;
  } catch (e) {
    if (e instanceof UsageError) return usageError(e.message, json, io);
    return usageError("runtime error: " + (e && e.message ? e.message : String(e)), json, io);
  }
}

function usageError(message, json, io) {
  if (json) io.out(JSON.stringify({ tool: TOOL, version: VERSION, verdict: "ERROR", exitCode: 2, error: message }, null, 2) + "\n");
  else io.err(TOOL + ": " + message + "\nRun \"" + TOOL + " --help\" for usage.\n");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
