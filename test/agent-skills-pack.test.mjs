import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, cpSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SKILLS, MCP_SERVERS, resolveSkillCli, searchRoots, auditClawhubManifests, auditAllClawhubManifests, parseClawhubYaml } from "../lib.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BIN = join(ROOT, "bin", "agent-skills-pack.mjs");
const EM = "\u2014";
const EN = "\u2013";

function run(args, { env = {}, bin = BIN } = {}) {
  return new Promise((res) => {
    const child = spawn(process.execPath, [bin, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code, signal) => res({ code, signal, stdout, stderr }));
  });
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

async function withMock(handler, fn) {
  const seen = [];
  const server = createServer((req, res) => { seen.push({ url: req.url, headers: req.headers }); handler(req, res); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { return await fn(base, seen); } finally { await new Promise((r) => server.close(r)); }
}

test("list text shows all 25 skills with descriptions, tags, and live MCP counterparts", async () => {
  const r = await run(["list"]);
  assert.equal(r.code, 0);
  for (const s of SKILLS) {
    assert.ok(r.stdout.includes(`#${String(s.index).padStart(2, "0")} ${s.slug}`), `missing ${s.slug}`);
    assert.ok(r.stdout.includes(s.description), `missing description for ${s.slug}`);
  }
  assert.equal((r.stdout.match(/^    tags: /gm) ?? []).length, 25);
  assert.equal((r.stdout.match(/^    live MCP: /gm) ?? []).length, 25);
  assert.ok(r.stdout.includes("https://storegate-live-api-production.up.railway.app/mcp"));
});

test("list --json returns exactly 25 unique slugs in #1 to #25 order with resolved CLIs", async () => {
  const r = await run(["list", "--json"]);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.stdout);
  assert.equal(j.count, 25);
  assert.equal(j.skills.length, 25);
  assert.deepEqual(j.skills.map((s) => s.index), Array.from({ length: 25 }, (_, i) => i + 1));
  assert.equal(new Set(j.skills.map((s) => s.slug)).size, 25);
  for (const s of j.skills) {
    assert.ok(s.cli && statSync(s.cli).isFile(), `cli missing for ${s.slug}`);
    assert.ok(Array.isArray(s.tags) && s.tags.length > 0);
    if (s.liveMcpCounterpart) assert.ok(MCP_SERVERS.some((m) => m.url === s.liveMcpCounterpart));
  }
});

test("list --tag filters cleanly", async () => {
  const r = await run(["list", "--tag", "x402", "--json"]);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.stdout);
  assert.ok(j.count >= 3);
  for (const s of j.skills) assert.ok(s.tags.includes("x402"));
  const none = await run(["list", "--tag=no-such-tag", "--json"]);
  assert.equal(JSON.parse(none.stdout).count, 0);
});

const dispatchCases = [
  ["mcp-store-gate", "1-2"],
  ["mcp-client-compat", "3"],
  ["x402-bazaar-audit", "4"],
  ["a2a-agent-card-lint", "6"],
  ["github-mcp-pr-scanner", "6"],
];
for (const [slug, wave] of dispatchCases) {
  test(`run and shorthand dispatch to ${slug} (wave ${wave}) --help with exit 0`, async () => {
    const direct = spawn(process.execPath, [resolveSkillCli(slug), "--help"], { stdio: ["ignore", "pipe", "pipe"] });
    let expected = "";
    direct.stdout.on("data", (d) => (expected += d));
    await new Promise((r) => direct.on("close", r));
    for (const args of [["run", slug, "--help"], [slug, "--help"]]) {
      const r = await run(args);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout, expected);
      assert.ok(r.stdout.includes(slug));
    }
  });
}

test("dispatch propagates non-zero skill exit codes (2) for run and shorthand", async () => {
  for (const slug of ["mcp-store-gate", "mcp-client-compat", "x402-bazaar-audit", "a2a-agent-card-lint", "github-mcp-pr-scanner"]) {
    const a = await run(["run", slug, "--definitely-not-a-flag"]);
    const b = await run([slug, "--definitely-not-a-flag"]);
    assert.equal(a.code, 2, `${slug} run`);
    assert.equal(b.code, 2, `${slug} shorthand`);
  }
});

