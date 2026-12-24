#!/usr/bin/env node
// mcp-schema-auto-repair CLI. Zero dependencies. Node 22 built-ins only.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  VERSION, TOOL, UsageError, InputError, isHttpUrl, loadTools, loadPrm,
  repairToolsDocument, repairPrmDocument, auditTools, locateTools, parseScopesCsv,
} from "./lib.mjs";

const HELP = [
  "mcp-schema-auto-repair " + VERSION,
  "",
  "Repair MCP tools/list schemas and RFC 9728 OAuth Protected Resource Metadata so they",
  "pass Claude, ChatGPT, and MCP Store-Gate checks. Works on local JSON files and on",
  "live MCP or PRM URLs.",
  "",
  "Usage:",
  "  mcp-schema-auto-repair repair-tools <file-or-url> [--out <file>] [--in-place] [--strict] [--json] [--timeout <ms>]",
  "  mcp-schema-auto-repair repair-prm <file-or-url> [--resource <url>] [--issuer <url>] [--scopes <csv>] [--out <file>] [--json] [--timeout <ms>]",
  "  mcp-schema-auto-repair --help",
  "  mcp-schema-auto-repair --version",
  "",
  "repair-tools:",
  "  Accepts a tools/list response { result: { tools } }, { tools }, a raw tool array, or a",
  "  remote MCP Streamable HTTP URL (JSON and SSE responses). Adds titles and descriptions,",
  "  closes inputSchema objects, flattens top-level oneOf, anyOf, and allOf, adds annotations",
  "  inferred from tool name verbs, and strips em and en dashes.",
  "  --out <file>      Write the repaired JSON to this file",
  "  --in-place        Overwrite the local input file with the repaired JSON",
  "  --strict          Exit 1 when the input needed any repair",
  "",
  "repair-prm:",
  "  Accepts a PRM JSON file or a live PRM or MCP URL. Normalizes the resource identifier,",
  "  builds a non-empty HTTPS authorization_servers list without trailing-slash drift, sets",
  "  bearer_methods_supported to [\"header\"], ensures scopes_supported, and prints the",
  "  matching WWW-Authenticate Bearer challenge.",
  "  --resource <url>  Resource identifier to use when the PRM lacks one",
  "  --issuer <url>    Authorization server to use when authorization_servers is empty",
  "  --scopes <csv>    Scopes to set in scopes_supported",
  "  --out <file>      Write the repaired PRM JSON to this file",
  "",
  "Common:",
  "  --timeout <ms>    Per-request timeout for remote URLs (default 10000)",
  "  --json            Print the full report as JSON",
  "",
  "Exit codes:",
  "  0  Clean, or repaired cleanly",
  "  1  Invalid input, remote error, unrepairable entry, or --strict found repairs",
  "  2  CLI usage error",
  "",
].join("\n");

const VALUE_OPTS = {
  "repair-tools": new Set(["--out", "--timeout"]),
  "repair-prm": new Set(["--out", "--timeout", "--resource", "--issuer", "--scopes"]),
};
const BOOL_OPTS = {
  "repair-tools": new Set(["--json", "--in-place", "--strict"]),
  "repair-prm": new Set(["--json"]),
};

function camel(s) { return s.replace(/-([a-z])/g, (_, c) => c.toUpperCase()); }

