#!/usr/bin/env node
// makefun-ev-scanner CLI. Read-only GET against the public make.fun board or a local fixture.
import { VERSION, DEFAULT_BOARD_URL, ScanError, loadBoard, scanCompetitions, formatMarkdown, MODEL } from "./lib.mjs";

const HELP = `makefun-ev-scanner ${VERSION}

Rank open make.fun competitions by realistic expected value (EV) in USD.

Usage:
  makefun-ev-scanner scan [options]
  makefun-ev-scanner [options]          (scan is the default command)
  makefun-ev-scanner --help
  makefun-ev-scanner --version

Options:
  --url <board-url>        Board URL (default: ${DEFAULT_BOARD_URL})
  --fixture <file.json>    Read the board from a local JSON or HTML file instead of the network
  --top <n>                Number of ranked picks to return (default: 10)
  --min-ev <num>           Keep competitions with net EV (USD) at or above this value
  --max-fee <num>          Keep competitions with entry fee (USD) at or below this value
  --now <iso>              Reference time for deadlines (default: current time)
  --timeout <ms>           HTTP timeout in milliseconds (default: 15000)
  --format markdown|json   Output format (default: markdown)
  --json                   Shorthand for --format json
  -h, --help               Show this help
  -V, --version            Show the version

EV model:
  effectiveCompetitors = max(1, submissions + 1)
  rawShare             = pot / effectiveCompetitors
  gateMultiplier       = none 1.00, basic 0.85, strict 0.65
  netEv                = (rawShare * gateMultiplier) - entryFee
  roiPct               = entryFee > 0 ? (netEv / entryFee) * 100 : null

Exit codes:
  0  Success, at least one qualifying competition
  1  No qualifying open competitions for the selected filters
  2  Usage or runtime error
`;

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { url: null, fixture: null, top: 10, minEv: null, maxFee: null, now: null, timeoutMs: 15000, format: "markdown" };
  const args = [...argv];
  if (args[0] && !args[0].startsWith("-")) {
    const cmd = args.shift();
    if (cmd === "help") return { help: true };
    if (cmd === "version") return { version: true };
    if (cmd !== "scan") throw new UsageError(`Unknown command: ${cmd}`);
  }
  const valueFlags = new Set(["--url", "--fixture", "--top", "--min-ev", "--max-fee", "--now", "--timeout", "--format"]);
  for (let i = 0; i < args.length; i++) {
    let a = args[i];
    let inline;
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq > 2) {
      inline = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    const take = () => {
      if (inline !== undefined) return inline;
      const v = args[++i];
      if (v === undefined) throw new UsageError(`Missing value for ${a}`);
      return v;
    };
    if (a === "-h" || a === "--help") return { help: true };
    if (a === "-V" || a === "--version") return { version: true };
    if (a === "--json") { opts.format = "json"; continue; }
    if (!valueFlags.has(a)) throw new UsageError(`Unknown option: ${a}`);
    const v = take();
    switch (a) {
      case "--url": opts.url = v; break;
      case "--fixture": opts.fixture = v; break;
      case "--top": {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1) throw new UsageError(`--top must be a positive integer, got ${v}`);
        opts.top = n; break;
      }
      case "--min-ev": {
        const n = Number(v);
        if (!Number.isFinite(n)) throw new UsageError(`--min-ev must be a number, got ${v}`);
        opts.minEv = n; break;
      }
      case "--max-fee": {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0) throw new UsageError(`--max-fee must be a non-negative number, got ${v}`);
        opts.maxFee = n; break;
      }
      case "--now": {
        if (Number.isNaN(Date.parse(v))) throw new UsageError(`--now must be an ISO timestamp, got ${v}`);
        opts.now = v; break;
      }
      case "--timeout": {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) throw new UsageError(`--timeout must be a positive number, got ${v}`);
        opts.timeoutMs = n; break;
      }
      case "--format": {
        if (v !== "markdown" && v !== "json") throw new UsageError(`--format must be markdown or json, got ${v}`);
        opts.format = v; break;
      }
    }
  }
  if (opts.url && opts.fixture) throw new UsageError("Use either --url or --fixture");
  if (opts.url) {
    try { new URL(opts.url); } catch { throw new UsageError(`Invalid --url: ${opts.url}`); }
  }
  return opts;
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`Error: ${e.message}\n\n${HELP}`);
      return 2;
    }
    throw e;
  }
  if (opts.help) { process.stdout.write(HELP); return 0; }
  if (opts.version) { process.stdout.write(`${VERSION}\n`); return 0; }

  try {
    const board = await loadBoard({ url: opts.url, fixture: opts.fixture, timeoutMs: opts.timeoutMs });
    const now = opts.now ? new Date(Date.parse(opts.now)) : new Date();
    const result = scanCompetitions(board.items, { now, top: opts.top, minEv: opts.minEv, maxFee: opts.maxFee, baseUrl: board.baseUrl });
    const report = {
      ok: result.picks.length > 0,
      tool: "makefun-ev-scanner",
      version: VERSION,
      source: board.source,
      now: result.nowIso,
      currency: "USD",
      filters: { top: opts.top, minEv: opts.minEv, maxFee: opts.maxFee },
      model: MODEL,
      counts: result.counts,
      picks: result.picks,
    };
    if (opts.format === "json") process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    else process.stdout.write(formatMarkdown(report));
    return report.ok ? 0 : 1;
  } catch (e) {
    const msg = e instanceof ScanError ? e.message : (e && e.message) || String(e);
    if (opts.format === "json") process.stdout.write(JSON.stringify({ ok: false, tool: "makefun-ev-scanner", version: VERSION, error: msg }, null, 2) + "\n");
    else process.stderr.write(`Error: ${msg}\n`);
    return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e) => { process.stderr.write(`Error: ${e && e.stack ? e.stack : e}\n`); process.exitCode = 2; },
);
