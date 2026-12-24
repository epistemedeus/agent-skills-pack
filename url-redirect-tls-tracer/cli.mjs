#!/usr/bin/env node
// url-redirect-tls-tracer CLI. Exit codes: 0 PASS or WARN, 1 FAIL, 2 usage error.
import { parseArgs } from "node:util";
import { VERSION, TOOL, trace, formatText, parseHttpUrl } from "./lib.mjs";

const HELP = `${TOOL} ${VERSION}

Trace every HTTP redirect hop of a URL and inspect the TLS handshake on each
HTTPS hop: protocol, cipher, certificate subject, issuer, expiry, and trust.

Usage:
  ${TOOL} <url> [options]
  ${TOOL} --help
  ${TOOL} --version

Options:
  --max-hops <n>      Maximum redirects to follow. Default 10.
  --warn-hops <n>     Warn when the chain has more hops. Default 3.
  --min-tls-days <n>  Warn when a certificate expires in fewer days. Default 14.
  --skip-tls          Skip TLS handshake inspection.
  --method GET|HEAD   Request method. Default GET.
  --timeout <ms>      Per request and handshake timeout. Default 10000.
  --json              Print the full report as JSON.
  -h, --help          Show this help.
  -v, --version       Show version.

Detects redirect loops, HTTPS to HTTP downgrades, long chains, relative and
absolute Location headers, missing Location on 3xx, and expired or expiring
certificates.

Exit codes:
  0  PASS or WARN
  1  FAIL (loop, downgrade, expired certificate, 4xx or 5xx final status, max hops exceeded)
  2  usage error
`;

function usageError(message) {
  process.stderr.write(`${TOOL}: ${message}\nTry '${TOOL} --help'.\n`);
  return 2;
}

function intOpt(values, name, fallback, min) {
  if (values[name] === undefined) return fallback;
  const n = Number(values[name]);
  if (!Number.isInteger(n) || n < min) throw new Error(`--${name} must be an integer of at least ${min}`);
  return n;
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        "max-hops": { type: "string" },
        "warn-hops": { type: "string" },
        "min-tls-days": { type: "string" },
        "skip-tls": { type: "boolean", default: false },
        method: { type: "string", default: "GET" },
        timeout: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (e) {
    return usageError(e.message);
  }
  const { values, positionals } = parsed;
  if (values.help) { process.stdout.write(HELP); return 0; }
  if (values.version) { process.stdout.write(`${VERSION}\n`); return 0; }
  if (positionals.length === 0) return usageError("missing <url>");
  if (positionals.length > 1) return usageError("expected exactly one <url>");
  const url = positionals[0];
  if (!parseHttpUrl(url)) return usageError(`<url> must be an absolute http(s) URL: ${url}`);
  const method = values.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return usageError("--method must be GET or HEAD");
  let opts;
  try {
    opts = {
      maxHops: intOpt(values, "max-hops", 10, 1),
      warnHops: intOpt(values, "warn-hops", 3, 0),
      minTlsDays: intOpt(values, "min-tls-days", 14, 0),
      timeoutMs: intOpt(values, "timeout", 10000, 1),
      skipTls: values["skip-tls"],
      method,
    };
  } catch (e) {
    return usageError(e.message);
  }
  const report = await trace(url, opts);
  process.stdout.write(values.json ? JSON.stringify(report, null, 2) + "\n" : formatText(report) + "\n");
  return report.exitCode;
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e) => { process.stderr.write(`${TOOL}: ${e?.stack ?? e}\n`); process.exitCode = 2; },
);
