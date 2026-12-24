// agent-skills-pack library. Zero dependencies, Node 22 built-ins only.
import { existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION = "1.0.0";
export const PACK_NAME = "agent-skills-pack";
export const REPOSITORY = "https://github.com/epistemedeus/agent-skills-pack";
export const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url));

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;
export const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

// Workspace-relative directories that hold skills, in #1 to #25 order.
export const WORKSPACE_SKILL_DIRS = Object.freeze([
  "11-agent-skills-pack",
  "w3-skills-and-plugins/skills",
  "w4-skills-pack-20/skills",
  "w6-skills-25/skills",
]);

export const SKILLS = Object.freeze([
  { index: 1, slug: "mcp-store-gate", wave: "1-2", sourceGroup: "11-agent-skills-pack", description: "Pre-submission gate for Claude Connectors, ChatGPT Apps, and Official MCP Registry server.json", tags: ["mcp", "claude", "chatgpt", "mcp-registry", "preflight"], liveMcpCounterpart: "storegate-live-api" },
  { index: 2, slug: "oauth-prm-debugger", wave: "1-2", sourceGroup: "11-agent-skills-pack", description: "RFC 9728 PRM, OAuth 2.1 AS and DCR, trailing-slash, and scope alignment debugger", tags: ["mcp", "oauth", "rfc9728", "dcr", "debugging"], liveMcpCounterpart: "mcp-oauth-shim" },
  { index: 3, slug: "http200-semantic-guard", wave: "1-2", sourceGroup: "11-agent-skills-pack", description: "Catches wrong-entity, unit-drift, renamed-field, and soft-error bugs hidden under HTTP 200", tags: ["http-200", "semantic-guard", "schema-drift", "api-integrity"], liveMcpCounterpart: null },
  { index: 4, slug: "x402-mpp-preflight", wave: "1-2", sourceGroup: "11-agent-skills-pack", description: "Read-only HTTP 402 preflight for price drift, buy_url, payee address, and currency rails", tags: ["x402", "mpp", "http-402", "payments"], liveMcpCounterpart: "x402-paywall-proxy" },
  { index: 5, slug: "form-5472-calc", wave: "1-2", sourceGroup: "11-agent-skills-pack", description: "IRS Form 5472 deadline and IRC 6038A penalty estimator in USD, routing to https://ein.llc", tags: ["irs", "form-5472", "tax-deadline", "penalty-estimator"], liveMcpCounterpart: null },
  { index: 6, slug: "mcp-badge-checker", wave: "1-2", sourceGroup: "11-agent-skills-pack", description: "Verifies live StoreGate status badges and flags stale or failing MCP endpoints in READMEs", tags: ["mcp", "storegate", "badge", "readme", "monitoring"], liveMcpCounterpart: "storegate-live-api" },
  { index: 7, slug: "openapi-breaking-diff", wave: "1-2", sourceGroup: "11-agent-skills-pack", description: "Semantic OpenAPI 3.x breaking-change diff for JSON and YAML specs with CI exit codes", tags: ["openapi", "breaking-changes", "api-diff", "ci"], liveMcpCounterpart: "agent-spec-diff" },
  { index: 8, slug: "receipt-oracle-verify", wave: "1-2", sourceGroup: "11-agent-skills-pack", description: "Offline Ed25519 JWS and envelope verifier for Agent-Receipt-Oracle delivery receipts", tags: ["receipts", "ed25519", "jws", "offline"], liveMcpCounterpart: "agent-receipt-oracle" },
  { index: 9, slug: "stripe-webhook-audit", wave: "1-2", sourceGroup: "11-agent-skills-pack", description: "Audits Stripe webhook handlers for raw-body HMAC, idempotency, and minor-unit math bugs", tags: ["stripe", "webhooks", "signature-verification", "idempotency"], liveMcpCounterpart: "agent-webhook-verifier" },
  { index: 10, slug: "agent-metrics-reader", wave: "1-2", sourceGroup: "11-agent-skills-pack", description: "Polls /api/metrics across services and summarizes external agent traffic versus QA traffic", tags: ["metrics", "agent-traffic", "observability", "monitoring"], liveMcpCounterpart: "mcp-telemetry-hub" },
  { index: 11, slug: "mcp-client-compat", wave: "3", sourceGroup: "w3-skills-and-plugins/skills", description: "Checks an MCP server against Claude Connectors, ChatGPT Apps, Cursor, and Cline rules with fixes", tags: ["mcp", "compatibility", "claude", "chatgpt", "cursor", "cline"], liveMcpCounterpart: "mcp-client-sim" },
  { index: 12, slug: "payai-bazaar-preflight", wave: "3", sourceGroup: "w3-skills-and-plugins/skills", description: "Read-only preflight for x402 v1 and v2 HTTP 402 responses and PayAI Bazaar listings", tags: ["x402", "bazaar", "http-402", "preflight"], liveMcpCounterpart: "x402-bazaar-doctor" },
  { index: 13, slug: "harbor-task-lint", wave: "3", sourceGroup: "w3-skills-and-plugins/skills", description: "Validates Harbor 1.4 task directories before HUD DataVendor submission", tags: ["harbor", "datavendor", "task-lint"], liveMcpCounterpart: null },
  { index: 14, slug: "makefun-ev-scanner", wave: "3", sourceGroup: "w3-skills-and-plugins/skills", description: "Ranks open make.fun competitions by realistic expected value in USD", tags: ["makefun", "ev", "competitions"], liveMcpCounterpart: null },
  { index: 15, slug: "agent-receipt-verify", wave: "3", sourceGroup: "w3-skills-and-plugins/skills", description: "Verifies Ed25519 signed delivery receipts offline against any /.well-known/jwks.json keyset", tags: ["receipts", "ed25519", "jwks", "offline"], liveMcpCounterpart: "agent-receipt-oracle" },
  { index: 16, slug: "x402-bazaar-audit", wave: "4", sourceGroup: "w4-skills-pack-20/skills", description: "Live unpaid HTTP 402 audit comparing a PayAI Bazaar catalog entry with the live quote", tags: ["x402", "bazaar", "http-402", "audit"], liveMcpCounterpart: "x402-bazaar-doctor" },
  { index: 17, slug: "mcp-registry-oidc-init", wave: "4", sourceGroup: "w4-skills-pack-20/skills", description: "Generates Official MCP Registry server.json and a GitHub Actions github-oidc publish workflow", tags: ["mcp-registry", "server-json", "github-oidc", "ci"], liveMcpCounterpart: null },
  { index: 18, slug: "solana-usdc-escrow-check", wave: "4", sourceGroup: "w4-skills-pack-20/skills", description: "Read-only Solana JSON-RPC verifier for Solana USDC escrow mint, state, authority, and balance", tags: ["solana", "usdc", "escrow", "read-only"], liveMcpCounterpart: "agent-delivery-escrow" },
  { index: 19, slug: "chatgpt-app-schema-lint", wave: "4", sourceGroup: "w4-skills-pack-20/skills", description: "Validates ChatGPT Apps tool JSON schemas and scaffolds 5 positive and 3 negative evals", tags: ["chatgpt", "apps", "json-schema", "evals"], liveMcpCounterpart: "storegate-live-api" },
  { index: 20, slug: "claude-connector-preflight", wave: "4", sourceGroup: "w4-skills-pack-20/skills", description: "Preflights Claude Connectors: OAuth 2.1 PRM, AS, DCR, Streamable HTTP lifecycle, and annotations", tags: ["claude", "connectors", "oauth", "streamable-http"], liveMcpCounterpart: "mcp-oauth-shim" },
  { index: 21, slug: "a2a-agent-card-lint", wave: "6", sourceGroup: "w6-skills-25/skills", description: "Lints A2A v0.3 Agent Cards: required fields, capabilities, skills, HTTPS URLs, and dash hygiene", tags: ["a2a", "agent-card", "lint", "discovery"], liveMcpCounterpart: null },
  { index: 22, slug: "llms-txt-geo-audit", wave: "6", sourceGroup: "w6-skills-25/skills", description: "GEO audit of /llms.txt, /robots.txt AI crawler access, /sitemap.xml, and homepage JSON-LD", tags: ["llms-txt", "geo", "robots", "sitemap", "json-ld"], liveMcpCounterpart: null },
  { index: 23, slug: "mcp-traffic-funnel", wave: "6", sourceGroup: "w6-skills-25/skills", description: "Polls /api/metrics and prints an agentic conversion funnel with a currency-separated revenue report", tags: ["metrics", "funnel", "agent-traffic", "revenue"], liveMcpCounterpart: "mcp-telemetry-hub" },
  { index: 24, slug: "x402-price-benchmark", wave: "6", sourceGroup: "w6-skills-25/skills", description: "Benchmarks an x402 endpoint's Base USDC atomic quote against December 2026 Bazaar percentiles", tags: ["x402", "bazaar", "pricing", "benchmark", "usdc"], liveMcpCounterpart: "agent-pricing-oracle" },
  { index: 25, slug: "github-mcp-pr-scanner", wave: "6", sourceGroup: "w6-skills-25/skills", description: "Scans TS, JS, and Python MCP repos for missing tool titles, annotations, and strict input schemas", tags: ["mcp", "github", "pull-request", "static-analysis"], liveMcpCounterpart: null },
].map((s) => Object.freeze({ ...s, tags: Object.freeze(s.tags), entrypoint: "cli.mjs", skillDoc: "SKILL.md" })));

