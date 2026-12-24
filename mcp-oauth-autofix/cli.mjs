#!/usr/bin/env node
// mcp-oauth-autofix CLI. Zero dependencies. Node 22 built-ins only.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  VERSION, TOOL, UsageError, buildConfig, generateFiles, normalizeFrameworks, diagnose,
} from "./lib.mjs";

const HELP = [
  "mcp-oauth-autofix " + VERSION,
  "",
  "Generate drop-in RFC 9728 Protected Resource Metadata, RFC 8414 OAuth 2.1 authorization",
  "server metadata, exact WWW-Authenticate challenges, and ready-to-paste patches for",
  "FastMCP (Python), Express (Node/TS), and Cloudflare Workers. Diagnose a live MCP",
  "endpoint and get the exact corrected metadata and patch.",
  "",
  "Usage:",
  "  mcp-oauth-autofix generate --resource <url> --issuer <url> [options]",
  "  mcp-oauth-autofix diagnose <prm-or-mcp-url> [options]",
  "  mcp-oauth-autofix --help",
  "  mcp-oauth-autofix --version",
  "",
  "generate options:",
  "  --resource <url>        MCP resource identifier, for example https://api.example.com/mcp",
  "  --issuer <url>          Authorization server issuer, for example https://auth.example.com",
  "  --framework <name>      fastmcp | express | cloudflare-worker | all (default all)",
  "  --scopes <list>         Comma separated scopes (default mcp:read,mcp:write)",
  "  --dcr-endpoint <url>    Dynamic Client Registration endpoint (default <issuer>/register)",
  "  --out-dir <dir>         Write generated files to this directory",
  "  --dry-run               Print generated files without writing anything",
  "  --json                  Print the result as JSON",
  "",
  "diagnose options:",
  "  --framework <name>      Emit only this framework patch (default all)",
  "  --issuer <url>          Issuer to use when the PRM does not advertise one",
  "  --scopes <list>         Scopes for the corrected metadata",
  "  --dcr-endpoint <url>    Registration endpoint for the corrected AS metadata",
  "  --out-dir <dir>         Write the corrected files and patches to this directory",
  "  --timeout <ms>          Per-request timeout (default 10000)",
  "  --json                  Print the full report as JSON",
  "",
  "Exit codes:",
  "  0  OK",
  "  1  Audit issues found (diagnose)",
  "  2  Usage or runtime error",
  "",
].join("\n");

function parseArgs(argv) {
  const opts = { _: [] };
  const takesValue = new Set(["--resource", "--issuer", "--framework", "--scopes", "--dcr-endpoint", "--out-dir", "--timeout"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--version" || a === "-v") opts.version = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const key = eq === -1 ? a : a.slice(0, eq);
      if (!takesValue.has(key)) throw new UsageError("unknown option: " + a);
      const val = eq === -1 ? argv[++i] : a.slice(eq + 1);
      if (val === undefined || (eq === -1 && val.startsWith("--"))) throw new UsageError("missing value for " + key);
      opts[key.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = val;
    } else opts._.push(a);
  }
  return opts;
}

function parseTimeout(v) {
  if (v === undefined) return 10000;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError("--timeout must be a positive number of milliseconds");
  return n;
}

function printFiles(files) {
  for (const [name, content] of Object.entries(files)) {
    process.stdout.write("===== " + name + " =====\n" + content + (content.endsWith("\n") ? "" : "\n"));
  }
}

async function writeFiles(dir, files) {
  await mkdir(dir, { recursive: true });
  const written = [];
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(dir, name);
    await writeFile(p, content);
    written.push(p);
  }
  return written;
}