function parseArgs(argv) {
  const opts = { _: [] };
  const cmd = argv.find((a) => !a.startsWith("-"));
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") { opts.help = true; continue; }
    if (a === "--version" || a === "-v") { opts.version = true; continue; }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const key = eq === -1 ? a : a.slice(0, eq);
      const known = cmd && VALUE_OPTS[cmd] ? VALUE_OPTS[cmd] : new Set(["--out", "--timeout", "--resource", "--issuer", "--scopes"]);
      const knownBool = cmd && BOOL_OPTS[cmd] ? BOOL_OPTS[cmd] : new Set(["--json", "--in-place", "--strict"]);
      if (knownBool.has(key)) {
        if (eq !== -1) throw new UsageError(key + " does not take a value");
        opts[camel(key.slice(2))] = true;
        continue;
      }
      if (!known.has(key)) throw new UsageError("unknown option: " + key);
      const val = eq === -1 ? argv[++i] : a.slice(eq + 1);
      if (val === undefined || val === "" || (eq === -1 && val.startsWith("--"))) throw new UsageError("missing value for " + key);
      opts[camel(key.slice(2))] = val;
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

function checkUrl(v, label) {
  try {
    const u = new URL(v);
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error();
  } catch { throw new UsageError(label + " must be an absolute http(s) URL: " + v); }
}

function emitError(opts, message, code) {
  if (opts && opts.json) process.stdout.write(JSON.stringify({ tool: TOOL, version: VERSION, ok: false, exit_code: code, error: message }, null, 2) + "\n");
  else process.stderr.write("error: " + message + "\n");
  return code;
}

function fmtChange(c) {
  const who = c.tool ? c.tool + " " : "";
  return "  " + who + (c.path || "(root)") + ": " + c.action + " (" + c.reason + ")";
}

async function writeJson(file, data) {
  const p = path.resolve(file);
  await writeFile(p, JSON.stringify(data, null, 2) + "\n");
  return p;
}

async function cmdRepairTools(opts) {
  const source = opts._[1];
  if (!source) throw new UsageError("repair-tools requires <file-or-url>");
  if (opts._.length > 2) throw new UsageError("unexpected argument: " + opts._[2]);
  if (opts.inPlace && isHttpUrl(source)) throw new UsageError("--in-place applies to local files; use --out <file> for a remote URL");
  if (opts.inPlace && opts.out) throw new UsageError("use either --in-place or --out <file>");
  const timeout = parseTimeout(opts.timeout);

  const loaded = await loadTools(source, { timeout });
  const r = repairToolsDocument(loaded.doc);
  const repairedTools = locateTools(r.repaired).tools;
  const remaining = auditTools(repairedTools);
  const changed = r.changes.length > 0;

  let exit = 0;
  if (r.issues.length || remaining.length) exit = 1;
  if (opts.strict && changed) exit = 1;

  let written = null;
  if (exit !== 1 || (opts.strict && !r.issues.length && !remaining.length)) {
    if (opts.inPlace) written = await writeJson(source, r.repaired);
    else if (opts.out) written = await writeJson(opts.out, r.repaired);
  }

  const result = {
    tool: TOOL,
    version: VERSION,
    command: "repair-tools",
    source,
    source_kind: loaded.source_kind,
    ok: exit === 0,
    exit_code: exit,
    strict: Boolean(opts.strict),
    status: exit === 1 ? (r.issues.length || remaining.length ? "unrepairable" : "needs_repair") : changed ? "repaired" : "clean",
    shape: r.shape,
    tool_count: r.tool_count,
    changed,
    change_count: r.changes.length,
    changes: r.changes,
    issues: r.issues,
    remaining,
    probes: loaded.probes,
    written,
    repaired: r.repaired,
  };
  if (opts.json) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  else {
    const lines = ["mcp-schema-auto-repair repair-tools " + source, "tools: " + r.tool_count + ", changes: " + r.changes.length + ", status: " + result.status];
    for (const c of r.changes) lines.push(fmtChange(c));
    for (const i of r.issues) lines.push("  issue " + i.tool + " " + i.path + ": " + i.message);
    if (written) lines.push("wrote: " + written);
    if (!written && !opts.json) { lines.push("", JSON.stringify(r.repaired, null, 2)); }
    process.stdout.write(lines.join("\n") + "\n");
  }
  return exit;
}

async function cmdRepairPrm(opts) {
  const source = opts._[1];
  if (!source) throw new UsageError("repair-prm requires <file-or-url>");
  if (opts._.length > 2) throw new UsageError("unexpected argument: " + opts._[2]);
  if (opts.resource) checkUrl(opts.resource, "--resource");
  if (opts.issuer) checkUrl(opts.issuer, "--issuer");
  const timeout = parseTimeout(opts.timeout);
  const scopes = parseScopesCsv(opts.scopes);

  const loaded = await loadPrm(source, { timeout });
  const r = repairPrmDocument(loaded.doc, { resource: opts.resource, issuer: opts.issuer, scopes, targetUrl: loaded.targetUrl });
  const exit = r.issues.length ? 1 : 0;
  let written = null;
  if (exit === 0) {
    if (opts.out) written = await writeJson(opts.out, r.repaired);
  }
  const changed = r.changes.length > 0;
  const result = {
    tool: TOOL,
    version: VERSION,
    command: "repair-prm",
    source,
    source_kind: loaded.source_kind,
    fetched_from: loaded.fetched_from,
    ok: exit === 0,
    exit_code: exit,
    status: exit === 1 ? "unrepairable" : changed ? "repaired" : "clean",
    changed,
    change_count: r.changes.length,
    changes: r.changes,
    issues: r.issues,
    resource: r.resource,
    prm_url: r.prm_url,
    www_authenticate: r.www_authenticate,
    probes: loaded.probes,
    written,
    repaired: r.repaired,
  };
  if (opts.json) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  else {
    const lines = ["mcp-schema-auto-repair repair-prm " + source, "status: " + result.status + ", changes: " + r.changes.length];
    for (const c of r.changes) lines.push(fmtChange(c));
    for (const i of r.issues) lines.push("  issue " + i.path + ": " + i.message);
    if (r.www_authenticate) lines.push("WWW-Authenticate: " + r.www_authenticate);
    if (written) lines.push("wrote: " + written);
    lines.push("", JSON.stringify(r.repaired, null, 2));
    process.stdout.write(lines.join("\n") + "\n");
  }
  return exit;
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
  if (opts.help) { process.stdout.write(HELP); return 0; }
  if (opts._.length === 0) { process.stdout.write(HELP); return 2; }
  try {
    const cmd = opts._[0];
    if (cmd === "repair-tools") return await cmdRepairTools(opts);
    if (cmd === "repair-prm") return await cmdRepairPrm(opts);
    throw new UsageError("unknown command: " + cmd);
  } catch (e) {
    if (e instanceof UsageError) return emitError(opts, e.message, 2);
    if (e instanceof InputError) return emitError(opts, e.message, 1);
    return emitError(opts, String(e?.message || e), 1);
  }
}

main().then((code) => { process.exitCode = code; }, (e) => { process.stderr.write("error: " + (e?.message || e) + "\n"); process.exitCode = 2; });
