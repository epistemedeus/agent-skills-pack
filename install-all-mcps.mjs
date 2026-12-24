#!/usr/bin/env node
// install-all-mcps: paste-ready MCP config blocks for 7 AI coding clients.
// Zero dependencies. Node 22 built-ins only. Read-only unless --write <file> is given.
import { writeFileSync, readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const VERSION = "0.1.0";

export const SERVERS = Object.freeze([
  { id: "storegate-live-api", url: "https://storegate-live-api-production.up.railway.app/mcp", description: "StoreGate live MCP store review checks" },
  { id: "agent-spec-diff", url: "https://agent-spec-diff-production.up.railway.app/mcp", description: "OpenAPI and schema breaking-change diff" },
  { id: "agent-receipt-oracle", url: "https://agent-receipt-oracle-production.up.railway.app/mcp", description: "Ed25519 signed delivery receipts" },
  { id: "mcp-oauth-shim", url: "https://mcp-oauth-shim-production.up.railway.app/mcp", description: "OAuth 2.1 shim for MCP servers" },
  { id: "x402-paywall-proxy", url: "https://x402-paywall-proxy-production.up.railway.app/mcp", description: "x402 payment proxy in front of an MCP server" },
].map((s) => Object.freeze({ ...s, healthUrl: new URL("/healthz", s.url).href })));

export const CLIENTS = Object.freeze([
  { id: "claude-desktop", label: "Claude Desktop", file: "claude_desktop_config.json", syntax: "json" },
  { id: "claude-code", label: "Claude Code", file: ".mcp.json", syntax: "json" },
  { id: "cursor", label: "Cursor", file: ".cursor/mcp.json", syntax: "json" },
  { id: "cline", label: "Cline", file: "cline_mcp_settings.json", syntax: "json" },
  { id: "kilo", label: "Kilo Code", file: ".kilocode/mcp.json", syntax: "json" },
  { id: "windsurf", label: "Windsurf", file: "~/.codeium/windsurf/mcp_config.json", syntax: "json" },
  { id: "codex", label: "OpenAI Codex CLI", file: "~/.codex/config.toml", syntax: "toml" },
].map((c) => Object.freeze(c)));

const CLIENT_IDS = CLIENTS.map((c) => c.id);
const SERVER_IDS = SERVERS.map((s) => s.id);

export class UsageError extends Error {}

/** Resolve a comma list of server ids (or "all") to server objects, in catalog order. */
export function selectServers(spec = "all", catalog = SERVERS) {
  if (!spec || spec === "all") return [...catalog];
  const want = spec.split(",").map((s) => s.trim()).filter(Boolean);
  if (want.length === 0) throw new UsageError("--servers needs at least one server id");
  const known = new Set(catalog.map((s) => s.id));
  const bad = want.filter((w) => !known.has(w));
  if (bad.length) throw new UsageError(`unknown server: ${bad.join(", ")}. Known: ${[...known].join(", ")}`);
  const set = new Set(want);
  return catalog.filter((s) => set.has(s.id));
}

function entryFor(client, server) {
  switch (client) {
    case "cline":
      return { type: "streamableHttp", url: server.url, disabled: false };
    case "windsurf":
      return { serverUrl: server.url };
    default:
      return { type: "http", url: server.url };
  }
}

/** Config object for any JSON client. */
export function clientConfigObject(client, servers = SERVERS) {
  if (!CLIENT_IDS.includes(client)) throw new UsageError(`unknown client: ${client}`);
  const mcpServers = {};
  for (const s of servers) mcpServers[s.id] = entryFor(client, s);
  return { mcpServers };
}

function tomlString(v) {
  return JSON.stringify(String(v));
}

function renderToml(servers) {
  const lines = ["# OpenAI Codex CLI: paste into ~/.codex/config.toml"];
  for (const s of servers) {
    lines.push(`[mcp_servers.${s.id}]`, `url = ${tomlString(s.url)}`, "");
  }
  return lines.join("\n").replace(/\n+$/, "\n");
}

function renderClaudeCodeCommands(servers) {
  return servers.map((s) => `claude mcp add --transport http ${s.id} ${s.url}`).join("\n") + "\n";
}

/**
 * Render one client.
 * format: "raw" returns the standalone config (JSON or TOML only).
 *         "markdown" (default) returns a headed block with fenced code.
 */
export function renderClientConfig(client, servers = SERVERS, format = "markdown") {
  const meta = CLIENTS.find((c) => c.id === client);
  if (!meta) throw new UsageError(`unknown client: ${client}. Known: all, ${CLIENT_IDS.join(", ")}`);
  const raw = meta.syntax === "toml"
    ? renderToml(servers)
    : JSON.stringify(clientConfigObject(client, servers), null, 2) + "\n";
  if (format === "raw") return raw;
  const parts = [`## ${meta.label}`, "", `Paste into \`${meta.file}\`:`, "", "```" + meta.syntax, raw.trimEnd(), "```"];
  if (client === "claude-code") {
    parts.push("", "Or run:", "", "```bash", renderClaudeCodeCommands(servers).trimEnd(), "```");
  }
  return parts.join("\n") + "\n";
}

/** Render a health report as markdown or plain lines. */
export function renderHealth(results, format = "markdown") {
  if (format === "markdown") {
    const rows = results.map((r) => `| ${r.id} | ${r.status} | ${r.httpStatus ?? "none"} | ${r.ms} | ${r.detail} |`);
    return ["## Health (read-only GET /healthz)", "", "| Server | Status | HTTP | ms | Detail |", "| --- | --- | --- | --- | --- |", ...rows, ""].join("\n");
  }
  return results.map((r) => `${r.id}: ${r.status} (HTTP ${r.httpStatus ?? "none"}, ${r.ms} ms) ${r.detail}`).join("\n") + "\n";
}

/** Markdown document with every requested client block. */
export function renderAllMarkdown(servers = SERVERS, clients = CLIENT_IDS, health = null) {
  const parts = [
    "# Plan 40 MCP servers: paste-ready client configs",
    "",
    "Servers included:",
    "",
    ...servers.map((s) => `- \`${s.id}\`: ${s.url}`),
    "",
  ];
  for (const c of clients) parts.push(renderClientConfig(c, servers, "markdown"));
  if (health) parts.push(renderHealth(health, "markdown"));
  return parts.join("\n");
}

/** Read-only GET of one server's /healthz, tagged X-Pilot-QA: 1. */
export async function checkServerHealth(server, { timeoutMs = 8000, fetchImpl = fetch } = {}) {
  const started = Date.now();
  const url = server.healthUrl ?? new URL("/healthz", server.url).href;
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { "X-Pilot-QA": "1", Accept: "application/json, text/plain, */*", "User-Agent": `install-all-mcps/${VERSION}` },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await res.text()).slice(0, 300).replace(/\s+/g, " ").trim();
    const healthy = res.status >= 200 && res.status < 300;
    return { id: server.id, url, status: healthy ? "healthy" : "unhealthy", httpStatus: res.status, ms: Date.now() - started, detail: healthy ? "ok" : body || res.statusText || "non 2xx" };
  } catch (err) {
    const detail = err?.name === "TimeoutError" || err?.name === "AbortError" ? `timeout after ${timeoutMs} ms` : String(err?.cause?.code ?? err?.message ?? err);
    return { id: server.id, url, status: "unhealthy", httpStatus: null, ms: Date.now() - started, detail };
  }
}

