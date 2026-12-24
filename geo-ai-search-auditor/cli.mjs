#!/usr/bin/env node
// geo-ai-search-auditor CLI. Read-only GEO and AI search readiness audit.
import { audit, formatText, normalizeTarget, VERSION, DEFAULT_MIN_SCORE, UsageError } from "./lib.mjs";

const HELP = `geo-ai-search-auditor ${VERSION}

Generative Engine Optimization (GEO) and AI search readiness auditor for any domain or URL.
Probes /llms.txt, /llms-full.txt, /robots.txt, /sitemap.xml, and the homepage, checks AI crawler
rules for GPTBot, OAI-SearchBot, ClaudeBot, Claude-SearchBot, PerplexityBot, Google-Extended,
CCBot, and Applebot-Extended, validates llms.txt Markdown structure, and inspects homepage
JSON-LD, canonical link, meta description, OpenGraph, and dash usage. Returns a 0 to 100 GEO
score, a PASS, WARN, or FAIL verdict, and prioritized fixes.

Usage:
  geo-ai-search-auditor <domain-or-url> [flags]
  geo-ai-search-auditor --help
  geo-ai-search-auditor --version

Flags:
  --min-score <n>  Minimum GEO score for exit code 0. Default ${DEFAULT_MIN_SCORE}.
  --timeout <ms>   Per request timeout. Default 10000.
  --json           Structured JSON output.

Exit codes:
  0  GEO score meets --min-score
  1  GEO score is below --min-score
  2  Usage error or invalid target

Example:
  geo-ai-search-auditor https://example.com --min-score 70 --json
`;

const VALUE_FLAGS = new Set(["--min-score", "--timeout"]);
const BOOL_FLAGS = new Set(["--json", "--help", "-h", "--version", "-v"]);

function parseArgs(argv) {
  const out = { positional: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && a.includes("=")) {
      const [k, ...rest] = a.split("=");
      if (!VALUE_FLAGS.has(k)) throw new UsageError(BOOL_FLAGS.has(k) ? k + " takes no value" : "unknown flag " + k);
      out.flags[k] = rest.join("=");
    } else if (VALUE_FLAGS.has(a)) {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new UsageError(a + " needs a value");
      out.flags[a] = v;
    } else if (BOOL_FLAGS.has(a)) {
      out.flags[a] = true;
    } else if (a.startsWith("-") && a !== "-") {
      throw new UsageError("unknown flag " + a);
    } else {
      out.positional.push(a);
    }
  }
  return out;
}

async function main(argv) {
  const json = argv.includes("--json");
  try {
    const { positional, flags } = parseArgs(argv);
    if (flags["--help"] || flags["-h"] || positional[0] === "help") {
      process.stdout.write(HELP);
      return 0;
    }
    if (flags["--version"] || flags["-v"]) {
      process.stdout.write(VERSION + "\n");
      return 0;
    }
    if (argv.length === 0) {
      process.stderr.write(HELP);
      return 2;
    }
    if (positional.length === 0) throw new UsageError("missing <domain-or-url>");
    if (positional.length > 1) throw new UsageError("pass exactly one domain or URL");
    normalizeTarget(positional[0]);
    let minScore = DEFAULT_MIN_SCORE;
    if (flags["--min-score"] !== undefined) {
      if (!/^\d+$/.test(flags["--min-score"]) || Number(flags["--min-score"]) > 100) throw new UsageError("--min-score must be an integer from 0 to 100");
      minScore = Number(flags["--min-score"]);
    }
    let timeoutMs = 10000;
    if (flags["--timeout"] !== undefined) {
      if (!/^\d+$/.test(flags["--timeout"]) || Number(flags["--timeout"]) <= 0) throw new UsageError("--timeout must be a positive integer");
      timeoutMs = Number(flags["--timeout"]);
    }
    const report = await audit({ target: positional[0], minScore, timeoutMs });
    process.stdout.write((json ? JSON.stringify(report, null, 2) : formatText(report)) + "\n");
    return report.exitCode;
  } catch (e) {
    if (e instanceof UsageError) {
      if (json) process.stdout.write(JSON.stringify({ ok: false, verdict: "ERROR", exitCode: 2, error: { kind: "usage", message: e.message } }, null, 2) + "\n");
      else {
        process.stderr.write("ERROR (usage): " + e.message + "\n");
        process.stderr.write("Run geo-ai-search-auditor --help for usage.\n");
      }
      return 2;
    }
    throw e;
  }
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e) => {
    process.stderr.write("ERROR: " + (e?.message ?? e) + "\n");
    process.exitCode = 2;
  },
);
