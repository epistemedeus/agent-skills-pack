#!/usr/bin/env node
// email-auth-spf-dmarc-checker CLI. Read-only DNS audit.
import { audit, formatText, normalizeDomain, parseSelectors, VERSION, UsageError } from "./lib.mjs";

const HELP = `email-auth-spf-dmarc-checker ${VERSION}

Deep email authentication auditor for SPF, DMARC, DKIM selectors, BIMI, and MTA-STS.
Queries DNS with node:dns/promises and falls back to DNS-over-HTTPS (Cloudflare, then
Google) when the system resolver returns no records. Returns a 0 to 100 deliverability
score, a PASS, WARN, or FAIL verdict, every finding, and exact DNS TXT remediation lines.

Usage:
  email-auth-spf-dmarc-checker <domain> [flags]
  email-auth-spf-dmarc-checker --help
  email-auth-spf-dmarc-checker --version

Flags:
  --dkim-selector <csv>  DKIM selectors to check, for example google,selector1.
  --fixture <file.json>  Offline audit using recorded DNS data.
  --doh-url <url>        DNS-over-HTTPS JSON endpoint used as the fallback.
  --no-doh               Use the system resolver only.
  --timeout <ms>         Per lookup timeout. Default 10000.
  --json                 Structured JSON output.

Exit codes:
  0  PASS or WARN
  1  FAIL: missing or multiple SPF, +all, more than 10 SPF DNS lookups, missing, multiple, or invalid DMARC
  2  Usage error or invalid domain

Example:
  email-auth-spf-dmarc-checker example.com --dkim-selector google,selector1 --json
`;

const VALUE_FLAGS = new Set(["--dkim-selector", "--fixture", "--doh-url", "--timeout"]);
const BOOL_FLAGS = new Set(["--no-doh", "--json", "--help", "-h", "--version", "-v"]);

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

function positiveInt(v, flag) {
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(String(v)) || Number(v) <= 0) throw new UsageError(flag + " must be a positive integer");
  return Number(v);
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
    if (positional.length === 0) throw new UsageError("missing <domain>");
    if (positional.length > 1) throw new UsageError("pass exactly one domain");
    const domain = normalizeDomain(positional[0]);
    const selectors = flags["--dkim-selector"] !== undefined ? parseSelectors(flags["--dkim-selector"]) : [];
    if (flags["--doh-url"] && !/^https?:\/\//i.test(flags["--doh-url"])) throw new UsageError("--doh-url must be an http or https URL");
    if (flags["--doh-url"] && flags["--no-doh"]) throw new UsageError("--doh-url and --no-doh cannot be combined");
    const report = await audit({
      domain,
      selectors,
      fixture: flags["--fixture"],
      dohUrl: flags["--doh-url"],
      noDoh: Boolean(flags["--no-doh"]),
      timeoutMs: positiveInt(flags["--timeout"], "--timeout") ?? 10000,
    });
    process.stdout.write((json ? JSON.stringify(report, null, 2) : formatText(report)) + "\n");
    return report.exitCode;
  } catch (e) {
    if (e instanceof UsageError) {
      if (json) process.stdout.write(JSON.stringify({ ok: false, verdict: "ERROR", exitCode: 2, error: { kind: "usage", message: e.message } }, null, 2) + "\n");
      else {
        process.stderr.write("ERROR (usage): " + e.message + "\n");
        process.stderr.write("Run email-auth-spf-dmarc-checker --help for usage.\n");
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
