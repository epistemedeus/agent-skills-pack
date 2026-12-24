#!/usr/bin/env node
// multi-web-search CLI
import { VERSION, SOURCE_IDS, UsageError, parseSources, search, renderMarkdown, DEFAULT_LIMIT, DEFAULT_TIMEOUT_MS } from "./lib.mjs";

const HELP = `multi-web-search ${VERSION}

Zero-API-key multi-source public search across DuckDuckGo, Wikipedia, Hacker News, and GitHub.

Usage:
  multi-web-search search <query> [options]
  multi-web-search --help
  multi-web-search --version

Options:
  --sources <list>   Comma separated sources: ${SOURCE_IDS.join(",")} (default: all four)
  --limit <n>        Results per source, 1 to 50 (default: ${DEFAULT_LIMIT})
  --timeout <ms>     Per-source timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS})
  --json             Print the structured JSON report
  --strict           Exit 1 when the merged result list is empty
  -h, --help         Show this help
  -v, --version      Show the version

Exit codes:
  0  OK, merged results returned, or zero results without --strict while a source answered
  1  Every requested source failed, or zero results with --strict
  2  Usage error

Endpoint overrides for testing: MWS_DDG_URL, MWS_WIKI_URL, MWS_HN_URL, MWS_GITHUB_URL
`;

function parseArgs(argv) {
  const opts = { json: false, strict: false, sources: [...SOURCE_IDS], limit: DEFAULT_LIMIT, timeout: DEFAULT_TIMEOUT_MS };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const name = eq > 0 ? a.slice(0, eq) : a;
    const inline = eq > 0 ? a.slice(eq + 1) : undefined;
    const takeValue = () => {
      if (inline !== undefined) return inline;
      const v = argv[++i];
      if (v === undefined) throw new UsageError(name + " needs a value");
      return v;
    };
    switch (name) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "-v":
      case "--version":
        opts.version = true;
        break;
      case "--json":
        opts.json = true;
        break;
      case "--strict":
        opts.strict = true;
        break;
      case "--sources":
        opts.sources = parseSources(takeValue());
        break;
      case "--limit": {
        const v = takeValue();
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > 50) throw new UsageError("--limit must be an integer from 1 to 50");
        opts.limit = n;
        break;
      }
      case "--timeout": {
        const v = takeValue();
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1) throw new UsageError("--timeout must be a positive integer in milliseconds");
        opts.timeout = n;
        break;
      }
      default:
        if (a.startsWith("-") && a !== "-") throw new UsageError("Unknown option: " + a);
        positional.push(a);
    }
  }
  return { opts, positional };
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write("multi-web-search: " + err.message + "\nRun multi-web-search --help for usage.\n");
      return 2;
    }
    throw err;
  }
  const { opts, positional } = parsed;
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (opts.version) {
    process.stdout.write(VERSION + "\n");
    return 0;
  }
  const [cmd, ...rest] = positional;
  if (cmd !== "search") {
    process.stderr.write("multi-web-search: expected the search command\nRun multi-web-search --help for usage.\n");
    return 2;
  }
  const query = rest.join(" ").trim();
  if (!query) {
    process.stderr.write("multi-web-search: search needs a query\nRun multi-web-search --help for usage.\n");
    return 2;
  }
  const report = await search(query, opts);
  let exit = 0;
  if (report.healthySources === 0) exit = 1;
  else if (opts.strict && report.count === 0) exit = 1;
  report.ok = exit === 0;
  if (opts.json) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  else process.stdout.write(renderMarkdown(report));
  return exit;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write("multi-web-search: " + (err && err.message ? err.message : String(err)) + "\n");
    process.exitCode = 2;
  },
);
