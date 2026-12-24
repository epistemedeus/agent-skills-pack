import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { repairToolsDocument, repairPrmDocument, titleFromName, stripDashes, inferAnnotations, normalizeIdentifier, parseRpcBody, auditTools } from "../lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "cli.mjs");

function run(args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: opts.cwd, env: process.env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const tmp = () => mkdtemp(path.join(os.tmpdir(), "mcp-schema-auto-repair-"));
async function writeJson(dir, name, data) {
  const p = path.join(dir, name);
  await writeFile(p, typeof data === "string" ? data : JSON.stringify(data));
  return p;
}

const BROKEN = {
  result: {
    tools: [
      {
        name: "get_user_orders",
        inputSchema: { type: "object", properties: { user: { type: "object", properties: { id: { type: "string" } } } }, anyOf: [{ required: ["user"] }] },
      },
      { name: "delete_item", title: "Delete \u2014 Item", description: "", inputSchema: { properties: { id: { type: "string" } }, required: "id" } },
      { name: "searchWeb" },
    ],
  },
};

// Mock MCP Streamable HTTP server. mode: "json" | "sse" | "error" | "auth".
async function startMcp(mode, tools) {
  const seen = [];
  const srv = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    let msg = null;
    try { msg = JSON.parse(body); } catch { msg = null; }
    seen.push({ method: msg?.method, qa: req.headers["x-pilot-qa"], session: req.headers["mcp-session-id"] });
    if (mode === "auth") {
      res.writeHead(401, { "content-type": "application/json", "www-authenticate": 'Bearer resource_metadata="http://127.0.0.1/x"' });
      return res.end("{}");
    }
    if (msg?.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1" } } }));
    }
    if (msg?.method === "notifications/initialized") { res.writeHead(202); return res.end(); }
    if (msg?.method === "tools/list") {
      if (mode === "error") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }));
      }
      const payload = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools } });
      if (mode === "sse") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        return res.end("event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} }) + "\n\nevent: message\ndata: " + payload + "\n\n");
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(payload);
    }
    res.writeHead(400); res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { srv, seen, url: "http://127.0.0.1:" + srv.address().port + "/mcp", close: () => new Promise((r) => srv.close(r)) };
}

// Mock PRM host. Serves PRM at the path-aware well-known URL when prm is given.
async function startPrm(prm, { challenge = false } = {}) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url, method: req.method, qa: req.headers["x-pilot-qa"] });
    const base = "http://127.0.0.1:" + srv.address().port;
    if (req.url === "/.well-known/oauth-protected-resource/mcp" && prm) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(typeof prm === "function" ? prm(base) : prm));
    }
    if (req.url === "/mcp" && challenge) {
      res.writeHead(401, { "www-authenticate": 'Bearer resource_metadata="' + base + '/.well-known/oauth-protected-resource/mcp"' });
      return res.end();
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { srv, seen, base: "http://127.0.0.1:" + srv.address().port, close: () => new Promise((r) => srv.close(r)) };
}

test("--help prints usage and exits 0", async () => {
  const r = await run(["--help"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /repair-tools <file-or-url>/);
  assert.match(r.stdout, /repair-prm <file-or-url>/);
});

test("--version prints 1.0.0", async () => {
  const r = await run(["--version"]);
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "1.0.0");
});

test("no command, unknown command, and unknown option exit 2", async () => {
  assert.equal((await run([])).code, 2);
  assert.equal((await run(["frobnicate", "x.json"])).code, 2);
  assert.equal((await run(["repair-tools", "x.json", "--wat"])).code, 2);
  assert.equal((await run(["repair-tools"])).code, 2);
  assert.equal((await run(["repair-tools", "x.json", "--timeout", "abc"])).code, 2);
  assert.equal((await run(["repair-prm", "x.json", "--resource", "not-a-url"])).code, 2);
});