async function cmdGenerate(opts) {
  if (!opts.resource) throw new UsageError("generate requires --resource <url>");
  if (!opts.issuer) throw new UsageError("generate requires --issuer <url>");
  const frameworks = normalizeFrameworks(opts.framework);
  const cfg = buildConfig({ resource: opts.resource, issuer: opts.issuer, scopes: opts.scopes, dcrEndpoint: opts.dcrEndpoint });
  const files = generateFiles(cfg, frameworks);
  let written = [];
  if (opts.outDir && !opts.dryRun) written = await writeFiles(path.resolve(opts.outDir), files);
  const result = {
    tool: TOOL,
    version: VERSION,
    command: "generate",
    ok: true,
    exit_code: 0,
    dry_run: Boolean(opts.dryRun),
    out_dir: opts.outDir && !opts.dryRun ? path.resolve(opts.outDir) : null,
    written,
    frameworks,
    resource: cfg.resource,
    issuer: cfg.issuer,
    scopes: cfg.scopes,
    prm_url: cfg.prm_url,
    prm_paths: cfg.prm_paths,
    as_metadata_url: cfg.as_metadata_url,
    as_paths: cfg.as_paths,
    dcr_endpoint: cfg.dcr_endpoint,
    www_authenticate: cfg.www_authenticate,
    prm: cfg.prm,
    authorization_server: cfg.authorization_server,
    files,
  };
  if (opts.json) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  else {
    process.stdout.write("resource: " + cfg.resource + "\nissuer: " + cfg.issuer + "\nprm_url: " + cfg.prm_url + "\nas_metadata_url: " + cfg.as_metadata_url + "\nWWW-Authenticate: " + cfg.www_authenticate + "\n\n");
    if (written.length) process.stdout.write("Wrote " + written.length + " files to " + result.out_dir + ":\n" + written.map((w) => "  " + w).join("\n") + "\n");
    else printFiles(files);
  }
  return 0;
}

function formatDiagnose(r) {
  const lines = [];
  lines.push("mcp-oauth-autofix diagnose " + r.target);
  lines.push("resource: " + r.fix.resource);
  lines.push("issuer: " + r.fix.issuer);
  lines.push(r.ok ? "Result: OK, OAuth discovery is compliant" : "Result: " + r.summary.errors + " issue(s) found, " + r.summary.warnings + " warning(s)");
  for (const i of r.issues) lines.push("  [" + i.severity.toUpperCase() + "] " + i.id + ": " + i.message + "\n      fix: " + i.fix);
  lines.push("");
  lines.push("Corrected WWW-Authenticate: " + r.fix.www_authenticate);
  lines.push("");
  lines.push(r.ok ? "Reference files:" : "Exact fix:");
  for (const [name, content] of Object.entries(r.fix.files)) {
    lines.push("===== " + name + " =====");
    lines.push(content.replace(/\n$/, ""));
  }
  return lines.join("\n") + "\n";
}

async function cmdDiagnose(opts) {
  const target = opts._[1];
  if (!target) throw new UsageError("diagnose requires <prm-or-mcp-url>");
  if (opts._.length > 2) throw new UsageError("unexpected argument: " + opts._[2]);
  const frameworks = normalizeFrameworks(opts.framework);
  const r = await diagnose(target, { timeout: parseTimeout(opts.timeout), frameworks, issuer: opts.issuer, scopes: opts.scopes, dcrEndpoint: opts.dcrEndpoint });
  r.written = [];
  if (opts.outDir) r.written = await writeFiles(path.resolve(opts.outDir), r.fix.files);
  if (opts.json) process.stdout.write(JSON.stringify(r, null, 2) + "\n");
  else {
    process.stdout.write(formatDiagnose(r));
    if (r.written.length) process.stdout.write("\nWrote " + r.written.length + " files to " + path.resolve(opts.outDir) + "\n");
  }
  return r.exit_code;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write("error: " + e.message + "\n\n" + HELP);
    return 2;
  }
  if (opts.version) { process.stdout.write(VERSION + "\n"); return 0; }
  if (opts.help || opts._.length === 0) { process.stdout.write(HELP); return opts.help ? 0 : 2; }
  try {
    const cmd = opts._[0];
    if (cmd === "generate") return await cmdGenerate(opts);
    if (cmd === "diagnose") return await cmdDiagnose(opts);
    throw new UsageError("unknown command: " + cmd);
  } catch (e) {
    const msg = e instanceof UsageError ? e.message : String(e?.message || e);
    if (opts.json) process.stdout.write(JSON.stringify({ tool: TOOL, version: VERSION, ok: false, exit_code: 2, error: msg }, null, 2) + "\n");
    else process.stderr.write("error: " + msg + "\n");
    return 2;
  }
}

main().then((code) => { process.exitCode = code; }, (e) => { process.stderr.write("error: " + (e?.message || e) + "\n"); process.exitCode = 2; });