test("dispatch propagates arbitrary exit codes and forwards args exactly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "asp-fake-"));
  mkdirSync(join(dir, "mcp-store-gate"));
  writeFileSync(join(dir, "mcp-store-gate", "cli.mjs"), "process.stdout.write(JSON.stringify(process.argv.slice(2))); process.exit(Number(process.argv[2]));\n");
  const r = await run(["mcp-store-gate", "7", "--x", "a b"], { env: { AGENT_SKILLS_PACK_ROOTS: dir } });
  assert.equal(r.code, 7);
  assert.deepEqual(JSON.parse(r.stdout), ["7", "--x", "a b"]);
});

test("monorepo layout skills/<slug>/cli.mjs resolves and takes priority", async () => {
  const repo = mkdtempSync(join(tmpdir(), "asp-repo-"));
  mkdirSync(join(repo, "bin"));
  cpSync(BIN, join(repo, "bin", "agent-skills-pack.mjs"));
  cpSync(join(ROOT, "lib.mjs"), join(repo, "lib.mjs"));
  for (const s of SKILLS) {
    mkdirSync(join(repo, "skills", s.slug), { recursive: true });
    writeFileSync(join(repo, "skills", s.slug, "cli.mjs"), `console.log("mono:${s.slug}", process.argv.slice(2).join(" "));\n`);
  }
  const r = await run(["github-mcp-pr-scanner", "--help"], { bin: join(repo, "bin", "agent-skills-pack.mjs") });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "mono:github-mcp-pr-scanner --help");
  const list = JSON.parse((await run(["list", "--json"], { bin: join(repo, "bin", "agent-skills-pack.mjs") })).stdout);
  for (const s of list.skills) assert.ok(realpathSync(s.cli).startsWith(realpathSync(join(repo, "skills"))), s.cli);
});

test("AGENT_SKILLS_PACK_ROOTS and workspace layout resolution", () => {
  const roots = searchRoots({ env: {} });
  for (const s of SKILLS) assert.ok(resolveSkillCli(s.slug, roots), s.slug);
  assert.equal(resolveSkillCli("../etc", roots), null);
  const envRoots = searchRoots({ env: { AGENT_SKILLS_PACK_ROOTS: "/nonexistent-a:/nonexistent-b" } });
  assert.ok(envRoots.some((r) => r === "/nonexistent-a"));
});

test("unknown skill exits 2 with a helpful suggestion", async () => {
  const r = await run(["mcp-stor-gate"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown skill: mcp-stor-gate/);
  assert.match(r.stderr, /mcp-store-gate/);
  const r2 = await run(["run"]);
  assert.equal(r2.code, 2);
});

for (const client of ["claude-desktop", "claude-code", "cursor", "cline", "kilo", "windsurf"]) {
  test(`install-mcp --client ${client} --format raw renders valid JSON with all live Railway MCP servers`, async () => {
    const r = await run(["install-mcp", "--client", client, "--format", "raw"]);
    assert.equal(r.code, 0, r.stderr);
    const cfg = JSON.parse(r.stdout);
    assert.equal(Object.keys(cfg.mcpServers).length, MCP_SERVERS.length);
    assert.ok(MCP_SERVERS.length >= 11);
    for (const s of MCP_SERVERS) {
      const e = cfg.mcpServers[s.id];
      assert.ok(e, s.id);
      assert.equal(e.url ?? e.serverUrl, s.url);
      if (client === "cline") assert.equal(e.type, "streamableHttp");
      if (client === "windsurf") assert.ok(!("url" in e));
    }
  });
}

test("install-mcp --client codex renders TOML tables for every server", async () => {
  const r = await run(["install-mcp", "--client=codex", "--format=raw"]);
  assert.equal(r.code, 0);
  for (const s of MCP_SERVERS) {
    assert.ok(r.stdout.includes(`[mcp_servers.${s.id}]`));
    assert.ok(r.stdout.includes(`url = "${s.url}"`));
  }
  assert.ok(!r.stdout.includes("mcpServers"));
});

test("install-mcp --client claude prints Claude Desktop and Claude Code blocks", async () => {
  const r = await run(["install-mcp", "--client", "claude"]);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes("## Claude Desktop"));
  assert.ok(r.stdout.includes("## Claude Code"));
  assert.ok(!r.stdout.includes("## Cursor"));
});