// Live Railway MCP servers, each verified read-only (GET /healthz 200 plus MCP initialize on POST /mcp).
export const MCP_SERVERS = Object.freeze([
  { id: "storegate-live-api", url: "https://storegate-live-api-production.up.railway.app/mcp", description: "StoreGate live MCP store review checks" },
  { id: "agent-spec-diff", url: "https://agent-spec-diff-production.up.railway.app/mcp", description: "OpenAPI and schema breaking-change diff" },
  { id: "agent-receipt-oracle", url: "https://agent-receipt-oracle-production.up.railway.app/mcp", description: "Ed25519 signed delivery receipts" },
  { id: "mcp-oauth-shim", url: "https://mcp-oauth-shim-production.up.railway.app/mcp", description: "OAuth 2.1 shim for MCP servers" },
  { id: "x402-paywall-proxy", url: "https://x402-paywall-proxy-production.up.railway.app/mcp", description: "x402 payment proxy in front of an MCP server (paid, answers HTTP 402)" },
  { id: "mcp-client-sim", url: "https://mcp-client-sim-production.up.railway.app/mcp", description: "MCP client compatibility simulator" },
  { id: "agent-bounty-router", url: "https://agent-bounty-router-production.up.railway.app/mcp", description: "Agent bounty routing" },
  { id: "agent-webhook-verifier", url: "https://agent-webhook-verifier-production.up.railway.app/mcp", description: "Signed webhook verification" },
  { id: "agent-delivery-escrow", url: "https://agent-delivery-escrow-production.up.railway.app/mcp", description: "Signed delivery escrow" },
  { id: "x402-bazaar-doctor", url: "https://x402-bazaar-doctor-production.up.railway.app/mcp", description: "x402 Bazaar listing diagnostics" },
  { id: "mcp-telemetry-hub", url: "https://mcp-telemetry-hub-production.up.railway.app/mcp", description: "MCP traffic telemetry hub" },
  { id: "agent-pricing-oracle", url: "https://agent-pricing-oracle-production.up.railway.app/mcp", description: "Agent pricing oracle" },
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

export class UsageError extends Error {}

export function findSkill(slug) {
  return SKILLS.find((s) => s.slug === slug) ?? null;
}

/** Edit distance for "did you mean" suggestions. */
export function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}

export function suggestSkill(input, limit = 3) {
  const q = String(input ?? "").toLowerCase();
  return SKILLS.map((s) => ({ slug: s.slug, score: s.slug.includes(q) || q.includes(s.slug) ? 0 : editDistance(q, s.slug) }))
    .filter((x) => x.score <= Math.max(3, Math.floor(q.length / 2)))
    .sort((a, b) => a.score - b.score || a.slug.localeCompare(b.slug))
    .slice(0, limit)
    .map((x) => x.slug);
}

/**
 * Candidate directories that may contain <slug>/cli.mjs, in priority order:
 * AGENT_SKILLS_PACK_ROOTS (path-delimited), <pkg>/skills (published monorepo),
 * <pkg> (flat), then the local Plan 40 workspace layout beside the package.
 */
export function searchRoots({ packageRoot = PACKAGE_ROOT, env = process.env, extraRoots = [] } = {}) {
  const roots = [];
  const add = (p) => { const r = resolve(p); if (!roots.includes(r)) roots.push(r); };
  for (const r of extraRoots) add(r);
  if (env.AGENT_SKILLS_PACK_ROOTS) {
    for (const r of env.AGENT_SKILLS_PACK_ROOTS.split(delimiter).map((x) => x.trim()).filter(Boolean)) add(r);
  }
  add(join(packageRoot, "skills"));
  add(packageRoot);
  const parent = dirname(packageRoot);
  for (const d of WORKSPACE_SKILL_DIRS) add(join(parent, d));
  return roots;
}

/** Absolute path to <slug>/cli.mjs, or null when no root contains it. */
export function resolveSkillCli(slug, roots = searchRoots()) {
  if (!SLUG_RE.test(slug)) return null;
  for (const root of roots) {
    const p = join(root, slug, "cli.mjs");
    if (existsSync(p) && statSync(p).isFile()) return p;
  }
  return null;
}

/** Absolute path to <slug>/ (the directory holding clawhub.yaml). */
export function resolveSkillDir(slug, roots = searchRoots()) {
  const cli = resolveSkillCli(slug, roots);
  return cli ? dirname(cli) : null;
}

export function mcpCounterpartUrl(skill) {
  const s = MCP_SERVERS.find((m) => m.id === skill.liveMcpCounterpart);
  return s ? s.url : null;
}

export function listSkills({ tag = null, roots = searchRoots() } = {}) {
  const t = tag ? String(tag).toLowerCase() : null;
  return SKILLS.filter((s) => !t || s.tags.some((x) => x.toLowerCase() === t)).map((s) => ({
    index: s.index,
    slug: s.slug,
    wave: s.wave,
    description: s.description,
    tags: [...s.tags],
    liveMcpCounterpart: mcpCounterpartUrl(s),
    cli: resolveSkillCli(s.slug, roots),
  }));
}

export function renderSkillList(skills) {
  const lines = [`${PACK_NAME} ${VERSION}: ${skills.length} Agent Skill${skills.length === 1 ? "" : "s"}`, ""];
  for (const s of skills) {
    lines.push(`#${String(s.index).padStart(2, "0")} ${s.slug}`);
    lines.push(`    ${s.description}`);
    lines.push(`    tags: ${s.tags.join(", ")}`);
    lines.push(`    live MCP: ${s.liveMcpCounterpart ?? "none"}`);
  }
  lines.push("", "Run any skill: npx github:epistemedeus/agent-skills-pack <skill> [args]");
  return lines.join("\n") + "\n";
}

// ---------- MCP client config rendering ----------

const CLIENT_IDS = CLIENTS.map((c) => c.id);

export function expandClients(client = "all") {
  if (client === "all") return CLIENT_IDS.slice();
  if (client === "claude") return ["claude-desktop", "claude-code"];
  if (CLIENT_IDS.includes(client)) return [client];
  throw new UsageError(`unknown client: ${client}. Known: all, claude, ${CLIENT_IDS.join(", ")}`);
}

export function selectServers(spec = "all", catalog = MCP_SERVERS) {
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
  if (client === "cline") return { type: "streamableHttp", url: server.url, disabled: false };
  if (client === "windsurf") return { serverUrl: server.url };
  return { type: "http", url: server.url };
}

export function clientConfigObject(client, servers = MCP_SERVERS) {
  if (!CLIENT_IDS.includes(client)) throw new UsageError(`unknown client: ${client}`);
  const mcpServers = {};
  for (const s of servers) mcpServers[s.id] = entryFor(client, s);
  return { mcpServers };
}

function renderToml(servers) {
  const lines = ["# OpenAI Codex CLI: paste into ~/.codex/config.toml"];
  for (const s of servers) lines.push(`[mcp_servers.${s.id}]`, `url = ${JSON.stringify(s.url)}`, "");
  return lines.join("\n").replace(/\n+$/, "\n");
}

function renderClaudeCodeCommands(servers) {
  return servers.map((s) => `claude mcp add --transport http ${s.id} ${s.url}`).join("\n") + "\n";
}

/** Render one concrete client (not "claude" or "all"). */
export function renderClientConfig(client, servers = MCP_SERVERS, format = "markdown") {
  const meta = CLIENTS.find((c) => c.id === client);
  if (!meta) throw new UsageError(`unknown client: ${client}`);
  const raw = meta.syntax === "toml" ? renderToml(servers) : JSON.stringify(clientConfigObject(client, servers), null, 2) + "\n";
  if (format === "raw") return raw;
  const parts = [`## ${meta.label}`, "", `Paste into \`${meta.file}\`:`, "", "```" + meta.syntax, raw.trimEnd(), "```"];
  if (client === "claude-code") parts.push("", "Or run:", "", "```bash", renderClaudeCodeCommands(servers).trimEnd(), "```");
  return parts.join("\n") + "\n";
}

/**
 * Render configs for a client selector (claude | claude-desktop | ... | codex | all).
 * format: markdown (default), raw, or json.
 */
export function renderMcpConfig(client = "all", servers = MCP_SERVERS, format = "markdown") {
  if (!["markdown", "raw", "json"].includes(format)) throw new UsageError(`unknown format: ${format}. Known: markdown, raw, json`);
  const clients = expandClients(client);
  if (format === "json") {
    const out = {};
    for (const c of clients) {
      const meta = CLIENTS.find((m) => m.id === c);
      out[c] = meta.syntax === "toml" ? { file: meta.file, toml: renderToml(servers) } : { file: meta.file, config: clientConfigObject(c, servers) };
    }
    return JSON.stringify({ servers: servers.map((s) => ({ id: s.id, url: s.url })), clients: out }, null, 2) + "\n";
  }
  if (clients.length === 1) return renderClientConfig(clients[0], servers, format);
  if (format === "raw") {
    return clients.map((c) => {
      const meta = CLIENTS.find((m) => m.id === c);
      return `# === ${meta.label} (${meta.file}) ===\n` + renderClientConfig(c, servers, "raw");
    }).join("\n");
  }
  const parts = ["# Live Railway MCP servers: paste-ready client configs", "", "Servers included:", "", ...servers.map((s) => `- \`${s.id}\`: ${s.url}`), ""];
  for (const c of clients) parts.push(renderClientConfig(c, servers, "markdown"));
  return parts.join("\n");
}

/** Read-only GET /healthz on one server, tagged X-Pilot-QA: 1 so it stays out of /api/metrics. */
export async function checkServerHealth(server, { timeoutMs = 8000, fetchImpl = fetch } = {}) {
  const started = Date.now();
  const url = server.healthUrl ?? new URL("/healthz", server.url).href;
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { "X-Pilot-QA": "1", Accept: "application/json, text/plain, */*", "User-Agent": `${PACK_NAME}/${VERSION}` },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await res.text()).slice(0, 200).replace(/\s+/g, " ").trim();
    const healthy = res.status >= 200 && res.status < 300;
    return { id: server.id, url, status: healthy ? "healthy" : "unhealthy", httpStatus: res.status, ms: Date.now() - started, detail: healthy ? "ok" : body || "non 2xx" };
  } catch (err) {
    const detail = err?.name === "TimeoutError" || err?.name === "AbortError" ? `timeout after ${timeoutMs} ms` : String(err?.cause?.code ?? err?.message ?? err);
    return { id: server.id, url, status: "unhealthy", httpStatus: null, ms: Date.now() - started, detail };
  }
}

