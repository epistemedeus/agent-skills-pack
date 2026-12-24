#!/usr/bin/env node
// domain-tls-dns-recon CLI. Read-only.
import { recon, formatText, normalizeDomain, VERSION, UsageError } from "./lib.mjs";

const HELP = `domain-tls-dns-recon ${VERSION}

Zero-dependency DNS, SPF, DMARC, TLS certificate, and RDAP domain reconnaissance.
Queries A, AAAA, MX, NS, TXT and _dmarc TXT records, parses SPF and DMARC policy,
inspects the TLS certificate and protocol with SNI, reads registrar and expiry data
from RDAP, and returns a 0 to 100 score with findings and a PASS, WARN, or FAIL verdict.

Usage:
  domain-tls-dns-recon <domain-or-url> [flags]
  domain-tls-dns-recon --help
  domain-tls-dns-recon --version

Flags:
  --port <n>             TLS port. Default 443, or the port in a URL input.
  --timeout <ms>         Per lookup and connection timeout. Default 10000.
  --min-tls-days <n>     Warn when the certificate expires in fewer days. Default 14.
  --skip-rdap            Skip the RDAP lookup.
  --skip-tls             Skip the TLS inspection.
  --skip-dns             Skip DNS, SPF, and DMARC lookups.
  --rdap-url <url>       RDAP base URL. Default https://rdap.org (queries <base>/domain/<domain>).
  --connect-host <host>  TCP host for the TLS connection while keeping SNI on the domain.
  --fixture <file.json>  Offline mode using recorded DNS, TLS, and RDAP data.
  --doh-url <url>        DNS-over-HTTPS JSON endpoint used when the system resolver
                         returns no records for a type. Defaults to Cloudflare, then Google.
  --no-doh               Use the system resolver only.
  --json                 Structured JSON output.

Exit codes:
  0  PASS or WARN: no fail findings
  1  FAIL: expired TLS, unreachable TLS, +all SPF, multiple SPF records, no DNS address, expired registration
  2  Usage error or invalid domain

Example:
  domain-tls-dns-recon https://example.com/path --json
`;

const VALUE_FLAGS = new Set(["--port", "--timeout", "--min-tls-days", "--rdap-url", "--connect-host", "--fixture", "--doh-url"]);
const BOOL_FLAGS = new Set(["--skip-rdap", "--skip-tls", "--skip-dns", "--no-doh", "--json", "--help", "-h", "--version", "-v"]);

function parseArgs(argv) {
  const out = { positional: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && a.includes("=")) {
      const [k, ...rest] = a.split("=");
      if (!VALUE_FLAGS.has(k)) throw new UsageError("unknown flag " + k);
      out.flags[k] = rest.join("=");
    } else if (VALUE_FLAGS.has(a)) {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(a + " needs a value");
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
    if (flags["--help"] || flags["-h"] || positional[0] === "help" || argv.length === 0) {
      process.stdout.write(HELP);
      return argv.length === 0 ? 2 : 0;
    }
    if (flags["--version"] || flags["-v"]) {
      process.stdout.write(VERSION + "\n");
      return 0;
    }
    const target = positional[0] === "check" ? positional[1] : positional[0];
    if (target == null) throw new UsageError("missing <domain-or-url>");
    if (positional.length > (positional[0] === "check" ? 2 : 1)) throw new UsageError("pass exactly one domain or URL");
    normalizeDomain(target);
    if (flags["--rdap-url"] && !/^https?:\/\//i.test(flags["--rdap-url"])) throw new UsageError("--rdap-url must be an http or https URL");

    const { report, exitCode } = await recon({
      target,
      port: flags["--port"],
      timeoutMs: flags["--timeout"],
      minTlsDays: flags["--min-tls-days"],
      skipRdap: Boolean(flags["--skip-rdap"]),
      skipTls: Boolean(flags["--skip-tls"]),
      skipDns: Boolean(flags["--skip-dns"]),
      rdapUrl: flags["--rdap-url"],
      connectHost: flags["--connect-host"],
      fixture: flags["--fixture"],
      dohUrl: flags["--doh-url"],
      noDoh: Boolean(flags["--no-doh"]),
    });
    process.stdout.write((json ? JSON.stringify(report, null, 2) : formatText(report)) + "\n");
    return exitCode;
  } catch (e) {
    if (e instanceof UsageError) {
      if (json) process.stdout.write(JSON.stringify({ ok: false, verdict: "ERROR", exitCode: 2, error: { kind: "usage", message: e.message } }, null, 2) + "\n");
      else {
        process.stderr.write("ERROR (usage): " + e.message + "\n");
        process.stderr.write("Run domain-tls-dns-recon --help for usage.\n");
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
