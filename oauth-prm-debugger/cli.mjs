#!/usr/bin/env node
// oauth-prm-debugger CLI. Exit codes: 0 pass, 1 diagnostic failure, 2 usage or runtime error.
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { VERSION, TOOL, RULES, diagnose, formatText, createHttpTransport, createFixtureTransport, splitScopes } from "./lib.mjs";

const HELP = `${TOOL} ${VERSION}

Debug OAuth 2.1 discovery for MCP servers and protected APIs: RFC 9728 Protected
Resource Metadata, RFC 8414 / OIDC authorization server metadata, RFC 7591
Dynamic Client Registration, trailing-slash identifier drift, and scope alignment.

Usage:
  ${TOOL} probe <resource-url> [--json] [--timeout <ms>] [--expected-scopes <s1,s2>]
  ${TOOL} inspect --fixture <path.json> [--json] [--expected-scopes <s1,s2>]
  ${TOOL} --help
  ${TOOL} --version

Commands:
  probe     Send read-only unauthenticated GET (then POST if needed) to the resource,
            follow its discovery documents, and report findings.
  inspect   Run the same checks offline against recorded HTTP responses in a fixture.

Options:
  --json                     Print the full report as JSON.
  --timeout <ms>             Per-request timeout for probe (default 10000).
  --expected-scopes <list>   Comma or space separated scopes the client needs.
  --fixture <path.json>      Recorded responses for inspect.
  -h, --help                 Show this help.
  -v, --version              Show version.

Rules:
${Object.entries(RULES).map(([id, r]) => `  ${id}  ${r.title}`).join("\n")}

Exit codes:
  0  all checks passed (warnings allowed)
  1  one or more checks failed
  2  usage or runtime error
`;

function usageError(message) {
  process.stderr.write(`${TOOL}: ${message}\nTry '${TOOL} --help'.\n`);
  return 2;
}

function parseScopeList(value) {
  if (!value) return [];
  return splitScopes(value.replace(/,/g, " "));
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: "boolean", default: false },
        timeout: { type: "string" },
        "expected-scopes": { type: "string" },
        fixture: { type: "string" },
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

  const [command, ...rest] = positionals;
  if (!command) return usageError("missing command");
  if (command !== "probe" && command !== "inspect") return usageError(`unknown command '${command}'`);

  let timeoutMs = 10000;
  if (values.timeout !== undefined) {
    timeoutMs = Number(values.timeout);
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) return usageError("--timeout must be a positive integer in milliseconds");
  }
  const expectedScopes = parseScopeList(values["expected-scopes"]);

  let resourceUrl;
  let transport;
  let mode;
  if (command === "probe") {
    if (rest.length !== 1) return usageError("probe needs exactly one <resource-url>");
    if (values.fixture) return usageError("--fixture is only valid with inspect");
    resourceUrl = rest[0];
    try {
      const u = new URL(resourceUrl);
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("scheme");
    } catch {
      return usageError(`resource URL must be an absolute http(s) URL: ${resourceUrl}`);
    }
    transport = createHttpTransport({ timeoutMs });
    mode = "probe";
  } else {
    if (rest.length !== 0) return usageError("inspect takes no positional arguments");
    if (!values.fixture) return usageError("inspect needs --fixture <path.json>");
    let fixture;
    try {
      fixture = JSON.parse(await readFile(values.fixture, "utf8"));
      transport = createFixtureTransport(fixture);
    } catch (e) {
      return usageError(`cannot load fixture ${values.fixture}: ${e.message}`);
    }
    resourceUrl = fixture.resource_url;
    if (typeof resourceUrl !== "string") return usageError("fixture must contain a resource_url string");
    mode = "fixture";
  }

  let report;
  try {
    report = await diagnose({ resourceUrl, transport, expectedScopes, mode });
  } catch (e) {
    process.stderr.write(`${TOOL}: ${e.message}\n`);
    return 2;
  }
  process.stdout.write(values.json ? JSON.stringify(report, null, 2) + "\n" : formatText(report) + "\n");
  return report.exit_code;
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e) => { process.stderr.write(`${TOOL}: ${e?.stack ?? e}\n`); process.exitCode = 2; },
);
