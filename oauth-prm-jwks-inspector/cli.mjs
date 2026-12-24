#!/usr/bin/env node
// oauth-prm-jwks-inspector CLI. Exit codes: 0 PASS, 1 FAIL, 2 usage error.
import { parseArgs } from "node:util";
import { VERSION, TOOL, inspect, formatText, parseHttpUrl } from "./lib.mjs";

const HELP = `${TOOL} ${VERSION}

Inspect the OAuth discovery chain of an MCP server or protected API end to end:
RFC 9728 Protected Resource Metadata, RFC 8414 / OpenID Connect authorization
server metadata, and the JWKS signing keys, plus optional JWT verification.

Usage:
  ${TOOL} <url> [--token <jwt>] [--timeout <ms>] [--json]
  ${TOOL} --help
  ${TOOL} --version

The <url> can be a protected resource or MCP endpoint, a PRM URL, an
authorization server metadata URL, or a JWKS URL.

Options:
  --token <jwt>     Verify this JWT against the fetched JWKS (kid, alg, signature, exp, iss, aud).
  --timeout <ms>    Per request timeout. Default 10000.
  --json            Print the full report as JSON.
  -h, --help        Show this help.
  -v, --version     Show version.

Exit codes:
  0  PASS
  1  FAIL
  2  usage error
`;

function usageError(message) {
  process.stderr.write(`${TOOL}: ${message}\nTry '${TOOL} --help'.\n`);
  return 2;
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        token: { type: "string" },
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
  let timeoutMs = 10000;
  if (values.timeout !== undefined) {
    timeoutMs = Number(values.timeout);
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) return usageError("--timeout must be a positive integer in milliseconds");
  }
  if (values.token !== undefined && values.token.trim().split(".").length !== 3) return usageError("--token must be a compact JWT with three parts");

  const report = await inspect(url, { timeoutMs, token: values.token ?? null });
  process.stdout.write(values.json ? JSON.stringify(report, null, 2) + "\n" : formatText(report) + "\n");
  return report.exitCode;
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e) => { process.stderr.write(`${TOOL}: ${e?.stack ?? e}\n`); process.exitCode = 2; },
);