export async function checkAllHealth(servers, opts = {}) {
  return Promise.all(servers.map((s) => checkServerHealth(s, opts)));
}

export function renderHealth(results, format = "markdown") {
  if (format === "markdown") {
    const rows = results.map((r) => `| ${r.id} | ${r.status} | ${r.httpStatus ?? "none"} | ${r.ms} | ${r.detail} |`);
    return ["## Health (read-only GET /healthz)", "", "| Server | Status | HTTP | ms | Detail |", "| --- | --- | --- | --- | --- |", ...rows, ""].join("\n");
  }
  if (format === "json") return JSON.stringify({ health: results }, null, 2) + "\n";
  return results.map((r) => `${r.id}: ${r.status} (HTTP ${r.httpStatus ?? "none"}, ${r.ms} ms) ${r.detail}`).join("\n") + "\n";
}

// ---------- ClawHub manifest audit ----------

/** Minimal parser for the flat clawhub.yaml shape: scalars and "- item" lists. */
export function parseClawhubYaml(text) {
  const out = {};
  let listKey = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, "");
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const item = line.match(/^\s+-\s+(.*)$/);
    if (item && listKey) {
      out[listKey].push(unquote(item[1].trim()));
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const [, key, value] = kv;
    listKey = null;
    if (value === "") {
      out[key] = [];
      listKey = key;
    } else if (value === "[]") out[key] = [];
    else if (value.startsWith("[") && value.endsWith("]")) out[key] = value.slice(1, -1).split(",").map((x) => unquote(x.trim())).filter(Boolean);
    else out[key] = unquote(value.trim());
  }
  return out;
}