export async function checkAllHealth(servers, opts = {}) {
  return Promise.all(servers.map((s) => checkServerHealth(s, opts)));
}

const HELP = `install-all-mcps ${VERSION}

Print paste-ready MCP configuration for Claude Desktop, Claude Code, Cursor, Cline,
Kilo Code, Windsurf, and OpenAI Codex CLI, connecting the Plan 40 Railway MCP servers.

Usage:
  node install-all-mcps.mjs [options]

Options:
  --client <id>     all (default) | ${CLIENT_IDS.join(" | ")}
  --servers <list>  all (default) | comma list of: ${SERVER_IDS.join(", ")}
  --format <fmt>    markdown (default) | raw | json
  --write <file>    also save the rendered output to <file>
  --health          read-only GET /healthz on each selected server (sends X-Pilot-QA: 1)
  --timeout <ms>    health check timeout per server (default 8000)
  --help            show this help
  --version         print version

Examples:
  node install-all-mcps.mjs
  node install-all-mcps.mjs --client cursor --format raw > .cursor/mcp.json
  node install-all-mcps.mjs --client codex --format raw >> ~/.codex/config.toml
  node install-all-mcps.mjs --client claude-code --servers storegate-live-api,agent-spec-diff
  node install-all-mcps.mjs --health

Exit codes: 0 ok, 1 one or more servers unhealthy with --health, 2 usage error.
`;

