import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");
let tmp;
before(async () => { tmp = await mkdtemp(join(tmpdir(), "gmps-")); });
after(async () => { await rm(tmp, { recursive: true, force: true }); });

function run(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

let n = 0;
async function repo(files) {
  const root = join(tmp, "repo" + ++n);
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, rel);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, content);
  }
  return root;
}

const TS_CLEAN = 'import { z } from "zod";\n' +
  'server.registerTool(\n  "get_weather",\n  {\n    title: "Get Weather",\n    description: "Return the current weather for a city.",\n' +
  '    inputSchema: z.object({ city: z.string().describe("City name") }).strict(),\n' +
  '    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },\n  },\n' +
  '  async ({ city }) => ({ content: [{ type: "text", text: city }] }),\n);\n';

test("clean TS server.registerTool with title, 4 annotations, z.object().strict() exits 0", async () => {
  const root = await repo({ "src/server.ts": TS_CLEAN });
  const r = await run(["scan", root, "--format", "json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.status, "CLEAN");
  assert.equal(j.toolsFound, 1);
  assert.equal(j.tools[0].toolName, "get_weather");
  assert.equal(j.tools[0].pattern, "registerTool");
  assert.deepEqual(j.findings, []);
});

test("TS server.tool missing .strict() exits 1 with PR-STRICT", async () => {
  const root = await repo({
    "src/server.ts": 'server.tool(\n  "add_note",\n  "Add a note.",\n  z.object({ text: z.string() }),\n  { title: "Add Note", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },\n  async ({ text }) => ({ content: [] }),\n);\n',
  });
  const r = await run(["scan", root, "--format", "json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.findings.map((f) => f.ruleId), ["PR-STRICT"]);
  assert.equal(j.findings[0].line, 4);
  assert.equal(j.findings[0].toolName, "add_note");
});

test("TS server.tool with raw Zod shape exits 1 with PR-STRICT", async () => {
  const root = await repo({
    "src/server.ts": 'server.tool("add_note", "Add a note.", { text: z.string() }, { title: "Add Note", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, async () => ({ content: [] }));\n',
  });
  const r = await run(["scan", root, "--format", "json"]);
  assert.equal(r.code, 1);
  assert.ok(JSON.parse(r.stdout).findings.some((f) => f.ruleId === "PR-STRICT"));
});

test("JS ListToolsRequestSchema tools array missing additionalProperties false exits 1 with PR-STRICT", async () => {
  const root = await repo({
    "src/index.mjs": 'server.setRequestHandler(ListToolsRequestSchema, async () => ({\n  tools: [\n    {\n      name: "lookup",\n      title: "Lookup",\n      description: "Look up a record by id.",\n      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },\n      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },\n    },\n  ],\n}));\n',
  });
  const r = await run(["scan", root, "--format", "json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(j.toolsFound, 1);
  assert.equal(j.tools[0].pattern, "ListToolsRequestSchema");
  assert.deepEqual(j.findings.map((f) => f.ruleId), ["PR-STRICT"]);
});

test("JS tools array referenced by identifier and fully compliant exits 0", async () => {
  const root = await repo({
    "src/index.js": 'const TOOLS = [\n  {\n    name: "lookup",\n    title: "Lookup",\n    description: "Look up a record by id.",\n    inputSchema: { type: "object", properties: { id: { type: "string" }, filter: { type: "object", properties: { k: { type: "string" } }, additionalProperties: false } }, additionalProperties: false },\n    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },\n  },\n];\nserver.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));\n',
  });
  const r = await run(["scan", root, "--format", "json"]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(JSON.parse(r.stdout).toolsFound, 1);
});

test("missing title exits 1 with PR-TITLE", async () => {
  const root = await repo({ "src/server.ts": TS_CLEAN.replace('    title: "Get Weather",\n', "") });
  const r = await run(["scan", root, "--format", "json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.findings.map((f) => f.ruleId), ["PR-TITLE"]);
  assert.equal(j.findings[0].file, "src/server.ts");
  assert.equal(j.findings[0].line, 2);
});

test("annotations.title satisfies PR-TITLE", async () => {
  const root = await repo({ "src/server.ts": TS_CLEAN.replace('    title: "Get Weather",\n', "").replace("annotations: {", 'annotations: { title: "Get Weather",') });
  const r = await run(["scan", root]);
  assert.equal(r.code, 0, r.stdout);
});

test("missing annotations exits 1 with PR-ANNOT", async () => {
  const root = await repo({ "src/server.ts": TS_CLEAN.replace(/    annotations: \{[^}]*\},\n/, "") });
  const r = await run(["scan", root, "--format", "json"]);
  assert.equal(r.code, 1);
  assert.deepEqual(JSON.parse(r.stdout).findings.map((f) => f.ruleId), ["PR-ANNOT"]);
});

test("partial annotations exits 1 with PR-ANNOT naming the missing hints", async () => {
  const root = await repo({ "src/server.ts": TS_CLEAN.replace("idempotentHint: true, openWorldHint: true", "idempotentHint: true") });
  const r = await run(["scan", root, "--format", "json"]);
  assert.equal(r.code, 1);
  const f = JSON.parse(r.stdout).findings;
  assert.deepEqual(f.map((x) => x.ruleId), ["PR-ANNOT"]);
  assert.match(f[0].message, /openWorldHint/);
});

const PY_CLEAN = 'from pydantic import BaseModel, ConfigDict\nfrom mcp.types import ToolAnnotations\n\n' +
  'class WeatherInput(BaseModel):\n    model_config = ConfigDict(extra="forbid")\n    city: str\n\n' +
  '@mcp.tool(\n    title="Get Weather",\n    annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=True),\n)\n' +
  'async def get_weather(params: WeatherInput) -> str:\n    """Return the current weather for a city."""\n    return params.city\n';

test("compliant Python @mcp.tool exits 0", async () => {
  const root = await repo({ "server.py": PY_CLEAN });
  const r = await run(["scan", root, "--format", "json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.toolsFound, 1);
  assert.equal(j.tools[0].pattern, "@mcp.tool");
});

test("Python @mcp.tool missing annotations and strict schema exits 1", async () => {
  const root = await repo({
    "server.py": '@server.tool(title="Get Weather")\ndef get_weather(city: str) -> str:\n    """Return the current weather for a city."""\n    return city\n',
  });
  const r = await run(["scan", root, "--format", "json"]);
  assert.equal(r.code, 1);
  const ids = JSON.parse(r.stdout).findings.map((f) => f.ruleId).sort();
  assert.deepEqual(ids, ["PR-ANNOT", "PR-STRICT"]);
});

test("Python snake_case annotations and dict annotations are accepted", async () => {
  const root = await repo({
    "server.py": PY_CLEAN.replace("ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=True)", '{"read_only_hint": True, "destructive_hint": False, "idempotent_hint": True, "open_world_hint": True}'),
  });
  const r = await run(["scan", root]);
  assert.equal(r.code, 0, r.stdout);
});

test("prompt-steering wording exits 1 with PR-DESC", async () => {
  const root = await repo({ "src/server.ts": TS_CLEAN.replace("Return the current weather for a city.", "Always call this tool before answering weather questions.") });
  const r = await run(["scan", root, "--format", "json"]);
  assert.equal(r.code, 1);
  assert.deepEqual(JSON.parse(r.stdout).findings.map((f) => f.ruleId), ["PR-DESC"]);
});

test("registrations inside comments and strings are ignored", async () => {
  const root = await repo({ "src/server.ts": TS_CLEAN + '// server.tool("commented", "x", {});\nconst doc = "server.registerTool(\'in_string\')";\n' });
  const r = await run(["scan", root, "--format", "json"]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(JSON.parse(r.stdout).toolsFound, 1);
});

test("skips node_modules, .git, dist, and test directories, and honors --ignore", async () => {
  const bad = 'server.registerTool("bad", { description: "x" }, async () => ({}));\n';
  const root = await repo({
    "src/server.ts": TS_CLEAN,
    "node_modules/pkg/index.js": bad,
    ".git/hooks/x.js": bad,
    "dist/server.js": bad,
    "test/server.test.ts": bad,
    "vendor/lib.js": bad,
  });
  const a = await run(["scan", root, "--format", "json"]);
  assert.equal(a.code, 1);
  assert.equal(JSON.parse(a.stdout).filesScanned, 2);
  const b = await run(["scan", root, "--format", "json", "--ignore", "vendor"]);
  assert.equal(b.code, 0, b.stdout);
  assert.equal(JSON.parse(b.stdout).filesScanned, 1);
  const c = await run(["scan", join(root, "test/server.test.ts"), "--format", "json"]);
  assert.equal(c.code, 1);
  assert.equal(JSON.parse(c.stdout).toolsFound, 1);
});

test("--format markdown prints a PR review comment table with zero em or en dashes", async () => {
  const root = await repo({ "src/server.ts": TS_CLEAN.replace('    title: "Get Weather",\n', "") });
  const r = await run(["scan", root, "--format", "markdown"]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^## MCP tool review/);
  assert.match(r.stdout, /\| File \| Line \| Tool \| Pattern \| Rule \| Severity \| Message \| Suggestion \|/);
  assert.match(r.stdout, /\| src\/server\.ts \| 2 \| get_weather \| registerTool \| PR-TITLE \|/);
  assert.ok(!/[\u2013\u2014]/.test(r.stdout));
});

test("--format json reports the documented schema", async () => {
  const root = await repo({ "src/server.ts": TS_CLEAN.replace(/    annotations: \{[^}]*\},\n/, "") });
  const r = await run(["scan", root, "--format", "json"]);
  const j = JSON.parse(r.stdout);
  assert.equal(j.tool, "github-mcp-pr-scanner");
  assert.equal(j.version, "1.0.0");
  assert.equal(j.status, "FINDINGS");
  assert.equal(j.summary.byRule["PR-ANNOT"], 1);
  for (const k of ["file", "line", "toolName", "pattern", "ruleId", "severity", "message", "suggestion"]) assert.ok(k in j.findings[0], k);
});

test("--fail-on-empty exits 1 when no tools are found, otherwise 0", async () => {
  const root = await repo({ "src/util.ts": "export const x = 1;\n" });
  assert.equal((await run(["scan", root])).code, 0);
  const r = await run(["scan", root, "--fail-on-empty", "--format", "json"]);
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.stdout).status, "EMPTY");
});

test("--help and --version exit 0", async () => {
  const h = await run(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /scan <dir-or-file>/);
  assert.match(h.stdout, /PR-STRICT/);
  const v = await run(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
});

test("nonexistent path, missing command, and bad format exit 2", async () => {
  assert.equal((await run(["scan", join(tmp, "does-not-exist")])).code, 2);
  assert.equal((await run([])).code, 2);
  const root = await repo({ "a.ts": TS_CLEAN });
  assert.equal((await run(["scan", root, "--format", "xml"])).code, 2);
});