test("install-mcp all (default and --format json) covers every client and server", async () => {
  const md = await run(["install-mcp"]);
  assert.equal(md.code, 0);
  for (const label of ["Claude Desktop", "Claude Code", "Cursor", "Cline", "Kilo Code", "Windsurf", "OpenAI Codex CLI"]) assert.ok(md.stdout.includes(`## ${label}`), label);
  const j = await run(["install-mcp", "--client", "all", "--format", "json"]);
  const parsed = JSON.parse(j.stdout);
  assert.equal(parsed.servers.length, MCP_SERVERS.length);
  assert.deepEqual(Object.keys(parsed.clients).sort(), ["claude-code", "claude-desktop", "cline", "codex", "cursor", "kilo", "windsurf"]);
  assert.ok(parsed.clients.codex.toml.includes("[mcp_servers.agent-pricing-oracle]"));
});

test("install-mcp --servers selects a subset and rejects unknown servers", async () => {
  const r = await run(["install-mcp", "--client", "cursor", "--format", "raw", "--servers", "agent-spec-diff,storegate-live-api"]);
  assert.deepEqual(Object.keys(JSON.parse(r.stdout).mcpServers), ["storegate-live-api", "agent-spec-diff"]);
  const bad = await run(["install-mcp", "--servers", "nope"]);
  assert.equal(bad.code, 2);
});

test("install-mcp --health sends X-Pilot-QA: 1 to GET /healthz (local mock)", async () => {
  await withMock((req, res) => { res.writeHead(req.url === "/healthz" ? 200 : 404, { "content-type": "application/json" }); res.end('{"ok":true}'); }, async (base, seen) => {
    const { checkAllHealth } = await import("../lib.mjs");
    const servers = MCP_SERVERS.slice(0, 2).map((s) => ({ ...s, healthUrl: `${base}/healthz` }));
    const results = await checkAllHealth(servers, { timeoutMs: 3000 });
    assert.ok(results.every((r) => r.status === "healthy" && r.httpStatus === 200));
    assert.equal(seen.length, 2);
    for (const q of seen) { assert.equal(q.url, "/healthz"); assert.equal(q.headers["x-pilot-qa"], "1"); }
  });
  await withMock((req, res) => { res.writeHead(503); res.end("down"); }, async (base) => {
    const { checkAllHealth } = await import("../lib.mjs");
    const results = await checkAllHealth([{ id: "x", url: base, healthUrl: `${base}/healthz` }], { timeoutMs: 3000 });
    assert.equal(results[0].status, "unhealthy");
  });
});

test("install-mcp --health against live Railway servers returns healthy", async () => {
  const r = await run(["install-mcp", "--client", "codex", "--format", "json", "--health"]);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.health.length, MCP_SERVERS.length);
  assert.equal(r.code, 0, JSON.stringify(parsed.health));
  assert.ok(parsed.health.every((h) => h.status === "healthy"));
});

test("audit-clawhub --json audits all 25 real manifests and passes 25/25 with zero dashes", async () => {
  const r = await run(["audit-clawhub", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.total, 25);
  assert.equal(j.passed, 25);
  assert.equal(j.failed, 0);
  assert.equal(j.emDashHits, 0);
  assert.equal(j.enDashHits, 0);
  assert.equal(j.externalDeps, 0);
  assert.deepEqual(j.duplicateSlugs, []);
  const text = await run(["audit-clawhub"]);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /25\/25 passed/);
});