function unquote(v) {
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1);
  return v;
}

function countChar(text, ch) {
  let n = 0;
  for (const c of text) if (c === ch) n++;
  return n;
}

function readIfExists(p) {
  try { return readFileSync(p, "utf8"); } catch { return null; }
}

/** Audit one skill's clawhub.yaml, SKILL.md, README.md, and package.json. */
export function auditSkillManifest(skill, roots = searchRoots()) {
  const checks = {};
  const dir = resolveSkillDir(skill.slug, roots);
  const result = { index: skill.index, slug: skill.slug, dir, checks, emDashHits: 0, enDashHits: 0, externalDeps: 0, manifest: null };
  checks.sourceDirFound = dir !== null;
  if (!dir) return { ...result, ok: false };
  const yamlText = readIfExists(join(dir, "clawhub.yaml"));
  checks.clawhubYamlExists = yamlText !== null;
  const m = yamlText ? parseClawhubYaml(yamlText) : {};
  result.manifest = m;
  const name = m.name ?? m.slug ?? "";
  checks.slugValid = SLUG_RE.test(name);
  checks.slugMatchesDir = name === skill.slug;
  checks.versionSemver = SEMVER_RE.test(String(m.version ?? ""));
  checks.descriptionPresent = String(m.summary ?? m.description ?? "").trim().length > 0;
  const entry = String(m.entrypoint ?? "");
  checks.entrypointValid = entry === "cli.mjs" && existsSync(join(dir, entry));
  const doc = String(m.skill ?? "");
  checks.skillDocValid = doc === "SKILL.md" && existsSync(join(dir, doc));
  checks.runtimeNode22 = /^node\s*>=\s*22/.test(String(m.runtime ?? ""));
  checks.dependenciesEmpty = Array.isArray(m.dependencies) && m.dependencies.length === 0;
  checks.tagsNonEmpty = Array.isArray(m.tags) && m.tags.length > 0 && m.tags.every((t) => String(t).trim().length > 0);
  let pkg = null;
  try { pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")); } catch { pkg = null; }
  checks.packageJsonValid = pkg !== null;
  const depCount = pkg ? Object.keys(pkg.dependencies ?? {}).length + Object.keys(pkg.devDependencies ?? {}).length + Object.keys(pkg.optionalDependencies ?? {}).length : 0;
  result.externalDeps = depCount + (Array.isArray(m.dependencies) ? m.dependencies.length : 0);
  checks.zeroExternalDeps = result.externalDeps === 0 && !existsSync(join(dir, "node_modules"));
  for (const f of ["clawhub.yaml", "SKILL.md", "README.md"]) {
    const t = readIfExists(join(dir, f));
    if (t === null) continue;
    result.emDashHits += countChar(t, "\u2014");
    result.enDashHits += countChar(t, "\u2013");
  }
  checks.zeroEmDashes = result.emDashHits === 0;
  checks.zeroEnDashes = result.enDashHits === 0;
  result.ok = Object.values(checks).every(Boolean);
  return result;
}

/** Audit all 25 clawhub.yaml manifests and return a summary plus per-skill results. */
export function auditClawhubManifests(skills = SKILLS, roots = searchRoots()) {
  const results = skills.map((s) => auditSkillManifest(s, roots));
  const names = results.map((r) => r.manifest?.name ?? r.manifest?.slug ?? r.slug);
  const dupes = new Set(names.filter((n, i) => names.indexOf(n) !== i));
  for (const r of results) {
    r.checks.slugUnique = !dupes.has(r.manifest?.name ?? r.manifest?.slug ?? r.slug);
    r.ok = Object.values(r.checks).every(Boolean);
  }
  const passed = results.filter((r) => r.ok).length;
  return {
    total: results.length,
    passed,
    failed: results.length - passed,
    emDashHits: results.reduce((a, r) => a + r.emDashHits, 0),
    enDashHits: results.reduce((a, r) => a + r.enDashHits, 0),
    externalDeps: results.reduce((a, r) => a + r.externalDeps, 0),
    duplicateSlugs: [...dupes],
    results,
  };
}
export const auditAllClawhubManifests = auditClawhubManifests;

/** Build the ClawHub bulk-publish manifest object. */
export function buildPublishManifest({ roots = searchRoots(), generatedAt = new Date().toISOString() } = {}) {
  const audit = auditClawhubManifests(SKILLS, roots);
  return {
    schemaVersion: "1.0.0",
    generatedAt,
    packName: PACK_NAME,
    repository: REPOSITORY,
    totalSkills: SKILLS.length,
    auditSummary: { passed: audit.passed, failed: audit.failed, emDashHits: audit.emDashHits, enDashHits: audit.enDashHits, externalDeps: audit.externalDeps },
    skills: SKILLS.map((s, i) => {
      const r = audit.results[i];
      const m = r.manifest ?? {};
      return {
        index: s.index,
        slug: s.slug,
        version: String(m.version ?? ""),
        description: String(m.summary ?? m.description ?? s.description),
        tags: Array.isArray(m.tags) ? m.tags : [...s.tags],
        entrypoint: String(m.entrypoint ?? "cli.mjs"),
        skillDoc: String(m.skill ?? "SKILL.md"),
        wave: s.wave,
        sourceDir: r.dir ? relativeSource(r.dir) : null,
        liveMcpCounterpart: mcpCounterpartUrl(s),
        audit: { ok: r.ok, checks: r.checks },
      };
    }),
  };
}

function relativeSource(dir) {
  const parent = dirname(PACKAGE_ROOT);
  return dir.startsWith(parent + "/") ? dir.slice(parent.length + 1) : dir;
}
