#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { VERSION, METHODS, SpecError, loadSpec, generateTools, toolsDocument, renderServer } from "./lib.mjs";

const HELP = `openapi-to-mcp-generator ${VERSION}

Convert an OpenAPI 3.0 or 3.1 JSON spec (local file or HTTP URL) into Store-Gate compliant MCP tools/list definitions and a runnable zero-dependency MCP server.

Usage:
  openapi-to-mcp-generator <spec.json|url> [options]

Options:
  --out-dir <dir>            Write tools.json and mcp-server.mjs into <dir>
  --emit-server              Include the generated MCP server source in the output
  --include-methods <list>   Comma separated HTTP methods to convert, for example GET,POST
  --base-url <url>           API base URL baked into the generated server
  --dry-run                  Generate and report without writing any files
  --timeout <ms>             Fetch timeout for URL specs (default 15000)
  --json                     Print the full result as JSON
  --help                     Show this help
  --version                  Print the version

Exit codes:
  0  success
  1  invalid OpenAPI spec or fetch error
  2  usage error
`;

class UsageError extends Error {}

export function parseArgs(argv) {
  const o = { source: null, outDir: null, emitServer: false, includeMethods: null, baseUrl: null, dryRun: false, json: false, timeoutMs: 15000, help: false, version: false };
  const valueFlags = new Set(["--out-dir", "--include-methods", "--base-url", "--timeout"]);
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    let inline;
    if (a.startsWith("--") && a.includes("=")) {
      const eq = a.indexOf("=");
      inline = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    const take = () => {
      if (inline !== undefined) return inline;
      if (i + 1 >= argv.length) throw new UsageError(a + " needs a value");
      return argv[++i];
    };
    if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--version" || a === "-V") o.version = true;
    else if (a === "--emit-server") o.emitServer = true;
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--json") o.json = true;
    else if (a === "--out-dir") o.outDir = take();
    else if (a === "--base-url") o.baseUrl = take();
    else if (a === "--include-methods") {
      const list = take().split(",").map((m) => m.trim().toLowerCase()).filter(Boolean);
      if (!list.length) throw new UsageError("--include-methods needs at least one method");
      for (const m of list) if (!METHODS.includes(m)) throw new UsageError("unknown HTTP method: " + m);
      o.includeMethods = list;
    } else if (a === "--timeout") {
      const n = Number(take());
      if (!Number.isFinite(n) || n <= 0) throw new UsageError("--timeout needs a positive number of milliseconds");
      o.timeoutMs = n;
    } else if (a.startsWith("-") && a !== "-") throw new UsageError("unknown option: " + a);
    else if (o.source === null) o.source = a;
    else throw new UsageError("unexpected argument: " + a);
    if (inline !== undefined && !valueFlags.has(a)) throw new UsageError("option does not take a value: " + a);
  }
  return o;
}

function textReport(result, written, server) {
  const lines = [];
  lines.push("openapi-to-mcp-generator: " + result.tool_count + " tools from OpenAPI " + result.openapi + (result.title ? " (" + result.title + ")" : ""));
  if (result.base_url) lines.push("base_url: " + result.base_url);
  for (const t of result.tools) {
    const r = result.routes[t.name];
    const hints = Object.entries(t.annotations).filter(([, v]) => v).map(([k]) => k.replace("Hint", "")).join(",");
    lines.push("  " + t.name + "  [" + r.method + " " + r.path + "]  " + hints);
  }
  for (const w of result.warnings) lines.push("warning: " + w);
  for (const f of written) lines.push("wrote: " + f);
  if (server && !written.length) lines.push("", server.trimEnd());
  return lines.join("\n") + "\n";
}

export async function main(argv) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    process.stderr.write("usage error: " + e.message + "\n\n" + HELP);
    return 2;
  }
  if (o.help) { process.stdout.write(HELP); return 0; }
  if (o.version) { process.stdout.write(VERSION + "\n"); return 0; }
  if (!o.source) { process.stderr.write("usage error: missing <spec.json|url>\n\n" + HELP); return 2; }
  if (o.baseUrl && !/^https?:\/\//i.test(o.baseUrl)) { process.stderr.write("usage error: --base-url must start with http:// or https://\n"); return 2; }

  let result;
  try {
    const spec = await loadSpec(o.source, { timeoutMs: o.timeoutMs });
    result = generateTools(spec, { includeMethods: o.includeMethods, baseUrl: o.baseUrl });
  } catch (e) {
    if (!(e instanceof SpecError)) throw e;
    if (o.json) process.stdout.write(JSON.stringify({ status: "error", error: e.message }, null, 2) + "\n");
    else process.stderr.write("error: " + e.message + "\n");
    return 1;
  }

  const wantServer = o.emitServer || !!o.outDir;
  const server = wantServer ? renderServer(result) : null;
  const written = [];
  if (o.outDir && !o.dryRun) {
    await mkdir(o.outDir, { recursive: true });
    const toolsPath = path.join(o.outDir, "tools.json");
    await writeFile(toolsPath, JSON.stringify(toolsDocument(result), null, 2) + "\n");
    written.push(toolsPath);
    const serverPath = path.join(o.outDir, "mcp-server.mjs");
    await writeFile(serverPath, server, { mode: 0o755 });
    written.push(serverPath);
  }

  if (o.json) {
    const out = { ...result, dry_run: o.dryRun, written };
    if (o.emitServer) out.server = server;
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  } else {
    process.stdout.write(textReport(result, written, o.emitServer ? server : null));
    if (!written.length && !o.emitServer) process.stdout.write(JSON.stringify(toolsDocument(result), null, 2) + "\n");
  }
  return 0;
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { process.stderr.write("error: " + e.message + "\n"); process.exitCode = 1; });