test("audit helpers are reproducible and detect bad manifests", () => {
  const a = auditClawhubManifests();
  assert.equal(a.passed, 25);
  assert.equal(auditAllClawhubManifests().passed, 25);
  const parsed = parseClawhubYaml('name: demo-skill\nversion: 1.0.0\ntags:\n  - a\n  - b\ndependencies: []\n');
  assert.deepEqual(parsed, { name: "demo-skill", version: "1.0.0", tags: ["a", "b"], dependencies: [] });
  const dir = mkdtempSync(join(tmpdir(), "asp-bad-"));
  mkdirSync(join(dir, "mcp-store-gate"));
  writeFileSync(join(dir, "mcp-store-gate", "cli.mjs"), "");
  writeFileSync(join(dir, "mcp-store-gate", "clawhub.yaml"), `name: Bad_Slug\nversion: one\nsummary: has ${EM} dash\nentrypoint: cli.mjs\nskill: SKILL.md\nruntime: node>=22\ndependencies: []\n`);
  const bad = auditClawhubManifests([SKILLS[0]], [dir]);
  assert.equal(bad.failed, 1);
  assert.equal(bad.emDashHits, 1);
  const checks = bad.results[0].checks;
  assert.equal(checks.slugValid, false);
  assert.equal(checks.versionSemver, false);
  assert.equal(checks.skillDocValid, false);
  assert.equal(checks.tagsNonEmpty, false);
});

test("CLAWHUB-PUBLISH-MANIFEST.json is well formed for all 25 skills", () => {
  const raw = readFileSync(join(ROOT, "CLAWHUB-PUBLISH-MANIFEST.json"), "utf8");
  assert.ok(!raw.includes(EM) && !raw.includes(EN));
  const m = JSON.parse(raw);
  assert.equal(m.schemaVersion, "1.0.0");
  assert.equal(m.packName, "agent-skills-pack");
  assert.equal(m.repository, "https://github.com/epistemedeus/agent-skills-pack");
  assert.ok(!Number.isNaN(Date.parse(m.generatedAt)) && m.generatedAt.endsWith("Z"));
  assert.equal(m.totalSkills, 25);
  assert.deepEqual(m.auditSummary, { passed: 25, failed: 0, emDashHits: 0, enDashHits: 0, externalDeps: 0 });
  assert.equal(m.skills.length, 25);
  assert.deepEqual(m.skills.map((s) => s.index), SKILLS.map((s) => s.index));
  assert.equal(new Set(m.skills.map((s) => s.slug)).size, 25);
  for (const s of m.skills) {
    assert.match(s.slug, /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/);
    assert.match(s.version, /^\d+\.\d+\.\d+/);
    assert.ok(s.description.length > 0);
    assert.ok(s.tags.length > 0);
    assert.equal(s.entrypoint, "cli.mjs");
    assert.equal(s.skillDoc, "SKILL.md");
    assert.ok(s.sourceDir);
    assert.equal(s.audit.ok, true);
    assert.ok("liveMcpCounterpart" in s);
  }
});

test("--help and --version work; invalid flags and clients exit 2", async () => {
  const h = await run(["--help"]);
  assert.equal(h.code, 0);
  assert.ok(h.stdout.includes("install-mcp"));
  const none = await run([]);
  assert.equal(none.code, 0);
  const v = await run(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
  for (const args of [["--bogus"], ["list", "--bogus"], ["install-mcp", "--client", "notepad"], ["install-mcp", "--format", "xml"], ["install-mcp", "--timeout", "0"], ["install-mcp", "--client"], ["audit-clawhub", "--bogus"]]) {
    const r = await run(args);
    assert.equal(r.code, 2, args.join(" "));
  }
});

test("static: zero em/en dashes in this package, zero deps, no node_modules, CLI output clean", async () => {
  const files = walk(ROOT);
  assert.ok(files.length >= 6);
  for (const f of files) {
    const txt = readFileSync(f, "utf8");
    assert.ok(!txt.includes(EM), `em dash in ${f}`);
    assert.ok(!txt.includes(EN), `en dash in ${f}`);
  }
  assert.ok(!readdirSync(ROOT).includes("node_modules"));
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, "agent-skills-pack");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.ok(statSync(BIN).mode & 0o111, "bin is executable");
  for (const args of [["list"], ["--help"], ["install-mcp"], ["audit-clawhub"]]) {
    const r = await run(args);
    assert.ok(!r.stdout.includes(EM) && !r.stdout.includes(EN) && !r.stderr.includes(EM), args.join(" "));
  }
});