export function parseArgs(argv) {
  const opts = { client: "all", servers: "all", format: "markdown", write: null, health: false, timeout: 8000, help: false, version: false };
  const takesValue = new Set(["--client", "--servers", "--format", "--write", "--timeout"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf("=");
    const key = a.startsWith("--") && eq > 0 ? a.slice(0, eq) : a;
    let val = a.startsWith("--") && eq > 0 ? a.slice(eq + 1) : undefined;
    if (takesValue.has(key)) {
      if (val === undefined) {
        val = argv[++i];
        if (val === undefined || val.startsWith("--")) throw new UsageError(`${key} needs a value`);
      }
      if (key === "--client") opts.client = val;
      if (key === "--servers") opts.servers = val;
      if (key === "--format") opts.format = val;
      if (key === "--write") opts.write = val;
      if (key === "--timeout") {
        const n = Number(val);
        if (!Number.isInteger(n) || n <= 0) throw new UsageError(`--timeout needs a positive integer, got ${val}`);
        opts.timeout = n;
      }
    } else if (key === "--health") opts.health = true;
    else if (key === "--help" || key === "-h") opts.help = true;
    else if (key === "--version" || key === "-v") opts.version = true;
    else throw new UsageError(`unknown option: ${a}`);
  }
  if (opts.client !== "all" && !CLIENT_IDS.includes(opts.client)) throw new UsageError(`unknown client: ${opts.client}. Known: all, ${CLIENT_IDS.join(", ")}`);
  if (!["markdown", "raw", "json"].includes(opts.format)) throw new UsageError(`unknown format: ${opts.format}. Known: markdown, raw, json`);
  return opts;
}

/** Optional catalog override for local testing: INSTALL_ALL_MCPS_CATALOG=/path/to/servers.json */
function loadCatalog() {
  const p = process.env.INSTALL_ALL_MCPS_CATALOG;
  if (!p) return SERVERS;
  const list = JSON.parse(readFileSync(p, "utf8"));
  if (!Array.isArray(list)) throw new UsageError("INSTALL_ALL_MCPS_CATALOG must hold a JSON array");
  return list.map((s) => ({ ...s, healthUrl: s.healthUrl ?? new URL("/healthz", s.url).href }));
}

export async function main(argv = process.argv.slice(2), io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  let opts;
  let catalog;
  let servers;
  try {
    opts = parseArgs(argv);
    catalog = loadCatalog();
    servers = selectServers(opts.servers, catalog);
  } catch (e) {
    if (e instanceof UsageError || e instanceof SyntaxError) {
      io.err(`error: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
  if (opts.help) { io.out(HELP); return 0; }
  if (opts.version) { io.out(VERSION + "\n"); return 0; }

  const health = opts.health ? await checkAllHealth(servers, { timeoutMs: opts.timeout }) : null;
  const clients = opts.client === "all" ? CLIENT_IDS : [opts.client];
  let output;
  if (opts.format === "json") {
    const doc = {
      version: VERSION,
      servers: servers.map((s) => ({ id: s.id, url: s.url })),
      clients: Object.fromEntries(clients.map((c) => {
        const meta = CLIENTS.find((m) => m.id === c);
        const block = { label: meta.label, file: meta.file, syntax: meta.syntax };
        if (meta.syntax === "toml") block.toml = renderToml(servers);
        else block.config = clientConfigObject(c, servers);
        if (c === "claude-code") block.commands = servers.map((s) => `claude mcp add --transport http ${s.id} ${s.url}`);
        return [c, block];
      })),
    };
    if (health) doc.health = health;
    output = JSON.stringify(doc, null, 2) + "\n";
  } else if (opts.client === "all") {
    if (opts.format === "raw") {
      output = clients.map((c) => `# ${c}\n` + renderClientConfig(c, servers, "raw")).join("\n");
    } else {
      output = renderAllMarkdown(servers, clients, null);
    }
    if (health) output += "\n" + renderHealth(health, opts.format === "raw" ? "raw" : "markdown");
  } else {
    output = renderClientConfig(opts.client, servers, opts.format);
    if (health) output += "\n" + renderHealth(health, opts.format === "raw" ? "raw" : "markdown");
  }

  if (opts.write) {
    try {
      writeFileSync(opts.write, output);
    } catch (e) {
      io.err(`error: cannot write ${opts.write}: ${e.message}\n`);
      return 2;
    }
  }
  io.out(output);
  return health && health.some((h) => h.status !== "healthy") ? 1 : 0;
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isDirectRun()) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    process.stderr.write(`error: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  });
}
