import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, mkdir, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");
const WF = ".github/workflows/publish-mcp-registry.yml";

function run(args, cwd) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", cwd });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

async function tmp() {
  return mkdtemp(path.join(os.tmpdir(), "mcp-registry-oidc-init-"));
}

async function generated(extra = []) {
  const dir = await tmp();
  const r = run(["init", "--name", "io.github.epistemedeus/demo", "--version", "1.2.3", "--description", "Demo MCP server for registry publishing", "--remote-url", "https://demo.example/mcp", "--repo", "https://github.com/epistemedeus/demo", "--out-dir", dir, ...extra]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  return dir;
}

async function editJson(dir, fn) {
  const p = path.join(dir, "server.json");
  const s = JSON.parse(await readFile(p, "utf8"));
  fn(s);
  await writeFile(p, JSON.stringify(s, null, 2));
}

async function editWorkflow(dir, fn) {
  const p = path.join(dir, WF);
  await writeFile(p, fn(await readFile(p, "utf8")));
}

function validateJson(dir) {
  const r = run(["validate", dir, "--json"]);
  return { code: r.code, report: JSON.parse(r.stdout) };
}

test("init with remote URL writes server.json with streamable-http remote and OIDC workflow", async () => {
  const dir = await generated();
  const s = JSON.parse(await readFile(path.join(dir, "server.json"), "utf8"));
  assert.equal(s.$schema, "https://static.modelcontextprotocol.io/schemas/2025-10-17/server.schema.json");
  assert.equal(s.name, "io.github.epistemedeus/demo");
  assert.equal(s.version, "1.2.3");
  assert.deepEqual(s.remotes, [{ type: "streamable-http", url: "https://demo.example/mcp" }]);
  assert.deepEqual(s.repository, { url: "https://github.com/epistemedeus/demo", source: "github" });
  assert.equal(s.packages, undefined);
  const wf = await readFile(path.join(dir, WF), "utf8");
  assert.match(wf, /tags: \["v\*"\]/);
  assert.match(wf, /workflow_dispatch:/);
  assert.match(wf, /id-token: write/);
  assert.match(wf, /contents: read/);
  assert.match(wf, /mcp-publisher login github-oidc/);
  assert.match(wf, /mcp-publisher publish/);
  assert.doesNotMatch(wf, /npm publish/);
  await rm(dir, { recursive: true, force: true });
});

test("init with npm package writes packages[] and npm publish steps", async () => {
  const dir = await tmp();
  const r = run(["init", "--name", "com.example/tools", "--version", "0.4.0", "--description", "Example tools over stdio", "--npm-package", "@example/tools", "--out-dir", dir]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const s = JSON.parse(await readFile(path.join(dir, "server.json"), "utf8"));
  assert.deepEqual(s.packages, [{ registryType: "npm", identifier: "@example/tools", version: "0.4.0", transport: { type: "stdio" } }]);
  assert.equal(s.remotes, undefined);
  const wf = await readFile(path.join(dir, WF), "utf8");
  assert.match(wf, /npm publish/);
  assert.match(wf, /NODE_AUTH_TOKEN: \$\{\{ secrets\.NPM_TOKEN \}\}/);
  assert.match(wf, /login github-oidc/);
  await rm(dir, { recursive: true, force: true });
});

test("init --dry-run prints files and writes nothing", async () => {
  const dir = await tmp();
  const r = run(["init", "--name", "io.github.epistemedeus/demo", "--version", "1.0.0", "--description", "Dry run", "--remote-url", "https://demo.example/mcp", "--out-dir", dir, "--dry-run", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.dryRun, true);
  assert.deepEqual(report.written, []);
  assert.ok(report.files["server.json"].includes("io.github.epistemedeus/demo"));
  assert.ok(report.files[WF].includes("github-oidc"));
  assert.deepEqual(await readdir(dir), []);
  const text = run(["init", "--name", "io.github.epistemedeus/demo", "--version", "1.0.0", "--description", "Dry run", "--remote-url", "https://demo.example/mcp", "--out-dir", dir, "--dry-run"]);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /dry run, not written/);
  assert.deepEqual(await readdir(dir), []);
  await rm(dir, { recursive: true, force: true });
});

test("validate passes on generated output", async () => {
  const dir = await generated();
  const { code, report } = validateJson(dir);
  assert.equal(code, 0);
  assert.equal(report.ok, true);
  assert.equal(report.counts.errors, 0);
  assert.equal(report.server.remotes, 1);
  const both = await tmp();
  const r = run(["init", "--name", "io.github.epistemedeus/both", "--version", "2.0.0-beta.1", "--description", "Remote plus npm", "--remote-url", "https://both.example/mcp", "--npm-package", "both-mcp", "--out-dir", both]);
  assert.equal(r.code, 0);
  assert.equal(validateJson(both).code, 0);
  await rm(dir, { recursive: true, force: true });
  await rm(both, { recursive: true, force: true });
});

test("validate catches bad reverse-DNS name", async () => {
  const dir = await generated();
  await editJson(dir, (s) => { s.name = "demo-server"; });
  let { code, report } = validateJson(dir);
  assert.equal(code, 1);
  assert.ok(report.errors.some((e) => e.id === "SRV-006"));
  await editJson(dir, (s) => { s.name = "io.github.a/b/c"; });
  ({ code, report } = validateJson(dir));
  assert.equal(code, 1);
  assert.ok(report.errors.some((e) => e.id === "SRV-006"));
  await rm(dir, { recursive: true, force: true });
});

test("validate catches bad semver", async () => {
  const dir = await generated();
  for (const v of ["1.0", "v1.0.0", "^1.2.3", "latest"]) {
    await editJson(dir, (s) => { s.version = v; });
    const { code, report } = validateJson(dir);
    assert.equal(code, 1, v);
    assert.ok(report.errors.some((e) => e.id === "SRV-008"), v);
  }
  await rm(dir, { recursive: true, force: true });
});

test("validate catches plain HTTP remote", async () => {
  const dir = await generated();
  await editJson(dir, (s) => { s.remotes[0].url = "http://demo.example/mcp"; });
  const { code, report } = validateJson(dir);
  assert.equal(code, 1);
  assert.ok(report.errors.some((e) => e.id === "SRV-020"));
  await rm(dir, { recursive: true, force: true });
});

test("validate catches missing id-token: write", async () => {
  const dir = await generated();
  await editWorkflow(dir, (w) => w.replace(/^\s*id-token: write\n/m, ""));
  const { code, report } = validateJson(dir);
  assert.equal(code, 1);
  assert.ok(report.errors.some((e) => e.id === "WF-002"));
  await rm(dir, { recursive: true, force: true });
});

test("validate catches missing github-oidc", async () => {
  const dir = await generated();
  await editWorkflow(dir, (w) => w.replace("login github-oidc", "login github"));
  const { code, report } = validateJson(dir);
  assert.equal(code, 1);
  assert.ok(report.errors.some((e) => e.id === "WF-003"));
  await rm(dir, { recursive: true, force: true });
});

test("validate catches hardcoded token leak in workflow", async () => {
  const dir = await generated();
  const fake = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  await editWorkflow(dir, (w) => w.replace("run: ./mcp-publisher login github-oidc", "run: ./mcp-publisher login github --token " + fake));
  let { code, report } = validateJson(dir);
  assert.equal(code, 1);
  assert.ok(report.errors.some((e) => e.id === "WF-009"));
  await editWorkflow(dir, (w) => w.replace(fake, "plainliteralvalue123"));
  ({ code, report } = validateJson(dir));
  assert.equal(code, 1);
  assert.ok(report.errors.some((e) => e.id === "WF-010"));
  await editWorkflow(dir, (w) => w.replace("--token plainliteralvalue123", "--token $" + "{{ secrets.MCP_GITHUB_TOKEN }}"));
  ({ code, report } = validateJson(dir));
  assert.ok(!report.errors.some((e) => e.id === "WF-010" || e.id === "WF-009"));
  await rm(dir, { recursive: true, force: true });
});

test("validate reports missing files and long description warning", async () => {
  const empty = await tmp();
  let { code, report } = validateJson(empty);
  assert.equal(code, 1);
  assert.ok(report.errors.some((e) => e.id === "SRV-000"));
  assert.ok(report.errors.some((e) => e.id === "WF-000"));
  const dir = await generated();
  await editJson(dir, (s) => { s.description = "x".repeat(120); });
  ({ code, report } = validateJson(dir));
  assert.equal(code, 0);
  assert.ok(report.warnings.some((e) => e.id === "SRV-010"));
  await editJson(dir, (s) => { s.description = ""; });
  assert.equal(validateJson(dir).code, 1);
  await rm(empty, { recursive: true, force: true });
  await rm(dir, { recursive: true, force: true });
});

test("init rejects invalid inputs with exit 1 and writes nothing", async () => {
  const dir = await tmp();
  const base = ["init", "--description", "d", "--remote-url", "https://a.example/mcp", "--out-dir", dir];
  assert.equal(run([...base, "--name", "Bad Name", "--version", "1.0.0"]).code, 1);
  assert.equal(run([...base, "--name", "io.github.a/b", "--version", "1"]).code, 1);
  assert.equal(run(["init", "--name", "io.github.a/b", "--version", "1.0.0", "--description", "d", "--remote-url", "http://a.example/mcp", "--out-dir", dir]).code, 1);
  assert.equal(run(["init", "--name", "io.github.a/b", "--version", "1.0.0", "--description", " ", "--remote-url", "https://a.example/mcp", "--out-dir", dir]).code, 1);
  assert.equal(run(["init", "--name", "io.github.a/b", "--version", "1.0.0", "--description", "d", "--out-dir", dir]).code, 1);
  assert.deepEqual(await readdir(dir), []);
  await rm(dir, { recursive: true, force: true });
});

test("CLI --json output schema for init and validate", async () => {
  const dir = await tmp();
  const r = run(["init", "--name", "io.github.epistemedeus/demo", "--version", "1.0.0", "--description", "JSON", "--remote-url", "https://demo.example/mcp", "--out-dir", dir, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  for (const k of ["command", "ok", "exitCode", "outDir", "dryRun", "written", "files", "errors", "warnings"]) assert.ok(k in j, k);
  assert.equal(j.command, "init");
  assert.equal(j.written.length, 2);
  const v = JSON.parse(run(["validate", dir, "--json"]).stdout);
  for (const k of ["command", "dir", "ok", "exitCode", "files", "server", "counts", "errors", "warnings"]) assert.ok(k in v, k);
  assert.equal(v.command, "validate");
  assert.equal(v.ok, true);
  await rm(dir, { recursive: true, force: true });
});

test("--help and --version", () => {
  const h = run(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /init --name/);
  assert.match(h.stdout, /validate <dir>/);
  assert.match(h.stdout, /Exit codes/);
  const v = run(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
});

test("usage errors exit 2", async () => {
  assert.equal(run(["frobnicate"]).code, 2);
  assert.equal(run(["validate"]).code, 2);
  assert.equal(run(["validate", path.join(os.tmpdir(), "does-not-exist-" + Date.now())]).code, 2);
  assert.equal(run(["init", "--name"]).code, 2);
  assert.equal(run(["init", "--bogus", "x"]).code, 2);
  const file = path.join(await tmp(), "notadir");
  await writeFile(file, "x");
  assert.equal(run(["validate", file]).code, 2);
  const j = run(["validate", "--json"]);
  assert.equal(j.code, 2);
  assert.equal(JSON.parse(j.stdout).exitCode, 2);
});

test("cli.mjs is executable and has a node shebang", async () => {
  const { statSync } = await import("node:fs");
  assert.ok(statSync(CLI).mode & 0o111);
  assert.match(await readFile(CLI, "utf8"), /^#!\/usr\/bin\/env node/);
  assert.ok(existsSync(path.join(path.dirname(CLI), "SKILL.md")));
  void mkdir;
});