test("titleFromName, stripDashes, inferAnnotations, normalizeIdentifier units", () => {
  assert.equal(titleFromName("get_user_orders"), "Get User Orders");
  assert.equal(titleFromName("listUsers"), "List Users");
  assert.equal(titleFromName("search-docs"), "Search Docs");
  assert.equal(stripDashes("A \u2014 B"), "A - B");
  assert.equal(stripDashes("2024\u20132025"), "2024 - 2025");
  assert.equal(inferAnnotations("list_files").readOnlyHint, true);
  assert.equal(inferAnnotations("check_status").readOnlyHint, true);
  assert.equal(inferAnnotations("remove_member").destructiveHint, true);
  assert.equal(inferAnnotations("drop_table").destructiveHint, true);
  assert.equal(inferAnnotations("create_issue").readOnlyHint, false);
  assert.equal(normalizeIdentifier("HTTPS://API.Example.COM:443/"), "https://api.example.com");
  assert.equal(normalizeIdentifier("https://API.example.com:443/mcp/"), "https://api.example.com/mcp/");
  assert.equal(normalizeIdentifier("http://localhost:8080/"), "http://localhost:8080");
});

test("repair-tools repairs result.tools shape and reports every change", async () => {
  const dir = await tmp();
  const f = await writeJson(dir, "tools.json", BROKEN);
  const r = await run(["repair-tools", f, "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.shape, "result.tools");
  assert.equal(out.tool_count, 3);
  assert.equal(out.status, "repaired");
  assert.ok(out.change_count > 10);
  const tools = out.repaired.result.tools;
  assert.equal(tools[0].title, "Get User Orders");
  assert.equal(tools[0].description, "Get User Orders.");
  assert.equal(tools[0].inputSchema.additionalProperties, false);
  assert.equal(tools[0].inputSchema.properties.user.additionalProperties, false);
  assert.equal("anyOf" in tools[0].inputSchema, false);
  assert.deepEqual(tools[0].inputSchema.required, ["user"]);
  assert.deepEqual(tools[0].annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.equal(tools[1].title, "Delete - Item");
  assert.equal(tools[1].description, "Delete - Item.");
  assert.equal(tools[1].inputSchema.type, "object");
  assert.deepEqual(tools[1].inputSchema.required, ["id"]);
  assert.equal(tools[1].annotations.destructiveHint, true);
  assert.equal(tools[2].title, "Search Web");
  assert.deepEqual(tools[2].inputSchema, { type: "object", properties: {}, additionalProperties: false });
  assert.equal(tools[2].annotations.openWorldHint, true);
  assert.deepEqual(auditTools(tools), []);
  assert.ok(out.changes.every((c) => "tool" in c && "path" in c && "action" in c && "reason" in c));
});

test("repair-tools accepts { tools } and raw array shapes and preserves them", async () => {
  const dir = await tmp();
  const a = await writeJson(dir, "a.json", { tools: [{ name: "list_items" }] });
  const b = await writeJson(dir, "b.json", [{ name: "read_file" }]);
  const ra = JSON.parse((await run(["repair-tools", a, "--json"])).stdout);
  const rb = JSON.parse((await run(["repair-tools", b, "--json"])).stdout);
  assert.equal(ra.shape, "tools");
  assert.equal(ra.repaired.tools[0].title, "List Items");
  assert.equal(rb.shape, "array");
  assert.ok(Array.isArray(rb.repaired));
  assert.equal(rb.repaired[0].title, "Read File");
});

test("repair is idempotent: repaired output is clean on a second pass", async () => {
  const dir = await tmp();
  const f = await writeJson(dir, "tools.json", BROKEN);
  const first = JSON.parse((await run(["repair-tools", f, "--json"])).stdout);
  const g = await writeJson(dir, "fixed.json", first.repaired);
  const r = await run(["repair-tools", g, "--json", "--strict"]);
  assert.equal(r.code, 0, r.stdout);
  const second = JSON.parse(r.stdout);
  assert.equal(second.status, "clean");
  assert.equal(second.change_count, 0);
});

test("--strict exits 1 when repairs were needed and 0 when clean", async () => {
  const dir = await tmp();
  const f = await writeJson(dir, "tools.json", BROKEN);
  const r = await run(["repair-tools", f, "--strict", "--json"]);
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.stdout).status, "needs_repair");
});

test("existing annotations and titles are preserved; partial annotations are completed", async () => {
  const dir = await tmp();
  const f = await writeJson(dir, "t.json", { tools: [
    { name: "delete_cache", title: "Custom Title", description: "Custom description.", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, inputSchema: { type: "object", properties: {}, additionalProperties: false } },
    { name: "get_thing", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  ] });
  const out = JSON.parse((await run(["repair-tools", f, "--json"])).stdout);
  const [a, b] = out.repaired.tools;
  assert.equal(a.title, "Custom Title");
  assert.equal(a.description, "Custom description.");
  assert.deepEqual(a.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  assert.deepEqual(b.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
});

test("nested schemas: array items, $defs, and nested oneOf objects are closed recursively", () => {
  const doc = { tools: [{ name: "create_order", inputSchema: { type: "object", properties: {
    lines: { type: "array", items: { type: "object", properties: { sku: { type: "string" } } } },
    ship: { $ref: "#/$defs/addr" },
    mode: { oneOf: [{ type: "object", properties: { a: { type: "string" } } }, { type: "string" }] },
  }, $defs: { addr: { type: "object", properties: { city: { type: "string" } } } } } }] };
  const r = repairToolsDocument(doc);
  const s = r.repaired.tools[0].inputSchema;
  assert.equal(s.properties.lines.items.additionalProperties, false);
  assert.equal(s.$defs.addr.additionalProperties, false);
  assert.equal(s.properties.mode.oneOf[0].additionalProperties, false);
  assert.equal(s.additionalProperties, false);
});

test("top-level allOf merges properties and required", () => {
  const doc = [{ name: "update_profile", inputSchema: { allOf: [
    { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  ] } }];
  const s = repairToolsDocument(doc).repaired[0].inputSchema;
  assert.equal("allOf" in s, false);
  assert.deepEqual(Object.keys(s.properties).sort(), ["id", "name"]);
  assert.deepEqual(s.required.sort(), ["id", "name"]);
  assert.equal(s.type, "object");
});

test("--out writes repaired JSON and --in-place overwrites the local file", async () => {
  const dir = await tmp();
  const f = await writeJson(dir, "tools.json", BROKEN);
  const out = path.join(dir, "out.json");
  const r = await run(["repair-tools", f, "--out", out, "--json"]);
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.stdout).written, out);
  assert.equal(JSON.parse(await readFile(out, "utf8")).result.tools[0].title, "Get User Orders");
  const before = JSON.parse(await readFile(f, "utf8"));
  assert.equal(before.result.tools[0].title, undefined);
  const r2 = await run(["repair-tools", f, "--in-place", "--json"]);
  assert.equal(r2.code, 0);
  assert.equal(JSON.parse(await readFile(f, "utf8")).result.tools[0].title, "Get User Orders");
  assert.equal((await run(["repair-tools", f, "--in-place", "--out", out])).code, 2);
});

test("invalid JSON, missing file, and wrong shape exit 1", async () => {
  const dir = await tmp();
  const bad = await writeJson(dir, "bad.json", "{not json");
  assert.equal((await run(["repair-tools", bad])).code, 1);
  assert.equal((await run(["repair-tools", path.join(dir, "missing.json")])).code, 1);
  const wrong = await writeJson(dir, "wrong.json", { foo: 1 });
  const r = await run(["repair-tools", wrong, "--json"]);
  assert.equal(r.code, 1);
  assert.match(JSON.parse(r.stdout).error, /tools\/list response/);
});

test("tool without a name is reported unrepairable with exit 1", async () => {
  const dir = await tmp();
  const f = await writeJson(dir, "n.json", { tools: [{ description: "nameless" }, { name: "get_ok" }] });
  const r = await run(["repair-tools", f, "--json"]);
  assert.equal(r.code, 1);
  const out = JSON.parse(r.stdout);
  assert.equal(out.status, "unrepairable");
  assert.equal(out.issues.length, 1);
});

test("--in-place on a remote URL is a usage error", async () => {
  assert.equal((await run(["repair-tools", "https://example.com/mcp", "--in-place"])).code, 2);
});

test("remote MCP JSON tools/list is fetched with X-Pilot-QA and repaired", async () => {
  const m = await startMcp("json", BROKEN.result.tools);
  try {
    const out = path.join(await tmp(), "remote.json");
    const r = await run(["repair-tools", m.url, "--json", "--out", out]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.source_kind, "url");
    assert.equal(j.tool_count, 3);
    assert.equal(j.repaired.result.tools[0].title, "Get User Orders");
    assert.deepEqual(j.probes.map((p) => p.method), ["initialize", "tools/list"]);
    assert.ok(m.seen.every((s) => s.qa === "1"));
    assert.equal(m.seen.find((s) => s.method === "tools/list").session, "sess-1");
    assert.equal(JSON.parse(await readFile(out, "utf8")).result.tools.length, 3);
  } finally { await m.close(); }
});

test("remote MCP SSE tools/list response is parsed", async () => {
  const m = await startMcp("sse", [{ name: "list_repos" }]);
  try {
    const r = await run(["repair-tools", m.url, "--json"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.repaired.result.tools[0].title, "List Repos");
    assert.equal(j.repaired.result.tools[0].annotations.readOnlyHint, true);
  } finally { await m.close(); }
});

test("parseRpcBody picks the matching id from multi-event SSE", () => {
  const sse = 'data: {"jsonrpc":"2.0","id":1,"result":{"a":1}}\n\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[]}}\n\n';
  assert.deepEqual(parseRpcBody(sse, "text/event-stream", 2).result, { tools: [] });
  assert.deepEqual(parseRpcBody('{"jsonrpc":"2.0","id":2,"result":{}}', "application/json", 2).result, {});
});

test("remote JSON-RPC error, 401, and unreachable host exit 1", async () => {
  const e = await startMcp("error", []);
  const a = await startMcp("auth", []);
  try {
    const r1 = await run(["repair-tools", e.url, "--json"]);
    assert.equal(r1.code, 1);
    assert.match(JSON.parse(r1.stdout).error, /Method not found/);
    const r2 = await run(["repair-tools", a.url, "--json"]);
    assert.equal(r2.code, 1);
    assert.match(JSON.parse(r2.stdout).error, /requires authorization/);
    const r3 = await run(["repair-tools", "http://127.0.0.1:9/mcp", "--json", "--timeout", "3000"]);
    assert.equal(r3.code, 1);
    assert.match(JSON.parse(r3.stdout).error, /unreachable/);
  } finally { await e.close(); await a.close(); }
});

test("repair-prm normalizes a local PRM file and prints the matching challenge", async () => {
  const dir = await tmp();
  const f = await writeJson(dir, "prm.json", { resource: "HTTPS://API.Example.COM:443/", authorization_servers: ["https://Auth.Example.com:443/"], bearer_methods_supported: ["header", "query"] });
  const out = path.join(dir, "fixed.json");
  const r = await run(["repair-prm", f, "--out", out, "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.repaired, {
    resource: "https://api.example.com",
    authorization_servers: ["https://auth.example.com"],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp:read"],
  });
  assert.equal(j.prm_url, "https://api.example.com/.well-known/oauth-protected-resource");
  assert.equal(j.www_authenticate, 'Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource", scope="mcp:read"');
  assert.equal(j.change_count, 4);
  assert.deepEqual(JSON.parse(await readFile(out, "utf8")), j.repaired);
});

test("repair-prm keeps explicit paths and applies --resource, --issuer, --scopes", async () => {
  const dir = await tmp();
  const f = await writeJson(dir, "prm.json", {});
  const r = await run(["repair-prm", f, "--resource", "https://API.example.com/mcp", "--issuer", "https://login.example.com/", "--scopes", "mcp:read,mcp:write", "--json"]);
  assert.equal(r.code, 0, r.stdout);
  const j = JSON.parse(r.stdout);
  assert.equal(j.repaired.resource, "https://api.example.com/mcp");
  assert.deepEqual(j.repaired.authorization_servers, ["https://login.example.com"]);
  assert.deepEqual(j.repaired.scopes_supported, ["mcp:read", "mcp:write"]);
  assert.equal(j.www_authenticate, 'Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/mcp", scope="mcp:read mcp:write"');
  const clean = await writeJson(dir, "clean.json", j.repaired);
  const again = JSON.parse((await run(["repair-prm", clean, "--json"])).stdout);
  assert.equal(again.status, "clean");
  assert.equal(again.change_count, 0);
});

test("repair-prm upgrades http authorization servers to https and dedupes", () => {
  const r = repairPrmDocument({ resource: "https://api.example.com/mcp", authorization_servers: "http://auth.example.com/", scopes_supported: "a b" });
  assert.deepEqual(r.repaired.authorization_servers, ["https://auth.example.com"]);
  assert.deepEqual(r.repaired.scopes_supported, ["a", "b"]);
});

test("repair-prm follows a live 401 challenge to the PRM and sends X-Pilot-QA", async () => {
  const p = await startPrm((base) => ({ resource: base + "/mcp/", authorization_servers: [base + "/"], scopes_supported: ["mcp:read"], bearer_methods_supported: ["header"] }), { challenge: true });
  try {
    const r = await run(["repair-prm", p.base + "/mcp", "--json"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.fetched_from, p.base + "/.well-known/oauth-protected-resource/mcp");
    assert.equal(j.repaired.resource, p.base + "/mcp/");
    assert.deepEqual(j.repaired.authorization_servers, [p.base]);
    assert.ok(p.seen.every((s) => s.qa === "1"));
  } finally { await p.close(); }
});

test("repair-prm reads a PRM URL directly and derives a PRM when none is published", async () => {
  const p = await startPrm({ resource: "https://svc.example.com/mcp", authorization_servers: ["https://auth.example.com"] });
  const none = await startPrm(null);
  try {
    const a = JSON.parse((await run(["repair-prm", p.base + "/.well-known/oauth-protected-resource/mcp", "--json"])).stdout);
    assert.equal(a.fetched_from, p.base + "/.well-known/oauth-protected-resource/mcp");
    assert.deepEqual(a.repaired.bearer_methods_supported, ["header"]);
    const r = await run(["repair-prm", none.base + "/mcp", "--issuer", "https://auth.example.com", "--json"]);
    assert.equal(r.code, 0, r.stdout);
    const b = JSON.parse(r.stdout);
    assert.equal(b.fetched_from, null);
    assert.equal(b.repaired.resource, none.base + "/mcp");
    assert.deepEqual(b.repaired.authorization_servers, ["https://auth.example.com"]);
  } finally { await p.close(); await none.close(); }
});

test("repair-prm unreachable URL and missing file exit 1", async () => {
  assert.equal((await run(["repair-prm", "http://127.0.0.1:9/mcp", "--timeout", "3000"])).code, 1);
  assert.equal((await run(["repair-prm", "/nonexistent/prm.json"])).code, 1);
});

test("package.json declares zero dependencies", async () => {
  const pkg = JSON.parse(await readFile(path.join(HERE, "..", "package.json"), "utf8"));
  assert.equal(pkg.type, "module");
  assert.equal(pkg.bin["mcp-schema-auto-repair"], "./cli.mjs");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
});
